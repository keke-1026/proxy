'use strict';

const express = require('express');
const { CookieJar } = require('tough-cookie');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { pipeline } = require('stream');
const { rewriteHtml, rewriteCss, proxify, isDirect } = require('./rewrite');
const { encodeOrigin, decodeOrigin, toProxyPath, decodeBase64Text } = require('./urlcodec');
const { isBlockedIp, safeLookup, ALLOW_PRIVATE } = require('./ssrf');
const { createProxyVersion } = require('./beta');
const { createShare, getShare, createReport, listReports, SHARE_ID_RE } = require('./share');
const upstream = require('./upstream');
const { fixBrowserHeaders } = require('./headers');
const ytdlp = require('./ytdlp');

const gzip = promisify(zlib.gzip);

// ==========================================
// 設定（環境変数）
// ==========================================
const VERSION = 'v4.0';
const BUILD = 'KPX-20261215.24';
const PORT = process.env.PORT || 3000;

// User-Agentは端末のものをそのまま使う（スマホならスマホ表示になる）。
// USER_AGENT 環境変数を指定したときだけ、その値に固定する。
const FORCE_UA = process.env.USER_AGENT && process.env.USER_AGENT !== 'browser' ? process.env.USER_AGENT : null;
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const MAC_SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Safari/605.1.15';
const IPHONE_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Mobile/15E148 Safari/604.1';
// パネルの切替（cookie px-ua）で、スマホからPC表示、PCからスマホ表示にできる
function uaFor(req) {
  if (FORCE_UA) return FORCE_UA;
  const m = /(?:^|;\s*)px-ua=(desktop|mobile)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const orig = req.headers['user-agent'] || '';
  const isSafari = /Safari\//.test(orig) && !/Chrome\/|CriOS\/|Edg\//.test(orig);
  if (m[1] === 'mobile') return isSafari ? IPHONE_SAFARI_UA : MOBILE_UA;
  return isSafari ? MAC_SAFARI_UA : DESKTOP_UA;
}

// 外部ドメインの画像・JS・CSS の扱い
//   auto   : ブラウザが直接取りに行き、失敗したらプロキシ経由で取り直す（既定。速く、サーバー負荷も小さい）
//   direct : ブラウザが直接取りに行くだけ（旧v2.1.0と同じ）
//   proxy  : すべてサーバー経由（ブラウザが外部へ一切つながらない。遅くなり、CDNにサーバーIPを弾かれると表示できない）
const ASSETS = ['auto', 'direct', 'proxy'].includes(process.env.EXTERNAL_ASSETS) ? process.env.EXTERNAL_ASSETS : 'auto';

// DEBUG_LOG=1: 上流がエラー(4xx/5xx・接続失敗)を返したURLと、ページ内のJSエラーをログに出す。
// 「動かないサイトの原因」を調べるためのもの。訪問先のURLがログに残るので、普段は無効のままにする。
const DEBUG = process.env.DEBUG_LOG === '1';

// 旧バージョン（ホーム画面の下に残していく。新しい順に並べる）
// ベータ版が安定版に昇格したら、旧安定版をここに追加して凍結する。
// v3.1 は 2026-12-12 に正式削除した。
const OLD_VERSIONS = [];

const MAX_REWRITE_BYTES = Number(process.env.MAX_REWRITE_BYTES) || 15 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS) || 30000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS) || 200;
const INSECURE_TLS = process.env.INSECURE_TLS === '1'; // 自己署名証明書などを許可

const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 128 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 128, rejectUnauthorized: !INSECURE_TLS }),
};

// ==========================================
// セッション（上流サイトごとのCookie。ログインはなく、初回アクセスで自動発行）
// ==========================================
const sessions = new Map();

function readCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
}

function createSession() {
  if (sessions.size >= MAX_SESSIONS) {
    let oldestId = null;
    let oldest = Infinity;
    for (const [id, s] of sessions) {
      if (s.last < oldest) {
        oldest = s.last;
        oldestId = id;
      }
    }
    if (oldestId) sessions.delete(oldestId);
  }
  const id = crypto.randomBytes(24).toString('base64url');
  const sess = { jar: new CookieJar(), last: Date.now() };
  sessions.set(id, sess);
  return { id, sess };
}

function getSession(req) {
  const id = readCookie(req.headers.cookie, '__psid');
  if (!id) return null;
  const s = sessions.get(id);
  if (!s) return null;
  s.last = Date.now();
  return s;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.last > SESSION_TTL_MS) sessions.delete(id);
}, 10 * 60 * 1000).unref();

