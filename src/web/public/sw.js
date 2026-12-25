// Keeps the app shell and the last scorecard available offline, and shows wicket alerts.
const CACHE = 'krikbuzz-v1';

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.add('/')).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// The first visit loads its files before this worker takes over, so the page sends the list to store.
self.addEventListener('message', (e) => {
  if (Array.isArray(e.data?.cache)) e.waitUntil(caches.open(CACHE).then((c) => Promise.all(e.data.cache.map((u) => c.add(u).catch(() => {})))));
});

async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(request);
    if (res.ok) await cache.put(key, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (e.request.mode === 'navigate') e.respondWith(networkFirst(e.request, '/'));
  else if (/^\/api\/matches\/[^/]+$/.test(url.pathname)) e.respondWith(networkFirst(e.request, url.pathname));
  else if (url.pathname.startsWith('/assets/')) {
    e.respondWith(caches.open(CACHE).then(async (c) => (await c.match(url.pathname)) ?? fetch(e.request).then((r) => { if (r.ok) c.put(url.pathname, r.clone()); return r; })));
  }
});

self.addEventListener('push', (e) => {
  const { title, body } = e.data.json();
  e.waitUntil(self.registration.showNotification(title, { body, icon: '/icon-192.png', badge: '/icon-192.png', tag: 'wicket', renotify: true }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((tabs) => (tabs[0] ? tabs[0].focus() : self.clients.openWindow('/'))));
});
