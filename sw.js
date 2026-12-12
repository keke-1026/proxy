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

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  // 既にプロキシ経由の通信はそのまま通す
  if (url.origin === self.location.origin && url.pathname.startsWith(PREFIX + '/')) return;

  event.respondWith(
    (async () => {
      let target = url;
      if (url.origin === self.location.origin) {
        // ルート相対などで漏れた同一オリジン宛ては、表示中ページの上流オリジンに付け替える
        const client = event.clientId ? await self.clients.get(event.clientId) : null;
        const p = client ? parseProxyPath(new URL(client.url).pathname) : null;
        if (!p) return fetch(req);
        target = new URL(p.origin + url.pathname + url.search);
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
        try {
          init.body = req.clone().body;
          init.duplex = 'half';
        } catch {
          init.body = await req.clone().arrayBuffer();
        }
      }
      return fetch(proxied, init);
    })()
  );
});
