// アプリ本体(HTML/アイコン・店の種類の表)だけをキャッシュ。取引のデータ(transactions.json・/api/)は、ここには残さない。
const CACHE = 'kakeibo-shell-v3';
const SHELL = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png', './icon-180.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || /\/transactions\.json$|\/api\//.test(u.pathname)) return;
  const key = u.origin + u.pathname;      // 「?」の後ろが違うだけのものを、いくつもため込まない
  // ネット優先(ブラウザの一時保存は使わず、毎回、更新を確認する)。オフライン時のみキャッシュ
  e.respondWith(fetch(e.request,{cache:'no-cache'}).then(r => { if (r.ok) { const c = r.clone(); caches.open(CACHE).then(x => x.put(key, c)); } return r; }).catch(() => caches.match(key)));
});
