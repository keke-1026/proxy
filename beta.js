// build 20261215-1
'use strict';
// バージョン付きプロキシの工場: createProxyVersion(deps, { prefix, shimFile, features })
//
//   prefix   : '/beta' や '/v3.1' など。この配下に /p/<base64url(オリジン)>/<パス> がぶら下がる
//   shimFile : そのバージョンのクライアント側スクリプト（凍結したバージョンは専用ファイルを持つ）
//   features : websocket / srcdoc / jsRewrite / legacyPath の有効・無効
//
// 安定版(/p/...)は server.js + rewrite.js + shim.js のまま触らない。
// ベータ版と旧バージョンはここから作る。旧バージョンは features を当時のままにして凍結する。

const express = require('express');
const cheerio = require('cheerio');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { pipeline } = require('stream');
const { encodeOrigin, decodeOrigin, decodeBase64Text } = require('./urlcodec');
const { isBlockedIp, safeLookup } = require('./ssrf');
const { isLocalHostname } = require('./upstream');
const { fixBrowserHeaders } = require('./headers');

const gzip = promisify(zlib.gzip);

const SKIP = /^(#|data:|blob:|javascript:|mailto:|tel:|sms:|about:)/i;
const FONT_EXT = /\.(?:woff2?|ttf|otf|eot)$/i;
const ASSET_ATTRS = ['src', 'poster', 'background', 'data-src', 'data-original', 'data-lazy-src'];
const NAV_ATTRS = ['action', 'formaction', 'data-href'];
const SRCSET_ATTRS = ['srcset', 'data-srcset'];
const HREF_ASSET_TAGS = new Set(['link', 'image', 'use', 'script', 'feimage']);
const CROSSORIGIN_TAGS = new Set(['img', 'script', 'link', 'video', 'audio', 'source', 'input']);
const isDirect = (mode) => mode === 'auto' || mode === 'direct';
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function createProxyVersion(deps, opts) {
  const { getSession, createSession, createShare, getShare, createReport, sendError, describeError, agents, upstreamAgent, ASSETS, DEBUG, uaFor, MAX_REWRITE_BYTES, UPSTREAM_TIMEOUT_MS } = deps;
  const prefix = opts.prefix;
  const features = Object.assign(
    { websocket: false, srcdoc: false, jsRewrite: false, legacyPath: false, cors: false },
    opts.features
  );
  const shimContent = fs.readFileSync(path.join(__dirname, opts.shimFile));
  const stateKey = 'lastUpstream:' + prefix;
  const logTag = '[' + prefix.slice(1) + '-up]';

  const toVersionPath = (u) => `${prefix}/p/${encodeOrigin(u.origin)}${u.pathname}${u.search}${u.hash}`;

  function proxify(raw, base, ctx, asset) {
    if (raw === undefined || raw === null) return raw;
    const s = String(raw).trim();
    if (!s || SKIP.test(s)) return raw;
    let u;
    try {
      u = new URL(s, base);
    } catch {
      return raw;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
    if (asset && ctx && ctx.direct && u.host !== ctx.baseHost && !FONT_EXT.test(u.pathname)) return u.href;
    return toVersionPath(u);
  }

  function rewriteCss(css, base, ctx) {
    return css
      .replace(/@charset\s+["'][^"']*["']\s*;?/gi, '')
      .replace(/@import\s+(["'])(.+?)\1/gi, (m, q, u) => `@import ${q}${proxify(u, base, ctx, true)}${q}`)
      .replace(/url\(\s*(["']?)(.*?)\1\s*\)/gi, (m, q, u) => `url(${q}${proxify(u, base, ctx, true)}${q})`);
  }

  // JS コード内の「URLそのもの」の文字列リテラルだけを書き換える（部分文字列やテンプレート展開は触らない）
  function rewriteJs(code, base) {
    // 文字列全体が絶対URLのものと、dynamic import() の相対・絶対指定子をプロキシURLに直す
    let out = code.replace(/(['"`])(https?:\/\/[^'"`\s\\${}]+)\1/g, (m, q, u) => {
      const p = proxify(u, base);
      return p === u ? m : q + p + q;
    });
    out = out.replace(/\bimport\s*\(\s*(['"`])((?:https?:\/\/|\/|\.\.?\/)[^'"`\s\\${}]+)\1\s*\)/g, (m, q, u) => {
      if (u.startsWith(prefix + '/p/')) return m;
      const p = proxify(u, base);
      return p === u ? m : `import(${q}${p}${q})`;
    });
    // 静的 import ... from '...' / export ... from '...' の相対・絶対指定子
    out = out.replace(/\b(from\s*)(['"`])((?:https?:\/\/|\/|\.\.?\/)[^'"`\s\\${}]+)\2/g, (m, pre, q, u) => {
      if (u.startsWith(prefix + '/p/')) return m;
      const p = proxify(u, base);
      return p === u ? m : `${pre}${q}${p}${q}`;
    });
    return out;
  }

  function rewriteSrcset(value, base, ctx) {
    const out = [];
    const n = value.length;
    let i = 0;
    while (i < n) {
      while (i < n && /[\s,]/.test(value[i])) i++;
      if (i >= n) break;
      let start = i;
      while (i < n && !/\s/.test(value[i])) i++;
      let url = value.slice(start, i);
      let desc = '';
      if (url.endsWith(',')) {
        url = url.replace(/,+$/, '');
      } else {
        start = i;
        while (i < n && value[i] !== ',') i++;
        desc = value.slice(start, i).trim();
      }
      const p = proxify(url, base, ctx, true);
      out.push(desc ? `${p} ${desc}` : p);
    }
    return out.join(', ');
  }

  function jsonForScript(s) {
    return JSON.stringify(s)
      .replace(/</g, '\\u003c')
      .replace(/[\u2028]/g, '\\u2028')
      .replace(/[\u2029]/g, '\\u2029');
  }

  function rewriteHtml(html, docUrl, rwOpts = {}, depth = 0) {
    const mode = rwOpts.assets || 'proxy';
    const $ = cheerio.load(html);

    let base = docUrl;
    const baseEl = $('base[href]').first();
    if (baseEl.length) {
      try {
        base = new URL(baseEl.attr('href'), docUrl).href;
      } catch { /* ignore */ }
    }
    $('base').remove();

    const ctx = { direct: isDirect(mode), baseHost: new URL(base).host };

    $('meta').each((_, el) => {
      const name = ($(el).attr('name') || '').toLowerCase();
      if (name === 'referrer') {
        $(el).remove();
        return;
      }
      const he = ($(el).attr('http-equiv') || '').toLowerCase();
      if (he === 'content-security-policy' || he === 'content-security-policy-report-only' || he === 'content-type') {
        $(el).remove();
      } else if (he === 'refresh') {
        const c = $(el).attr('content') || '';
        $(el).attr(
          'content',
          c.replace(/^(\s*[\d.]+\s*[;,]\s*(?:url\s*=\s*)?)(['"]?)(.*?)\2\s*$/i, (m, pre, q, u) => `${pre}${q}${proxify(u, base)}${q}`)
        );
      }
    });
    $('meta[charset]').remove();

    $('*').each((_, el) => {
      const a = el.attribs;
      if (!a) return;

      if (a.href !== undefined) a.href = proxify(a.href, base, ctx, HREF_ASSET_TAGS.has(el.name));
      for (const name of ASSET_ATTRS) {
        if (a[name] !== undefined) a[name] = proxify(a[name], base, ctx, true);
      }
      for (const name of NAV_ATTRS) {
        if (a[name] !== undefined) a[name] = proxify(a[name], base);
      }
      if (el.name === 'object' && a.data !== undefined) a.data = proxify(a.data, base, ctx, true);
      for (const name of SRCSET_ATTRS) {
        if (a[name] !== undefined) a[name] = rewriteSrcset(a[name], base, ctx);
      }
      if (a.style !== undefined) a.style = rewriteCss(a.style, base, ctx);
      if (features.srcdoc && el.name === 'iframe' && a.srcdoc !== undefined && depth < 2) {
        a.srcdoc = rewriteHtml(a.srcdoc, base, rwOpts, depth + 1);
      }

      if (a.integrity !== undefined) delete a.integrity;
      if (a.crossorigin !== undefined && ctx.direct && CROSSORIGIN_TAGS.has(el.name)) {
        const v = el.name === 'link' ? a.href : a.src;
        if (v && /^https?:\/\//i.test(v)) delete a.crossorigin;
      }
      if (a.referrerpolicy !== undefined) delete a.referrerpolicy;
      if (a.rel !== undefined && /\bnoreferrer\b/i.test(a.rel)) {
        const rel = a.rel.replace(/\bnoreferrer\b/gi, '').replace(/\s+/g, ' ').trim();
        if (rel) a.rel = rel;
        else delete a.rel;
      }
    });

    $('style').each((_, el) => {
      for (const c of el.children || []) {
        if (c.type === 'text' && typeof c.data === 'string') c.data = rewriteCss(c.data, base, ctx);
      }
    });

    if (features.jsRewrite && !(rwOpts.pxOff && rwOpts.pxOff.has('jsrewrite'))) {
      $('script:not([src])').each((_, el) => {
        const type = (el.attribs && el.attribs.type || '').toLowerCase();
        if (type && !/(?:java|ecma)script|module/.test(type)) return;
        for (const c of el.children || []) {
          if (c.type === 'text' && typeof c.data === 'string') c.data = rewriteJs(c.data, base);
        }
      });
    }

    const inject =
      '<meta charset="utf-8">' +
      '<meta name="referrer" content="same-origin">' +
      `<script>window.__PX_COOKIES=${jsonForScript(rwOpts.cookieString || '')};window.__PX_ASSETS=${jsonForScript(mode)};${rwOpts.debug ? 'window.__PX_DEBUG=true;' : ''}</script>` +
      `<script src="${prefix}/__shim.js"></script>`;
    $('head').prepend(inject);

    return $.html();
  }

  // ==========================================
  // プロキシ本体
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

  const ENCODED_PATH = new RegExp('^' + escapeRegExp(prefix) + '/p/([A-Za-z0-9_-]+)([^?#]*)(\\?[^#]*)?');
  const LEGACY_PATH = new RegExp('^' + escapeRegExp(prefix) + '/p/(https?)/([^/?#]+)([^?#]*)(\\?[^#]*)?');
  const HOST_OK = /^(?:[a-z0-9_.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

  function parseVersionUrl(url) {
    let originUrl;
    let p;
    let q;
    let seg;
    if (features.legacyPath) {
      const lm = LEGACY_PATH.exec(url);
      if (lm) {
        if (!HOST_OK.test(lm[2])) return null;
        try {
          originUrl = new URL(`${lm[1].toLowerCase()}://${lm[2]}`);
        } catch {
          return null;
        }
        seg = `${lm[1]}/${lm[2]}`;
        p = lm[3];
        q = lm[4];
      }
    }
    if (!originUrl) {
      const m = ENCODED_PATH.exec(url);
      if (!m) return null;
      originUrl = decodeOrigin(m[1]);
      if (!originUrl || !HOST_OK.test(originUrl.host)) return null;
      seg = m[1];
      p = m[2];
      q = m[3];
    }
    let target;
    try {
      target = new URL(`${originUrl.origin}${p || '/'}${q || ''}`);
    } catch {
      return null;
    }
    if (target.username || target.password) return null;
    return { target, needsSlash: !p, prefix: `${prefix}/p/${seg}`, query: q || '' };
  }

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
    const p = parseVersionUrl(r.pathname + r.search);
    return p ? p.target : null;
  }

  function buildHeaders(req, target, sess) {
    const FORCE_UA = uaFor(req);
    const h = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (DROP_REQ.has(k) || k.startsWith('x-forwarded-') || k.startsWith('cf-')) continue;
      if (FORCE_UA && k.startsWith('sec-ch-ua')) continue;
      h[k] = v;
    }
    h.host = target.host;
    h['accept-encoding'] = 'gzip, deflate, br';
    h['x-keke-hop'] = '1';
    if (FORCE_UA) h['user-agent'] = FORCE_UA;
    const cookie = sess.jar.getCookieStringSync(target.href);
    if (cookie) h.cookie = cookie;
    const page = upstreamFromReferer(req);
    h.referer = page ? page.href : target.origin + '/';
    if (req.headers.origin) h.origin = page ? page.origin : target.origin;
    return fixBrowserHeaders(h, req, target, page, FORCE_UA);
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

  function storeCookies(sess, upRes, target) {
    const setCookies = upRes.headers['set-cookie'];
    if (!setCookies) return;
    for (const c of setCookies) {
      try {
        sess.jar.setCookieSync(c, target.href, { ignoreError: true });
      } catch { /* ignore */ }
    }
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
        res.writeHead(upRes.statusCode, out);
        upRes.pipe(res);
        return;
      }
      stream = pipeline(upRes, dec, () => {});
    }

    const buf = await readAll(stream, MAX_REWRITE_BYTES);
    const text = decodeText(buf, upRes.headers['content-type'], kind);
    const pxOff = new Set(
      decodeURIComponent((/(?:^|;\s*)pxoff=([^;]*)/.exec(req.headers.cookie || '') || [])[1] || '')
        .split(',').map((s) => s.trim()).filter(Boolean)
    );
    const body = kind === 'html'
      ? rewriteHtml(text, target.href, { cookieString: cookieSnapshot(sess, target), assets: ASSETS, debug: DEBUG, pxOff })
      : kind === 'css'
        ? rewriteCss(text, target.href, { direct: isDirect(ASSETS), baseHost: target.host })
        : pxOff.has('jsrewrite')
          ? text
          : rewriteJs(text, target.href);
    let bodyBuf = Buffer.from(body, 'utf8');

    out['content-type'] =
      (kind === 'html' ? 'text/html' : kind === 'css' ? 'text/css' : 'text/javascript') + '; charset=utf-8';
    delete out['content-encoding'];
    delete out['content-length'];
    delete out['accept-ranges'];
    delete out.etag;
    delete out['last-modified'];
    if (kind === 'html') {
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
    if (DEBUG && status >= 400) console.log(logTag, status, req.method, target.href);
    storeCookies(sess, upRes, target);

    const out = {};
    for (const [k, v] of Object.entries(upRes.headers)) {
      if (!DROP_RES.has(k)) out[k] = v;
    }
    if (out.location) out.location = proxify(out.location, target.href);
    if (out.refresh) {
      out.refresh = String(out.refresh).replace(/(url\s*=\s*)(['"]?)([^'"]+)\2/i, (m, a, q, u) => `${a}${q}${proxify(u, target.href)}${q}`);
    }
    out['referrer-policy'] = 'same-origin';
    if (features.cors) {
      // SW経由の絶対URL通信でもCORSで弾かれないよう補完する
      out['access-control-allow-origin'] = req.headers.origin || '*';
      out['access-control-allow-credentials'] = 'true';
      out['access-control-expose-headers'] = Object.keys(out).join(', ');
      out.vary = out.vary ? out.vary + ', Origin' : 'Origin';
    }

    const ct = String(upRes.headers['content-type'] || '').toLowerCase();
    const kind = /^(text\/html|application\/xhtml\+xml)/.test(ct) ? 'html'
      : /^text\/css/.test(ct) ? 'css'
      : features.jsRewrite && /^(?:text|application)\/(?:x-)?(?:java|ecma)script/.test(ct) ? 'js'
      : null;
    const rewritable = kind && req.method !== 'HEAD' && status !== 204 && status !== 304 && status !== 206;

    if (rewritable) {
      const dest = req.headers['sec-fetch-dest'];
      if (kind === 'html' && (!dest || dest === 'document')) {
        sess[stateKey] = { origin: target.origin };
        // ルート直下に漏れたAPI通信のフォールバック（server.js）でも使えるようにする
        sess.lastUpstream = { origin: target.origin };
        sess.lastVersion = prefix;
      }
      sendRewritten({ req, res, upRes, out, kind, target, sess }).catch((err) => {
        const [code, msg] = describeError(err);
        sendError(res, code, msg);
      });
      return;
    }

    res.writeHead(status, out);
    upRes.pipe(res);
  }

  function proxyRequest(req, res, proxyUrl) {
    if (req.headers['x-keke-hop']) return sendError(res, 508, 'プロキシのループを検出しました。');

    const parsed = parseVersionUrl(proxyUrl);
    if (!parsed) return sendError(res, 400, 'URLが不正です。');
    const { target, needsSlash, prefix: pfx, query } = parsed;

    if (needsSlash) {
      return res.redirect(req.method === 'GET' ? 302 : 307, `${pfx}/${query}`);
    }
    if (target.host.toLowerCase() === String(req.headers.host || '').toLowerCase()) {
      return sendError(res, 403, 'このプロキシ自身には接続できません。');
    }
    const hostname = target.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(hostname) && isBlockedIp(hostname)) {
      return sendError(res, 403, 'このアドレスには接続できません。');
    }

    if (features.cors && req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
      // CORSプリフライトは上流に投げずここで通す
      res.writeHead(204, {
        'access-control-allow-origin': req.headers.origin || '*',
        'access-control-allow-credentials': 'true',
        'access-control-allow-methods': req.headers['access-control-request-method'],
        'access-control-allow-headers': req.headers['access-control-request-headers'] || '*',
        'access-control-max-age': '86400',
        'content-length': '0',
      });
      return res.end();
    }

    const isHttps = target.protocol === 'https:';
    const upAgent = upstreamAgent ? upstreamAgent(opts.versionName, target.protocol) : undefined;
    if (upAgent && isLocalHostname(hostname)) {
      return sendError(res, 403, 'このアドレスには接続できません。');
    }
    const upReq = (isHttps ? https : http).request({
      protocol: target.protocol,
      hostname,
      port: target.port || (isHttps ? 443 : 80),
      method: req.method,
      path: target.pathname + target.search,
      headers: buildHeaders(req, target, req.sess),
      agent: upAgent || agents[target.protocol],
      lookup: upAgent ? undefined : safeLookup,
    });

    upReq.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
      upReq.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    });
    upReq.on('error', (err) => {
      if (DEBUG) console.log(logTag, 'error', (err && (err.code || err.message)) || 'unknown', req.method, target.href);
      const [code, msg] = describeError(err);
      sendError(res, code, msg);
    });
    upReq.on('response', (upRes) => {
      upReq.setTimeout(0);
      onUpstreamResponse(req, res, upRes, target, req.sess);
    });
    res.on('close', () => {
      if (!res.writableFinished) upReq.destroy();
    });

    req.pipe(upReq);
  }

  // ==========================================
  // WebSocket 中継 (features.websocket のときだけ使う)
  // ==========================================
  function handleUpgrade(req, socket, head) {
    const fail = (code, msg) => {
      try {
        socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      } catch { /* ignore */ }
      socket.destroy();
    };

    const sess = getSession(req) || createSession().sess;
    if (req.headers['x-keke-hop']) return fail(508, 'Loop Detected');

    const parsed = parseVersionUrl(req.url);
    if (!parsed || parsed.needsSlash) return fail(400, 'Bad Request');
    const { target } = parsed;
    if (target.host.toLowerCase() === String(req.headers.host || '').toLowerCase()) return fail(403, 'Forbidden');
    const hostname = target.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(hostname) && isBlockedIp(hostname)) return fail(403, 'Forbidden');

    const headers = buildHeaders(req, target, sess);
    delete headers['accept-encoding'];
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';

    const isHttps = target.protocol === 'https:';
    const upAgent = upstreamAgent ? upstreamAgent(opts.versionName, target.protocol) : undefined;
    if (upAgent && isLocalHostname(hostname)) return fail(403, 'Forbidden');
    const upReq = (isHttps ? https : http).request({
      protocol: target.protocol,
      hostname,
      port: target.port || (isHttps ? 443 : 80),
      method: 'GET',
      path: target.pathname + target.search,
      headers,
      agent: upAgent || false,
      lookup: upAgent ? undefined : safeLookup,
    });

    upReq.setTimeout(UPSTREAM_TIMEOUT_MS, () => upReq.destroy());
    upReq.on('upgrade', (upRes, upSocket, upHead) => {
      upReq.setTimeout(0);
      storeCookies(sess, upRes, target);
      const lines = [`HTTP/1.1 101 ${upRes.statusMessage || 'Switching Protocols'}`];
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (k === 'set-cookie') continue;
        if (Array.isArray(v)) v.forEach((val) => lines.push(`${k}: ${val}`));
        else lines.push(`${k}: ${v}`);
      }
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      if (upHead && upHead.length) socket.write(upHead);
      if (head && head.length) upSocket.write(head);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      const kill = () => {
        upSocket.destroy();
        socket.destroy();
      };
      upSocket.on('error', kill);
      socket.on('error', kill);
      upSocket.on('close', () => socket.destroy());
      socket.on('close', () => upSocket.destroy());
    });
    upReq.on('response', (upRes) => {
      if (DEBUG) console.log(logTag, 'ws refused', upRes.statusCode, target.href);
      upRes.resume();
      fail(upRes.statusCode || 502, 'Bad Gateway');
    });
    upReq.on('error', (err) => {
      if (DEBUG) console.log(logTag, 'ws error', (err && (err.code || err.message)) || 'unknown', target.href);
      fail(502, 'Bad Gateway');
    });
    upReq.end();
  }

  // ==========================================
  // ルーター (認証ゲートの後ろにマウントされる前提)
  // ==========================================
  const router = express.Router();

  router.get('/go', (req, res) => {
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
      res.redirect(toVersionPath(t));
    } catch {
      res.redirect('/?e=1');
    }
  });

  router.post('/__log', express.json({ limit: '4kb' }), (req, res) => {
    if (DEBUG) console.log('[' + prefix.slice(1) + '-client]', JSON.stringify(req.body || {}).slice(0, 700));
    res.sendStatus(204);
  });

  router.get('/__shim.js', (req, res) => {
    res.set({ 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'private, no-cache' }).send(shimContent);
  });

  if (opts.swFile) {
    const swContent = fs.readFileSync(path.join(__dirname, opts.swFile));
    router.get('/sw.js', (req, res) => {
      res
        .set({
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'private, no-cache',
          'service-worker-allowed': prefix + '/',
        })
        .send(swContent);
    });
  }

  router.post('/__cookie', express.json({ limit: '8kb' }), (req, res) => {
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

  // 共有リンク発行: POST <prefix>/__share { url } -> { path: '<prefix>/p/<nanoid>' }
  router.post('/__share', express.json({ limit: '4kb' }), async (req, res) => {
    try {
      const u = new URL((req.body || {}).url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
      const id = await createShare(u.href, prefix);
      res.json({ path: prefix + '/p/' + id });
    } catch {
      sendError(res, 502, '共有リンクを作れませんでした。');
    }
  });

  // 非対応サイトの報告: POST <prefix>/__report { url }
  router.post('/__report', express.json({ limit: '4kb' }), async (req, res) => {
    try {
      const u = new URL((req.body || {}).url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
      const errors = Array.isArray((req.body || {}).errors)
        ? req.body.errors.slice(0, 20).map((e) => String(e).slice(0, 500))
        : [];
      await createReport(u.href, prefix, errors);
      res.json({ ok: true });
    } catch {
      sendError(res, 502, '報告を送れませんでした。');
    }
  });

  router.use('/p', async (req, res) => {
    const m = new RegExp('^' + escapeRegExp(prefix) + '/p/([A-Za-z0-9_-]{10,21})/?$').exec(req.originalUrl.split('?')[0]);
    if (m && !decodeOrigin(m[1])) {
      try {
        const url = await getShare(m[1]);
        if (url) return res.redirect(toVersionPath(new URL(url)));
      } catch { /* 下の通常処理でエラーにする */ }
      return sendError(res, 404, '共有リンクが見つかりません。');
    }
    proxyRequest(req, res, req.originalUrl);
  });

  const isNavigation = (req) => {
    const dest = req.headers['sec-fetch-dest'];
    return req.headers['sec-fetch-mode'] === 'navigate' || dest === 'document' || dest === 'iframe' || dest === 'frame';
  };
  router.use((req, res) => {
    const page = upstreamFromReferer(req);
    const up = page ? { origin: page.origin } : req.sess && req.sess[stateKey];
    if (!up) return sendError(res, 404, 'ページが見つかりません。');
    const rest = req.originalUrl.slice(prefix.length);
    const proxyUrl = `${prefix}/p/${encodeOrigin(up.origin)}${rest}`;
    if (isNavigation(req)) return res.redirect(307, proxyUrl);
    proxyRequest(req, res, proxyUrl);
  });

  return { router, handleUpgrade, prefix, features };
}

module.exports = { createProxyVersion };
