const APP_VERSION = 'v1.0.1';
const SHELL_CACHE = `bookify-shell-${APP_VERSION}`;
const RUNTIME_CACHE = `bookify-runtime-${APP_VERSION}`;

const SHELL_ASSETS = ['/', '/index.html', '/offline.html', '/manifest.json', '/logo.png'];

const BACKEND_URL = self.location.hostname === 'localhost'
  ? 'http://localhost:5000'
  : self.location.origin;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL_ASSETS)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => ![SHELL_CACHE, RUNTIME_CACHE].includes(k)).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (req.method !== 'GET' || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;

  if (req.mode === 'navigate' || req.headers.get('accept')?.includes('text/html')) {
    event.respondWith(networkFirstNav(req));
    return;
  }

  if (req.destination === 'style' || req.destination === 'script' || req.url.endsWith('.css') || req.url.endsWith('.js')) {
    event.respondWith(staleWhileRevalidate(req));
    return;
  }

  event.respondWith(fetch(req).catch(() => caches.match(req)));
});

async function networkFirstNav(req) {
  const runtime = await caches.open(RUNTIME_CACHE);
  try {
    const fresh = await fetch(req);
    runtime.put(req, fresh.clone());
    return fresh;
  } catch {
    const cached = await runtime.match(req);
    if (cached) return cached;
    return caches.match('/offline.html');
  }
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await cache.match(req);
  const networkPromise = fetch(req)
    .then((res) => { cache.put(req, res.clone()); return res; })
    .catch(() => null);
  return cached || (await networkPromise) || fetch(req);
}

function openUserDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('userDB', 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('users')) {
        const users = db.createObjectStore('users', { keyPath: 'id', autoIncrement: true });
        users.createIndex('by_tempId', 'tempId', { unique: false });
      } else {
        try { db.transaction('users', 'versionchange').objectStore('users').createIndex('by_tempId', 'tempId', { unique: false }); } catch {}
      }
      if (!db.objectStoreNames.contains('outbox')) {
        db.createObjectStore('outbox', { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getAllOutbox(db) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox', 'readonly');
    const store = tx.objectStore('outbox');
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function deleteOutboxById(db, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').delete(id);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function markUserActiveByTempId(db, tempId) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('users', 'readwrite');
    const store = tx.objectStore('users');
    const idx = store.index('by_tempId');
    const req = idx.getKey(tempId);
    req.onsuccess = () => {
      const key = req.result;
      if (!key) { resolve(false); return; }
      const getReq = store.get(key);
      getReq.onsuccess = () => {
        const rec = getReq.result;
        if (!rec) { resolve(false); return; }
        rec.status = 'activo';
        const putReq = store.put(rec);
        putReq.onsuccess = () => resolve(true);
        putReq.onerror = () => reject(putReq.error);
      };
      getReq.onerror = () => reject(getReq.error);
    };
    req.onerror = () => reject(req.error);
  });
}

self.addEventListener('sync', (event) => {
  if (event.tag === 'sync-entries') {
    event.waitUntil(processOutbox());
  }
});

async function processOutbox() {
  const db = await openUserDB();
  const pending = await getAllOutbox(db);
  if (!pending.length) return;

  for (const item of pending) {
    try {
      const res = await fetch(`${BACKEND_URL}/api/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: item.name, email: item.email }),
      });
      const ok = await res.json();
      if (ok && ok.success) {
        await markUserActiveByTempId(db, item.tempId);
        await deleteOutboxById(db, item.id);
        const bc = new BroadcastChannel('sync-updates');
        bc.postMessage({ type: 'synced', tempId: item.tempId });
        bc.close();
      }
    } catch {}
  }
}

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch {}
  const title = data.title || 'Bookify Pro';
  const options = {
    body: data.body || 'Notificación',
    icon: '/logo.png',
    badge: '/logo.png',
    data,
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clis) => {
      const url = '/';
      for (const client of clis) {
        if ('focus' in client) return client.focus();
      }
      if (clients.openWindow) return clients.openWindow(url);
    })
  );
});
