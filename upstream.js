'use strict';
// 上流プロキシ: UPSTREAM_PROXY が設定されていると、指定バージョンの上流通信をそのプロキシ経由にする。
//   UPSTREAM_PROXY=socks5://127.0.0.1:1080        (wireproxy 経由で固定IPから出る場合)
//   UPSTREAM_PROXY=http://user:pass@host:port     (買ったIPプロキシの場合)
//   UPSTREAM_PROXY_VERSIONS=beta,sw               (通すバージョン。stable,beta,sw,v3.1 から選ぶ。初期値は beta,sw)
// 認証情報は環境変数だけに置き、コードやログには出さない。

const { HttpsProxyAgent } = require('https-proxy-agent');
const { HttpProxyAgent } = require('http-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

const RAW = process.env.UPSTREAM_PROXY || '';
const VERSIONS = new Set(
  (process.env.UPSTREAM_PROXY_VERSIONS || 'beta,sw').split(',').map((s) => s.trim()).filter(Boolean)
);

let agents = null;
let label = '';
if (RAW) {
  try {
    const u = new URL(RAW);
    label = `${u.protocol}//${u.host}`;
    if (u.protocol === 'socks5:' || u.protocol === 'socks5h:' || u.protocol === 'socks:') {
      const a = new SocksProxyAgent(RAW);
      agents = { 'http:': a, 'https:': a };
    } else if (u.protocol === 'http:' || u.protocol === 'https:') {
      agents = { 'http:': new HttpProxyAgent(RAW), 'https:': new HttpsProxyAgent(RAW) };
    } else {
      console.warn('[upstream] 対応していないプロキシ形式です:', u.protocol);
    }
  } catch {
    console.warn('[upstream] UPSTREAM_PROXY の形式が不正です');
  }
}

// そのバージョン・プロトコルで上流プロキシを使うなら Agent を、使わないなら undefined を返す
function agentFor(version, targetProtocol) {
  if (!agents || !VERSIONS.has(version)) return undefined;
  return agents[targetProtocol];
}

// プロキシ経由のとき、相手側で解決されてしまうローカル系ホスト名は塞ぐ
function isLocalHostname(hostname) {
  const h = String(hostname).toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal');
}

module.exports = { agentFor, isLocalHostname, enabled: !!agents, versions: [...VERSIONS], label };
