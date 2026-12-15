// build 20261215-1
'use strict';
// 共有リンク: nanoid -> URL の対応を Firestore (shares コレクション) に保存する。
// 短縮URLの形式は /<バージョン>/p/<nanoid>（現行は /p/<nanoid>）。
// firebaseConfig は公開してよい値（本人の指示でそのまま書いている）。

const crypto = require('crypto');

const firebaseConfig = {
  apiKey: 'AIzaSyBjQWOa8y2UWgL81HvmEv_yiTCtTbk4cxU',
  authDomain: 'keke-dev.firebaseapp.com',
  databaseURL: 'https://keke-dev-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'keke-dev',
  storageBucket: 'keke-dev.firebasestorage.app',
  messagingSenderId: '131535510066',
  appId: '1:131535510066:web:8f8b7fac5aef71aca23a2b',
  measurementId: 'G-EGS7LE2Z44',
};

const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/(default)/documents`;
const SHARE_ID_RE = /^[A-Za-z0-9_-]{10,21}$/;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

function nanoid(size = 21) {
  const bytes = crypto.randomBytes(size);
  let id = '';
  for (let i = 0; i < size; i++) id += ALPHABET[bytes[i] & 63];
  return id;
}

const cache = new Map();
const byUrl = new Map(); // url + version -> id（同じURLは同じ共有リンクにする）

async function findShare(url, version) {
  const key = (version || '') + '\n' + url;
  if (byUrl.has(key)) return byUrl.get(key);
  const res = await fetch(`${FIRESTORE_BASE}:runQuery?key=${firebaseConfig.apiKey}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'shares' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'url' },
            op: 'EQUAL',
            value: { stringValue: url },
          },
        },
        limit: 10,
      },
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) return null; // 検索に失敗したら新規作成に回す
  const rows = await res.json();
  for (const row of rows || []) {
    const doc = row && row.document;
    if (!doc || !doc.name) continue;
    const v = doc.fields && doc.fields.version && doc.fields.version.stringValue;
    if ((v || '') !== (version || '')) continue;
    const id = doc.name.split('/').pop();
    if (SHARE_ID_RE.test(id)) {
      byUrl.set(key, id);
      cache.set(id, url);
      return id;
    }
  }
  return null;
}

async function createShare(url, version) {
  const existing = await findShare(url, version).catch(() => null);
  if (existing) return existing;
  // IDは10文字から。枯渇して衝突が続いたら1文字ずつ増やす。
  for (let size = 10; size <= 21; size++) {
   for (let attempt = 0; attempt < 3; attempt++) {
    const id = nanoid(size);
    const res = await fetch(
      `${FIRESTORE_BASE}/shares?documentId=${id}&key=${firebaseConfig.apiKey}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fields: {
            url: { stringValue: url },
            version: { stringValue: version || '' },
            createdAt: { timestampValue: new Date().toISOString() },
          },
        }),
        signal: AbortSignal.timeout(30000),
      }
    );
    if (res.status === 409) continue; // ID衝突。作り直す
    if (!res.ok) throw new Error(`firestore create failed: ${res.status}`);
    cache.set(id, url);
    byUrl.set((version || '') + '\n' + url, id);
    return id;
   }
  }
  throw new Error('firestore create failed: id collision');
}

async function getShare(id) {
  if (!SHARE_ID_RE.test(id)) return null;
  if (cache.has(id)) return cache.get(id);
  const res = await fetch(`${FIRESTORE_BASE}/shares/${id}?key=${firebaseConfig.apiKey}`, {
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`firestore get failed: ${res.status}`);
  const doc = await res.json();
  const url = doc && doc.fields && doc.fields.url && doc.fields.url.stringValue;
  if (!url) return null;
  cache.set(id, url);
  return url;
}

// 「このサイト非対応」の報告。送信日時とURLを reports コレクションに入れる。
async function createReport(url, version, errors) {
  const res = await fetch(`${FIRESTORE_BASE}/reports?key=${firebaseConfig.apiKey}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      fields: {
        url: { stringValue: url },
        version: { stringValue: version || '' },
        createdAt: { timestampValue: new Date().toISOString() },
        errors: {
          arrayValue: {
            values: (errors || []).map((e) => ({ stringValue: e })),
          },
        },
      },
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`firestore report failed: ${res.status}`);
}

async function listReports(limit) {
  const res = await fetch(`${FIRESTORE_BASE}:runQuery?key=${firebaseConfig.apiKey}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'reports' }],
        orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
        limit: limit || 100,
      },
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`firestore listReports failed: ${res.status}`);
  const rows = await res.json();
  return rows
    .filter((row) => row.document)
    .map((row) => {
      const f = row.document.fields || {};
      return {
        url: (f.url || {}).stringValue || '',
        version: (f.version || {}).stringValue || '',
        createdAt: (f.createdAt || {}).timestampValue || '',
        errors: (((f.errors || {}).arrayValue || {}).values || []).map((v) => v.stringValue || ''),
      };
    });
}

module.exports = { createShare, getShare, createReport, listReports, SHARE_ID_RE };
