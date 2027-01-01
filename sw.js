/* ClubQ service worker: push notifications and an offline shell. */
const CACHE = 'clubq-v3';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];

self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(()=>{})); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });

/* stale-while-revalidate for the app itself: the cached shell opens at once, the network copy refreshes the cache,
   and if the app file changed the open pages are told so they can offer a refresh */
async function swr(req) {
  const cache = await caches.open(CACHE);
  const key = req.mode === 'navigate' ? './index.html' : req;
  const cached = await cache.match(key);
  const fresh = fetch(req).then(async r => {
    if (r && r.ok) {
      const copy = r.clone();
      const old = cached ? await cached.clone().text() : null;
      const txt = await copy.text();
      await cache.put(key, new Response(txt, { headers: r.headers }));
      if (old !== null && old !== txt && (req.mode === 'navigate' || /index\.html$/.test(req.url))) {
        const list = await self.clients.matchAll({ type: 'window' });
        list.forEach(c => c.postMessage({ type: 'clubq-updated' }));
      }
    }
    return r;
  }).catch(() => null);
  if (cached) return cached;
  const r = await fresh;
  return r || (req.mode === 'navigate' ? cache.match('./index.html') : Response.error());
}
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(swr(e.request));
});

self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data && e.data.text() }; }
  const title = d.title || 'ClubQ';
  const opts = { body: d.body || '', icon: './icon-192.png', badge: './icon-192.png', tag: d.tag || 'clubq', renotify: true, data: { url: d.url || './' } };
  e.waitUntil(self.registration.showNotification(title, opts));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = new URL(e.notification.data && e.notification.data.url || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if (c.url.startsWith(self.registration.scope) && 'navigate' in c) { return c.navigate(target).then(w => w && w.focus()); } }
    return self.clients.openWindow(target);
  }));
});
