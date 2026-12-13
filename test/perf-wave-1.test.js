// 第一波性能与体验优化单测（P0-1 ~ P0-5, P1-1, P1-4 + 个人版 5090 异步预热与冷启兜底）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import express from 'express';
import { createCompressionMiddleware, pickEncoding } from '../server/http-compress.js';
import { applyStaticCacheHeaders, createWebAssets, hasAssetVersion } from '../server/static-cache.js';
import { createPublicApp } from '../server/public/app.js';
import { createMemberStore, parseVaultKey } from '../server/public/members.js';
import { buildPrompt, createBrain } from '../server/public/brain.js';
import { createVoice } from '../server/public/voice.js';
import { createPodcastStats } from '../server/public/podcast-stats.js';
import { createVoicePack, VOICE_PACK_LINES, applyPersonalColdFallback } from '../server/voice-pack.js';
import { parseGpuctlStatus, wakeIfIdle, isIdleReady, isColdForFallback, ensureLane, stream as pc5090Stream, resetWakeStateForTest } from '../server/tts/pc5090.js';
import { startSlotServer } from '../server/ncm-shared.js';
import { createPodcastStore, audioMimeType, PODCAST_SCHEDULE_NOTE } from '../server/podcasts.js';
import { concatFinalAudio } from '../server/podcast-tts.js';
import { HubError } from '../server/public/hub-client.js';

const KEY = parseVaultKey('22'.repeat(32));
const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const WEB_ROOT = path.join(ROOT, 'web');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-wave1-'));

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => { server.closeAllConnections?.(); server.close(); },
      });
    });
  });
}

function makeFakeHub() {
  const members = new Map();
  const devices = new Map();
  const claims = new Map();
  let forgetCalls = 0;
  let consumeCalls = 0;
  return {
    members,
    devices,
    claims,
    get forgetCalls() { return forgetCalls; },
    get consumeCalls() { return consumeCalls; },
    addMember(id, extra = {}) {
      members.set(id, { id, name: '小王', status: 'active', daily_total: 50, used: 0, max_devices: 3, devices: 1, expires: '2027-01-01', ...extra });
    },
    bindToken(token, id) {
      devices.set(token, { id, device_id: `dev_${token.slice(-4)}` });
    },
    async verify(token) {
      const d = devices.get(token);
      if (!d) throw new HubError(403, 'invalid');
      const m = members.get(d.id);
      if (!m || m.status !== 'active') throw new HubError(403, m?.status || 'invalid');
      return { device_id: d.device_id, member: { ...m, remaining: Math.max(0, m.daily_total - m.used) } };
    },
    forget() { forgetCalls += 1; },
    async redeemClaim(claim) {
      const c = claims.get(claim);
      if (!c) throw new HubError(403, 'invalid');
      if (c.expired) throw new HubError(403, 'claim_expired');
      if (c.status !== 'approved') return { status: c.status };
      const token = `dev-tok-${claim}`;
      devices.set(token, { id: c.mid, device_id: `dev_${claim}` });
      const m = members.get(c.mid);
      return { status: 'approved', device_token: token, member: { ...m, remaining: Math.max(0, m.daily_total - m.used) } };
    },
    async consume(id) {
      consumeCalls += 1;
      const m = members.get(id);
      if (!m || m.used >= m.daily_total) throw new HubError(429, 'quota');
      m.used += 1;
      return { remaining: m.daily_total - m.used };
    },
    async states() { return { members: [...members.values()].map((m) => ({ id: m.id, status: m.status })) }; },
    async report() {},
  };
}

