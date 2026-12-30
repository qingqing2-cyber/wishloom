/**
 * 许愿台手机端 · Service Worker（2026-12-20，M4 可安装 PWA）
 *
 * 只做两件事：
 *   1. 让浏览器认它是可安装的 PWA（Chrome/Edge 要求有 fetch 处理器）；
 *   2. 断网 / 电脑没开时还能打开壳子（网络优先，失败才用缓存），并提示连不上。
 * 业务接口（/api/*、/ws、/relay）一律不缓存、不拦截 —— 数据永远现取现算，
 * 也不希望中继或配对结果被 Service Worker 插一脚。
 */
const CACHE = 'xyt-mobile-shell-v11'
const SHELL = [
  '/',
  '/index.html',
  '/style.css?v=20261224a',
  '/app.js?v=20261224a',
  '/api.js',
  '/ui.js',
  '/chat.js',
  '/novel.js',
  '/drama.js',
  '/me.js',
  '/relay.js',
  '/scan.js',
  '/manifest.webmanifest',
  '/icon.svg',
  '/logo/mark-24.png',
  '/logo/mark-52.png',
  '/logo/mark-76.png',
  '/logo/mark-104.png',
  '/logo/appletouch-180.png',
  '/logo/icon-192.png',
]

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  let u
  try {
    u = new URL(req.url)
  } catch {
    return
  }
  if (u.origin !== self.location.origin) return
  if (u.pathname.startsWith('/api/') || u.pathname === '/ws' || u.pathname === '/relay') return
  // 网络优先：拿到新的就顺手更新壳子缓存；断网才用缓存兜底
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && (u.pathname === '/' || /\.(html|js|css|webmanifest|svg)$/.test(u.pathname))) {
          const copy = res.clone()
          caches
            .open(CACHE)
            .then((c) => c.put(req, copy))
            .catch(() => {})
        }
        return res
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('/index.html'))),
  )
})
