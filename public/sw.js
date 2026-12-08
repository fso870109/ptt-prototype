// Service Worker：讓 PWA 可安裝、斷網時至少能打開畫面。
// 採「網路優先」：有網路一律拿最新版；只有連不上時才用快取。
// 只快取本站的靜態檔（網頁、程式、樣式、圖示），API、語音連線、照片一律不快取。
const C = 'geelo-v13';
const SHELL = ['/', '/app.js', '/style.css', '/tokenstore.js', '/theme.js', '/manifest.webmanifest', '/icon.svg'];
const STATIC = /\.(?:html|js|mjs|css|svg|png|webp|ico|webmanifest|wasm)$/;
self.addEventListener('install', e => {
  e.waitUntil(caches.open(C).then(c => Promise.all(SHELL.map(u => fetch(u, { cache: 'no-store' }).then(r => r.ok ? c.put(u, r) : null).catch(() => null)))));
  self.skipWaiting();
});
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())
));
self.addEventListener('fetch', e => {
  const req = e.request;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin) return;            // 地圖圖磚等外部資源不經過這裡
  if (req.method !== 'GET' || u.pathname.startsWith('/api/') || u.pathname === '/ws') return;
  const nav = req.mode === 'navigate';
  if (!nav && !STATIC.test(u.pathname)) return;
  const key = u.pathname;                                   // 不把網址 ? 後面的內容當成快取鍵
  e.respondWith(fetch(req).then(r => {
    if (r.ok && r.type === 'basic') { const cp = r.clone(); caches.open(C).then(c => c.put(key, cp)).catch(() => {}); }
    return r;
  }).catch(async () => {
    const c = await caches.open(C);
    return (await c.match(key, { ignoreSearch: true })) || (nav ? await c.match('/') : undefined) || Response.error();
  }));
});