// ==========================================
// 画面（ホーム / エラー）
// ==========================================
const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function sendPage(res, status, title, body, req) {
  const themeCookie = req ? /(?:^|;\s*)px-theme=(dark|light)/.exec(req.headers.cookie || '') : null;
  const darkClass = themeCookie ? ' class="' + themeCookie[1] + '-mode"' : '';
  res
    .status(status)
    .set({
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'content-security-policy':
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
        "font-src 'self' https://fonts.gstatic.com; form-action 'self'; base-uri 'none'",
    })
    .type('html')
    .send(`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=M+PLUS+Rounded+1c:wght@300;400&display=swap" rel="stylesheet">
<link href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined" rel="stylesheet">
<style>
  body, html { font-family: 'M PLUS Rounded 1c', sans-serif; font-weight: 300; margin: 0; padding: 0; background: #ffffff; color: #333; transition: background 0.3s, color 0.3s; }
  body.dark-mode { background: #121212; color: #eee; }
  .material-symbols-outlined { font-size: 18px; vertical-align: middle; }
  button, input, select { font-family: inherit; font-weight: 300; outline: none; }
  .hub { padding: 24px 40px 14px; box-sizing: border-box; display: grid; grid-template-columns: minmax(0,560px); grid-template-rows: auto auto minmax(0,1fr) auto; height: 100dvh; overflow: hidden; }
  .hub-header, .hub-footer, .build-line { grid-column: 1 / -1; }
  @media (max-width: 800px) { .hub { grid-template-columns: minmax(0,1fr); grid-template-rows: auto auto minmax(0,1fr) auto; } .hub-header, .hub-footer, .build-line { grid-column: 1; } }
  @media (max-width: 600px) { .hub { padding: 18px 22px 12px; } }
  .hub-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 22px; }
  h1 { font-weight: 300; font-size: 24px; margin: 0; letter-spacing: 2px; }
  h1 .ver { font-size: 12px; opacity: 0.5; letter-spacing: 0; margin-left: 8px; }
  h2 { font-weight: 300; font-size: 16px; margin: 0 0 12px; letter-spacing: 1px; }
  .action-btn { background: none; border: none; font-size: 16px; cursor: pointer; text-align: left; padding: 0; display: inline-flex; align-items: center; gap: 5px; color: inherit; }
  .action-btn:hover { opacity: 0.7; }
  .creation-area { display: flex; flex-direction: column; gap: 10px; max-width: 400px; margin-bottom: 18px; }
  .input-group { display: flex; flex-direction: column; gap: 5px; text-align: left; }
  .input-label { font-size: 12px; opacity: 0.7; }
  input[type="text"] { border: none; border-bottom: 1px solid #ccc; padding: 5px 0; font-size: 16px; background: transparent; width: 100%; box-sizing: border-box; color: inherit; }
  input[type="text"]:focus { border-bottom: 1px solid #333; }
  body.dark-mode input[type="text"] { border-bottom: 1px solid #555; }
  body.dark-mode input[type="text"]:focus { border-bottom: 1px solid #eee; }
  .join-btn { background: none; border: none; color: inherit; font-size: 14px; cursor: pointer; padding: 0; text-decoration: underline; margin-top: 5px; text-align: left; opacity: 0.8; }
  .join-btn:hover { opacity: 1; }
  .creation-info { font-size: 12px; opacity: 0.5; }
  .err { color: #c0392b; font-size: 14px; }
  .vermenu { margin-top: 10px; font-size: 14px; }
  .vermenu summary { cursor: pointer; opacity: 0.8; }
  .vermenu a { display: block; color: inherit; text-decoration: underline; padding: 4px 0 4px 16px; font-size: 14px; }
  .history-area { min-height: 0; overflow-y: auto; }
  .history-head { display: flex; justify-content: space-between; align-items: center; }
  .history-list { display: flex; flex-direction: column; }
  .history-item { display: flex; align-items: center; gap: 10px; padding: 7px 0; border-bottom: 1px solid #eee; }
  body.dark-mode .history-item { border-bottom: 1px solid #2a2a2a; }
  .history-main { flex: 1; min-width: 0; cursor: pointer; background: none; border: none; color: inherit; text-align: left; padding: 0; }
  .history-host { font-size: 15px; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .history-url { font-size: 12px; opacity: 0.5; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .history-del { background: none; border: none; color: inherit; opacity: 0.4; cursor: pointer; padding: 2px; }
  .history-del:hover { opacity: 0.9; }
  .history-empty { font-size: 13px; opacity: 0.5; }
  .hub-footer { margin-top: auto; padding-top: 14px; border-top: 1px solid #eee; display: flex; gap: 28px; font-size: 13px; flex-wrap: wrap; }
  body.dark-mode .hub-footer { border-top: 1px solid #2a2a2a; }
  .footer-section { display: flex; flex-direction: column; gap: 5px; flex: 1; min-width: 250px; }
  .footer-text { font-size: 11px; line-height: 1.55; opacity: 0.8; }
  .footer-text a { color: inherit; }
  .footer-text ul { margin: 0; padding-left: 16px; }
  @media (prefers-color-scheme: dark) {
    body:not(.dark-mode):not(.light-mode) { background: #121212; color: #eee; }
  }
</style>
</head>
<body${darkClass}>
<div class="hub">
${body}
</div>
</body>
</html>`);
}

function sendError(res, status, message) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  sendPage(res, status, 'エラー', `<h1>エラー</h1><p class="err">${escapeHtml(message)}</p><p><a href="/">ホームへ戻る</a></p>`);
}

function describeError(err) {
  const code = err && err.code;
  if (code === 'EBLOCKED') return [403, 'このアドレスには接続できません。'];
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return [502, 'ホストが見つかりませんでした。'];
  if (code === 'ETIMEDOUT') return [504, '接続がタイムアウトしました。'];
  if (code === 'ECONNREFUSED') return [502, '接続を拒否されました。'];
  if (code === 'ETOOBIG') return [502, 'ページが大きすぎるため変換できませんでした。'];
  if (code && /CERT|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code)) return [502, 'SSL証明書の検証に失敗しました。'];
  return [502, `接続エラー (${code || (err && err.message) || 'unknown'})`];
}

// ==========================================
// アプリ本体
// ==========================================
const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) {
  const n = Number(process.env.TRUST_PROXY);
  app.set('trust proxy', Number.isNaN(n) ? process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY : n);
}

const SHIM = fs.readFileSync(path.join(__dirname, 'shim.js'));

app.get('/healthz', (req, res) => res.type('text').send('ok'));

