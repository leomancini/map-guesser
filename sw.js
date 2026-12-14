// Service worker: keeps map imagery and the bundled libraries on the device so
// repeat visits don't download them again. The game's own files (HTML, CSS, JS)
// are left alone and always come from the network, so updates show up immediately.
const CACHE = 'map-guesser-assets-v2';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const isTile = url.origin === self.location.origin && url.pathname.includes('/imagery/');
  const isVendor = url.origin === self.location.origin && url.pathname.includes('/vendor/');
  if (!isTile && !isVendor) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request);
      if (hit) return hit;
      const response = await fetch(request);
      if (response.ok) cache.put(request, response.clone()).catch(() => {});
      return response;
    })()
  );
});
