// build 20261215-1
// SWベータの Service Worker。
// ページからの通信を横取りして、書き換えから漏れた絶対URLやルート相対の通信も
// プロキシ経由 (/sw/p/<base64url(オリジン)>/<パス>) に直す。
// WebSocket は横取りできないので、shim 側の差し替えとサーバー中継で処理する。
'use strict';

const PREFIX = '/sw';

function b64e(s) {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function parseProxyPath(pathname) {
  const m = /^\/sw\/p\/([A-Za-z0-9_-]{6,})(\/.*)?$/.exec(pathname);
  if (!m) return null;
  try {
    let b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    return { origin: atob(b64), rest: m[2] || '/' };
  } catch {
    return null;
  }
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

// アドレスバーからプレフィックスを外したページは client.url から上流が分からないので、
// shim が postMessage で上流オリジンを教えてくれる
const clientOrigins = new Map();
self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'px-upstream' && event.source && data.origin) {
    clientOrigins.set(event.source.id, data.origin);
  }
});

const CACHE = 'px-static-v1';
const STATIC_DEST = new Set(['script', 'style', 'image', 'font']);
const STATIC_EXT = /\.(?:js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf)$/i;

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

// 静的ファイルはキャッシュ優先（裏で更新する）
async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  const network = fetch(req)
    .then((res) => {
      if (res.status === 200) cache.put(req, res.clone());
      return res;
    })
    .catch(() => null);
  return hit || (await network) || fetch(req);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  // Google Fonts は直接読ませる（プロキシ経由にするとホームのフォントがCSPで弾かれる）
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') return;
  // プロキシ自身の /__qr などは横取りしない
  if (url.origin === self.location.origin && url.pathname.startsWith('/__')) return;
  // 既にプロキシ経由の通信はそのまま通す（静的ファイルだけキャッシュする）
  if (url.origin === self.location.origin && url.pathname.startsWith(PREFIX + '/')) {
    if (
      req.method === 'GET' &&
      !req.headers.has('range') &&
      (STATIC_DEST.has(req.destination) || STATIC_EXT.test(url.pathname))
    ) {
      event.respondWith(cacheFirst(req));
    }
    return;
  }

  event.respondWith(
    (async () => {
      let target = url;
      if (url.origin === self.location.origin) {
        // ルート相対などで漏れた同一オリジン宛ては、表示中ページの上流オリジンに付け替える
        const client = event.clientId ? await self.clients.get(event.clientId) : null;
        const p = client ? parseProxyPath(new URL(client.url).pathname) : null;
        const origin = (p && p.origin) || clientOrigins.get(event.clientId);
        if (!origin) return fetch(req);
        target = new URL(origin + url.pathname + url.search);
      }
      const proxied =
        self.location.origin + PREFIX + '/p/' + b64e(target.origin) + target.pathname + target.search;

      // ページ遷移はプロキシ経由のURLにリダイレクトして、SWの管理下に留める
      if (req.mode === 'navigate' && (req.method === 'GET' || req.method === 'HEAD')) {
        return Response.redirect(proxied + url.hash, 302);
      }

      const init = {
        method: req.method,
        headers: req.headers,
        credentials: 'same-origin',
        redirect: 'follow',
      };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        // ストリーム本文はブラウザによって失敗するので arrayBuffer で渡す
        init.body = await req.clone().arrayBuffer();
      }
      return fetch(proxied, init);
    })()
  );
});