// ---- セッション自動発行（ログインなし） ----
app.use((req, res, next) => {
  let sess = getSession(req);
  if (!sess) {
    const created = createSession();
    sess = created.sess;
    res.cookie('__psid', created.id, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      maxAge: SESSION_TTL_MS,
      path: '/',
    });
    // 端末Cookieに保存した上流Cookieを復元（サーバー再起動・セッション期限でも残る）
    try {
      const chunks = [];
      for (let i = 0; i < 4; i++) {
        const c = readCookie(req.headers.cookie, 'px-jar-' + i);
        if (!c) break;
        chunks.push(c);
      }
      if (chunks.length) {
        const json = Buffer.from(chunks.join(''), 'base64url').toString('utf8');
        sess.jar = CookieJar.deserializeSync(JSON.parse(json));
      }
    } catch { /* 壊れていたら空のjarで続行 */ }
  }
  req.sess = sess;
  // jarが変わったら端末Cookieへ保存し直す（レスポンス送信直前に差し込む）
  let lastSaved = null;
  try { lastSaved = JSON.stringify(sess.jar.serializeSync()); } catch { /* ignore */ }
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = function (...args) {
    try {
      const json = JSON.stringify(sess.jar.serializeSync());
      if (json !== lastSaved) {
        const encoded = Buffer.from(json, 'utf8').toString('base64url');
        if (encoded.length <= 3500 * 4) {
          const cookies = [];
          for (let i = 0; i * 3500 < encoded.length; i++) {
            cookies.push(
              'px-jar-' + i + '=' + encoded.slice(i * 3500, (i + 1) * 3500) +
              '; Path=/; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000) +
              '; HttpOnly; SameSite=Lax' + (req.secure ? '; Secure' : '')
            );
          }
          const existing = res.getHeader('set-cookie');
          res.setHeader('set-cookie', (existing ? [].concat(existing) : []).concat(cookies));
          lastSaved = json;
        }
      }
    } catch { /* 保存できなくても通信は続ける */ }
    return origWriteHead(...args);
  };
  next();
});

app.get('/__home', (req, res) => res.redirect('/'));

// 共有リンクのQRコード（SVG）。自ドメインのURLだけ生成する。
app.get('/__qr', async (req, res) => {
  const text = String(req.query.text || '');
  const own = (req.protocol + '://' + req.headers.host + '/');
  if (!text.startsWith(own) || text.length > 512) return sendError(res, 400, 'QRコードを作れませんでした。');
  try {
    const svg = await require('qrcode').toString(text, { type: 'svg', margin: 1, width: 180 });
    res.set({ 'content-type': 'image/svg+xml', 'cache-control': 'private, max-age=86400' }).send(svg);
  } catch {
    sendError(res, 500, 'QRコードを作れませんでした。');
  }
});

app.use('/__ytdlp', express.json({ limit: '4kb' }));
ytdlp.mount(app, sendError);

// ホーム画面（現行 / ベータ版 / 旧バージョン共通。current が今いるバージョン）
function renderHome(req, res, current) {
  const versions = [
    { label: '現行', go: '/go', top: '/' },
    { label: 'SWベータ', go: '/sw/go', top: '/sw/', note: 'Service Worker方式の実験用。HTTPS必須。' },
    ...OLD_VERSIONS.map((v) => ({ label: v.label, go: v.prefix + '/go', top: v.prefix + '/', note: v.note })),
  ];
  const cur = versions.find((v) => v.go === current.go) || versions[0];
  const vermenu = versions
    .filter((v) => v.go !== current.go)
    .map((v) => `<a href="${v.top}">${escapeHtml(v.label)}</a>`)
    .join('\n      ');
  sendPage(
    res,
    200,
    'keke pro-xyz',
    `<div class="hub-header">
  <h1>keke pro-xyz<span class="ver">${escapeHtml(VERSION)}${current.label !== '現行' ? ' ' + escapeHtml(current.label) : ''}</span></h1>
  <button type="button" class="action-btn" id="theme-btn" aria-label="ダークモード切替"><span class="material-symbols-outlined" id="theme-icon">dark_mode</span></button>
</div>
<form id="f" class="creation-area" action="${current.go}" method="GET">
  <div class="input-group">
    <label class="input-label" for="url-input">URL または検索ワード</label>
    <input type="text" id="url-input" name="url" placeholder="example.com" autofocus required>
  </div>
  <div>
    <button type="button" class="join-btn" data-go="${cur.go}">${escapeHtml(cur.label)}でアクセス</button>
  </div>
  ${req.query.e ? '<p class="err">URLを解釈できませんでした。</p>' : ''}
  ${cur.note ? `<p class="creation-info">${escapeHtml(cur.note)}</p>` : ''}
  <details class="vermenu">
    <summary>バージョン切替</summary>
      ${vermenu}
  </details>
</form>
<div class="history-area">
  <div class="history-head">
    <h2>お気に入り</h2>
  </div>
  <div class="history-list" id="fav-list"></div>
  <p class="history-empty" id="fav-empty">まだありません。このブラウザにだけ保存されます。</p>
  <form id="fav-form" class="creation-area" style="margin: 18px 0 0;">
    <div class="input-group">
      <label class="input-label" for="fav-name">名前（省略可）</label>
      <input type="text" id="fav-name" placeholder="YouTube">
    </div>
    <div class="input-group">
      <label class="input-label" for="fav-url">URL</label>
      <input type="text" id="fav-url" placeholder="youtube.com">
    </div>
    <div>
      <button type="submit" class="join-btn">お気に入りに追加</button>
    </div>
  </form>
</div>
<div class="hub-footer">
  <div class="footer-section">
    <div class="footer-text">
      <a href="/tools">ツール</a>　<a href="https://github.com/keke-1026/proxy">GitHub</a>　<a href="https://github.com/keke-1026">作者（keke）</a>　&copy; 2026 keke
    </div>
  </div>
</div>
<div class="build-line" style="margin-top:10px;font-size:11px;color:#999;">${BUILD}</div>
<script src="/__home.js"></script>`,
    req
  );
}

