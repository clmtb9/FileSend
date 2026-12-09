const CACHE = 'filesend-v11';
const SHELL = ['/', '/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== 'share-inbox').map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Réception d'un partage Android : on stocke les éléments puis on ouvre l'app.
async function handleShare(request) {
  const form = await request.formData();
  const cache = await caches.open('share-inbox');
  for (const k of await cache.keys()) await cache.delete(k);
  let i = 0;
  for (const f of form.getAll('files')) {
    if (typeof f === 'string') continue;
    await cache.put(
      `/__share/${i++}`,
      new Response(f, { headers: { 'x-name': encodeURIComponent(f.name), 'content-type': f.type || 'application/octet-stream' } }),
    );
  }
  const text = ['title', 'text', 'url'].map((k) => form.get(k)).filter((v) => typeof v === 'string' && v);
  if (text.length) {
    await cache.put('/__share/text', new Response(JSON.stringify(text.join('\n')), { headers: { 'content-type': 'application/json' } }));
  }
  return Response.redirect('/?share=1', 303);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method === 'POST' && url.pathname === '/share-target') {
    e.respondWith(handleShare(req));
    return;
  }
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname === '/ws' || url.pathname === '/turn' || url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(() => caches.match('/')));
    return;
  }
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(req);
      const net = fetch(req)
        .then((res) => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        })
        .catch(() => hit);
      return hit || net;
    }),
  );
});

self.addEventListener('push', (e) => {
  const data = (() => {
    try {
      return e.data?.json() || {};
    } catch {
      return {};
    }
  })();
  e.waitUntil(
    self.registration.showNotification(data.title || 'FileSend', {
      body: data.body || 'Nouvel élément reçu — ouvrez FileSend pour le récupérer.',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: 'filesend-incoming',
      renotify: true,
    }),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const c of clients) {
        if ('focus' in c) return c.focus();
      }
      return self.clients.openWindow('/');
    }),
  );
});