test('P0-1：静态资源缓存策略、原生 br/gzip 压缩、mascot.webp 瘦身与全站 ?v= 资产防漏检', async () => {
  assert.equal(pickEncoding('gzip, deflate, br'), 'br');
  assert.equal(pickEncoding('gzip, deflate'), 'gzip');
  assert.equal(pickEncoding('identity'), '');
  assert.equal(hasAssetVersion({ query: { v: '68' } }), true);
  assert.equal(hasAssetVersion({ url: '/public.js?v=68' }), true);
  assert.equal(hasAssetVersion({ url: '/public.js' }), false);

  // mascot.webp 存在且远小于 90KB PNG
  const webpStat = fs.statSync(path.join(WEB_ROOT, 'mascot.webp'));
  const pngStat = fs.statSync(path.join(WEB_ROOT, 'mascot.png'));
  assert.ok(webpStat.size > 1000 && webpStat.size < 20_000, `mascot.webp 体积应 < 20KB，当前 ${webpStat.size}`);
  assert.ok(webpStat.size < pngStat.size * 0.25, 'mascot.webp 应至少减重 75%');

  // 扫描 web/*.html 与 web/*.js：所有本地 .js / .css 引用都带 ?v=，且 styles.css 版本一致
  const htmlFiles = fs.readdirSync(WEB_ROOT).filter((f) => f.endsWith('.html'));
  const styleVersions = new Map();
  for (const file of htmlFiles) {
    const html = fs.readFileSync(path.join(WEB_ROOT, file), 'utf8');
    for (const m of html.matchAll(/(?:src|href)=["'](\/[^"']+\.(?:js|css)(?:\?[^"']*)?)["']/g)) {
      const ref = m[1];
      assert.match(ref, /\?v=[^&#]+/, `${file} 里存在未带 ?v= 的静态资源：${ref}`);
      if (ref.startsWith('/styles.css')) styleVersions.set(file, ref);
    }
  }
  assert.equal(new Set(styleVersions.values()).size, 1, `各 HTML 页 styles.css 版本应统一：${JSON.stringify([...styleVersions])}`);

  const jsFiles = fs.readdirSync(WEB_ROOT).filter((f) => f.endsWith('.js'));
  for (const file of jsFiles) {
    const src = fs.readFileSync(path.join(WEB_ROOT, file), 'utf8');
    for (const m of src.matchAll(/\bfrom\s+['"](\.\/[^'"]+\.js(?:\?[^'"]*)?)['"]/g)) {
      assert.match(m[1], /\?v=[^&#]+/, `${file} 里静态 import 未带 ?v=：${m[1]}`);
    }
    for (const m of src.matchAll(/\bimport\(\s*['"](\.\/[^'"]+\.js(?:\?[^'"]*)?)['"]\s*\)/g)) {
      assert.match(m[1], /\?v=[^&#]+/, `${file} 里动态 import 未带 ?v=：${m[1]}`);
    }
  }

  // 原生压缩中间件：大文本压缩、小响应跳过、SSE 跳过、音频二进制跳过
  const app = express();
  app.use(createCompressionMiddleware());
  app.get('/big.json', (_req, res) => res.json({ data: 'x'.repeat(4000) }));
  app.get('/small.json', (_req, res) => res.json({ ok: true }));
  app.get('/audio.mp3', (_req, res) => res.type('audio/mpeg').send(Buffer.alloc(3000, 1)));
  app.get('/sse', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${'a'.repeat(2000)}\n\n`);
    res.end();
  });
  app.use(express.static(WEB_ROOT, { setHeaders: (res, p) => applyStaticCacheHeaders(res, p) }));
  const srv = await listen(app);
  try {
    const rawGet = (p, headers = {}) => new Promise((resolve, reject) => {
      const req = http.request(`${srv.base}${p}`, { headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });

    const brRes = await rawGet('/big.json', { 'Accept-Encoding': 'br, gzip' });
    assert.equal(brRes.headers['content-encoding'], 'br');
    assert.match(String(brRes.headers.vary || ''), /Accept-Encoding/i);
    assert.equal(JSON.parse(zlib.brotliDecompressSync(brRes.buf).toString('utf8')).data.length, 4000);

    const gzRes = await rawGet('/big.json', { 'Accept-Encoding': 'gzip' });
    assert.equal(gzRes.headers['content-encoding'], 'gzip');
    assert.equal(JSON.parse(zlib.gunzipSync(gzRes.buf).toString('utf8')).data.length, 4000);

    const smallRes = await rawGet('/small.json', { 'Accept-Encoding': 'br, gzip' });
    assert.equal(smallRes.headers['content-encoding'], undefined);

    const audioRes = await rawGet('/audio.mp3', { 'Accept-Encoding': 'br, gzip' });
    assert.equal(audioRes.headers['content-encoding'], undefined);

    const sseRes = await rawGet('/sse', { 'Accept-Encoding': 'br, gzip' });
    assert.equal(sseRes.headers['content-encoding'], undefined);
    assert.match(sseRes.buf.toString('utf8'), /^data: a{2000}/);

    const verCss = await rawGet('/styles.css?v=33', { 'Accept-Encoding': 'gzip' });
    assert.equal(verCss.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(verCss.headers['content-encoding'], 'gzip');

    const unvCss = await rawGet('/styles.css', { 'Accept-Encoding': 'gzip' });
    assert.equal(unvCss.headers['cache-control'], 'no-cache');

    const htmlRes = await rawGet('/apply.html', { 'Accept-Encoding': 'gzip' });
    assert.equal(htmlRes.headers['cache-control'], 'no-cache');
  } finally {
    srv.close();
  }

  // 内容哈希自动版本化：改任意 CSS / JS 内容后 ?v= 自动变化，预加载与模块 import 同源一致，过期 ?v= 自动回落 no-cache
  const copyWeb = path.join(tmpDir(), 'web-copy');
  fs.mkdirSync(copyWeb, { recursive: true });
  fs.writeFileSync(path.join(copyWeb, 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="/styles.css?v=1" /></head><body><script src="/boot.js?v=1" type="module"></script></body></html>');
  fs.writeFileSync(path.join(copyWeb, 'styles.css'), 'body { color: #111; }');
  fs.writeFileSync(path.join(copyWeb, 'boot.js'), 'const VERSION = 1;\nimport(`./public.js?v=${VERSION}`);\n');
  fs.writeFileSync(path.join(copyWeb, 'public.js'), "import { x } from './ui.js?v=1';\nexport const y = x;\n");
  fs.writeFileSync(path.join(copyWeb, 'ui.js'), 'export const x = 1;\n');

  const a1 = createWebAssets(copyWeb);
  const cssV1 = a1.versionOf('styles.css');
  const jsV1 = a1.jsVersion;
  assert.match(cssV1, /^[a-f0-9]{8}$/);
  assert.match(jsV1, /^[a-f0-9]{8}$/);
  assert.equal(a1.urlOf('/public.js'), `/public.js?v=${jsV1}`);
  const bootOut1 = a1.rewriteJs(fs.readFileSync(path.join(copyWeb, 'boot.js'), 'utf8'), 'boot.js');
  assert.ok(bootOut1.includes(`const VERSION = "${jsV1}";`), 'boot.js VERSION 必须自动同步为当前 JS 内容哈希');
  const pubOut1 = a1.rewriteJs(fs.readFileSync(path.join(copyWeb, 'public.js'), 'utf8'), 'public.js');
  assert.ok(pubOut1.includes(`./ui.js?v=${jsV1}`), 'JS import 必须自动改写为当前 JS 内容哈希');

  // 改 styles.css → 仅 styles.css 哈希变，JS 哈希不变
  fs.writeFileSync(path.join(copyWeb, 'styles.css'), 'body { color: #222; }');
  const a2 = createWebAssets(copyWeb);
  assert.notEqual(a2.versionOf('styles.css'), cssV1, '修改 CSS 内容后 ?v= 必须自动变化');
  assert.equal(a2.jsVersion, jsV1, '仅改 CSS 不应无故失效 JS 缓存');

  // 改 ui.js → 整套 JS 哈希自动变化（含 boot.js / public.js / 预加载）
  fs.writeFileSync(path.join(copyWeb, 'ui.js'), 'export const x = 2;\n');
  fs.writeFileSync(path.join(copyWeb, 'manifest.webmanifest'), '{"name":"Claudio"}\n');
  fs.mkdirSync(path.join(copyWeb, 'voice-pack'), { recursive: true });
  fs.writeFileSync(path.join(copyWeb, 'voice-pack', 'manifest.json'), '{"clips":[]}\n');
  let scanCount = 0;
  const a3 = createWebAssets(copyWeb, { onScan: () => { scanCount += 1; } });
  assert.equal(scanCount, 1, '初始化时只应扫描一次');
  assert.notEqual(a3.jsVersion, jsV1, '修改被依赖的 JS 模块后统一 jsVersion 必须自动变化');

  // 不在追踪范围的静态文件（如 manifest.webmanifest / voice-pack/manifest.json）不得触发全量重扫与清缓存
  assert.equal(a3.refreshIfChanged({ rel: 'manifest.webmanifest' }), false);
  assert.equal(a3.refreshIfChanged({ rel: 'voice-pack/manifest.json' }), false);
  assert.equal(a3.versionOf('manifest.webmanifest'), '');
  assert.equal(a3.versionOf('voice-pack/manifest.json'), '');
  assert.equal(scanCount, 1, '访问非追踪文件绝不能触发 scanAll 重扫或清缓存');

  // 过期 ?v= 回落 no-cache，且「只同步 web/ 不重启」时自动感知磁盘变更、重算哈希、清空缓存，绝不把新旧混杂模块按旧号强缓存一年
  const verApp = express();
  verApp.get('/', a3.sendHtml('index.html', { extraHead: () => `<link rel="modulepreload" href="${a3.urlOf('/public.js')}" />` }));
  verApp.use(a3.serveVersionedJs);
  verApp.use(express.static(copyWeb, { setHeaders: (res, p) => applyStaticCacheHeaders(res, p, res.req, { expectedVersion: a3.versionOfFile(p) }) }));
  const verSrv = await listen(verApp);
  try {
    const cssV3 = a3.versionOf('styles.css');
    const jsV3 = a3.jsVersion;
    const html3Res = await fetch(`${verSrv.base}/`);
    const etag3 = html3Res.headers.get('etag');
    const html3 = await html3Res.text();
    assert.ok(html3.includes(`/styles.css?v=${cssV3}`));
    assert.ok(html3.includes(`/boot.js?v=${jsV3}`));
    assert.ok(html3.includes(`/public.js?v=${jsV3}`));
    const scansBeforeUntrackedHttp = scanCount;
    const mfRes = await fetch(`${verSrv.base}/manifest.webmanifest`);
    assert.equal(mfRes.status, 200);
    const vpMfRes = await fetch(`${verSrv.base}/voice-pack/manifest.json`);
    assert.equal(vpMfRes.status, 200);
    assert.equal(scanCount, scansBeforeUntrackedHttp, 'HTTP 访问非追踪静态文件绝不触发全量重扫');
    const freshCss = await fetch(`${verSrv.base}/styles.css?v=${cssV3}`);
    assert.equal(freshCss.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const staleCss = await fetch(`${verSrv.base}/styles.css?v=${cssV1}`);
    assert.equal(staleCss.headers.get('cache-control'), 'no-cache');
    // 先把 public.js 预热进 jsCache，故意留 ui.js 未进 jsCache（模拟复核反例：改磁盘不重启后混发已缓存旧模块与冷读新模块）
    const freshJs = await fetch(`${verSrv.base}/public.js?v=${jsV3}`);
    assert.equal(freshJs.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.ok((await freshJs.text()).includes(`./ui.js?v=${jsV3}`));
    const staleJs = await fetch(`${verSrv.base}/public.js?v=${jsV1}`);
    assert.equal(staleJs.headers.get('cache-control'), 'no-cache');

    // 不重启 verSrv，在磁盘上直接修改 styles.css、已进 jsCache 的 public.js、以及冷模块 ui.js（改变内容长度确保 size+mtime 立即变化）
    fs.writeFileSync(path.join(copyWeb, 'styles.css'), 'body { color: #333; background: #fff; }\n');
    fs.writeFileSync(path.join(copyWeb, 'public.js'), "import { x } from './ui.js?v=1';\nexport const y = x + 100; /* live-v4 */\n");
    fs.writeFileSync(path.join(copyWeb, 'ui.js'), 'export const x = 42; /* live-v4 */\n');

    // 在还没请求 HTML 前直接打旧哈希静态资源：三者都必须立刻回落 no-cache 且返回新内容，绝不能拿旧号强缓存一年
    const oldCssAfterLive = await fetch(`${verSrv.base}/styles.css?v=${cssV3}`);
    assert.equal(oldCssAfterLive.headers.get('cache-control'), 'no-cache', '只改 web/ 不重启后，旧 CSS 哈希必须立即回落 no-cache');
    assert.ok((await oldCssAfterLive.text()).includes('#333'));

    const oldWarmJsAfterLive = await fetch(`${verSrv.base}/public.js?v=${jsV3}`);
    assert.equal(oldWarmJsAfterLive.headers.get('cache-control'), 'no-cache', '只改 web/ 不重启后，已缓存 JS 的旧哈希必须立即回落 no-cache');
    const oldWarmJsText = await oldWarmJsAfterLive.text();
    assert.ok(oldWarmJsText.includes('live-v4'), 'jsCache 必须失效并返回磁盘新代码，不能再吐旧版');

    const oldColdJsAfterLive = await fetch(`${verSrv.base}/ui.js?v=${jsV3}`);
    assert.equal(oldColdJsAfterLive.headers.get('cache-control'), 'no-cache', '只改 web/ 不重启后，冷模块旧哈希必须立即回落 no-cache');
    assert.ok((await oldColdJsAfterLive.text()).includes('x = 42'));

    // HTML（含动态 extraHead 的 modulepreload）必须自动指向新哈希且 ETag 更新
    const cssV4 = a3.versionOf('styles.css');
    const jsV4 = a3.jsVersion;
    assert.notEqual(cssV4, cssV3, '不重启改磁盘后 styles.css 哈希必须变化');
    assert.notEqual(jsV4, jsV3, '不重启改磁盘后 jsVersion 必须变化');
    assert.ok(oldWarmJsText.includes(`./ui.js?v=${jsV4}`), '重算后 public.js 内 import 必须指向新 jsVersion');

    const html4Res = await fetch(`${verSrv.base}/`, { headers: { 'If-None-Match': etag3 } });
    assert.equal(html4Res.status, 200, '磁盘文件变更后旧 HTML ETag 不得再命中 304');
    const etag4 = html4Res.headers.get('etag');
    assert.notEqual(etag4, etag3);
    const html4 = await html4Res.text();
    assert.ok(html4.includes(`/styles.css?v=${cssV4}`), 'HTML 必须引用新 styles.css 哈希');
    assert.ok(html4.includes(`/boot.js?v=${jsV4}`), 'HTML 必须引用新 boot.js 哈希');
    assert.ok(html4.includes(`/public.js?v=${jsV4}`), 'HTML modulepreload 必须同步刷新到新 public.js 哈希');

    // 用新哈希访问全部恢复 immutable 强缓存；新 ETag 再次协商 304
    const html4NotMod = await fetch(`${verSrv.base}/`, { headers: { 'If-None-Match': etag4 } });
    assert.equal(html4NotMod.status, 304);
    assert.equal((await fetch(`${verSrv.base}/styles.css?v=${cssV4}`)).headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal((await fetch(`${verSrv.base}/public.js?v=${jsV4}`)).headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal((await fetch(`${verSrv.base}/ui.js?v=${jsV4}`)).headers.get('cache-control'), 'public, max-age=31536000, immutable');

    // 单独只改依赖模块 ui.js、不改已缓存的 public.js：在 0ms 窗口内直接打 public.js?v=jsV4 也必须立刻回落 no-cache（防止 1s 节流窗内混发）
    fs.writeFileSync(path.join(copyWeb, 'ui.js'), 'export const x = 99; /* live-v5-dep-only */\n');
    const depChangePub = await fetch(`${verSrv.base}/public.js?v=${jsV4}`);
    assert.equal(depChangePub.headers.get('cache-control'), 'no-cache', '只改被依赖 JS 模块时，已缓存上游 JS 旧号也必须立即回落 no-cache');
    const jsV5 = a3.jsVersion;
    assert.notEqual(jsV5, jsV4);
    assert.ok((await depChangePub.text()).includes(`./ui.js?v=${jsV5}`));
  } finally {
    verSrv.close();
  }
});

test('P0-2：公用版首页注入 modulepreload（零内联脚本、支持 ETag 304）与合并接口 GET /api/boot', async () => {
  const hub = makeFakeHub();
  hub.addMember('mem_00000001', { name: '林律' });
  hub.bindToken('dev-tok-1', 'mem_00000001');
  hub.claims.set('claim-pending', { status: 'pending' });
  hub.claims.set('claim-ok', { status: 'approved', mid: 'mem_00000001' });

  const members = createMemberStore({ root: path.join(tmpDir(), 'members'), vaultKey: KEY });
  const { app } = createPublicApp({
    hub,
    ncm: { borrowsOwner: true },
    brain: { gate: { full: false } },
    members,
    webRoot: WEB_ROOT,
    cookieSecure: false,
  });
  const srv = await listen(app);
  try {
    // 1. GET / 带 modulepreload 与 claudio-boot meta，无内联脚本，带 ETag 且支持 304
    const home = await fetch(`${srv.base}/`);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('cache-control'), 'no-cache');
    const etag = home.headers.get('etag');
    assert.ok(etag, '首页必须返回 ETag');
    const html = await home.text();
    assert.match(html, /<meta name="claudio-boot" content="\/api\/boot"/);
    const preloadM = /<link rel="modulepreload" href="\/public\.js\?v=([a-f0-9]{8})"/.exec(html);
    assert.ok(preloadM, '首页必须注入带内容哈希的 public.js modulepreload');
    assert.ok(html.includes(`/boot.js?v=${preloadM[1]}`), '首页 boot.js 与 modulepreload 必须共享同一 JS 内容哈希');
    const servedBoot = await (await fetch(`${srv.base}/boot.js?v=${preloadM[1]}`)).text();
    assert.ok(servedBoot.includes(`const VERSION = "${preloadM[1]}";`), 'boot.js 内 VERSION 必须与首页 modulepreload 哈希一致');
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), '严守公用版 CSP：不得注入内联 script');
    const notMod = await fetch(`${srv.base}/`, { headers: { 'If-None-Match': etag } });
    assert.equal(notMod.status, 304);

    // 2. GET /api/boot 未登录无凭据 + 旧路径 Path=/api/claim 凭据兼容回落（pending 续期并迁到 Path=/api，批准后经 /api/claim 自动进门）
    const guest = await (await fetch(`${srv.base}/api/boot`)).json();
    assert.equal(guest.mode, 'public');
    assert.equal(guest.auth, 'none');
    assert.deepEqual(guest.claim, { status: 'none' });

    const pubJsSrc = fs.readFileSync(path.join(WEB_ROOT, 'public.js'), 'utf8');
    assert.ok(pubJsSrc.includes("!['skipped', 'none'].includes(bootData.claim.status)"), '前端遇到 boot claim=none 时必须回落问一次 POST /api/claim 照顾旧路径 cookie');

    // 旧浏览器带 Path=/api/claim 的待审凭据：POST /api/claim 识别并续期迁移到 Path=/api，同时清旧路径
    const legacyPendRes = await fetch(`${srv.base}/api/claim`, { method: 'POST', headers: { Cookie: 'dj_claim=claim-pending' } });
    assert.deepEqual(await legacyPendRes.json(), { status: 'pending' });
    const legacyCookies = legacyPendRes.headers.getSetCookie?.() || [legacyPendRes.headers.get('set-cookie') || ''];
    assert.ok(legacyCookies.some((c) => /dj_claim=;\s*Path=\/api\/claim;\s*Max-Age=0/.test(c)), '迁移时应清除旧 Path=/api/claim cookie');
    assert.ok(legacyCookies.some((c) => /dj_claim=claim-pending;\s*Path=\/api;\s*Max-Age=5184000/.test(c)), 'pending 回访应续期并迁到 Path=/api');

    // 旧浏览器带 Path=/api/claim 的已批准凭据：经 POST /api/claim 仍可直接自动进门
    hub.claims.set('claim-legacy-ok', { status: 'approved', mid: 'mem_00000001' });
    const legacyEnterRes = await fetch(`${srv.base}/api/claim`, { method: 'POST', headers: { Cookie: 'dj_claim=claim-legacy-ok' } });
    assert.deepEqual(await legacyEnterRes.json(), { status: 'entered', name: '林律' });
    assert.match(legacyEnterRes.headers.get('set-cookie') || '', /dj_dev=/);

    // 3. GET /api/boot 未登录带 pending 凭据（一次返回并续期 cookie）
    const pendRes = await fetch(`${srv.base}/api/boot`, { headers: { Cookie: 'dj_claim=claim-pending' } });
    const pend = await pendRes.json();
    assert.equal(pend.auth, 'none');
    assert.equal(pend.claim.status, 'pending');
    assert.match(pendRes.headers.get('set-cookie') || '', /dj_claim=claim-pending;\s*Path=\/api;\s*Max-Age=5184000/);

    // 4. GET /api/boot 未登录带已批准凭据 → 一次兑换设备并返回 me
    const redeemedRes = await fetch(`${srv.base}/api/boot`, { headers: { Cookie: 'dj_claim=claim-ok' } });
    const redeemed = await redeemedRes.json();
    assert.equal(redeemed.auth, 'ok');
    assert.equal(redeemed.claimed, true);
    assert.equal(redeemed.me.name, '林律');
    assert.match(redeemedRes.headers.get('set-cookie') || '', /dj_dev=/);

    // 5. GET /api/boot 已登录复用 5s 缓存（不调用 hub.forget）；/api/me?fresh=1 才调用 forget
    const beforeForget = hub.forgetCalls;
    const authed = await (await fetch(`${srv.base}/api/boot`, { headers: { Cookie: 'dj_dev=dev-tok-1' } })).json();
    assert.equal(authed.auth, 'ok');
    assert.equal(authed.me.name, '林律');
    assert.equal(hub.forgetCalls, beforeForget);

    await fetch(`${srv.base}/api/me`, { headers: { Cookie: 'dj_dev=dev-tok-1' } });
    assert.equal(hub.forgetCalls, beforeForget);
    await fetch(`${srv.base}/api/me?fresh=1`, { headers: { Cookie: 'dj_dev=dev-tok-1' } });
    assert.equal(hub.forgetCalls, beforeForget + 1);
  } finally {
    srv.close();
  }
});

test('P0-3：brain.js 稳定前缀跨分钟高重合 + 流式边吐边回调 say/play + 公用版 SSE /api/chat 提前搜歌与出字', async () => {
  const persona = '你是 Vera。'.repeat(40);
  const memory = {
    notes: Array.from({ length: 8 }, (_, i) => ({ id: `n_000${i}`, kind: 'song', text: `喜欢安静民谣与钢琴第${i}条`, status: 'active' })),
    taste: {
      likes: Array.from({ length: 20 }, (_, i) => ({ title: `收藏${i}`, artist: `歌手${i}` })),
      playlists: ['夜间工作', '民谣清单'],
    },
    recent: [{ title: '旧歌1', artist: 'A' }],
    turns: [{ role: 'user', text: '放点轻音乐' }],
  };
  const p1 = buildPrompt({ persona, text: '来点钢琴', auto: false, memory, bound: true, name: '小王', at: Date.parse('2026-12-12T10:21:00+08:00') });
  const p2 = buildPrompt({ persona, text: '换首民谣', auto: false, memory, bound: true, name: '小王', at: Date.parse('2026-12-12T10:22:00+08:00') });
  let common = 0;
  while (common < p1.length && common < p2.length && p1[common] === p2[common]) common += 1;
  assert.ok(common / p1.length > 0.9, `跨分钟共同前缀占比应 > 90%，实际 ${(common / p1.length * 100).toFixed(1)}%`);
  assert.ok(p1.indexOf('## 听众网易云里喜欢的歌') < p1.indexOf('## 此刻'), '静态红心抽样必须排在 ## 此刻 之前');

  // 流式解析回调测试
  const personaFile = path.join(tmpDir(), 'p.md');
  fs.writeFileSync(personaFile, '输出 JSON');
  const seenEvents = [];
  const brain = createBrain({
    baseUrl: 'http://llm',
    model: 'm',
    personaFile,
    callStream: async (_prompt, { onText }) => {
      const chunks = [
        '{"say":"来首轻快的',
        '钢琴曲陪你。","intent":"recommend","play":[',
        '{"title":"夜的钢琴曲五","artist":"石进"},',
        '{"title":"Summer","artist":"久石让"}',
        '],"memoryCandidates":[]}',
      ];
      let full = '';
      for (const c of chunks) {
        full += c;
        onText(c, full);
      }
      return full;
    },
  });
  const reply = await brain.ask(
    { text: '来点钢琴', auto: false, memory: {}, bound: true, hour: 15 },
    {
      onSay: (s) => seenEvents.push(['say', s.say]),
      onPlay: (p) => seenEvents.push(['play', p.title]),
    },
  );
  assert.equal(reply.say, '来首轻快的钢琴曲陪你。');
  assert.deepEqual(seenEvents, [
    ['say', '来首轻快的钢琴曲陪你。'],
    ['play', '夜的钢琴曲五'],
    ['play', 'Summer'],
  ]);

  // intent=chat 时即使流式输出里误带 play，也绝不触发 onPlay 提前搜歌
  let chatPlayCalled = 0;
  const chatBrain = createBrain({
    baseUrl: 'http://llm',
    model: 'm',
    personaFile,
    callStream: async (_prompt, { onText }) => {
      const full = '{"say":"随便聊聊。","intent":"chat","play":[{"title":"不该搜","artist":"甲"}],"memoryCandidates":[]}';
      onText(full, full);
      return full;
    },
  });
  await chatBrain.ask({ text: '聊聊', auto: false, memory: {}, bound: true, hour: 15 }, { onPlay: () => { chatPlayCalled += 1; } });
  assert.equal(chatPlayCalled, 0, 'intent=chat 时不得触发 onPlay 提前查歌');

  // 公用版 SSE /api/chat：验证 event: say 先于 event: done 且提前并发 resolve 不重复搜歌
  const hub = makeFakeHub();
  hub.addMember('mem_00000001');
  hub.bindToken('dev-tok-sse', 'mem_00000001');
  const members = createMemberStore({ root: path.join(tmpDir(), 'members'), vaultKey: KEY });
  members.setCookie('mem_00000001', 'MUSIC_U=bound');
  const resolveCounts = new Map();
  const ncm = {
    borrowsOwner: false,
    async resolve(cand) {
      resolveCounts.set(cand.title, (resolveCounts.get(cand.title) || 0) + 1);
      return { id: cand.title === '夜的钢琴曲五' ? 101 : 102, title: cand.title, artist: cand.artist, url: 'https://m7.music.126.net/ok.mp3', playable: true, duration: 200 };
    },
  };
  const { app } = createPublicApp({ hub, ncm, brain, members, webRoot: WEB_ROOT, cookieSecure: false });
  const srv = await listen(app);
  try {
    const res = await fetch(`${srv.base}/api/chat`, {
      method: 'POST',
      headers: { Cookie: 'dj_dev=dev-tok-sse', 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ text: '来点钢琴' }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    const body = await res.text();
    const events = body.trim().split('\n\n').map((blk) => {
      const ev = /event:\s*(\w+)/.exec(blk)?.[1];
      const data = JSON.parse(/data:\s*(.+)/.exec(blk)?.[1] || '{}');
      return { ev, data };
    });
    assert.equal(events[0].ev, 'say');
    assert.equal(events[0].data.say, '来首轻快的钢琴曲陪你。');
    assert.equal(events.at(-1).ev, 'done');
    assert.equal(events.at(-1).data.songs.length, 2);
    // 流式阶段预解析的结果应被 pickSongs 复用，不重复调用 ncm.resolve
    assert.equal(resolveCounts.get('夜的钢琴曲五'), 1);
    assert.equal(resolveCounts.get('Summer'), 1);
  } finally {
    srv.close();
  }
});

test('P0-4：5090 状态解析、不抢占预热（30 分钟冷却）、静态语音包兜底与 8099 /tts/status /tts/wake', async () => {
  // 1. parseGpuctlStatus：用真实 gpuctl status 输出格式（空闲 (none) / occupied / 游戏模式 ON / heartmula / tts ready / queue / 伴随档）
  const idleOut = [
    'current lane : (none)',
    'game mode    : off',
    'policy       : 按需加载，空闲 10 分钟卸载；切换宽限 30s / 最短驻留 120s；近 10 分钟切换 0 次',
    'GPU memory   : 766 / 32607 MiB',
    '  llm-27b  stopped   http://127.0.0.1:30000/v1',
    '  comfy    stopped   http://127.0.0.1:8188',
    '  tts      stopped   http://127.0.0.1:8080',
    '  music    stopped   http://127.0.0.1:8001',
    '  flash    stopped   http://127.0.0.1:30000',
    '  ocr(伴随)  stopped   http://127.0.0.1:8893/ocr   [worker 0/4]   [27B 模式: -]',
    '  asr(伴随)  stopped   http://127.0.0.1:8895',
  ].join('\n');
  assert.equal(parseGpuctlStatus(idleOut).wholeGpuIdle, true);

  const occupiedOut = [
    'current lane : (none)',
    'game mode    : off',
    'occupied     : worker · 跑批任务（剩余 35m）',
    'policy       : 按需加载，空闲 10 分钟卸载；切换宽限 30s / 最短驻留 120s；近 10 分钟切换 0 次',
    'GPU memory   : 766 / 32607 MiB',
    '  llm-27b  stopped   http://127.0.0.1:30000/v1',
    '  tts      stopped   http://127.0.0.1:8080',
  ].join('\n');
  assert.equal(parseGpuctlStatus(occupiedOut).wholeGpuIdle, false);
  assert.match(parseGpuctlStatus(occupiedOut).occupied, /跑批任务/);

  const gameOn = [
    'current lane : (none)',
    'game mode    : ON (ensure/run 被拒绝)',
    'policy       : 按需加载，空闲 10 分钟卸载；切换宽限 30s / 最短驻留 120s；近 10 分钟切换 0 次',
    'GPU memory   : 2400 / 32607 MiB',
    '  tts      stopped   http://127.0.0.1:8080',
  ].join('\n');
  assert.equal(parseGpuctlStatus(gameOn).wholeGpuIdle, false);

  const heartmulaOut = [
    'current lane : (none)',
    'game mode    : off',
    'GPU memory   : 18000 / 32607 MiB',
    'heartmula    : 一次性任务运行中',
    '  tts      stopped   http://127.0.0.1:8080',
  ].join('\n');
  assert.equal(parseGpuctlStatus(heartmulaOut).wholeGpuIdle, false);
  assert.equal(parseGpuctlStatus(heartmulaOut).heartmulaRunning, true);

  const busyOther = [
    'current lane : flash',
    'game mode    : off',
    'GPU memory   : 26000 / 32607 MiB',
    '  flash    ready     http://127.0.0.1:30000',
    'holders      :',
    '  flash     ready-since 2026-12-12T10:00:00  最近活动 2026-12-12T10:01:00  受保护：刚用过（宽限还剩 30s）',
  ].join('\n');
  assert.equal(parseGpuctlStatus(busyOther).wholeGpuIdle, false);

  const ttsUp = [
    'current lane : tts',
    'game mode    : off',
    'GPU memory   : 31790 / 32607 MiB',
    '  tts      ready     http://127.0.0.1:8080',
    'holders      :',
    '  tts       ready-since 2026-12-12T10:34:31  最近活动 2026-12-12T11:29:41  受保护：刚用过（宽限还剩 30s）',
    '  ensure flash   需等：tts（刚用过，约 30s 后可切）',
  ].join('\n');
  assert.equal(parseGpuctlStatus(ttsUp).ttsAlreadyReady, true);
  assert.equal(parseGpuctlStatus(ttsUp).wholeGpuIdle, false);

  const queuedFlash = 'current lane : (none)\ngame mode    : off\nqueue        :\n  llmgw 的网关里有 1 个请求在等 flash\n';
  assert.equal(parseGpuctlStatus(queuedFlash).wholeGpuIdle, false);

  const companionBusy = 'current lane : (none)\ngame mode    : off\nGPU memory   : 8000 / 32607 MiB\n  ocr(伴随)  ready     http://127.0.0.1:8893/ocr   [worker 4/4]   [27B 模式: -]\n';
  assert.equal(parseGpuctlStatus(companionBusy).wholeGpuIdle, false);

  // 2. wakeIfIdle：占卡/occupied 时不唤醒且 60 秒内缓存否定结果避免重复 ssh；整卡空闲时唤醒并进入 30 分钟冷却
  resetWakeStateForTest();
  let nowMs = 1_000_000;
  let ensureCount = 0;
  let statusCalls = 0;
  const fakeCfg = { baseUrl: 'http://127.0.0.1:18081', sshHost: 'gpu-host', jumpHost: '', tunnelHost: '', gpuctl: 'ssh', noPreempt: true };
  const blocked = await wakeIfIdle({
    cfg: fakeCfg,
    now: () => nowMs,
    probe: async () => false,
    statusFn: async () => { statusCalls += 1; return occupiedOut; },
    ensureFn: async () => { ensureCount += 1; },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'gpu_busy');
  assert.equal(ensureCount, 0);
  assert.equal(statusCalls, 1);

  // 60 秒内重复调用命中否定缓存，不再起 ssh gpuctl status
  const blockedCached = await wakeIfIdle({
    cfg: fakeCfg,
    now: () => nowMs + 15_000,
    probe: async () => false,
    statusFn: async () => { statusCalls += 1; return idleOut; },
    ensureFn: async () => { ensureCount += 1; },
  });
  assert.equal(blockedCached.ok, false);
  assert.equal(blockedCached.reason, 'gpu_busy');
  assert.equal(blockedCached.cached, true);
  assert.equal(statusCalls, 1);

  // 超过 60 秒否定缓存失效，重新探测并拉起
  nowMs += 65_000;

  let releaseEnsure;
  let readyNow = false;
  const waking = await wakeIfIdle({
    cfg: fakeCfg,
    now: () => nowMs,
    probe: async () => readyNow,
    fetchFn: async () => ({ ok: readyNow, json: async () => ({ ok: readyNow }) }),
    readyAttempts: 2,
    readyInterval: 5,
    statusFn: async () => idleOut,
    ensureFn: () => new Promise((r) => { ensureCount += 1; releaseEnsure = () => { readyNow = true; r(); }; }),
  });
  assert.equal(waking.ok, true);
  assert.equal(waking.state, 'waking');
  assert.equal(ensureCount, 1);
  // 正在拉起时不会重复拉起；且若前台等待者中途取消，不得误伤后台预热任务
  const during = await wakeIfIdle({ cfg: fakeCfg, now: () => nowMs, probe: async () => false, statusFn: async () => idleOut });
  assert.equal(during.ok, false);
  assert.equal(during.reason, 'busy');
  const waiterCtrl = new AbortController();
  const fgWait = ensureLane({ cfg: fakeCfg, probe: async () => readyNow, fetchFn: async () => ({ ok: readyNow }), signal: waiterCtrl.signal }).catch((e) => e);
  waiterCtrl.abort(new Error('cancel-ep1'));
  await fgWait;
  // 后台预热未被误取消，仍在 starting（再次 wake 仍返回 busy）
  const stillWaking = await wakeIfIdle({ cfg: fakeCfg, now: () => nowMs, probe: async () => false, statusFn: async () => idleOut });
  assert.equal(stillWaking.ok, false);
  assert.equal(stillWaking.reason, 'busy');
  releaseEnsure();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await isIdleReady({ cfg: fakeCfg, probe: async () => true, fetchFn: async () => ({ ok: true }), now: () => nowMs, cacheMs: 0 }), true);

  // 30 分钟冷却内不会再次冷启（即使探活为 down）
  resetWakeStateForTest();
  nowMs += 1000;
  const firstCold = await wakeIfIdle({
    cfg: fakeCfg,
    now: () => nowMs,
    probe: async () => false,
    fetchFn: async () => ({ ok: false }),
    readyAttempts: 1,
    readyInterval: 5,
    statusFn: async () => idleOut,
    ensureFn: async () => { throw new Error('stop-fast'); },
  });
  assert.equal(firstCold.state, 'waking');
  await new Promise((r) => setTimeout(r, 30));
  nowMs += 10 * 60_000; // 只过了 10 分钟
  const inCool = await wakeIfIdle({ cfg: fakeCfg, now: () => nowMs, probe: async () => false, statusFn: async () => idleOut });
  assert.equal(inCool.ok, false);
  assert.equal(inCool.reason, 'cooldown');
  assert.equal(await isIdleReady({ cfg: fakeCfg, probe: async () => false, now: () => nowMs, cacheMs: 0 }), false);
  resetWakeStateForTest();

  // 3. 语音短句包：26 条定义完整，隔离目录可轮换、不连播同一条
  assert.ok(VOICE_PACK_LINES.length >= 20 && VOICE_PACK_LINES.length <= 30, `通用短句应为 20–30 条，当前 ${VOICE_PACK_LINES.length}`);
  const packDir = path.join(tmpDir(), 'vpack');
  fs.mkdirSync(packDir, { recursive: true });
  for (const item of VOICE_PACK_LINES) fs.writeFileSync(path.join(packDir, `${item.id}.mp3`), Buffer.alloc(512, 7));
  const pack = createVoicePack({ dir: packDir });
  assert.equal(pack.size, VOICE_PACK_LINES.length);
  const a1 = pack.pick('next', { key: 'u1', rand: () => 0 });
  const a2 = pack.pick('next', { key: 'u1', rand: () => 0 });
  assert.notEqual(a1.id, a2.id, '同一听众连续两条不应重复同一句');
  assert.match(a1.url, /^\/voice-pack\/next-\d+\.mp3\?v=[a-f0-9]{8}$/);

  // 4. 8099 /tts/status & /tts/wake + 公用版 voice 休眠跳过 /tts、改用静态短句并受 PUBLIC_TTS_WAKE 开关控制
  let wakeHits = 0;
  let ttsHits = 0;
  const slotSrv = startSlotServer('127.0.0.1:0', {
    grant: () => ({ ok: true }),
    cool: () => {},
    tts: () => { ttsHits += 1; return null; },
    ttsStatus: () => false,
    ttsWake: () => { wakeHits += 1; return { ok: true, state: 'waking' }; },
  });
  await new Promise((r) => slotSrv.once('listening', r));
  const slotUrl = `http://127.0.0.1:${slotSrv.address().port}`;
  try {
    // 开关关（wake: false）绝不触发 /tts/wake
    const vOff = createVoice({ ttsUrl: slotUrl, wake: false, voicePack: pack });
    assert.equal(await vOff.checkLiveReady(), false);
    assert.equal(vOff.triggerWake(), false);
    assert.equal(wakeHits, 0);

    // 开关开（wake: true）触发一次非阻塞预热且 30 分钟内节流，同时广场提示兜底返回静态 mp3
    const vOn = createVoice({ ttsUrl: slotUrl, wake: true, voicePack: pack });
    assert.equal(await vOn.checkLiveReady(), false);
    assert.equal(vOn.triggerWake(), true);
    assert.equal(vOn.triggerWake(), false); // 冷却内不重复发
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(wakeHits, 1);
    assert.equal(ttsHits, 0); // 5090 未就绪，根本不打 /tts
    const plazaBuf = await vOn.fixed('广场上有人推荐了首歌，要听吗？');
    assert.ok(Buffer.isBuffer(plazaBuf) && plazaBuf.length === 512);
  } finally {
    slotSrv.closeAllConnections?.();
    slotSrv.close();
  }
});

test('P0-5：听讲更新文案、公用版匿名里程碑打点（不落个人明细不扣额度）与 64k AAC .m4a + faststart', async () => {
  // 1. web/podcasts.js 不再硬编码过期「周四、周六晚更新」
  const webPodSrc = fs.readFileSync(path.join(WEB_ROOT, 'podcasts.js'), 'utf8');
  assert.ok(!webPodSrc.includes('周四、周六晚更新'), 'web/podcasts.js 不得再保留过期排期文案');
  assert.equal(PODCAST_SCHEDULE_NOTE, '周日、周二、周五晚更新');

  // 2. 64k AAC .m4a 编码与体积减半验证 + 兼容旧 .mp3
  const dir = tmpDir();
  const seg1 = path.join(dir, 's1.mp3');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', seg1]);
  const outMp3 = path.join(dir, 'out.mp3');
  const outM4a = path.join(dir, 'out.m4a');
  concatFinalAudio([seg1, seg1], outMp3, 'ffmpeg', dir);
  concatFinalAudio([seg1, seg1], outM4a, 'ffmpeg', dir);
  const mp3Size = fs.statSync(outMp3).size;
  const m4aSize = fs.statSync(outM4a).size;
  assert.ok(m4aSize < mp3Size * 0.65, `64k AAC (${m4aSize}B) 应明显小于 128k MP3 (${mp3Size}B)`);
  const m4aHead = fs.readFileSync(outM4a);
  assert.equal(m4aHead.subarray(4, 8).toString('latin1'), 'ftyp');
  assert.ok(m4aHead.indexOf(Buffer.from('moov')) < m4aHead.indexOf(Buffer.from('mdat')), 'AAC 必须启用 +faststart（moov 在 mdat 之前）');
  assert.equal(audioMimeType(outM4a), 'audio/mp4');
  assert.equal(audioMimeType(outMp3), 'audio/mpeg');

  // 3. PodcastStore 入库 .m4a 并在公用版返回 audio/mp4 + scheduleNote + 匿名 beacon 聚合
  const podStore = createPodcastStore({ dir: path.join(dir, 'podcasts') });
  const ep = {
    id: '2026-12-12-ai-02',
    date: '2026-12-12',
    title: 'AAC 瘦身验证期',
    summary: '测试 64k AAC 封装与公用版匿名统计。',
    durationSec: 8,
    publicPublish: true,
    chapters: [{ title: '开场', startSec: 0 }],
    glossary: [{ term: 'AAC', en: 'Advanced Audio Coding', definition: '音频编码格式' }],
    sources: [{ title: 'Spec', url: 'https://example.com/spec' }],
  };
  const saved = podStore.saveEpisode(ep, outM4a);
  assert.equal(saved.audioFile, 'audio.m4a');
  assert.ok(podStore.audioPath('2026-12-12-ai-02').endsWith('audio.m4a'));

  const statsFile = path.join(dir, 'podcasts-stats.json');
  const stats = createPodcastStats({ file: statsFile, salt: KEY });
  const hub = makeFakeHub();
  hub.addMember('mem_00000001');
  hub.addMember('mem_00000002');
  hub.bindToken('dev-tok-p1', 'mem_00000001');
  hub.bindToken('dev-tok-p2', 'mem_00000002');
  const members = createMemberStore({ root: path.join(dir, 'members'), vaultKey: KEY });
  const { app } = createPublicApp({ hub, ncm: { borrowsOwner: false }, brain: { gate: { full: false } }, members, webRoot: WEB_ROOT, cookieSecure: false, podcasts: podStore, podcastStats: stats });
  const srv = await listen(app);
  try {
    const listRes = await (await fetch(`${srv.base}/api/podcasts`, { headers: { Cookie: 'dj_dev=dev-tok-p1' } })).json();
    assert.equal(listRes.scheduleNote, '周日、周二、周五晚更新');

    const audioRes = await fetch(`${srv.base}/api/podcasts/2026-12-12-ai-02/audio`, { headers: { Cookie: 'dj_dev=dev-tok-p1' } });
    assert.equal(audioRes.status, 200);
    assert.equal(audioRes.headers.get('content-type'), 'audio/mp4');

    // 未登录打点 401
    const unauth = await fetch(`${srv.base}/api/podcasts/2026-12-12-ai-02/beacon`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'play_start' }) });
    assert.equal(unauth.status, 401);

    const beforeConsume = hub.consumeCalls;
    for (const [tok, ev] of [['dev-tok-p1', 'play_start'], ['dev-tok-p1', '50%'], ['dev-tok-p1', '90%'], ['dev-tok-p2', 'play_start'], ['dev-tok-p2', '50%']]) {
      const r = await fetch(`${srv.base}/api/podcasts/2026-12-12-ai-02/beacon`, {
        method: 'POST',
        headers: { Cookie: `dj_dev=${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: ev }),
      });
      assert.equal(r.status, 200);
    }
    assert.equal(hub.consumeCalls, beforeConsume, '听讲打点绝不扣每日额度');

    const bad = await fetch(`${srv.base}/api/podcasts/2026-12-12-ai-02/beacon`, {
      method: 'POST',
      headers: { Cookie: 'dj_dev=dev-tok-p1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'bogus' }),
    });
    assert.equal(bad.status, 400);

    // 不存在/未公开的期数打点返回 404，防止随机 id 污染 podcasts-stats.json
    const unknownEp = await fetch(`${srv.base}/api/podcasts/2026-99-99-fake-01/beacon`, {
      method: 'POST',
      headers: { Cookie: 'dj_dev=dev-tok-p1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'play_start' }),
    });
    assert.equal(unknownEp.status, 404);
    assert.equal(stats.summary()['2026-99-99-fake-01'], undefined);

    const sum = stats.summary()['2026-12-12-ai-02'];
    assert.equal(sum.plays, 2);
    assert.equal(sum.uniqueListeners, 2);
    assert.equal(sum.reached50, 2);
    assert.equal(sum.reached90, 1);
    assert.equal(sum.completionRate, 0.5);

    const rawFile = fs.readFileSync(statsFile, 'utf8');
    assert.ok(!rawFile.includes('mem_00000001') && !rawFile.includes('mem_00000002'), 'podcasts-stats.json 绝不落原始成员 ID');

    // 单成员高频刷打点触发限频 429
    hub.addMember('mem_00000003');
    hub.bindToken('dev-tok-spam', 'mem_00000003');
    let hit429 = false;
    for (let i = 0; i < 35; i += 1) {
      const r = await fetch(`${srv.base}/api/podcasts/2026-12-12-ai-02/beacon`, {
        method: 'POST',
        headers: { Cookie: 'dj_dev=dev-tok-spam', 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: '50%' }),
      });
      if (r.status === 429) { hit429 = true; break; }
    }
    assert.equal(hit429, true, '听讲打点应按成员限频防刷盘');

    // 只听剧成员绝不能触碰听讲打点（回 404）且 /api/boot 不露借用额度
    hub.addMember('mem_00000009', { name: '只听剧', drama_only: true });
    hub.bindToken('dev-tok-drama-only', 'mem_00000009');
    const dramaBeacon = await fetch(`${srv.base}/api/podcasts/2026-12-12-ai-02/beacon`, {
      method: 'POST',
      headers: { Cookie: 'dj_dev=dev-tok-drama-only', 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'play_start' }),
    });
    assert.equal(dramaBeacon.status, 404);
    const dramaBoot = await (await fetch(`${srv.base}/api/boot`, { headers: { Cookie: 'dj_dev=dev-tok-drama-only' } })).json();
    assert.equal(dramaBoot.me.dramaOnly, true);
    assert.equal(dramaBoot.me.canAsk, false);
    assert.equal(dramaBoot.me.borrowLimit, 0);
  } finally {
    srv.close();
  }
});

test('P1-4：未绑定网易云成员借运营者默认音源搜歌点歌每日限 8 次（纯聊天/自动续播不限、清空记忆不重置、次日归零）', async () => {
  let nowMs = Date.parse('2026-12-12T10:00:00+08:00');
  const hub = makeFakeHub();
  hub.addMember('mem_00000001', { daily_total: 50 });
  hub.bindToken('dev-tok-b', 'mem_00000001');
  const members = createMemberStore({ root: path.join(tmpDir(), 'members'), vaultKey: KEY, now: () => nowMs });
  let nextIntent = 'recommend';
  const brain = {
    gate: { full: false },
    async ask() {
      if (nextIntent === 'chat') return { say: '随便聊聊', sayTagged: '随便聊聊', intent: 'chat', play: [], memoryCandidates: [], memoryRef: null };
      if (nextIntent === 'control') return { say: '已为你暂停播放。', sayTagged: '已为你暂停播放。', intent: 'control', play: [], memoryCandidates: [], memoryRef: null };
      return { say: '来了', sayTagged: '来了', intent: 'recommend', play: [{ title: '晴天', artist: '周杰伦' }], memoryCandidates: [], memoryRef: null };
    },
  };
  let resolveCalls = 0;
  const ncm = {
    borrowsOwner: true,
    async resolve(cand) {
      resolveCalls += 1;
      return { id: 1, title: cand.title, artist: cand.artist, url: 'https://m7.music.126.net/1.mp3', playable: true, duration: 200 };
    },
    async freeChart() { return [{ id: 2, title: '免费歌', artist: '歌手' }]; },
    async playById(song) { return { ...song, url: 'https://m7.music.126.net/2.mp3', playable: true, duration: 200 }; },
  };
  const { app } = createPublicApp({ hub, ncm, brain, members, webRoot: WEB_ROOT, cookieSecure: false, borrowDailyLimit: 8, now: () => nowMs });
  const srv = await listen(app);
  try {
    const postChat = async (text) => (await fetch(`${srv.base}/api/chat`, {
      method: 'POST',
      headers: { Cookie: 'dj_dev=dev-tok-b', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    })).json();

    // 纯聊天（不搜歌）不占 8 次借用额度
    nextIntent = 'chat';
    const chatOnly = await postChat('随便聊两句');
    assert.equal(chatOnly.borrowUsed, 0);
    assert.equal(chatOnly.borrowRemaining, 8);

    // 连续点歌 8 次都成功
    nextIntent = 'recommend';
    for (let i = 1; i <= 8; i += 1) {
      const r = await postChat(`点歌 ${i}`);
      assert.equal(r.songs.length, 1);
      assert.equal(r.borrowUsed, i);
      assert.equal(r.borrowRemaining, 8 - i);
    }

    // 清空记忆不能绕过当日借用上限
    await fetch(`${srv.base}/api/memory/clear`, { method: 'POST', headers: { Cookie: 'dj_dev=dev-tok-b' } });

    // 第 9 次借用点歌被拦截且不扣 hub 额度
    const beforeConsume = hub.consumeCalls;
    const blocked = await postChat('点歌 9');
    assert.equal(blocked.needBind, true);
    assert.equal(blocked.borrowExhausted, true);
    assert.equal(blocked.borrowRemaining, 0);
    assert.equal(hub.consumeCalls, beforeConsume, '超借用上限时不扣 hub 每日额度');

    // 借用 8 次用完后，纯聊天依然照常放行（不挡聊天，不触碰网易云）
    const resolvesBeforeNonRec = resolveCalls;
    nextIntent = 'chat';
    const chatAfterExhausted = await postChat('今天好累，随便聊聊');
    assert.equal(chatAfterExhausted.say, '随便聊聊');
    assert.equal(chatAfterExhausted.needBind, undefined);
    assert.equal(chatAfterExhausted.borrowExhausted, undefined);
    assert.equal(chatAfterExhausted.borrowUsed, 8);
    assert.equal(chatAfterExhausted.borrowRemaining, 0);
    assert.equal(hub.consumeCalls, beforeConsume + 1, '纯聊天正常扣 hub 对话额度');
    assert.equal(resolveCalls, resolvesBeforeNonRec, '纯聊天绝不调用网易云');

    // 借用 8 次用完后，播放控制类意图（control，如暂停 / 下一首）同样不拦截、不触碰网易云
    nextIntent = 'control';
    const ctrlAfterExhausted = await postChat('先暂停一下');
    assert.equal(ctrlAfterExhausted.say, '已为你暂停播放。');
    assert.equal(ctrlAfterExhausted.intent, 'control');
    assert.equal(ctrlAfterExhausted.needBind, undefined);
    assert.equal(ctrlAfterExhausted.borrowExhausted, undefined);
    assert.equal(ctrlAfterExhausted.borrowUsed, 8);
    assert.equal(ctrlAfterExhausted.borrowRemaining, 0);
    assert.equal(hub.consumeCalls, beforeConsume + 2, '播放控制类正常扣 hub 对话额度');
    assert.equal(resolveCalls, resolvesBeforeNonRec, '播放控制类绝不调用网易云');

    // 自动续播（text=""）不受 8 次限制
    nextIntent = 'recommend';
    const autoRes = await postChat('');
    assert.equal(autoRes.songs.length, 1);
    assert.equal(autoRes.needBind, undefined);

    // 北京时间次日自动归零
    nowMs = Date.parse('2026-12-13T00:05:00+08:00');
    const nextDay = await postChat('第二天第一首');
    assert.equal(nextDay.songs.length, 1);
    assert.equal(nextDay.borrowUsed, 1);
    assert.equal(nextDay.borrowRemaining, 7);
  } finally {
    srv.close();
  }

  // 并发防超额：上限设为 3，同时并发发 6 个点歌请求（含异步 brain.ask 耗时），严格只能放出 3 首
  const concHub = makeFakeHub();
  concHub.addMember('mem_00000008', { daily_total: 50 });
  concHub.bindToken('dev-tok-conc', 'mem_00000008');
  const concMembers = createMemberStore({ root: path.join(tmpDir(), 'members-conc'), vaultKey: KEY, now: () => nowMs });
  let concResolveCalls = 0;
  const concBrain = {
    gate: { full: false },
    async ask() {
      await new Promise((r) => setTimeout(r, 25));
      return { say: '来了', sayTagged: '来了', intent: 'recommend', play: [{ title: '晴天', artist: '周杰伦' }], memoryCandidates: [], memoryRef: null };
    },
  };
  const concNcm = {
    borrowsOwner: true,
    async resolve(cand) {
      concResolveCalls += 1;
      return { id: 1, title: cand.title, artist: cand.artist, url: 'https://m7.music.126.net/1.mp3', playable: true, duration: 200 };
    },
  };
  const { app: concApp } = createPublicApp({
    hub: concHub, ncm: concNcm, brain: concBrain, members: concMembers, webRoot: WEB_ROOT, cookieSecure: false, borrowDailyLimit: 3, now: () => nowMs,
  });
  const concSrv = await listen(concApp);
  try {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => fetch(`${concSrv.base}/api/chat`, {
      method: 'POST',
      headers: { Cookie: 'dj_dev=dev-tok-conc', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `并发点歌 ${i + 1}` }),
    }).then((r) => r.json())));
    const granted = results.filter((r) => Array.isArray(r.songs) && r.songs.length > 0);
    const denied = results.filter((r) => r.borrowExhausted === true && r.needBind === true);
    assert.equal(granted.length, 3, `并发 6 个请求上限 3，实际放歌 ${granted.length} 次`);
    assert.equal(denied.length, 3, `其余 3 个并发请求必须拦截，实际 ${denied.length} 次`);
    assert.equal(concResolveCalls, 3, '被拦截的并发请求绝不调用 ncm.resolve');
    assert.equal(concMembers.memory('mem_00000008').borrow.used, 3);
  } finally {
    concSrv.close();
  }
});

test('个人版冷启兜底：5090 热态合成中绝不误换通用短句，仅真冷态/离线/冷却时兜底', async () => {
  const packDir = path.join(tmpDir(), 'vpack-owner');
  fs.mkdirSync(packDir, { recursive: true });
  for (const item of VOICE_PACK_LINES) fs.writeFileSync(path.join(packDir, `${item.id}.mp3`), Buffer.alloc(512, 5));
  const pack = createVoicePack({ dir: packDir });

  const pendingEp = {
    id: 'ep-1',
    say: '本来要现念的话',
    voice: { status: 'pending' },
    queue: [{ type: 'song', meta: { title: '晴天' } }],
  };
  const first = applyPersonalColdFallback(pendingEp, { voicePack: pack, isFirst: true, at: Date.parse('2026-12-12T08:30:00+08:00') });
  assert.equal(first.voice.status, 'ready');
  assert.equal(first.voice.fallback, true);
  assert.equal(first.queue[0].type, 'tts');
  assert.match(first.queue[0].url, /^\/voice-pack\/morning-\d+\.mp3\?v=[a-f0-9]{8}$/);
  assert.equal(first.queue[1].type, 'song');

  const second = applyPersonalColdFallback(pendingEp, { voicePack: pack, isFirst: false, at: Date.parse('2026-12-12T08:35:00+08:00') });
  assert.match(second.queue[0].url, /^\/voice-pack\/next-\d+\.mp3\?v=[a-f0-9]{8}$/);

  const alreadyReady = { id: 'ep-2', say: '现场口播', voice: { status: 'ready' }, queue: [{ type: 'tts', url: '/tts/live.mp3', text: '现场口播' }] };
  assert.equal(applyPersonalColdFallback(alreadyReady, { voicePack: pack, isFirst: true }), alreadyReady);

  // 热态正在合成（inflight > 0）时：isIdleReady 为 false（公用版让路），但 isColdForFallback 为 false（个人版继续等现场口播，不换成通用短句）
  resetWakeStateForTest();
  const fakeCfg = { baseUrl: 'http://127.0.0.1:18081', sshHost: '', jumpHost: '', tunnelHost: '', gpuctl: 'ssh', voice: 'claudio', stream: true };
  let releaseTts;
  const ttsInFlight = new Promise((r) => { releaseTts = r; });
  const fakeMp3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(413, 0)]);
  const fakeFetch = async (url) => {
    if (String(url).endsWith('/v1/health')) return { ok: true, json: async () => ({ ok: true, stream_audio: true }) };
    await ttsInFlight;
    return { ok: true, arrayBuffer: async () => fakeMp3, body: new ReadableStream({ start(c) { c.enqueue(fakeMp3); c.close(); } }) };
  };
  const synthTask = (async () => {
    for await (const _chunk of pc5090Stream('正在热态合成的一句口播。', { cfg: fakeCfg, fetchFn: fakeFetch, probe: async () => true })) { /* drain */ }
  })();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(await isIdleReady({ cfg: fakeCfg, fetchFn: fakeFetch, probe: async () => true, cacheMs: 0 }), false, '正在合成时公用版视为不空闲');
  assert.equal(await isColdForFallback({ cfg: fakeCfg, fetchFn: fakeFetch, probe: async () => true, cacheMs: 0 }), false, '5090 热态合成中绝不算冷态，不得替换个人版 pending 现场口播');
  releaseTts();
  await synthTask;
  // 合成完热态空闲：isColdForFallback 依然为 false
  assert.equal(await isColdForFallback({ cfg: fakeCfg, fetchFn: fakeFetch, probe: async () => true, cacheMs: 0 }), false);
  // 5090 休眠（/v1/health 不通）：isColdForFallback 为 true，才允许垫通用短句
  assert.equal(await isColdForFallback({ cfg: fakeCfg, fetchFn: async () => ({ ok: false }), probe: async () => false, cacheMs: 0 }), true);
  resetWakeStateForTest();
});