app.get('/tools', (req, res) => {
  sendPage(res, 200, 'ツール - keke pro-xyz', `<div class="hub-header">
  <h1>ツール</h1>
  <button type="button" class="action-btn" id="theme-btn" aria-label="ダークモード切替"><span class="material-symbols-outlined" id="theme-icon">dark_mode</span></button>
</div>
<div class="history-area">
  <div class="history-head">
    <h2>ツール</h2>
  </div>
  <form id="ytdlp-form" class="creation-area" style="margin: 0;">
    <div class="input-group">
      <label class="input-label" for="ytdlp-url">yt-dlp URL</label>
      <input type="text" id="ytdlp-url" placeholder="https://www.youtube.com/watch?v=...">
    </div>
    <div>
      <button type="submit" class="join-btn">最高画質でダウンロード</button>
      <button type="button" class="join-btn" id="ytdlp-info-btn">情報を取得</button>
    </div>
  </form>
  <div id="ytdlp-result" style="margin-top:14px;font-size:14px;"></div>
</div>
<div class="hub-footer">
  <div class="footer-section">
    <div class="footer-text"><a href="/">ホームへ戻る</a></div>
  </div>
</div>
<div class="build-line" style="margin-top:10px;font-size:11px;color:#999;">${BUILD}</div>
<script src="/__home.js"></script>`, req);
});

app.get('/', (req, res) => renderHome(req, res, { label: '現行', go: '/go' }));
app.get('/sw/', (req, res) => renderHome(req, res, { label: 'SWベータ', go: '/sw/go' }));
for (const v of OLD_VERSIONS) {
  app.get(v.prefix + '/', (req, res) => renderHome(req, res, { label: v.label, go: v.prefix + '/go' }));
}

const HOME_JS = String.raw`(function () {
  // ダークモード（localStorageに保存、初期値は端末設定）
  function applyTheme(dark) {
    document.body.classList.toggle('dark-mode', dark);
    var icon = document.getElementById('theme-icon');
    if (icon) icon.textContent = dark ? 'light_mode' : 'dark_mode';
  }
  var savedTheme = null;
  try { savedTheme = localStorage.getItem('px-theme'); } catch (e) {}
  var initialDark = savedTheme ? savedTheme === 'dark'
    : !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  applyTheme(initialDark);
  try { document.cookie = 'px-theme=' + (initialDark ? 'dark' : 'light') + '; path=/; max-age=31536000; SameSite=Lax'; } catch (e) {}
  var themeBtn = document.getElementById('theme-btn');
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var dark = !document.body.classList.contains('dark-mode');
      applyTheme(dark);
      try { localStorage.setItem('px-theme', dark ? 'dark' : 'light'); } catch (e) {}
      try { document.cookie = 'px-theme=' + (dark ? 'dark' : 'light') + '; path=/; max-age=31536000; SameSite=Lax'; } catch (e) {}
    });
  }

  try { localStorage.removeItem('px-history'); } catch (e) {}

  // SWベータのトップではService Workerを登録しておく
  if (location.pathname.indexOf('/sw/') === 0 && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw/sw.js', { scope: '/sw/' }).catch(function () {});
  }

  function normalize(v) {
    v = v.trim();
    if (!v) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
      if (/\s/.test(v) || !/[.:]/.test(v)) v = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(v);
      else v = 'https://' + v;
    }
    return v;
  }

  // お気に入り（localStorage）
  function loadFavs() {
    try {
      var list = JSON.parse(localStorage.getItem('px-favorites') || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }
  function saveFavs(list) {
    try { localStorage.setItem('px-favorites', JSON.stringify(list)); } catch (e) {}
  }
  function renderFavs() {
    var box = document.getElementById('fav-list');
    var empty = document.getElementById('fav-empty');
    if (!box) return;
    box.textContent = '';
    var list = loadFavs();
    if (empty) empty.style.display = list.length ? 'none' : '';
    list.forEach(function (fav, i) {
      var item = document.createElement('div');
      item.className = 'history-item';
      var main = document.createElement('button');
      main.type = 'button';
      main.className = 'history-main';
      var name = document.createElement('span');
      name.className = 'history-host';
      name.textContent = fav.name || fav.url;
      var url = document.createElement('span');
      url.className = 'history-url';
      url.textContent = fav.url;
      main.appendChild(name);
      main.appendChild(url);
      main.addEventListener('click', function () { goTo(fav.go || '/go', fav.url); });
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'history-del';
      del.setAttribute('aria-label', 'お気に入りから消す');
      var icon = document.createElement('span');
      icon.className = 'material-symbols-outlined';
      icon.textContent = 'close';
      del.appendChild(icon);
      del.addEventListener('click', function () {
        var next = loadFavs();
        next.splice(i, 1);
        saveFavs(next);
        renderFavs();
      });
      item.appendChild(main);
      item.appendChild(del);
      box.appendChild(item);
    });
  }
  var favForm = document.getElementById('fav-form');
  if (favForm) {
    favForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var nameInput = document.getElementById('fav-name');
      var urlInput = document.getElementById('fav-url');
      var v = normalize(urlInput.value);
      if (!v) { urlInput.focus(); return; }
      var u;
      try { u = new URL(v); } catch (err) { urlInput.focus(); return; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      var f = document.getElementById('f');
      var list = loadFavs().filter(function (fav) { return fav.url !== u.href; });
      list.push({ name: nameInput.value.trim() || u.host, url: u.href, go: f ? (f.getAttribute('action') || '/go') : '/go' });
      saveFavs(list);
      nameInput.value = '';
      urlInput.value = '';
      renderFavs();
    });
  }
  renderFavs();

  function goTo(path, url) {
    location.href = path + '?u=' + btoa(url).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function go(path) {
    var f = document.getElementById('f');
    if (!f) return false;
    try {
      var v = normalize(f.elements.url.value);
      if (!v) { f.elements.url.focus(); return false; }
      var u = new URL(v);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      goTo(path, u.href);
      return true;
    } catch (err) { return false; }
  }
  var f = document.getElementById('f');
  if (f) {
    f.addEventListener('submit', function (e) {
      if (go(f.getAttribute('action') || '/go')) e.preventDefault();
    });
  }
  document.querySelectorAll('button[data-go]').forEach(function (b) {
    b.addEventListener('click', function () { go(b.getAttribute('data-go')); });
  });

  // yt-dlp ツール
  var ytForm = document.getElementById('ytdlp-form');
  if (ytForm) {
    ytForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var url = document.getElementById('ytdlp-url').value.trim();
      if (!url) return;
      location.href = '/__ytdlp/dl?url=' + encodeURIComponent(url);
    });
    document.getElementById('ytdlp-info-btn').addEventListener('click', function () {
      var url = document.getElementById('ytdlp-url').value.trim();
      var box = document.getElementById('ytdlp-result');
      if (!url) return;
      box.textContent = '取得中...';
      fetch('/__ytdlp/info', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: url }),
      }).then(function (r) {
        return r.text().then(function (t) {
          var j = null;
          try { j = JSON.parse(t); } catch (e) {}
          return { ok: r.ok, j: j, status: r.status };
        });
      }).then(function (r) {
        box.textContent = '';
        if (!r.ok || !r.j) { box.textContent = '取得できませんでした（' + r.status + '）。URLを確認してね。'; return; }
        var title = document.createElement('div');
        title.textContent = r.j.title + (r.j.uploader ? ' / ' + r.j.uploader : '');
        box.appendChild(title);
        (r.j.formats || []).forEach(function (f) {
          var row = document.createElement('div');
          row.style.marginTop = '6px';
          var a = document.createElement('a');
          var name = (r.j.title || 'download').replace(/[^\w.-]+/g, '_').slice(0, 60) + '.' + (f.ext || 'bin');
          a.href = '/__ytdlp/dl?url=' + encodeURIComponent(url) + '&format=' + encodeURIComponent(f.id) +
            '&name=' + encodeURIComponent(name);
          a.textContent = 'DL ' + f.id + ' ' + (f.resolution || '') + ' ' + (f.ext || '') + ' ' + (f.note || '');
          row.appendChild(a);
          if (f.filesize) {
            var size = document.createElement('span');
            size.textContent = ' (' + Math.round(f.filesize / 1048576) + ' MB)';
            row.appendChild(size);
          }
          box.appendChild(row);
        });
      }).catch(function () { box.textContent = '取得できませんでした。'; });
    });
  }
})();
`;

