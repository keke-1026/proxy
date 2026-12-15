// KPX-20261215.26
'use strict';
// ホームのツール置き場: yt-dlp で情報取得とダウンロード。
// バイナリは start.sh が /tmp/yt-dlp に置く。なければ 503。
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BIN = process.env.YTDLP_BIN || '/tmp/yt-dlp';

function validUrl(v) {
  try {
    const u = new URL(String(v || ''));
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : null;
  } catch {
    return null;
  }
}

function baseArgs() {
  const args = ['--no-playlist', '--no-warnings', '--socket-timeout', '20'];
  const proxy = process.env.UPSTREAM_PROXY;
  if (proxy) args.push('--proxy', proxy);
  if (fs.existsSync('/tmp/ffmpeg')) args.push('--ffmpeg-location', '/tmp/ffmpeg');
  return args;
}

function runInfo(url) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, [...baseArgs(), '-J', '--', url], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.stdout.on('data', (d) => { out += d; if (out.length > 8 * 1024 * 1024) child.kill('SIGKILL'); });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(err.trim().split('\n').pop() || 'yt-dlp failed'));
      try { resolve(JSON.parse(out)); } catch { reject(new Error('yt-dlp output parse failed')); }
    });
  });
}

function pickFormats(info) {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  return formats
    .filter((f) => f.format_id && (f.vcodec !== 'none' || f.acodec !== 'none'))
    .map((f) => ({
      id: String(f.format_id),
      ext: f.ext || '',
      note: f.format_note || '',
      resolution: f.resolution || (f.width && f.height ? `${f.width}x${f.height}` : ''),
      fps: f.fps || null,
      vcodec: f.vcodec || '',
      acodec: f.acodec || '',
      filesize: f.filesize || f.filesize_approx || null,
      tbr: f.tbr || null,
    }))
    .slice(-40);
}

function mount(app, sendError) {
  app.post('/__ytdlp/info', async (req, res) => {
    if (!fs.existsSync(BIN)) return sendError(res, 503, 'yt-dlp がまだ用意できていません。');
    const url = validUrl(req.body && req.body.url);
    if (!url) return sendError(res, 400, 'URLが正しくありません。');
    try {
      const info = await runInfo(url);
      res.json({
        title: info.title || '',
        uploader: info.uploader || info.channel || '',
        duration: info.duration || null,
        thumbnail: info.thumbnail || '',
        webpage_url: info.webpage_url || url,
        formats: pickFormats(info),
      });
    } catch (e) {
      sendError(res, 502, '情報を取得できませんでした: ' + String(e.message || e).slice(0, 200));
    }
  });

  app.get('/__ytdlp/dl', (req, res) => {
    if (!fs.existsSync(BIN)) return sendError(res, 503, 'yt-dlp がまだ用意できていません。');
    const url = validUrl(req.query.url);
    const format = String(req.query.format || 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/bestvideo+bestaudio/best');
    if (!url) return sendError(res, 400, 'URLが正しくありません。');
    if (!/^[\w+.\/\[\]=-]+$/.test(format)) return sendError(res, 400, 'フォーマット指定が正しくありません。');
    const name = String(req.query.name || 'download.mp4').replace(/[^\w.-]+/g, '_').slice(0, 80) || 'download.mp4';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-yt-'));
    const outTpl = path.join(dir, 'out.%(ext)s');
    const child = spawn(BIN, [...baseArgs(), '-f', format, '--merge-output-format', 'mp4', '-o', outTpl, '--', url],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', () => {});
    const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
    child.on('error', (e) => { cleanup(); sendError(res, 502, 'yt-dlp を起動できませんでした: ' + e.message); });
    child.on('close', (code) => {
      let file = null;
      try {
        const files = fs.readdirSync(dir).filter((f) => f.startsWith('out.'));
        if (files.length) file = path.join(dir, files[0]);
      } catch {}
      if (code !== 0 || !file) {
        const last = err.trim().split('\n').filter(Boolean).pop() || '';
        cleanup();
        return sendError(res, 502, 'ダウンロードできませんでした: ' + last.slice(0, 300));
      }
      const ext = path.extname(file) || '.mp4';
      const dlName = name.replace(/\.[^.]*$/, '') + ext;
      res.set({
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${dlName}"`,
        'content-length': fs.statSync(file).size,
        'cache-control': 'private, no-store',
      });
      const stream = fs.createReadStream(file);
      stream.pipe(res);
      stream.on('close', cleanup);
      res.on('close', cleanup);
    });
    res.on('close', () => { if (!res.writableFinished && child.exitCode === null) child.kill('SIGKILL'); });
  });
}

module.exports = { mount };
