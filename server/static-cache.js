// 静态资源缓存与基于内容哈希的自动 ?v= 版本化（个人版与公用版共用）：
// - 启动时扫描 web/，并在运行期间通过 refreshIfChanged() 按文件 mtime + size + ino 自动感知变更（兼顾「只同步 web/ 不重启」）：
//   所有顶层 .js 共享一份按全量 JS 内容算出的 8 位 SHA-256（jsVersion，避免 ES module 依赖链出现版本错配或双实例）；
//   每个 .css / .webp / .png / .svg / voice-pack/*.mp3 按自身内容算 8 位 SHA-256。
// - 响应 HTML 与顶层 .js 时在内存中把 ?v= 自动改写成当前内容哈希（不改磁盘，兼容只读容器挂载）：
//   改了任何前端 JS/CSS 无需人工改号、也不必重启即可自动切到新哈希；旧哈希立即回落 no-cache，不会混发新旧模块强缓存一年。
// - 缓存策略：
//   * .html：no-cache（保留弱 ETag 协商 304）
//   * 带 ?v= 且与当前内容哈希匹配（或未启用 manifest）的静态资产：public, max-age=31536000, immutable
//   * 不带 ?v= 或 ?v= 已过期的 .js/.css/静态资产：no-cache（防止陈旧 URL 被浏览器/CDN 强缓存一年）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const HASHED_ASSET_RE = /\.(?:js|css|webp|png|svg)$/i;
const TRACKED_TOP_RE = /\.(?:html|js|css|webp|png|svg)$/i;
const CACHEABLE_ASSET_RE = /\.(?:js|css|webp|png|jpg|jpeg|svg|mp3|m4a|woff2?)$/i;
const DEFAULT_REFRESH_MS = 1000;

