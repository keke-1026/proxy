// KPX-20261215.26
// SWベータ経由で表示されたページの中で動くクライアント側スクリプト。
// ベータ版 shim と同じ差し替えに加え、Service Worker (/sw/sw.js) を登録する。
(function () {
  'use strict';

  var PROXIED = /^\/sw\/p\/[A-Za-z0-9_-]{6,}(?:[/?#]|$)/;
  var SKIP = /^(#|data:|blob:|javascript:|mailto:|tel:|sms:|about:)/i;
  var FONT_EXT = /\.(?:woff2?|ttf|otf|eot)$/i;
  var rawFetch = window.fetch ? window.fetch.bind(window) : null;
  var pxErrors = [];
  var pxVideoLog = [];
  window.addEventListener('error', function (e) {
    if (pxErrors.length >= 20) return;
    if (e && e.message) { pxErrors.push(String(e.message).slice(0, 500)); return; }
    var t = e && e.target;
    if (t && t.tagName) {
      var src = t.currentSrc || t.src || t.href || '';
      var code = t.error && t.error.code ? ' mediaError=' + t.error.code : '';
      pxErrors.push(('load error <' + t.tagName.toLowerCase() + '>' + code + ' ' + src).slice(0, 500));
    }
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    if (pxErrors.length < 20) pxErrors.push('unhandledrejection: ' + String(e && e.reason).slice(0, 480));
  });
  var rawLocalStorage = null;
  try { rawLocalStorage = window.localStorage; } catch (e) {}
  var rawSetAttr = Element.prototype.setAttribute;

  var MODE = window.__PX_ASSETS || 'proxy';
  var DIRECT = MODE === 'auto' || MODE === 'direct';
  var FALLBACK = MODE === 'auto';

  function b64e(s) { return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function b64d(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return atob(s);
  }
  function proxyPath(u) { return '/sw/p/' + b64e(u.origin) + u.pathname + u.search + u.hash; }

  function parseProxyPath(pathname) {
    var m = /^\/sw\/p\/([A-Za-z0-9_-]{6,})(\/.*)?$/.exec(pathname);
    if (!m) return null;
    try {
      var o = new URL(b64d(m[1]));
      if (o.protocol !== 'http:' && o.protocol !== 'https:') return null;
      return { origin: o.origin, scheme: o.protocol.slice(0, -1), host: o.host, rest: m[2] || '/' };
    } catch (e) {
      return null;
    }
  }

  var rememberedUpstream = parseProxyPath(location.pathname);
  function upstream() {
    var p = parseProxyPath(location.pathname);
    if (p) rememberedUpstream = p;
    return p || rememberedUpstream;
  }

  function upstreamHref() {
    var p = parseProxyPath(location.pathname);
    if (p) return p.origin + p.rest + location.search;
    if (rememberedUpstream) {
      return rememberedUpstream.origin + location.pathname + location.search;
    }
    return null;
  }

  // アドレスバーからプロキシ用プレフィックスを外し、サイトのルーターに
  // 本来のパス（/directory など）を見せる。location の各プロパティは
  // unforgeable で偽装できないため、実URLそのものを付け替える。
  // 再読み込み時はサーバー側フォールバックがプロキシURLに戻して再びここを通る。
  try {
    var initialProxy = parseProxyPath(location.pathname);
    if (initialProxy && initialProxy.rest !== '/' && window.top === window) {
      History.prototype.replaceState.call(
        history, history.state, '',
        initialProxy.rest + location.search + location.hash
      );
    }
  } catch (e) { /* 諦める */ }

  function toProxy(input, asset) {
    try {
      var s = String(input).trim();
      if (!s || SKIP.test(s)) return input;
      var up = upstream();
      if (!up) return input;
      if (s.slice(0, 2) === '//') s = up.scheme + ':' + s;
      var u = new URL(s, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return input;
      if (u.origin === location.origin) {
        if (PROXIED.test(u.pathname)) return input;
        // プロキシ自身の /__qr などは変換しない
        if (u.pathname.indexOf('/__') === 0) return input;
        return '/sw/p/' + b64e(up.origin) + u.pathname + u.search + u.hash;
      }
      if (asset && DIRECT && u.host !== up.host && !FONT_EXT.test(u.pathname)) return u.href;
      return proxyPath(u);
    } catch (e) {
      return input;
    }
  }

  // srcset 属性の書き換え（URL中のカンマを壊さない）
  function rewriteSrcset(value) {
    var out = [];
    var n = value.length;
    var i = 0;
    while (i < n) {
      while (i < n && /[\s,]/.test(value[i])) i++;
      if (i >= n) break;
      var start = i;
      while (i < n && !/\s/.test(value[i])) i++;
      var url = value.slice(start, i);
      var desc = '';
      if (url.slice(-1) === ',') {
        url = url.replace(/,+$/, '');
      } else {
        start = i;
        while (i < n && value[i] !== ',') i++;
        desc = value.slice(start, i).trim();
      }
      var p = toProxy(url, true);
      out.push(desc ? p + ' ' + desc : p);
    }
    return out.join(', ');
  }

  function viaProxy(raw) {
    try {
      var up = upstream();
      if (!up || !raw) return null;
      var u = new URL(String(raw), location.href);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin === location.origin) return null;
      return proxyPath(u);
    } catch (e) {
      return null;
    }
  }

  function guard(fn) {
    try { fn(); } catch (e) { /* 一部ブラウザで定義できないものは諦める */ }
  }

  // 切り分け用トグル: ?pxoff=storage,location,jsrewrite,postmessage で個別に切れる（cookieに保存）
  var PXOFF = (function () {
    try {
      var q = new URLSearchParams(location.search).get('pxoff');
      if (q !== null) document.cookie = 'pxoff=' + encodeURIComponent(q) + '; path=/; max-age=86400';
      var m = /(?:^|;\s*)pxoff=([^;]*)/.exec(document.cookie);
      var v = q !== null ? q : (m ? decodeURIComponent(m[1]) : '');
      return new Set(v.split(',').map(function (s) { return s.trim(); }).filter(Boolean));
    } catch (e) {
      return new Set();
    }
  })();

  // fetch
  if (rawFetch) {
    guard(function () {
      window.fetch = function (input, init) {
        var originalUrl = (typeof Request !== 'undefined' && input instanceof Request)
          ? input.url : String(input);
        var promise;
        var retryRequest = null;
        if (/youtubei\/v1\/player/.test(originalUrl) && init && typeof init.body === 'string' && pxErrors.length < 20) {
          pxErrors.push('player req body ' + init.body.length + ' chars poToken=' +
            (init.body.indexOf('poToken') >= 0) + ' integrity=' +
            (init.body.indexOf('serviceIntegrityDimensions') >= 0) + ' visitor=' +
            (init.body.indexOf('visitorData') >= 0));
        }
        var streamBody = (init && typeof ReadableStream !== 'undefined' &&
          init.body instanceof ReadableStream) ||
          (typeof Request !== 'undefined' && input instanceof Request && input.body &&
            typeof ReadableStream !== 'undefined' && input.body instanceof ReadableStream &&
            (!init || init.body === undefined));
        if (streamBody) {
          // YouTube SABR等のストリーム本文は、URLを付け替えると
          // ReadableStream uploading is not supported で落ちるのでバッファ化する
          var source = (init && init.body instanceof ReadableStream)
            ? new Response(init.body).arrayBuffer()
            : input.clone().arrayBuffer();
          promise = source.then(function (buf) {
            if (/youtubei\/v1\/player/.test(originalUrl) && pxErrors.length < 20) {
              var text = '';
              try { text = new TextDecoder().decode(buf); } catch (e) { /* 諦める */ }
              pxErrors.push('player req body ' + buf.byteLength + ' bytes poToken=' +
                (text.indexOf('poToken') >= 0) + ' integrity=' +
                (text.indexOf('serviceIntegrityDimensions') >= 0) + ' visitor=' +
                (text.indexOf('visitorData') >= 0));
            }
            var nextInit = {};
            if (init) {
              for (var k in init) nextInit[k] = init[k];
            }
            if (typeof Request !== 'undefined' && input instanceof Request) {
              nextInit.method = nextInit.method || input.method;
              if (!nextInit.headers) {
                nextInit.headers = {};
                input.headers.forEach(function (v, k) { nextInit.headers[k] = v; });
              }
              nextInit.body = buf;
              retryRequest = function () { return rawFetch(toProxy(input.url), nextInit); };
              return retryRequest();
            }
            nextInit.body = buf;
            delete nextInit.duplex;
            retryRequest = function () { return rawFetch(toProxy(input), nextInit); };
            return retryRequest();
          });
        } else if (typeof Request !== 'undefined' && input instanceof Request) {
          var nu = toProxy(input.url);
          if (nu !== input.url) input = new Request(nu, input);
          promise = rawFetch(input, init);
        } else {
          promise = rawFetch(toProxy(input), init);
        }
        if (/\/att\/|jnn|botguard|GenerateIT|youtubei/i.test(originalUrl)) {
          promise = promise.then(function (res) {
            if (pxErrors.length < 20) pxErrors.push('att fetch ' + res.status + ' ' + originalUrl.slice(0, 200));
            if (res.status >= 400) {
              try {
                res.clone().text().then(function (t) {
                  if (pxErrors.length < 20) pxErrors.push('att body ' + t.slice(0, 300));
                }, function () { /* 諦める */ });
              } catch (e) { /* 諦める */ }
            }
            return res;
          }, function (err) {
            if (pxErrors.length < 20) pxErrors.push('att fetch failed ' + originalUrl.slice(0, 200) + ' ' + String(err).slice(0, 120));
            throw err;
          });
        }
        if (/videoplayback|googlevideo/.test(originalUrl)) {
          var videoStart = Date.now();
          promise = promise.then(function (res) {
            pxVideoLog.push('video fetch ' + res.status + ' ' + (Date.now() - videoStart) + 'ms');
            if (pxVideoLog.length > 10) pxVideoLog.shift();
            try {
              res.clone().arrayBuffer().then(function (buf) {
                var line = 'video body ' + buf.byteLength + ' bytes ' + (Date.now() - videoStart) + 'ms';
                if (buf.byteLength > 0 && buf.byteLength < 1024) {
                  var bytes = new Uint8Array(buf);
                  var text = '';
                  for (var i = 0; i < bytes.length; i++) {
                    text += (bytes[i] >= 32 && bytes[i] < 127) ? String.fromCharCode(bytes[i]) : '.';
                  }
                  line += ' [' + text.slice(0, 300) + ']';
                }
                pxVideoLog.push(line);
                if (pxVideoLog.length > 10) pxVideoLog.shift();
              }, function (err) {
                pxVideoLog.push('video body failed ' + (Date.now() - videoStart) + 'ms ' + String(err).slice(0, 120));
                if (pxVideoLog.length > 10) pxVideoLog.shift();
              });
            } catch (e) { /* cloneできない場合は諦める */ }
            return res;
          }, function (err) {
            pxVideoLog.push('video fetch failed ' + (Date.now() - videoStart) + 'ms ' + String(err).slice(0, 120));
            if (pxVideoLog.length > 10) pxVideoLog.shift();
            throw err;
          });
          var retryOnce = function () {
            if (retryRequest) return retryRequest();
            return rawFetch(toProxy(originalUrl), init);
          };
          promise = promise.then(function (res) {
            if (res.status >= 500) {
              return retryOnce().then(function (res2) {
                if (res2.status >= 400 && pxErrors.length < 20) {
                  pxErrors.push('video fetch ' + res2.status + ' ' + originalUrl.slice(0, 200));
                }
                return res2;
              });
            }
            if (res.status >= 400 && pxErrors.length < 20) {
              pxErrors.push('video fetch ' + res.status + ' ' + originalUrl.slice(0, 200));
            }
            return res;
          }, function (err) {
            if (pxErrors.length < 20) {
              pxErrors.push('video fetch failed ' + String(err).slice(0, 200));
            }
            throw err;
          });
        }
        return promise;
      };
    });
  }

  // XMLHttpRequest
  guard(function () {
    var open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var args = Array.prototype.slice.call(arguments);
      args[1] = toProxy(url);
      if (/\/att\/|jnn|botguard|GenerateIT|youtubei/i.test(String(url))) {
        var xhr = this;
        this.addEventListener('loadend', function () {
          if (pxErrors.length < 20) pxErrors.push('att xhr ' + xhr.status + ' ' + String(url).slice(0, 200));
        });
      }
      return open.apply(this, args);
    };
  });

  // WebSocket（SWベータのみ）
  guard(function () {
    var WS = window.WebSocket;
    if (!WS) return;
    function toWsProxy(url) {
      try {
        var up = upstream();
        if (!up) return url;
        var u = new URL(String(url), location.href);
        var origin = null;
        if (u.protocol === 'ws:' || u.protocol === 'wss:') {
          origin = (u.protocol === 'wss:' ? 'https://' : 'http://') + u.host;
        } else if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin === location.origin && !PROXIED.test(u.pathname)) {
          // '/ws' のような相対指定は現在の上流サイトのパスとして扱う
          origin = up.origin;
          return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host +
            '/sw/p/' + b64e(origin) + u.pathname + u.search;
        } else {
          return url;
        }
        return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host +
          '/sw/p/' + b64e(origin) + u.pathname + u.search;
      } catch (e) {
        return url;
      }
    }
    window.WebSocket = function (url, protocols) {
      return protocols !== undefined ? new WS(toWsProxy(url), protocols) : new WS(toWsProxy(url));
    };
    window.WebSocket.prototype = WS.prototype;
    ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function (k) { window.WebSocket[k] = WS[k]; });
  });

  // Worker / SharedWorker（ワーカー内の importScripts の絶対URLまでは追えない）
  // blob: はそのまま（中身のURL書き換えはできない）。module worker はURL変換のみ。
  guard(function () {
    ['Worker', 'SharedWorker'].forEach(function (name) {
      var Orig = window[name];
      if (!Orig) return;
      window[name] = function (url, options) {
        var u = String(url);
        if (/^(blob:|data:)/i.test(u)) return new Orig(url, options);
        return new Orig(toProxy(url, true), options);
      };
      window[name].prototype = Orig.prototype;
    });
  });

  // IndexedDB: 全サイトが同じオリジン扱いになるので、DB名に上流オリジンを付けて分離する
  guard(function () {
    if (!window.indexedDB || !window.IDBFactory) return;
    var proto = IDBFactory.prototype;
    var origOpen = proto.open;
    var origDelete = proto.deleteDatabase;
    var origDatabases = proto.databases;
    function nsName(name) {
      var up = upstream();
      return (up ? up.origin : 'unknown') + '::' + name;
    }
    proto.open = function (name, version) {
      return version === undefined ? origOpen.call(this, nsName(name)) : origOpen.call(this, nsName(name), version);
    };
    proto.deleteDatabase = function (name) {
      return origDelete.call(this, nsName(name));
    };
    if (origDatabases) {
      proto.databases = function () {
        var up = upstream();
        var prefix = (up ? up.origin : 'unknown') + '::';
        return origDatabases.call(this).then(function (list) {
          return list
            .filter(function (db) { return db.name && db.name.indexOf(prefix) === 0; })
            .map(function (db) { return { name: db.name.slice(prefix.length), version: db.version }; });
        });
      };
    }
  });

  // BroadcastChannel: チャンネル名に上流オリジンを付けてサイト間の混線を防ぐ
  guard(function () {
    var OrigBC = window.BroadcastChannel;
    if (!OrigBC) return;
    window.BroadcastChannel = function (name) {
      var up = upstream();
      return new OrigBC((up ? up.origin : 'unknown') + '::' + name);
    };
    window.BroadcastChannel.prototype = OrigBC.prototype;
  });

  // window.open / sendBeacon / EventSource
  guard(function () {
    var wo = window.open;
    window.open = function (url) {
      var args = Array.prototype.slice.call(arguments);
      if (url) args[0] = toProxy(url);
      return wo.apply(this, args);
    };
  });
  guard(function () {
    var sb = navigator.sendBeacon;
    if (sb) navigator.sendBeacon = function (url, data) { return sb.call(navigator, toProxy(url), data); };
  });
  guard(function () {
    var ES = window.EventSource;
    if (!ES) return;
    window.EventSource = function (url, cfg) { return new ES(toProxy(url), cfg); };
    window.EventSource.prototype = ES.prototype;
    ['CONNECTING', 'OPEN', 'CLOSED'].forEach(function (k) { window.EventSource[k] = ES[k]; });
  });

  // history.pushState / replaceState
  ['pushState', 'replaceState'].forEach(function (name) {
    guard(function () {
      var orig = History.prototype[name];
      var patched = function (state, title, url) {
        if (url == null) return orig.call(this, state, title, url);
        try {
          var u = new URL(String(url), location.href);
          var p = parseProxyPath(u.pathname);
          if (p && p.rest !== '/') return orig.call(this, state, title, p.rest + u.search + u.hash);
          if (p) return orig.call(this, state, title, u.pathname + u.search + u.hash);
          var up = upstream();
          if (up && u.origin === up.origin) {
            return orig.call(this, state, title, u.pathname + u.search + u.hash);
          }
        } catch (e) { /* そのまま渡す */ }
        return orig.call(this, state, title, url);
      };
      History.prototype[name] = patched;
      history[name] = patched;
    });
  });


  // setAttribute('src' / 'href' / 'srcset' ...)
  guard(function () {
    var ATTRS = { src: true, poster: true, data: true, action: false, formaction: false };
    var HREF_ASSET = { link: true, image: true, use: true, script: true };
    Element.prototype.setAttribute = function (name, value) {
      if (typeof name === 'string') {
        var n = name.toLowerCase();
        if (n === 'integrity') return; // 書き換えたJS/CSSとハッシュが合わないので落とす
        if (n === 'href') {
          value = toProxy(value, !!HREF_ASSET[this.localName]);
        } else if (n === 'srcset') {
          value = rewriteSrcset(String(value));
        } else if (Object.prototype.hasOwnProperty.call(ATTRS, n) && (n !== 'data' || this.tagName === 'OBJECT')) {
          value = toProxy(value, ATTRS[n]);
        }
      }
      return rawSetAttr.call(this, name, value);
    };
  });

  // el.src = ... / a.href = ... / img.srcset = ... など
  function patchProp(ctor, prop, asset) {
    guard(function () {
      if (typeof window[ctor] === 'undefined') return;
      var proto = window[ctor].prototype;
      var d = Object.getOwnPropertyDescriptor(proto, prop);
      if (!d || !d.set) return;
      Object.defineProperty(proto, prop, {
        configurable: true,
        enumerable: d.enumerable,
        get: d.get,
        set: function (v) { d.set.call(this, prop === 'srcset' ? rewriteSrcset(String(v)) : toProxy(v, asset)); },
      });
    });
  }
  [
    ['HTMLAnchorElement', 'href', false], ['HTMLAreaElement', 'href', false], ['HTMLLinkElement', 'href', true],
    ['HTMLImageElement', 'src', true], ['HTMLScriptElement', 'src', true], ['HTMLIFrameElement', 'src', true],
    ['HTMLSourceElement', 'src', true], ['HTMLMediaElement', 'src', true], ['HTMLEmbedElement', 'src', true],
    ['HTMLTrackElement', 'src', true], ['HTMLInputElement', 'src', true], ['HTMLFormElement', 'action', false],
    ['HTMLImageElement', 'srcset', true], ['HTMLSourceElement', 'srcset', true],
  ].forEach(function (p) { patchProp(p[0], p[1], p[2]); });

  // document.URL / documentURI を上流URLに見せる
  guard(function () {
    ['URL', 'documentURI'].forEach(function (k) {
      var d = Object.getOwnPropertyDescriptor(Document.prototype, k);
      if (!d || !d.get) return;
      try {
        Object.defineProperty(Document.prototype, k, {
          configurable: true,
          enumerable: d.enumerable,
          get: function () { return upstreamHref() || d.get.call(this); },
        });
      } catch (e) { /* 諦める */ }
    });
  });

  // MutationObserver: innerHTML等で後から挿入されたリンクも全部プロキシURLに変換する
  guard(function () {
    if (!window.MutationObserver) return;
    var LINK_ATTRS = ['href', 'src', 'srcset', 'action', 'formaction', 'poster', 'data'];
    var ASSET_TAGS = { IMG: 1, SCRIPT: 1, LINK: 1, IFRAME: 1, SOURCE: 1, VIDEO: 1, AUDIO: 1, TRACK: 1, INPUT: 1, EMBED: 1 };
    function fixEl(el) {
      if (!el || !el.getAttribute || el.__pxPanel) return;
      for (var i = 0; i < LINK_ATTRS.length; i++) {
        var name = LINK_ATTRS[i];
        var value = el.getAttribute(name);
        if (!value) continue;
        var fixed;
        if (name === 'srcset') {
          if (typeof rewriteSrcset !== 'function') continue;
          fixed = rewriteSrcset(value);
        } else {
          fixed = toProxy(value, !!ASSET_TAGS[el.tagName]);
        }
        if (fixed && fixed !== value) rawSetAttr.call(el, name, fixed);
      }
    }
    function scan(root) {
      if (!root || root.nodeType !== 1) return;
      fixEl(root);
      var nodes = root.querySelectorAll('[href],[src],[srcset],[action],[formaction],[poster],[data]');
      for (var i = 0; i < nodes.length; i++) fixEl(nodes[i]);
    }
    var queue = [];
    var scheduled = false;
    function flush() {
      scheduled = false;
      var items = queue;
      queue = [];
      for (var i = 0; i < items.length; i++) scan(items[i]);
    }
    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.type === 'attributes') queue.push(m.target);
        else for (var j = 0; j < m.addedNodes.length; j++) queue.push(m.addedNodes[j]);
      }
      if (!scheduled) {
        scheduled = true;
        setTimeout(flush, 0);
      }
    });
    function start() {
      scan(document.documentElement);
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: LINK_ATTRS,
      });
    }
    if (document.documentElement) start();
    else document.addEventListener('DOMContentLoaded', start);
  });

  // 直接取得した外部の部品が読み込みに失敗したら、プロキシ経由で取り直す
  if (FALLBACK) {
    guard(function () {
      document.addEventListener('error', function (e) {
        var el = e.target;
        if (!el || el.__pxRetry || !el.localName || el === window) return;
        var tag = el.localName;
        var parent = el.parentNode;
        var fixed = null;
        if (tag === 'img') fixed = viaProxy(el.currentSrc || el.getAttribute('src'));
        else if (tag === 'link' && /stylesheet/i.test(el.getAttribute('rel') || '')) fixed = viaProxy(el.getAttribute('href'));
        else if (tag === 'script' || tag === 'video' || tag === 'audio') fixed = viaProxy(el.getAttribute('src'));
        else if (tag === 'source' && parent && /^(video|audio)$/.test(parent.localName)) fixed = viaProxy(el.getAttribute('src'));
        if (!fixed) return;
        el.__pxRetry = true;

        if (tag === 'img') {
          el.removeAttribute('srcset');
          if (parent && parent.localName === 'picture') {
            Array.prototype.slice.call(parent.querySelectorAll('source')).forEach(function (s) { parent.removeChild(s); });
          }
          rawSetAttr.call(el, 'src', fixed);
        } else if (tag === 'link') {
          rawSetAttr.call(el, 'href', fixed);
        } else if (tag === 'script') {
          var n = document.createElement('script');
          for (var i = 0; i < el.attributes.length; i++) {
            var at = el.attributes[i];
            if (at.name !== 'src') rawSetAttr.call(n, at.name, at.value);
          }
          n.async = el.hasAttribute('async');
          n.__pxRetry = true;
          rawSetAttr.call(n, 'src', fixed);
          if (parent) parent.insertBefore(n, el.nextSibling);
        } else if (tag === 'source') {
          rawSetAttr.call(el, 'src', fixed);
          if (parent.load) parent.load();
        } else {
          rawSetAttr.call(el, 'src', fixed);
          if (el.load) el.load();
        }
      }, true);
    });
  }

  // Worker生成を記録（BotGuard切り分け用）
  guard(function () {
    var OrigWorker = window.Worker;
    if (!OrigWorker) return;
    window.Worker = function (url, options) {
      if (pxErrors.length < 20) pxErrors.push('worker ' + String(url).slice(0, 200));
      return new OrigWorker(url, options);
    };
    window.Worker.prototype = OrigWorker.prototype;
  });

  // Service Worker はプロキシ全体の通信を横取りして壊すので登録を拒否する
  guard(function () {
    var sw = navigator.serviceWorker;
    if (!sw) return;
    sw.register = function () {
      return Promise.reject(new DOMException('Service Worker is disabled by the proxy', 'SecurityError'));
    };
    if (sw.getRegistrations) {
      sw.getRegistrations().then(function (rs) {
        rs.forEach(function (r) { r.unregister(); });
      }).catch(function () {});
    }
  });

  // 診断(DEBUG_LOG=1 のとき)
  if (window.__PX_DEBUG && rawFetch) {
    guard(function () {
      var sent = 0;
      var report = function (kind, msg) {
        if (sent++ >= 60) return;
        rawFetch('/sw/__log', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: kind, msg: String(msg).slice(0, 400), page: upstreamHref() }),
          keepalive: true,
          credentials: 'same-origin',
        }).catch(function () {});
      };
      window.addEventListener('error', function (e) {
        var t = e.target;
        if (t && t !== window && t.localName) report('resource', t.localName + ' ' + (t.currentSrc || t.src || t.href || ''));
        else report('js', (e.message || '') + ' @' + (e.filename || '') + ':' + (e.lineno || '') + ':' + (e.colno || ''));
      }, true);
      window.addEventListener('unhandledrejection', function (e) {
        var r = e.reason;
        report('promise', r && (r.stack || r.message) || r);
      });
    });
  }

  // document.cookie の同期
  guard(function () {
    var cookies = Object.create(null);
    String(window.__PX_COOKIES || '').split(/;\s*/).forEach(function (p) {
      var i = p.indexOf('=');
      if (i > 0) cookies[p.slice(0, i)] = p.slice(i + 1);
    });
    var d = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    if (!d) return;
    Object.defineProperty(Document.prototype, 'cookie', {
      configurable: true,
      enumerable: d.enumerable,
      get: function () {
        return Object.keys(cookies).map(function (k) { return k + '=' + cookies[k]; }).join('; ');
      },
      set: function (str) {
        str = String(str);
        var parts = str.split(';');
        var kv = parts[0];
        var i = kv.indexOf('=');
        var name = (i < 0 ? '' : kv.slice(0, i)).trim();
        var value = (i < 0 ? kv : kv.slice(i + 1)).trim();
        var expired = false;
        parts.slice(1).forEach(function (a) {
          var j = a.indexOf('=');
          var k = (j < 0 ? a : a.slice(0, j)).trim().toLowerCase();
          var v = j < 0 ? '' : a.slice(j + 1).trim();
          if (k === 'max-age' && Number(v) <= 0) expired = true;
          if (k === 'expires') {
            var t = Date.parse(v);
            if (!isNaN(t) && t <= Date.now()) expired = true;
          }
        });
        if (name) {
          if (expired) delete cookies[name];
          else cookies[name] = value;
        }
        var href = upstreamHref();
        if (href && rawFetch) {
          rawFetch('/sw/__cookie', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: href, cookie: str }),
            keepalive: true,
            credentials: 'same-origin',
          }).catch(function () {});
        }
      },
    });
  });

  // localStorage / sessionStorage の分離（SWベータのみ）
  // プロキシと同じオリジンだと全サイトで共有されてしまうので、上流オリジンごとに名前空間を分ける。
  guard(function () {
    if (PXOFF.has('storage')) return;
    var up = upstream();
    if (!up || typeof Proxy === 'undefined') return;
    var NS = '__px:' + up.origin + ':';
    function wrapStorage(storage) {
      if (!storage) return storage;
      var methods = {
        getItem: function (k) { return storage.getItem(NS + k); },
        setItem: function (k, v) { storage.setItem(NS + k, String(v)); },
        removeItem: function (k) { storage.removeItem(NS + k); },
        clear: function () {
          var keys = [];
          for (var i = 0; i < storage.length; i++) {
            var k = storage.key(i);
            if (k && k.indexOf(NS) === 0) keys.push(k);
          }
          keys.forEach(function (k) { storage.removeItem(k); });
        },
        key: function (i) {
          var seen = 0;
          for (var j = 0; j < storage.length; j++) {
            var k = storage.key(j);
            if (k && k.indexOf(NS) === 0) {
              if (seen === i) return k.slice(NS.length);
              seen++;
            }
          }
          return null;
        },
      };
      function count() {
        var n = 0;
        for (var i = 0; i < storage.length; i++) {
          var k = storage.key(i);
          if (k && k.indexOf(NS) === 0) n++;
        }
        return n;
      }
      return new Proxy(storage, {
        get: function (t, prop) {
          if (prop === 'length') return count();
          if (Object.prototype.hasOwnProperty.call(methods, prop)) return methods[prop];
          if (typeof prop === 'string') {
            var v = t.getItem(NS + prop);
            return v === null ? undefined : v;
          }
          return t[prop];
        },
        set: function (t, prop, value) {
          if (typeof prop === 'string' && prop !== 'length' && !Object.prototype.hasOwnProperty.call(methods, prop)) {
            t.setItem(NS + prop, String(value));
            return true;
          }
          return false;
        },
        deleteProperty: function (t, prop) {
          if (typeof prop === 'string') t.removeItem(NS + prop);
          return true;
        },
        has: function (t, prop) {
          if (typeof prop === 'string' && prop !== 'length' && !Object.prototype.hasOwnProperty.call(methods, prop)) {
            return t.getItem(NS + prop) !== null;
          }
          return prop in t;
        },
        ownKeys: function (t) {
          var keys = [];
          for (var i = 0; i < t.length; i++) {
            var k = t.key(i);
            if (k && k.indexOf(NS) === 0) keys.push(k.slice(NS.length));
          }
          return keys;
        },
        getOwnPropertyDescriptor: function (t, prop) {
          if (typeof prop === 'string') {
            var v = t.getItem(NS + prop);
            if (v !== null) return { value: v, writable: true, enumerable: true, configurable: true };
          }
          return Object.getOwnPropertyDescriptor(t, prop);
        },
      });
    }
    ['localStorage', 'sessionStorage'].forEach(function (name) {
      try {
        var wrapped = wrapStorage(window[name]);
        Object.defineProperty(window, name, {
          configurable: true,
          enumerable: true,
          get: function () { return wrapped; },
        });
      } catch (e) { /* 諦める */ }
    });
  });

  // location の偽装（ベータ版のみ。href は unforgeable なので触れない）
  guard(function () {
    if (PXOFF.has('location') || !upstream()) return;
    function currentUrl() {
      var href = upstreamHref();
      return href ? new URL(href + location.hash) : null;
    }
    ['hostname', 'host', 'protocol', 'port', 'pathname', 'search', 'hash', 'origin'].forEach(function (k) {
      try {
        Object.defineProperty(location, k, {
          configurable: true,
          enumerable: true,
          get: function () {
            var u = currentUrl();
            return u ? u[k] : '';
          },
          set: function (v) {
            var u = currentUrl();
            if (!u) return;
            u[k] = v;
            location.href = toProxy(u.href);
          },
        });
      } catch (e) { /* unforgeable なものは諦める */ }
    });
  });

  // document.referrer を上流URLに戻す（SWベータのみ）
  guard(function () {
    if (PXOFF.has('location')) return;
    var d = Object.getOwnPropertyDescriptor(Document.prototype, 'referrer');
    if (!d || !d.get) return;
    Object.defineProperty(Document.prototype, 'referrer', {
      configurable: true,
      enumerable: d.enumerable,
      get: function () {
        var r = d.get.call(document);
        try {
          var ru = new URL(r);
          if (ru.origin === location.origin) {
            var p = parseProxyPath(ru.pathname);
            if (p) return p.origin + p.rest + ru.search;
          }
        } catch (e) { /* そのまま返す */ }
        return r;
      },
    });
  });


  // postMessage の targetOrigin と event.origin を上流オリジン基準に変換する
  guard(function () {
    if (PXOFF.has('postmessage') || !upstream()) return;
    var origPost = window.postMessage.bind(window);
    window.postMessage = function (message, targetOrigin, transfer) {
      var opts = targetOrigin;
      if (typeof targetOrigin === 'string' && targetOrigin !== '*') {
        try {
          if (new URL(targetOrigin).origin !== location.origin) opts = location.origin;
        } catch (e) { /* そのまま */ }
      } else if (targetOrigin && typeof targetOrigin === 'object' &&
                 targetOrigin.targetOrigin && targetOrigin.targetOrigin !== '*') {
        opts = Object.assign({}, targetOrigin, { targetOrigin: location.origin });
      }
      return origPost(message, opts, transfer);
    };
    var wrappedMap = new WeakMap();
    var origAdd = window.addEventListener.bind(window);
    var origRemove = window.removeEventListener.bind(window);
    window.addEventListener = function (type, listener, options) {
      if (type !== 'message' || !listener) return origAdd(type, listener, options);
      var wrapped = function (event) {
        var up = upstream();
        if (!up || event.origin !== location.origin) return listener.call(this, event);
        var proxied = new Proxy(event, {
          get: function (t, prop) {
            if (prop === 'origin') return up.origin;
            var v = t[prop];
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
        return listener.call(this, proxied);
      };
      wrappedMap.set(listener, wrapped);
      return origAdd(type, wrapped, options);
    };
    window.removeEventListener = function (type, listener, options) {
      if (type === 'message' && listener && wrappedMap.has(listener)) {
        return origRemove(type, wrappedMap.get(listener), options);
      }
      return origRemove(type, listener, options);
    };
  });

  function videoState() {
    try {
      var v = document.querySelector('video');
      if (!v) return [];
      var buffered = [];
      for (var i = 0; i < v.buffered.length; i++) {
        buffered.push(v.buffered.start(i).toFixed(1) + '-' + v.buffered.end(i).toFixed(1));
      }
      return ['video state paused=' + v.paused + ' readyState=' + v.readyState +
        ' networkState=' + v.networkState + ' currentTime=' + v.currentTime.toFixed(2) +
        ' duration=' + v.duration + ' playbackRate=' + v.playbackRate +
        ' muted=' + v.muted + ' buffered=[' + buffered.join(',') + ']' +
        (v.error ? ' error=' + v.error.code : '')];
    } catch (e) {
      return [];
    }
  }

  // 右端の取っ手をタップすると出てくるパネル（共有リンク・バージョン切替・ホーム）
  guard(function () {
    if (window.top !== window) return;
    var CURRENT = '/sw';
    function build() {
      var p = upstream();
      if (!p || !document.body) return;
      var host = document.createElement('div');
      var savedTop = null;
      try {
        var ls = (typeof rawLocalStorage !== 'undefined' && rawLocalStorage) || window.localStorage;
        savedTop = parseFloat(ls.getItem('px-panel-top'));
      } catch (e) {}
      var initialTop = isFinite(savedTop) ? savedTop : Math.round(window.innerHeight * 0.62);
      host.style.cssText = 'position:fixed;right:0;top:' + initialTop + 'px;z-index:2147483647;';
      var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
      var style = document.createElement('style');
      style.textContent =
        ':host{font-family:"M PLUS Rounded 1c",sans-serif;font-weight:300}' +
        '.wrap{display:flex;align-items:center;transform:translateX(calc(100% - 20px));transition:transform .25s ease}' +
        '.wrap.open{transform:translateX(0)}' +
        '.handle{touch-action:none;width:20px;height:64px;border:1px solid #ddd;border-right:none;border-radius:10px 0 0 10px;background:rgba(255,255,255,.92);color:#333;cursor:pointer;font-size:14px;padding:0;flex:none}' +
        '.panel{width:230px;max-height:calc(100vh - 24px);overflow:auto;background:rgba(255,255,255,.97);border:1px solid #ddd;border-right:none;border-radius:12px 0 0 12px;padding:14px 16px;color:#333;box-shadow:0 8px 28px rgba(0,0,0,.14)}' +
        '.url{width:100%;box-sizing:border-box;border:none;border-bottom:1px solid #ccc;background:transparent;color:inherit;font:inherit;font-size:13px;padding:4px 2px;outline:none;margin-bottom:10px}' +
        '.url:focus{border-bottom:1px solid #333}' +
        '.title{font-size:14px;letter-spacing:2px;margin-bottom:10px}' +
        '.item{display:block;width:100%;text-align:left;background:none;border:none;color:inherit;font:inherit;font-size:14px;padding:6px 0;cursor:pointer;text-decoration:underline;opacity:.85}' +
        '.item:hover{opacity:1}' +
        '.item:disabled{opacity:.4;cursor:default;text-decoration:none}' +
        '.label{font-size:11px;opacity:.5;margin:10px 0 2px}' +
        '@media (prefers-color-scheme: dark){' +
        '.handle{background:rgba(18,18,18,.92);color:#eee;border-color:#333}' +
        '.panel{background:rgba(18,18,18,.97);color:#eee;border-color:#333}' +
        '.url{border-bottom-color:#555}.url:focus{border-bottom-color:#eee}' +
        '}';
      root.appendChild(style);
      var wrap = document.createElement('div');
      wrap.className = 'wrap';
      var handle = document.createElement('button');
      handle.className = 'handle';
      handle.textContent = '\u2039';
      handle.setAttribute('aria-label', 'メニューを開く');
      var drag = null;
      handle.addEventListener('pointerdown', function (e) {
        drag = { startY: e.clientY, startTop: host.offsetTop, moved: false };
        try { handle.setPointerCapture(e.pointerId); } catch (err) {}
      });
      handle.addEventListener('pointermove', function (e) {
        if (!drag) return;
        var dy = e.clientY - drag.startY;
        if (Math.abs(dy) > 6) drag.moved = true;
        if (drag.moved) {
          var top = Math.max(0, Math.min(window.innerHeight - 64, drag.startTop + dy));
          host.style.top = top + 'px';
        }
      });
      handle.addEventListener('pointerup', function () {
        if (!drag) return;
        if (drag.moved) {
          try {
            var ls2 = (typeof rawLocalStorage !== 'undefined' && rawLocalStorage) || window.localStorage;
            ls2.setItem('px-panel-top', String(host.offsetTop));
          } catch (err) {}
        } else {
          var open = wrap.classList.toggle('open');
          handle.textContent = open ? '\u203a' : '\u2039';
        }
        drag = null;
      });
      wrap.appendChild(handle);
      var panel = document.createElement('div');
      panel.className = 'panel';
      var title = document.createElement('div');
      title.className = 'title';
      title.textContent = 'keke pro-xyz';
      panel.appendChild(title);
      var urlInput = document.createElement('input');
      urlInput.className = 'url';
      urlInput.type = 'text';
      urlInput.value = upstreamHref() || '';
      urlInput.setAttribute('aria-label', '現在のURL');
      urlInput.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter') return;
        var v = urlInput.value.trim();
        if (!v) return;
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
          v = (/\s/.test(v) || !/[.:]/.test(v))
            ? 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(v)
            : 'https://' + v;
        }
        location.href = toProxy(v);
      });
      setInterval(function () {
        if (root.activeElement !== urlInput) {
          var href = upstreamHref();
          if (href && urlInput.value !== href) urlInput.value = href;
        }
      }, 1000);
      panel.appendChild(urlInput);
      var shareBtn = document.createElement('button');
      shareBtn.className = 'item';
      shareBtn.textContent = '共有リンクをコピー';
      shareBtn.addEventListener('click', function () {
        var href = upstreamHref();
        if (!href || !rawFetch) return;
        shareBtn.disabled = true;
        rawFetch(CURRENT + '/__share', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: href }),
          credentials: 'same-origin',
        })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            var link = location.origin + d.path;
            shareLink = link;
            qrBtn.style.display = '';
            function done() {
              shareBtn.textContent = 'コピーした';
              setTimeout(function () { shareBtn.textContent = '共有リンクをコピー'; shareBtn.disabled = false; }, 2000);
            }
            function fallback() {
              window.prompt('共有リンク', link);
              shareBtn.disabled = false;
            }
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(link).then(done, fallback);
            } else {
              fallback();
            }
          })
          .catch(function () { shareBtn.disabled = false; });
      });
      panel.appendChild(shareBtn);
      var shareLink = null;
      var qrBtn = document.createElement('button');
      qrBtn.className = 'item';
      qrBtn.textContent = '共有リンクのQRコード';
      qrBtn.style.display = 'none';
      var qrImg = document.createElement('img');
      qrImg.style.cssText = 'display:none;width:160px;height:160px;margin:8px auto;background:#fff;border-radius:8px;';
      qrBtn.addEventListener('click', function () {
        if (!shareLink) return;
        qrImg.src = '/__qr?text=' + encodeURIComponent(shareLink);
        qrImg.style.display = qrImg.style.display === 'block' ? 'none' : 'block';
      });
      panel.appendChild(qrBtn);
      panel.appendChild(qrImg);
      var home = document.createElement('button');
      home.className = 'item';
      home.textContent = 'ホームへ戻る';
      home.addEventListener('click', function () { location.href = CURRENT + '/'; });
      panel.appendChild(home);
      var label = document.createElement('div');
      label.className = 'label';
      label.textContent = 'このページを別のバージョンで開く';
      panel.appendChild(label);
      [['現行', ''], ['SWベータ', '/sw']].forEach(function (v) {
        var b = document.createElement('button');
        b.className = 'item';
        b.textContent = v[0] + (v[1] === CURRENT ? '（今ここ）' : '');
        if (v[1] === CURRENT) b.disabled = true;
        b.addEventListener('click', function () {
          var cur = parseProxyPath(location.pathname) || rememberedUpstream;
          if (!cur) return;
          location.href = v[1] + '/p/' + b64e(cur.origin) + cur.rest + location.search + location.hash;
        });
        panel.appendChild(b);
      });
      var favLabel = document.createElement('div');
      favLabel.className = 'label';
      favLabel.textContent = 'お気に入り';
      panel.appendChild(favLabel);
      var favBox = document.createElement('div');
      panel.appendChild(favBox);
      function favStorage() {
        try { return (typeof rawLocalStorage !== 'undefined' && rawLocalStorage) || window.localStorage; }
        catch (e) { return null; }
      }
      function loadFavs() {
        try {
          var list = JSON.parse(favStorage().getItem('px-favorites') || '[]');
          return Array.isArray(list) ? list : [];
        } catch (e) { return []; }
      }
      function renderFavs() {
        favBox.textContent = '';
        loadFavs().forEach(function (fav) {
          var b = document.createElement('button');
          b.className = 'item';
          b.textContent = fav.name || fav.url;
          b.addEventListener('click', function () {
            location.href = (fav.go || '/go') + '?u=' +
              btoa(fav.url).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
          });
          favBox.appendChild(b);
        });
      }
      renderFavs();
      var favAdd = document.createElement('button');
      favAdd.className = 'item';
      favAdd.textContent = 'このページを追加';
      favAdd.addEventListener('click', function () {
        var href = upstreamHref();
        if (!href) return;
        var list = loadFavs().filter(function (fav) { return fav.url !== href; });
        var name = document.title || href;
        list.push({ name: name, url: href, go: CURRENT + '/go' });
        try { favStorage().setItem('px-favorites', JSON.stringify(list)); } catch (e) {}
        renderFavs();
        favAdd.textContent = '追加した';
        setTimeout(function () { favAdd.textContent = 'このページを追加'; }, 2000);
      });
      panel.appendChild(favAdd);
      var uaLabel = document.createElement('div');
      uaLabel.className = 'label';
      uaLabel.textContent = '表示';
      panel.appendChild(uaLabel);
      var uaBtn = document.createElement('button');
      uaBtn.className = 'item';
      var uaMode = (/(?:^|;\s*)px-ua=(desktop|mobile)/.exec(document.cookie) || [])[1] || 'auto';
      uaBtn.textContent = uaMode === 'desktop' ? 'スマホ表示に切り替え'
        : uaMode === 'mobile' ? '端末に合わせる'
        : 'PC表示に切り替え';
      uaBtn.addEventListener('click', function () {
        var next = uaMode === 'auto' ? 'desktop' : uaMode === 'desktop' ? 'mobile' : 'auto';
        document.cookie = 'px-ua=' + next + '; path=/; max-age=31536000';
        location.reload();
      });
      panel.appendChild(uaBtn);
      var reportLabel = document.createElement('div');
      reportLabel.className = 'label';
      reportLabel.textContent = '困ったとき';
      panel.appendChild(reportLabel);
      var reportBtn = document.createElement('button');
      reportBtn.className = 'item';
      reportBtn.textContent = 'このサイト非対応を報告';
      reportBtn.addEventListener('click', function () {
        var href = upstreamHref();
        if (!href || !rawFetch) return;
        reportBtn.disabled = true;
        rawFetch(CURRENT + '/__report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: href, errors: pxErrors.concat(pxVideoLog, videoState()) }),
          credentials: 'same-origin',
        })
          .then(function (r) {
            if (!r.ok) throw new Error('report failed');
            reportBtn.textContent = '報告した。ありがとう';
            setTimeout(function () {
              reportBtn.textContent = 'このサイト非対応を報告';
              reportBtn.disabled = false;
            }, 3000);
          })
          .catch(function () { reportBtn.disabled = false; });
      });
      panel.appendChild(reportBtn);
      var buildLine = document.createElement('div');
      buildLine.textContent = 'KPX-20261215.26';
      buildLine.style.cssText = 'font-size:10px;color:#999;padding:8px 14px 2px;';
      panel.appendChild(buildLine);
      wrap.appendChild(panel);
      root.appendChild(wrap);
      document.body.appendChild(host);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
    else build();
  });

  // integrity プロパティ経由の設定も落とす（SWベータのみ）
  guard(function () {
    ['HTMLScriptElement', 'HTMLLinkElement'].forEach(function (ctor) {
      if (typeof window[ctor] === 'undefined') return;
      try {
        Object.defineProperty(window[ctor].prototype, 'integrity', {
          configurable: true,
          enumerable: true,
          get: function () { return ''; },
          set: function () {},
        });
      } catch (e) { /* 諦める */ }
    });
  });

  // Service Worker 登録（SWベータのみ。サイト自身のSWは競合するので遮断する）
  guard(function () {
    if (!('serviceWorker' in navigator)) return;
    var container = navigator.serviceWorker;
    var origRegister = container.register.bind(container);
    container.register = function (scriptURL, options) {
      var u;
      try { u = new URL(scriptURL, location.href); } catch (e) { return origRegister(scriptURL, options); }
      if (u.pathname === '/sw/sw.js') return origRegister(scriptURL, options);
      return Promise.resolve({
        scope: u.href,
        active: null,
        installing: null,
        waiting: null,
        addEventListener: function () {},
        removeEventListener: function () {},
        update: function () { return Promise.resolve(); },
        unregister: function () { return Promise.resolve(true); },
      });
    };
    container.getRegistration = function () { return Promise.resolve(undefined); };
    container.getRegistrations = function () { return Promise.resolve([]); };
    try {
      Object.defineProperty(container, 'controller', {
        configurable: true,
        get: function () { return null; },
      });
    } catch (e) { /* 諦める */ }
    origRegister('/sw/sw.js', { scope: '/sw/' }).catch(function () {});
    // SWに上流オリジンを伝える（アドレスバーからプレフィックスを外したため）
    function tellUpstream() {
      // container.controller はサイト向けに null 偽装しているので、登録側から取る
      if (!container.ready) return;
      container.ready.then(function (reg) {
        try {
          var up = upstream();
          var target = reg && (reg.active || reg.installing || reg.waiting);
          if (up && target) target.postMessage({ type: 'px-upstream', origin: up.origin });
        } catch (e) { /* 諦める */ }
      }).catch(function () {});
    }
    tellUpstream();
    container.addEventListener('controllerchange', tellUpstream);
    setTimeout(tellUpstream, 1000);
  });
})();
