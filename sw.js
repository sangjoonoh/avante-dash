// 오프라인에서도 앱 화면이 뜨도록 셸 캐시 (지도 타일은 온라인 필요)
const C = 'avante-dash-v2';
const M = 'avante-models-v1';   // 객체인식 모델·WASM (약 20MB, 한 번 받으면 오프라인 사용)
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'vision.js', 'manifest.webmanifest', 'icon.svg',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css'];
const MODEL_HOSTS = ['cdn.jsdelivr.net', 'storage.googleapis.com'];
self.addEventListener('install', e => e.waitUntil(caches.open(C).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C && k !== M).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  // 모델: 캐시 우선 (버전 고정 URL이라 바뀌지 않음)
  if (MODEL_HOSTS.includes(u.hostname)) {
    e.respondWith(caches.open(M).then(c => c.match(e.request).then(hit => hit || fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }))));
    return;
  }
  // 앱 셸: 네트워크 우선, 실패 시 캐시
  e.respondWith(fetch(e.request).then(r => {
    if (SHELL.some(s => e.request.url.endsWith(s.replace('./', '')))) { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); }
    return r;
  }).catch(() => caches.match(e.request)));
});