app.get('/__home.js', (req, res) => {
  res.set({ 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'private, no-cache' }).send(HOME_JS);
});

// URL入力 → /p/<base64(オリジン)>/... へ。
//   /go?u=<URLをbase64(またはbase64url)にしたもの>   例: /go?u=aHR0cHM6Ly9leGFtcGxlLmNvbS9hP3g9MQ
//   /go?url=<平文のURL・ドメイン・検索ワード>
// スキームなしなら https:// を補い、URLらしくなければ検索する
app.get('/go', (req, res) => {
  let u;
  if (req.query.u) {
    u = decodeBase64Text(req.query.u);
    if (!u) return res.redirect('/?e=1');
  } else {
    u = String(req.query.url || '');
  }
  u = u.trim();
  if (!u) return res.redirect('/');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    if (/\s/.test(u) || !/[.:]/.test(u)) {
      u = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(u);
    } else {
      u = 'https://' + u;
    }
  }
  try {
    const t = new URL(u);
    if (t.protocol !== 'http:' && t.protocol !== 'https:') throw new Error('scheme');
    res.redirect(toProxyPath(t));
  } catch {
    res.redirect('/?e=1');
  }
});

// ページ内のJSエラーを受け取ってログに出す（DEBUG_LOG=1 のときだけ。shim.js が送る）
app.post('/__log', express.json({ limit: '4kb' }), (req, res) => {
  if (DEBUG) console.log('[client]', JSON.stringify(req.body || {}).slice(0, 700));
  res.sendStatus(204);
});

app.get('/__shim.js', (req, res) => {
  res.set({ 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'private, no-cache' }).send(SHIM);
});

// ページ内JSが document.cookie に書いた内容を、サーバー側のCookieジャーへ同期
app.post('/__cookie', express.json({ limit: '8kb' }), (req, res) => {
  try {
    const { url, cookie } = req.body || {};
    const u = new URL(url);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || typeof cookie !== 'string' || cookie.length > 4096) {
      return res.sendStatus(400);
    }
    if (!/;\s*httponly/i.test(cookie)) req.sess.jar.setCookieSync(cookie, u.href, { ignoreError: true });
    res.sendStatus(204);
  } catch {
    res.sendStatus(400);
  }
});

// ==========================================
// プロキシ本体:  /p/<base64url(オリジン)>/<path>?<query>   (旧形式 /p/<scheme>/<host>/<path> も受け付ける)
// ==========================================
const HOP = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
];
const DROP_REQ = new Set([
  ...HOP, 'host', 'cookie', 'origin', 'referer', 'accept-encoding', 'expect',
  'forwarded', 'via', 'x-real-ip', 'x-keke-hop',
]);
const DROP_RES = new Set([
  ...HOP, 'set-cookie', 'content-security-policy', 'content-security-policy-report-only',
  'x-frame-options', 'strict-transport-security', 'public-key-pins', 'public-key-pins-report-only',
  'report-to', 'nel', 'cross-origin-opener-policy', 'cross-origin-embedder-policy',
  'cross-origin-resource-policy', 'link', 'alt-svc', 'clear-site-data',
]);

