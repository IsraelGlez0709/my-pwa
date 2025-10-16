// src/App.tsx
import React, { useEffect, useMemo, useState } from 'react';
import { openDB } from 'idb';
import type { DBSchema, IDBPDatabase } from 'idb';
import { FiCheckCircle, FiDollarSign, FiZap } from 'react-icons/fi';
import { canPromptInstall, promptInstall, isStandalone } from './install';

function urlBase64ToUint8Array(base64String: string) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i)
    outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

async function getOrCreateSubscription(
  registration: ServiceWorkerRegistration,
  vapidPublicKey: string
) {
  const existing = await registration.pushManager.getSubscription();
  if (existing) return existing;
  return registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
  });
}

type Status = 'pendiente' | 'activo';

interface UserRow {
  id?: number;
  tempId?: string;
  name: string;
  email: string;
  status: Status;
  createdAt: number;
}

interface OutboxRow {
  id?: number;
  tempId: string;
  name: string;
  email: string;
  createdAt: number;
}

interface UserDB extends DBSchema {
  users: {
    key: number;
    value: UserRow;
    indexes: { by_tempId: string };
  };
  outbox: {
    key: number;
    value: OutboxRow;
  };
}

const App: React.FC = () => {
  const [canInstall, setCanInstall] = useState(false);
  const [installed, setInstalled] = useState(isStandalone());
  const [installResult, setInstallResult] = useState<
    null | 'accepted' | 'dismissed'
  >(null);
  const [notificationPermission, setNotificationPermission] = useState<
    boolean | null
  >(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [isOffline, setIsOffline] = useState(!navigator.onLine);
  const [rows, setRows] = useState<UserRow[]>([]);

  const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';
  const VAPID_PUBLIC = import.meta.env.VITE_VAPID_PUBLIC_KEY as
    | string
    | undefined;

  const dbp = useMemo<Promise<IDBPDatabase<UserDB>>>(() => {
    return openDB<UserDB>('userDB', 2, {
      upgrade(db, _oldVersion, _newVersion, tx) {
        if (!db.objectStoreNames.contains('users')) {
          const users = db.createObjectStore('users', {
            keyPath: 'id',
            autoIncrement: true,
          });
          users.createIndex('by_tempId', 'tempId', { unique: false });
        } else {
          try {
            const users = tx!.objectStore('users');
            users.createIndex('by_tempId', 'tempId', { unique: false });
          } catch {}
        }
        if (!db.objectStoreNames.contains('outbox')) {
          db.createObjectStore('outbox', {
            keyPath: 'id',
            autoIncrement: true,
          });
        }
      },
    });
  }, []);

  useEffect(() => {
    const on = () => setIsOffline(false);
    const off = () => setIsOffline(true);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  const reloadUsers = async () => {
    const db = await dbp;
    const all = await db.getAll('users');
    all.sort((a, b) => b.createdAt - a.createdAt);
    setRows(all);
  };

  useEffect(() => {
    reloadUsers();
  }, []);

  useEffect(() => {
    const bc = new BroadcastChannel('sync-updates');
    bc.onmessage = (ev) => {
      if (ev?.data?.type === 'synced') {
        reloadUsers();
      }
    };
    return () => bc.close();
  }, []);

  useEffect(() => {
    const onCanInstall = () => setCanInstall(true);
    const onInstalled = () => {
      setInstalled(true);
      setCanInstall(false);
    };
    document.addEventListener('pwa:can-install', onCanInstall);
    document.addEventListener('pwa:installed', onInstalled);
    if (canPromptInstall()) setCanInstall(true);
    return () => {
      document.removeEventListener('pwa:can-install', onCanInstall);
      document.removeEventListener('pwa:installed', onInstalled);
    };
  }, []);

  const handleInstall = async () => {
    try {
      const outcome = await promptInstall();
      setInstallResult(outcome);
      if (outcome === 'accepted') setCanInstall(false);
    } catch {
      setInstallResult('dismissed');
    }
  };

  const saveData = async () => {
    const db = await dbp;
    const createdAt = Date.now();

    if (isOffline) {
      const tempId = crypto.randomUUID();
      await db.add('users', {
        name,
        email,
        status: 'pendiente',
        createdAt,
        tempId,
      });
      await db.add('outbox', { name, email, createdAt, tempId });
      await reloadUsers();
      if ('serviceWorker' in navigator && 'SyncManager' in window) {
        const reg = await navigator.serviceWorker.ready;
        try {
          await (reg as any).sync?.register('sync-entries');
        } catch (e) {
          try {
            const res = await fetch(`${API_URL}/api/register`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name, email }),
            });
            const ok = await res.json();
            if (ok?.success) {
              const tx = db.transaction('users', 'readwrite');
              const store = tx.objectStore('users');
              const idx = store.index('by_tempId');
              const record = await idx.get(tempId);
              if (record) {
                record.status = 'activo';
                await store.put(record);
              }
              await tx.done;
            }
          } catch {}
        }
      }
      alert(
        'Guardado localmente (pendiente). Se sincronizará al volver la red.'
      );
      return;
    }

    try {
      const response = await fetch(`${API_URL}/api/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email }),
      });
      const result = await response.json();
      if (result.success) {
        await db.add('users', { name, email, status: 'activo', createdAt });
        await reloadUsers();
        alert('Formulario enviado con éxito.');
      } else {
        alert('Hubo un error al enviar el formulario.');
      }
    } catch {
      alert('No se pudo contactar al servidor.');
    }
  };

  const handleFormSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name || !email) return;
    await saveData();
    setName('');
    setEmail('');
  };

  const subscribeNotifications = async () => {
    try {
      if (!('Notification' in window) || !('serviceWorker' in navigator)) {
        alert('Tu navegador no soporta notificaciones push.');
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setNotificationPermission(false);
        alert('Has rechazado recibir notificaciones.');
        return;
      }
      setNotificationPermission(true);
      const registration = await navigator.serviceWorker.ready;
      if (!VAPID_PUBLIC) {
        alert('Falta la clave pública VAPID en el cliente.');
        return;
      }
      const subscription = await getOrCreateSubscription(
        registration,
        VAPID_PUBLIC
      );
      const res = await fetch(`${API_URL}/api/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: subscription.toJSON() }),
      });
      const result = await res.json();
      if (result.success) {
        alert('Suscripción a notificaciones exitosa.');
      } else {
        alert('Hubo un error al suscribirse a las notificaciones.');
      }
    } catch {
      alert('No se pudo completar la suscripción a notificaciones.');
    }
  };

  const sendTestNotification = async () => {
    try {
      if (!('serviceWorker' in navigator)) return;
      const registration = await navigator.serviceWorker.ready;
      let sub = await registration.pushManager.getSubscription();
      if (!sub) {
        if (!VAPID_PUBLIC) {
          alert('Falta la clave pública VAPID en el cliente.');
          return;
        }
        sub = await getOrCreateSubscription(registration, VAPID_PUBLIC);
      }
      const payload = {
        title: 'Bookify Pro',
        body: 'Notificación de prueba enviada.',
      };
      const res = await fetch(`${API_URL}/api/notifications`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sub.toJSON(), payload }),
      });
      const result = await res.json();
      if (result.success) {
        alert('Notificación enviada.');
      } else {
        alert('Error al enviar la notificación.');
      }
    } catch {
      alert('No se pudo enviar la notificación.');
    }
  };

  return (
    <>
      {isOffline && (
        <>
          <div className="offline-banner">
            Estás sin conexión. Los registros se guardarán como <u>pendiente</u>{' '}
            y se enviarán cuando vuelva la red.
          </div>
          <div style={{ height: 48 }} />
        </>
      )}

      <section className="hero section">
        <div className="container hero__inner">
          <div>
            <span className="badge">SaaS para citas y pagos</span>
            <h1>
              Agenda más, cobra fácil. <br />
              Todo desde <strong>Bookify Pro</strong>.
            </h1>
            <p>
              La landing PWA para tu sistema de reservas con pagos integrados.
              Rápida, instalable y lista para convertir.
            </p>

            <div className="hero__buttons">
              <a href="#cta" className="btn btn--primary btn--wide">
                Probar Bookify Pro
              </a>

              {!installed && canInstall && (
                <button
                  onClick={handleInstall}
                  className="btn btn--ghost btn--wide"
                  aria-label="Instalar PWA"
                >
                  Instalar PWA
                </button>
              )}

              <button
                onClick={subscribeNotifications}
                className="btn btn--ghost btn--wide"
                aria-label="Recibir notificaciones"
                disabled={notificationPermission !== null}
              >
                {notificationPermission === null
                  ? 'Recibir notificaciones'
                  : notificationPermission
                    ? 'Notificaciones aceptadas'
                    : 'Notificaciones rechazadas'}
              </button>

              <button
                onClick={sendTestNotification}
                className="btn btn--primary btn--wide"
                aria-label="Enviar notificación de prueba"
              >
                Enviar notificación de prueba
              </button>
            </div>

            {installResult && (
              <p className="muted" style={{ marginTop: 10 }}>
                {installResult === 'accepted'
                  ? 'Instalación aceptada. ¡Gracias!'
                  : 'Instalación cancelada o no disponible.'}
              </p>
            )}
          </div>

          <div className="hero__card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
              <div className="hero__logo">
                <img src="/logo.png" alt="Bookify Pro" />
              </div>
              <div>
                <div style={{ fontWeight: 800 }}>BookifyPro</div>
                <div className="muted" style={{ fontSize: '.9rem' }}>
                  PWA instalable
                </div>
              </div>
            </div>
            <div style={{ marginTop: 14 }} className="muted">
              • Instálala en tu pantalla de inicio • Funciona con mala conexión
              • Recibe pagos y confirma citas en minutos
            </div>
          </div>
        </div>
      </section>

      <section id="contact-form" className="section section--light">
        <div className="container">
          <h2>¡Mantente al tanto de nuestras novedades!</h2>
          <p className="muted">Deja tu correo para recibir actualizaciones.</p>

          <div className="form-container">
            <form
              id="subscribe-form"
              onSubmit={handleFormSubmit}
              className="form"
            >
              <div className="form__field">
                <label htmlFor="name">Nombre</label>
                <input
                  type="text"
                  id="name"
                  name="name"
                  required
                  placeholder="Tu nombre"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="form__field">
                <label htmlFor="email">Correo electrónico</label>
                <input
                  type="email"
                  id="email"
                  name="email"
                  required
                  placeholder="Tu correo"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <button type="submit" className="btn btn--primary">
                Suscribirse
              </button>
            </form>
          </div>

          <div style={{ marginTop: 24 }}>
            <h3>Usuarios registrados (local)</h3>
            <div className="muted" style={{ marginBottom: 8 }}>
              Se actualiza automáticamente después de sincronizar.
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th
                      style={{
                        textAlign: 'left',
                        borderBottom: '1px solid #ddd',
                        padding: 8,
                      }}
                    >
                      Nombre
                    </th>
                    <th
                      style={{
                        textAlign: 'left',
                        borderBottom: '1px solid #ddd',
                        padding: 8,
                      }}
                    >
                      Email
                    </th>
                    <th
                      style={{
                        textAlign: 'left',
                        borderBottom: '1px solid #ddd',
                        padding: 8,
                      }}
                    >
                      Status
                    </th>
                    <th
                      style={{
                        textAlign: 'left',
                        borderBottom: '1px solid #ddd',
                        padding: 8,
                      }}
                    >
                      Fecha
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={4} style={{ padding: 12 }} className="muted">
                        No hay registros aún.
                      </td>
                    </tr>
                  )}
                  {rows.map((r) => (
                    <tr key={r.id ?? `${r.email}-${r.createdAt}`}>
                      <td style={{ padding: 8 }}>{r.name}</td>
                      <td style={{ padding: 8 }}>{r.email}</td>
                      <td style={{ padding: 8 }}>
                        {r.status === 'pendiente'
                          ? 'Pendiente'
                          : 'Activo'}
                      </td>
                      <td style={{ padding: 8 }}>
                        {new Date(r.createdAt).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <button
              className="btn btn--ghost"
              style={{ marginTop: 12 }}
              onClick={reloadUsers}
            >
              Refrescar tabla
            </button>
          </div>
        </div>
      </section>

      <section id="features" className="section section--light">
        <div className="container">
          <div className="center" style={{ marginBottom: 26 }}>
            <h2 style={{ margin: '0 0 8px' }}>Características</h2>
            <p className="muted">
              Todo lo que necesitas para operar sin fricciones
            </p>
          </div>

          <div className="features">
            <article className="card">
              <div className="icon">
                <FiCheckCircle />
              </div>
              <h3>Reservas en minutos</h3>
              <p className="muted">
                Calendario moderno y recordatorios automáticos por
                email/WhatsApp.
              </p>
            </article>

            <article className="card">
              <div className="icon">
                <FiDollarSign />
              </div>
              <h3>Pagos integrados</h3>
              <p className="muted">
                Cobros con tarjeta y efectivo; reportes claros y conciliación
                simple.
              </p>
            </article>

            <article className="card">
              <div className="icon">
                <FiZap />
              </div>
              <h3>PWA ultra rápida</h3>
              <p className="muted">
                Instalable, offline-friendly y con App Shell.
              </p>
            </article>
          </div>
        </div>
      </section>

      <section id="cta" className="section section--light">
        <div className="container">
          <div className="cta center">
            <h3>¿Listo para agendar y cobrar mejor?</h3>
            <p className="muted">
              Instala la PWA o pruébala directo en tu navegador.
            </p>
            <div
              style={{
                display: 'flex',
                gap: 12,
                flexWrap: 'wrap',
                justifyContent: 'center',
              }}
            >
              <a className="btn btn--primary btn--wide" href="#pricing">
                Probar Bookify Pro
              </a>
              {!installed && canInstall && (
                <button
                  onClick={handleInstall}
                  className="btn btn--dark btn--wide"
                  aria-label="Instalar PWA"
                >
                  Instalar PWA
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      <footer className="footer">
        <div className="container center muted">
          © {new Date().getFullYear()} Bookify Pro
        </div>
      </footer>
    </>
  );
};

export default App;
