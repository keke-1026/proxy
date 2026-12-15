// build 20261215-1
'use strict';
// 上流へ送るブラウザ系ヘッダの整合を取る。
// ブラウザはプロキシのオリジン基準で sec-fetch-* を付けるため、そのままだと
// 上流から見て不自然な組み合わせになる。ページの上流オリジン基準に直す。
// UA を固定しているときは client hints もその UA に合わせる。

function sameSite(a, b) {
  const tail = (h) => String(h).toLowerCase().split('.').slice(-2).join('.');
  return tail(a) === tail(b);
}

function fixBrowserHeaders(h, req, target, page, forceUa) {
  if (req.headers['sec-fetch-site']) {
    if (!page) {
      h['sec-fetch-site'] = req.headers['sec-fetch-mode'] === 'navigate' ? 'none' : 'cross-site';
    } else if (page.origin === target.origin) {
      h['sec-fetch-site'] = 'same-origin';
    } else if (sameSite(page.hostname, target.hostname)) {
      h['sec-fetch-site'] = 'same-site';
    } else {
      h['sec-fetch-site'] = 'cross-site';
    }
  }
  if (forceUa) {
    const m = /Chrome\/(\d+)/.exec(forceUa);
    if (m) {
      const v = m[1];
      h['sec-ch-ua'] = `"Chromium";v="${v}", "Google Chrome";v="${v}", "Not?A_Brand";v="99"`;
      h['sec-ch-ua-mobile'] = /Mobile|Android/.test(forceUa) ? '?1' : '?0';
      h['sec-ch-ua-platform'] =
        /Windows/.test(forceUa) ? '"Windows"'
        : /Macintosh|Mac OS/.test(forceUa) ? '"macOS"'
        : /Android/.test(forceUa) ? '"Android"'
        : /Linux/.test(forceUa) ? '"Linux"'
        : '"Unknown"';
    }
  }
  return h;
}

module.exports = { fixBrowserHeaders };
