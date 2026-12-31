const CACHE = 'aegis-command-v3';
const SHELL = [
  '/login.html',
  '/camera.html',
  '/styles.css',
  '/app.js',
  '/camera.js',
  '/cameraStore.js',
  '/login.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/vendor/peerjs.min.js',
  '/vendor/qrcode.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

// Browser limitation: a service worker cannot read page localStorage, so the
// camera page explicitly sends the last deviceId here for resume notifications.
self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'AEGIS_LAST_DEVICE' && typeof data.deviceId === 'string') {
    event.waitUntil(
      caches.open(CACHE).then((cache) => cache.put(
        '/pwa-last-device',
        new Response(JSON.stringify({ deviceId: data.deviceId, name: data.name || data.deviceId }), {
          headers: { 'Content-Type': 'application/json' }
        })
      )).catch(() => {})
    );
  }
  if (data.type === 'AEGIS_SHOW_RESUME') {
    event.waitUntil(
      self.registration.showNotification('AEGIS // Mobile Camera paused', {
        body: `${data.name || 'Saved device'} stopped when the tab was backgrounded. Tap to resume.`,
        tag: 'aegis-mobile-paused',
        icon: '/icons/icon-192.png',
        data: { url: data.url || '/camera?resume=1' },
        requireInteraction: true
      }).catch(() => {})
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/camera?resume=1', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const existing = clients.find((c) => new URL(c.url).pathname === '/camera');
      if (existing) return existing.focus();
      return self.clients.openWindow(target);
    })
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/socket.io/') || url.pathname.startsWith('/uploads/')) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('/index.html')))
  );
});