const LEGACY_PATH = /^\/p\/(https?)\/([^/?#]+)([^?#]*)(\?[^#]*)?/; // 旧形式 /p/<scheme>/<host>/<path>
const ENCODED_PATH = /^\/p\/([A-Za-z0-9_-]+)([^?#]*)(\?[^#]*)?/;    // /p/<base64url(オリジン)>/<path>
const HOST_OK = /^(?:[a-z0-9_.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

// 戻り値: { target: URL(上流の完全なURL), needsSlash: パスが無いか, prefix: /p/... のオリジン部分 }
function parseProxyUrl(url) {
  let originUrl;
  let prefix;
  let p;
  let q;

  const lm = LEGACY_PATH.exec(url);
  if (lm) {
    const [, scheme, hostSeg] = lm;
    if (!HOST_OK.test(hostSeg)) return null;
    try {
      originUrl = new URL(`${scheme.toLowerCase()}://${hostSeg}`);
    } catch {
      return null;
    }
    prefix = `/p/${scheme}/${hostSeg}`;
    p = lm[3];
    q = lm[4];
  } else {
    const em = ENCODED_PATH.exec(url);
    if (!em) return null;
    originUrl = decodeOrigin(em[1]);
    if (!originUrl || !HOST_OK.test(originUrl.host)) return null;
    prefix = `/p/${em[1]}`;
    p = em[2];
    q = em[3];
  }

  let target;
  try {
    target = new URL(`${originUrl.origin}${p || '/'}${q || ''}`);
  } catch {
    return null;
  }
  if (target.username || target.password) return null;
  return { target, needsSlash: !p, prefix, query: q || '' };
}

// Referer が「プロキシ内のページ」なら、そのページの上流URLを返す
function upstreamFromReferer(req) {
  const ref = req.headers.referer;
  if (!ref) return null;
  let r;
  try {
    r = new URL(ref);
  } catch {
    return null;
  }
  if (r.host !== req.headers.host) return null;
  const p = parseProxyUrl(r.pathname + r.search);
  return p ? p.target : null;
}

function buildRequestHeaders(req, target, sess) {
  const h = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (DROP_REQ.has(k) || k.startsWith('x-forwarded-') || k.startsWith('cf-')) continue;
    if (uaFor(req) && k.startsWith('sec-ch-ua')) continue;
    h[k] = v;
  }
  h.host = target.host;
  h['accept-encoding'] = 'gzip, deflate, br';
  h['x-keke-hop'] = '1';
  if (uaFor(req)) h['user-agent'] = uaFor(req);
  const cookie = sess.jar.getCookieStringSync(target.href);
  if (cookie) h.cookie = cookie;
  const page = upstreamFromReferer(req);
  h.referer = page ? page.href : target.origin + '/';
  if (req.headers.origin) h.origin = page ? page.origin : target.origin;
  return fixBrowserHeaders(h, req, target, page, uaFor(req));
}

function decodeText(buf, contentType, kind) {
  let label = (/charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType || '') || [])[1];
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) label = 'utf-8';
  if (!label && kind === 'html') {
    const head = buf.subarray(0, 2048).toString('latin1');
    const m = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head);
    if (m) label = m[1];
  }
  if (!label && kind === 'css') {
    const m = /^@charset\s+"([^"]+)"/.exec(buf.subarray(0, 100).toString('latin1'));
    if (m) label = m[1];
  }
  try {
    return new TextDecoder(label || 'utf-8').decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

async function readAll(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) {
      stream.destroy();
      const e = new Error('too large');
      e.code = 'ETOOBIG';
      throw e;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function cookieSnapshot(sess, url) {
  return sess.jar
    .getCookiesSync(url.href)
    .filter((c) => !c.httpOnly)
    .map((c) => `${c.key}=${c.value}`)
    .join('; ');
}

async function sendRewritten({ req, res, upRes, out, kind, target, sess }) {
  const enc = String(upRes.headers['content-encoding'] || '').toLowerCase().trim();
  let stream = upRes;
  if (enc && enc !== 'identity') {
    const dec =
      enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip()
      : enc === 'deflate' ? zlib.createInflate()
      : enc === 'br' ? zlib.createBrotliDecompress()
      : null;
    if (!dec) {
      // 未知のエンコーディングは変換せずそのまま流す
      res.writeHead(upRes.statusCode, out);
      upRes.pipe(res);
      return;
    }
    stream = pipeline(upRes, dec, () => {});
  }

  const buf = await readAll(stream, MAX_REWRITE_BYTES);
  const text = decodeText(buf, upRes.headers['content-type'], kind);
  const body = kind === 'html'
    ? rewriteHtml(text, target.href, { cookieString: cookieSnapshot(sess, target), assets: ASSETS, debug: DEBUG })
    : rewriteCss(text, target.href, { direct: isDirect(ASSETS), baseHost: target.host });
  let bodyBuf = Buffer.from(body, 'utf8');

  out['content-type'] = (kind === 'html' ? 'text/html' : 'text/css') + '; charset=utf-8';
  delete out['content-encoding'];
  delete out['content-length'];
  delete out['accept-ranges'];
  if (kind === 'html') {
    // Cookie 状態を埋め込んでいるのでキャッシュさせない
    delete out.etag;
    delete out['last-modified'];
    delete out.expires;
    out['cache-control'] = 'private, no-cache';
  }
  if (bodyBuf.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    bodyBuf = await gzip(bodyBuf);
    out['content-encoding'] = 'gzip';
    out.vary = out.vary ? out.vary + ', accept-encoding' : 'accept-encoding';
  }
  out['content-length'] = bodyBuf.length;
  res.writeHead(upRes.statusCode, out);
  res.end(bodyBuf);
}

function onUpstreamResponse(req, res, upRes, target, sess) {
  const status = upRes.statusCode;
  if (DEBUG && status >= 400) console.log('[up]', status, req.method, target.href);

  const setCookies = upRes.headers['set-cookie'];
  if (setCookies) {
    for (const c of setCookies) {
      try {
        sess.jar.setCookieSync(c, target.href, { ignoreError: true });
      } catch { /* ignore */ }
    }
  }

  const out = {};
  for (const [k, v] of Object.entries(upRes.headers)) {
    if (!DROP_RES.has(k)) out[k] = v;
  }
  if (out.location) out.location = proxify(out.location, target.href);
  if (out.refresh) {
    out.refresh = String(out.refresh).replace(/(url\s*=\s*)(['"]?)([^'"]+)\2/i, (m, a, q, u) => `${a}${q}${proxify(u, target.href)}${q}`);
  }
  out['referrer-policy'] = 'same-origin';

  const ct = String(upRes.headers['content-type'] || '').toLowerCase();
  const kind = /^(text\/html|application\/xhtml\+xml)/.test(ct) ? 'html' : /^text\/css/.test(ct) ? 'css' : null;
  const rewritable = kind && req.method !== 'HEAD' && status !== 204 && status !== 304 && status !== 206;

  if (rewritable) {
    // 最後に開いたページの上流サイトを覚える。JS が作ったルート直下のURL(/api/x や /favicon.ico)で
    // Referer が付かなかったときの振り分け先に使う。
    const dest = req.headers['sec-fetch-dest'];
    if (kind === 'html' && (!dest || dest === 'document')) {
      sess.lastUpstream = { origin: target.origin };
      sess.lastVersion = '';
    }
    sendRewritten({ req, res, upRes, out, kind, target, sess }).catch((err) => {
      const [code, msg] = describeError(err);
      sendError(res, code, msg);
    });
    return;
  }

  // 画像・動画・JS・ダウンロードなどは変換せずストリームのまま中継（Range も素通し）
  res.writeHead(status, out);
  upRes.pipe(res);
}

// proxyUrl は /p/<scheme>/<host>/<path>?<query> 形式の文字列
function proxyRequest(req, res, proxyUrl) {
  if (req.headers['x-keke-hop']) return sendError(res, 508, 'プロキシのループを検出しました。');

  const parsed = parseProxyUrl(proxyUrl);
  if (!parsed) return sendError(res, 400, 'URLが不正です。');
  const { target, needsSlash, prefix, query } = parsed;

  if (needsSlash) {
    return res.redirect(req.method === 'GET' ? 302 : 307, `${prefix}/${query}`);
  }
  if (target.host.toLowerCase() === String(req.headers.host || '').toLowerCase()) {
    return sendError(res, 403, 'このプロキシ自身には接続できません。');
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname) && isBlockedIp(hostname)) {
    return sendError(res, 403, 'このアドレスには接続できません。');
  }

  const isHttps = target.protocol === 'https:';
  const upAgent = upstream.agentFor('stable', target.protocol);
  if (upAgent && upstream.isLocalHostname(hostname)) {
    return sendError(res, 403, 'このアドレスには接続できません。');
  }
  const upReq = (isHttps ? https : http).request({
    protocol: target.protocol,
    hostname,
    port: target.port || (isHttps ? 443 : 80),
    method: req.method,
    path: target.pathname + target.search,
    headers: buildRequestHeaders(req, target, req.sess),
    agent: upAgent || agents[target.protocol],
    lookup: upAgent ? undefined : safeLookup,
  });

  upReq.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
    upReq.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
  });
  upReq.on('error', (err) => {
    if (DEBUG) console.log('[up] error', (err && (err.code || err.message)) || 'unknown', req.method, target.href);
    const [code, msg] = describeError(err);
    sendError(res, code, msg);
  });
  upReq.on('response', (upRes) => {
    upReq.setTimeout(0); // ヘッダ受信後は長時間のストリーミングを許可
    onUpstreamResponse(req, res, upRes, target, req.sess);
  });
  res.on('close', () => {
    if (!res.writableFinished) upReq.destroy();
  });

  req.pipe(upReq);
}

// SWベータと旧バージョン (/sw, /v3.1 などの配下。安定版とは分離)
const versionDeps = {
  getSession, createSession, createShare, getShare, createReport,
  sendError, describeError, agents, upstreamAgent: upstream.agentFor, ASSETS, DEBUG, uaFor, MAX_REWRITE_BYTES, UPSTREAM_TIMEOUT_MS,
};
const swBeta = createProxyVersion(versionDeps, {
  prefix: '/sw',
  versionName: 'sw',
  shimFile: 'sw-shim.js',
  swFile: 'sw.js',
  features: { websocket: true, srcdoc: true, jsRewrite: true, cors: true },
});
app.use('/sw', swBeta.router);
// 削除した v3.1 のURLは現行版へ寄せる（共有リンクを生かすため）
app.use('/v3.1', (req, res) => {
  res.redirect(307, req.originalUrl.slice('/v3.1'.length) || '/');
});
for (const v of OLD_VERSIONS) {
  const inst = createProxyVersion(versionDeps, { prefix: v.prefix, versionName: v.label, shimFile: v.shimFile, features: v.features });
  app.use(v.prefix, inst.router);
}

// 共有リンク発行（現行）: POST /__share { url } -> { path: '/p/<nanoid>' }
app.post('/__share', express.json({ limit: '4kb' }), async (req, res) => {
  try {
    const u = new URL((req.body || {}).url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
    const id = await createShare(u.href, '');
    res.json({ path: '/p/' + id });
  } catch {
    sendError(res, 502, '共有リンクを作れませんでした。');
  }
});

// 報告の閲覧ページ（鍵付き）。REPORT_KEY 環境変数が未設定なら無効。
app.get('/__reports', async (req, res) => {
  const key = process.env.REPORT_KEY;
  if (!key) return sendError(res, 404, '見つかりません。');
  const cookieKey = /(?:^|;\s*)px-report-key=([^;]*)/.exec(req.headers.cookie || '');
  const given = req.query.key || (cookieKey && decodeURIComponent(cookieKey[1])) || '';
  const ok =
    given.length === key.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
  if (!ok) {
    return sendPage(res, 401, '報告', `
      <div class="hub">
        <div class="hub-header"><h1>報告</h1></div>
        <form method="get" action="/__reports">
          <input type="password" name="key" placeholder="鍵" autocomplete="current-password">
          <button type="submit">開く</button>
        </form>
      </div>`);
  }
  res.set('set-cookie', `px-report-key=${encodeURIComponent(key)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
  try {
    const reports = await listReports(100);
    const items = reports
      .map((r) => {
        const when = r.createdAt
          ? new Date(r.createdAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })
          : '';
        const ver = r.version === '/sw' ? 'SWベータ' : '現行';
        const errs = r.errors.length
          ? `<details><summary>エラー ${r.errors.length}件</summary><pre>${escapeHtml(r.errors.join('\n'))}</pre></details>`
          : '';
        return `<div class="report">
          <div class="report-meta">${escapeHtml(when)} / ${ver}</div>
          <a href="${escapeHtml(r.url)}" rel="noopener noreferrer">${escapeHtml(r.url)}</a>
          ${errs}
        </div>`;
      })
      .join('');
    return sendPage(res, 200, '報告', `
      <div class="hub">
        <div class="hub-header"><h1>報告</h1></div>
        <style>
          .report { border-bottom: 1px solid #eee; padding: 14px 0; word-break: break-all; }
          .report-meta { font-size: 12px; color: #888; margin-bottom: 4px; }
          .report a { color: inherit; }
          .report pre { white-space: pre-wrap; font-size: 12px; background: rgba(128,128,128,.08); padding: 10px; }
        </style>
        ${items || '<p>報告はまだない。</p>'}
      </div>`);
  } catch {
    return sendError(res, 502, '報告を読めませんでした。');
  }
});

// 非対応サイトの報告: POST /__report { url }
app.post('/__report', express.json({ limit: '4kb' }), async (req, res) => {
  try {
    const u = new URL((req.body || {}).url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
    const errors = Array.isArray((req.body || {}).errors)
      ? req.body.errors.slice(0, 20).map((e) => String(e).slice(0, 500))
      : [];
    await createReport(u.href, '', errors);
    res.json({ ok: true });
  } catch {
    sendError(res, 502, '報告を送れませんでした。');
  }
});

app.use('/p', async (req, res) => {
  const m = /^\/p\/([A-Za-z0-9_-]{10,21})\/?$/.exec(req.originalUrl.split('?')[0]);
  if (m && !decodeOrigin(m[1])) {
    try {
      const url = await getShare(m[1]);
      if (url) return res.redirect(toProxyPath(new URL(url)));
    } catch { /* 下の通常処理でエラーにする */ }
    return sendError(res, 404, '共有リンクが見つかりません。');
  }
  proxyRequest(req, res, req.originalUrl);
});

// ==========================================
// フォールバック
// ==========================================
// JS などが組み立てた「/api/xxx」のようなルート直下のURLを、元サイトのURLとして扱う。
// 元サイトは Referer から、無ければ「最後に開いたページ」から推定する。
const isNavigation = (req) => {
  const dest = req.headers['sec-fetch-dest'];
  return req.headers['sec-fetch-mode'] === 'navigate' || dest === 'document' || dest === 'iframe' || dest === 'frame';
};

app.use((req, res) => {
  const page = upstreamFromReferer(req);
  const up = page ? { origin: page.origin } : req.sess && req.sess.lastUpstream;
  if (!up) return sendError(res, 404, 'ページが見つかりません。');

  const proxyUrl = `${(req.sess && req.sess.lastVersion) || ''}/p/${encodeOrigin(up.origin)}${req.originalUrl}`;
  // ページ遷移はアドレスバーと相対URLの基準を正しくするためリダイレクト。
  // 画像やAPIなどの部品は、往復を増やさないようその場で中継する。
  if (isNavigation(req)) return res.redirect(307, proxyUrl);
  proxyRequest(req, res, proxyUrl);
});

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error(err);
  sendError(res, 500, 'サーバー内部エラーが発生しました。');
});

const server = app.listen(PORT, () => {
  console.log(`keke pro-xyz ${VERSION} => http://localhost:${PORT}`);
  if (upstream.enabled) {
    console.log(`上流プロキシ: ${upstream.label} (対象バージョン: ${upstream.versions.join(', ')})`);
  }
  console.log(`外部ドメインの部品(画像/JS/CSS): ${ASSETS}`);
  if (ALLOW_PRIVATE) console.log('[!] ALLOW_PRIVATE=1: プライベートIPへの接続が許可されています。公開環境では無効にしてください。');
});

// WebSocket はSWベータだけ中継する（旧ベータURLはSWへ寄せる）
server.on('upgrade', (req, socket, head) => {
  if (req.url && req.url.startsWith('/beta/')) req.url = '/sw' + req.url.slice(5);
  if (req.url && req.url.startsWith('/sw/')) return swBeta.handleUpgrade(req, socket, head);
  socket.destroy();
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