export function requestedAssetVersion(req) {
  const qv = req?.query?.v;
  if (typeof qv === 'string' && qv.trim()) return qv.trim();
  const raw = String(req?.originalUrl || req?.url || '');
  const m = /[?&]v=([^&#]+)/.exec(raw);
  return m ? decodeURIComponent(m[1]).trim() : '';
}

export function hasAssetVersion(req) {
  return Boolean(requestedAssetVersion(req));
}

export function applyStaticCacheHeaders(res, filePath, req = res?.req, { expectedVersion = '' } = {}) {
  const file = String(filePath || '');
  if (/\.html$/i.test(file)) {
    res.setHeader('Cache-Control', 'no-cache');
    return;
  }
  if (CACHEABLE_ASSET_RE.test(file)) {
    const reqVer = requestedAssetVersion(req);
    if (reqVer) {
      if (expectedVersion && reqVer !== expectedVersion) {
        res.setHeader('Cache-Control', 'no-cache');
        return;
      }
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return;
    }
    if (/\.(js|css)$/i.test(file)) {
      res.setHeader('Cache-Control', 'no-cache');
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=14400');
  }
}

function shortHash(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

function safeStat(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function sameStat(a, b) {
  return Boolean(a && b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino);
}

function isTrackedRel(rel) {
  if (!rel) return false;
  if (!rel.includes('/')) return TRACKED_TOP_RE.test(rel);
  return /^voice-pack\/[^/]+\.mp3$/i.test(rel);
}

export function createWebAssets(webRoot, { refreshIntervalMs = DEFAULT_REFRESH_MS, now = () => Date.now(), onScan = null } = {}) {
  const root = path.resolve(webRoot);
  const vpDir = path.join(root, 'voice-pack');
  const fileHashes = new Map(); // relPath (posix, e.g. 'styles.css', 'voice-pack/next-1.mp3') -> 8-hex hash
  const fileStats = new Map(); // relPath -> { mtimeMs, size, ino }（含 .html 与所有受追踪资产）
  const htmlCache = new Map();
  const jsCache = new Map();
  let rootDirStat = null;
  let vpDirStat = null;
  let jsVersion = '00000000';
  let lastCheckedAt = 0;
  let nextHtmlHandlerId = 1;

  function scanAll() {
    fileHashes.clear();
    fileStats.clear();
    htmlCache.clear();
    jsCache.clear();
    const jsEntries = [];

    const rStat = safeStat(root);
    rootDirStat = rStat?.isDirectory() ? { mtimeMs: rStat.mtimeMs, size: rStat.size, ino: rStat.ino } : null;
    if (rootDirStat) {
      const entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (!ent.isFile() || !TRACKED_TOP_RE.test(ent.name)) continue;
        const full = path.join(root, ent.name);
        const st = safeStat(full);
        if (!st || !st.isFile()) continue;
        fileStats.set(ent.name, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino });
        if (!HASHED_ASSET_RE.test(ent.name)) continue;
        const h = shortHash(fs.readFileSync(full));
        fileHashes.set(ent.name, h);
        if (/\.js$/i.test(ent.name)) jsEntries.push(`${ent.name}:${h}`);
      }
    }

    const vStat = safeStat(vpDir);
    vpDirStat = vStat?.isDirectory() ? { mtimeMs: vStat.mtimeMs, size: vStat.size, ino: vStat.ino } : null;
    if (vpDirStat) {
      const vpEntries = fs.readdirSync(vpDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of vpEntries) {
        if (!ent.isFile() || !/\.mp3$/i.test(ent.name)) continue;
        const full = path.join(vpDir, ent.name);
        const st = safeStat(full);
        if (!st || !st.isFile()) continue;
        const rel = `voice-pack/${ent.name}`;
        fileStats.set(rel, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino });
        fileHashes.set(rel, shortHash(fs.readFileSync(full)));
      }
    }

    jsVersion = jsEntries.length
      ? shortHash(Buffer.from(jsEntries.join('\n'), 'utf8'))
      : '00000000';
    lastCheckedAt = now();
    if (typeof onScan === 'function') onScan();
  }

  function hasAnyChange() {
    const rStat = safeStat(root);
    const curRoot = rStat?.isDirectory() ? { mtimeMs: rStat.mtimeMs, size: rStat.size, ino: rStat.ino } : null;
    if (Boolean(curRoot) !== Boolean(rootDirStat) || (curRoot && !sameStat(curRoot, rootDirStat))) return true;

    const vStat = safeStat(vpDir);
    const curVp = vStat?.isDirectory() ? { mtimeMs: vStat.mtimeMs, size: vStat.size, ino: vStat.ino } : null;
    if (Boolean(curVp) !== Boolean(vpDirStat) || (curVp && !sameStat(curVp, vpDirStat))) return true;

    for (const [rel, prev] of fileStats) {
      const st = safeStat(path.join(root, rel));
      if (!st || !st.isFile() || !sameStat(st, prev)) return true;
    }
    return false;
  }

  function hasJsGraphChange() {
    const rStat = safeStat(root);
    const curRoot = rStat?.isDirectory() ? { mtimeMs: rStat.mtimeMs, size: rStat.size, ino: rStat.ino } : null;
    if (Boolean(curRoot) !== Boolean(rootDirStat) || (curRoot && !sameStat(curRoot, rootDirStat))) return true;

    for (const [rel, prev] of fileStats) {
      if (rel !== 'mascot.webp' && (rel.includes('/') || !/\.js$/i.test(rel))) continue;
      const st = safeStat(path.join(root, rel));
      if (!st || !st.isFile() || !sameStat(st, prev)) return true;
    }
    return false;
  }

  function singleFileChanged(rel) {
    const prev = fileStats.get(rel);
    if (!prev && !isTrackedRel(rel)) return false;
    const st = safeStat(path.join(root, rel));
    if (!prev) return Boolean(st?.isFile());
    return !st || !st.isFile() || !sameStat(st, prev);
  }

  function refreshIfChanged({ force = false, rel = '', jsGraph = false } = {}) {
    const t = now();
    const touched = (rel ? singleFileChanged(rel) : false) || (jsGraph && hasJsGraphChange());
    if (!force && !touched && refreshIntervalMs > 0 && lastCheckedAt > 0 && t - lastCheckedAt < refreshIntervalMs) {
      return false;
    }
    if (touched || hasAnyChange()) {
      scanAll();
      return true;
    }
    lastCheckedAt = t;
    return false;
  }

  scanAll();

  function versionOf(relPath) {
    const clean = String(relPath || '').replace(/^\/+/, '');
    if (!clean) return '';
    const isTopJs = !clean.includes('/') && /\.js$/i.test(clean);
    refreshIfChanged({ rel: clean, jsGraph: isTopJs });
    if (isTopJs && fileHashes.has(clean)) return jsVersion;
    return fileHashes.get(clean) || '';
  }

  function versionOfFile(absPath) {
    const rel = path.relative(root, path.resolve(absPath)).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) return '';
    return versionOf(rel);
  }

  function urlOf(urlPath) {
    const clean = String(urlPath || '').split('?')[0];
    const v = versionOf(clean);
    return v ? `${clean}?v=${v}` : clean;
  }

  function rewriteHtml(rawHtml, { extraHead = '' } = {}) {
    refreshIfChanged();
    const head = typeof extraHead === 'function' ? extraHead() : String(extraHead || '');
    let html = String(rawHtml || '');
    if (head && html.includes('</head>')) {
      html = html.replace('</head>', `    ${head}\n  </head>`);
    }
    return html.replace(
      /((?:src|href)=["']\/)([^"'?#]+\.(?:js|css|webp|png|svg))(?:\?[^"']*)?(["'])/g,
      (full, prefix, rel, quote) => {
        const v = (!rel.includes('/') && /\.js$/i.test(rel) && fileHashes.has(rel))
          ? jsVersion
          : (fileHashes.get(rel) || '');
        return v ? `${prefix}${rel}?v=${v}${quote}` : full;
      },
    );
  }

  function rewriteJs(rawJs, fileName = '') {
    refreshIfChanged({ rel: fileName });
    let out = String(rawJs || '');
    if (fileName === 'boot.js') {
      out = out.replace(/\bconst VERSION = [^;]+;/, `const VERSION = ${JSON.stringify(jsVersion)};`);
    }
    out = out.replace(
      /(\bfrom\s+['"]\.\/)([^'"]+\.js)(?:\?v=[^'"]*)?(['"])/g,
      (full, prefix, rel, quote) => (fileHashes.has(rel) ? `${prefix}${rel}?v=${jsVersion}${quote}` : full),
    );
    out = out.replace(
      /(\bimport\(\s*['"]\.\/)([^'"]+\.js)(?:\?v=[^'"]*)?(['"]\s*\))/g,
      (full, prefix, rel, tail) => (fileHashes.has(rel) ? `${prefix}${rel}?v=${jsVersion}${tail}` : full),
    );
    const mascotV = fileHashes.get('mascot.webp') || '';
    if (mascotV) {
      out = out.replace(
        /(['"])\/mascot\.webp(?:\?v=[^'"]*)?\1/g,
        `$1/mascot.webp?v=${mascotV}$1`,
      );
    }
    return out;
  }

  function sendHtml(fileName, { extraHead = '' } = {}) {
    const cacheKey = typeof extraHead === 'function'
      ? `${fileName}\0fn#${nextHtmlHandlerId++}`
      : `${fileName}\0${extraHead}`;
    return (req, res) => {
      try {
        refreshIfChanged({ force: true });
        let entry = htmlCache.get(cacheKey);
        if (!entry) {
          const raw = fs.readFileSync(path.join(root, fileName), 'utf8');
          const html = rewriteHtml(raw, { extraHead });
          const etag = `W/"${crypto.createHash('sha256').update(html).digest('hex').slice(0, 16)}"`;
          entry = { html, etag };
          htmlCache.set(cacheKey, entry);
        }
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('ETag', entry.etag);
        if (String(req.headers['if-none-match'] || '').trim() === entry.etag) return res.status(304).end();
        return res.type('text/html; charset=utf-8').send(entry.html);
      } catch {
        res.setHeader('Cache-Control', 'no-cache');
        return res.sendFile(path.join(root, fileName));
      }
    };
  }

  function serveVersionedJs(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const m = /^\/([\w.-]+\.js)$/.exec(req.path || '');
    if (!m) return next();
    const fileName = m[1];
    // 检查整个 JS 依赖图（root dir + 顶层 .js + mascot.webp）与缓存命中，杜绝「不重启同步 web/」后 0ms 窗口内混发新旧模块
    refreshIfChanged({ force: !jsCache.has(fileName), rel: fileName, jsGraph: true });
    if (!fileHashes.has(fileName)) return next();
    let entry = jsCache.get(fileName);
    if (!entry) {
      const raw = fs.readFileSync(path.join(root, fileName), 'utf8');
      const body = rewriteJs(raw, fileName);
      const etag = `W/"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
      entry = { body, etag };
      jsCache.set(fileName, entry);
    }
    applyStaticCacheHeaders(res, fileName, req, { expectedVersion: jsVersion });
    res.setHeader('ETag', entry.etag);
    if (String(req.headers['if-none-match'] || '').trim() === entry.etag) return res.status(304).end();
    res.type('application/javascript; charset=utf-8');
    if (req.method === 'HEAD') return res.end();
    return res.send(entry.body);
  }

  return {
    root,
    get jsVersion() {
      refreshIfChanged({ jsGraph: true });
      return jsVersion;
    },
    refreshIfChanged,
    versionOf,
    versionOfFile,
    urlOf,
    rewriteHtml,
    rewriteJs,
    sendHtml,
    serveVersionedJs,
  };
}
