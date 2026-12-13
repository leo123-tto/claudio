// 银幕歌词：逐字歌词解析、拆短句、按词合时间（只用真实时间）、快慢、排版可重算；服务端 /lyric/new 取逐字歌词和回退。
// 用的歌词都是编的。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseYrc, splitPhrases, buildTimeline, songPace, layoutLine, lineAnchor, tame, PRESETS, STYLES, DEFAULT_STYLE, cachedLyric, paneBase, resolveMood, MOODS, MOOD_SCENES } from '../web/lyric-cinema.js';

const YRC = [
  '{"t":0,"c":[{"tx":"作词: "},{"tx":"某人"}]}',
  '[1000,900](1000,300,0)作曲：(1300,600,0)某人',
  '[5000,3200](5000,400,0)晚(5400,300,0)风(5700,500,0)吹(6200,200,0)过 (6400,700,0)旧(7100,300,0)站(7400,800,0)台',
  '[9000,2000](9000,500,0)Hello (9500,500,0)old (10000,1000,0)friend',
].join('\n');

test('parseYrc：跳过 JSON 署名行和制作署名，时间换成秒', () => {
  const lines = parseYrc(YRC);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].t, 5);
  assert.equal(lines[0].d, 3.2);
  assert.deepEqual(lines[0].segs[0], { t: 5, d: 0.4, text: '晚' });
  assert.equal(lines[1].segs[2].text, 'friend');
  assert.deepEqual(parseYrc(''), []);
});

test('splitPhrases：中文按句中空格拆，各用自己第一个字的真实时间；英文不按空格拆', () => {
  const [zh, en] = parseYrc(YRC);
  const parts = splitPhrases(zh);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].t, 5);
  assert.equal(parts[1].t, 6.4);
  assert.ok(Math.abs(parts[1].d - 1.8) < 1e-9);
  assert.equal(parts[0].first, true);
  assert.equal(parts[1].first, false);
  assert.equal(splitPhrases(en).length, 1);
  // 一两个字的碎片并回前一句
  const tiny = parseYrc('[0,2000](0,500,0)一二三 (500,500,0)四')[0];
  assert.equal(splitPhrases(tiny).length, 1);
});

test('buildTimeline 逐字：词的开始和长度都来自真实逐字时间，翻译挂在一行的第一个短句', () => {
  const tl = buildTimeline({ yrc: YRC, tlrc: '[00:05.00]晚风的译文\n[00:09.00]//' });
  assert.equal(tl.mode, 'word');
  assert.equal(tl.lines.length, 3);
  const first = tl.lines[0];
  assert.equal(first.trans, '晚风的译文');
  assert.equal(tl.lines[1].trans, '');
  const times = new Set(parseYrc(YRC).flatMap((l) => l.segs.map((s) => s.t)));
  for (const line of tl.lines) {
    for (const w of line.words) {
      assert.ok(times.has(w.t), `${w.text} 的开始时间 ${w.t} 不是某个字的真实时间`);
      assert.ok(w.d >= 0);
    }
  }
  const en = tl.lines[2];
  assert.deepEqual(en.words.map((w) => w.text), ['Hello', 'old', 'friend']);
  assert.deepEqual(en.words.map((w) => w.t), [9, 9.5, 10]);
});

test('buildTimeline 按行：没有逐字歌词时整行同一时刻出现，不编逐字时间', () => {
  const tl = buildTimeline({ lrc: '[00:03.00]月光落在窗台上\n[00:07.50]我们都没说话' });
  assert.equal(tl.mode, 'line');
  assert.equal(tl.lines.length, 2);
  for (const line of tl.lines) for (const w of line.words) assert.equal(w.t, line.t);
  assert.equal(tl.lines[0].end, 7.5);
  // 意群只是入场分组：0 起、不减、最多 3 组
  const phrases = tl.lines[0].words.map((w) => w.phrase);
  assert.equal(phrases[0], 0);
  assert.ok(phrases.every((p, k) => p >= (phrases[k - 1] ?? 0) && p <= 3));
  // 行尾封顶：后面是长间奏，最后一句也不一直挂着
  const gap = buildTimeline({ lrc: '[00:03.00]一句\n[00:40.00]下一句' });
  assert.equal(gap.lines[0].end, 7.5);
  assert.equal(buildTimeline({ lrc: '没有时间轴的静态歌词' }).mode, 'none');
  assert.equal(buildTimeline({}).mode, 'none');
});

test('songPace：按字密度分快慢', () => {
  const line = (chars, secs) => ({ t: 0, end: secs, text: '字'.repeat(chars) });
  assert.equal(songPace([line(6, 4)]), 'slow');
  assert.equal(songPace([line(12, 4)]), 'mid');
  assert.equal(songPace([line(24, 4)]), 'fast');
  assert.equal(songPace([]), 'mid');
});

test('layoutLine：同样输入同样输出；整组居中；虚词小、最重的词大；竖排是一列', () => {
  const tl = buildTimeline({ yrc: YRC });
  const opts = { motion: 'drift', seed: 42, base: 80, maxW: 1280, maxH: 600 };
  const a = layoutLine(tl.lines[0], opts);
  const b = layoutLine(tl.lines[0], opts);
  assert.deepEqual(a, b);
  assert.equal(a.tokens.length, tl.lines[0].words.length);
  const xs = a.tokens.map((t) => t.x);
  assert.ok(Math.abs(Math.max(...xs) + Math.min(...xs)) < a.w, '整组大致居中');
  assert.equal(a.tokens.filter((t) => t.key).length, 1);
  const key = a.tokens.find((t) => t.key);
  assert.ok(a.tokens.every((t) => t.size <= key.size + 1));
  const col = layoutLine(tl.lines[0], { ...opts, motion: 'column' });
  assert.equal(col.vertical, true);
  assert.ok(col.h > col.w);
});

test('lineAnchor：浮现原地不动，竖排一列列往左，运镜每句换个位置', () => {
  const vp = { seed: 7, vw: 1280, vh: 600 };
  assert.deepEqual(lineAnchor(5, { ...vp, motion: 'float' }), { x: 0, y: 0 });
  const widths = [100, 120, 90];
  const xs = [0, 1, 2].map((i) => lineAnchor(i, { ...vp, motion: 'column', widths }).x);
  assert.ok(xs[0] > xs[1] && xs[1] > xs[2]);
  const d1 = lineAnchor(1, { ...vp, motion: 'drift' });
  assert.ok(Math.hypot(d1.x, d1.y) > 300);
  assert.deepEqual(lineAnchor(3, { ...vp, motion: 'drift' }), lineAnchor(3, { ...vp, motion: 'drift' }));
});

test('tame：封面取色压到低饱和、低亮度，亮色封面也是暗底', () => {
  for (const rgb of [[255, 0, 200], [255, 255, 0], [250, 250, 240], [20, 160, 60]]) {
    const [r, g, b] = tame(rgb);
    const max = Math.max(r, g, b) / 255, min = Math.min(r, g, b) / 255, l = (max + min) / 2;
    assert.ok(l <= 0.165, `${rgb} 亮度 ${l}`);
    const sat = max === min ? 0 : (max - min) / (1 - Math.abs(2 * l - 1));
    assert.ok(sat <= 0.3, `${rgb} 饱和度 ${sat}`);
  }
});

test('预设表：每个预设都有动法和背景，默认样式在列表里，经典放最后', () => {
  for (const p of Object.values(PRESETS)) {
    assert.ok(['drift', 'float', 'column'].includes(p.motion));
    assert.ok(['fog', 'glass', 'dots'].includes(p.bg));
  }
  assert.ok(STYLES.includes(DEFAULT_STYLE));
  assert.equal(STYLES.at(-1), 'classic');
});

test('运镜：快歌镜头挪得比慢歌少', () => {
  const at = (pace) => lineAnchor(1, { motion: 'drift', seed: 9, vw: 1280, vh: 600, pace });
  const dist = ({ x, y }) => Math.hypot(x, y);
  assert.ok(dist(at('fast')) < dist(at('slow')));
});

// ── 服务端：/lyric/new 一次拿逐字和翻译；接口不认就退回 /lyric；备用音源只有 LRC ──
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-lyric-full-'));
process.env.CLAUDIO_DATA_DIR = fixture;
process.env.CLAUDIO_RESOURCE_ROOT = fixture;
after(() => fs.rmSync(fixture, { recursive: true, force: true }));

test('ncm.lyricFull：有逐字就一起回；/lyric/new 空着时退回 /lyric', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  let routes = {};
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'localhost' && url.port === '3000') {
      calls.push(url.pathname);
      const body = routes[url.pathname] ?? {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(input, init);
  };
  try {
    const ncm = await import('../server/ncm.js');
    routes = { '/lyric/new': { lrc: { lyric: '[00:01]行' }, yrc: { lyric: '[1000,500](1000,500,0)行' }, tlyric: { lyric: '[00:01]译' } } };
    assert.deepEqual(await ncm.lyricFull('123'), { lrc: '[00:01]行', yrc: '[1000,500](1000,500,0)行', tlrc: '[00:01]译' });
    routes = { '/lyric/new': {}, '/lyric': { lrc: { lyric: '[00:02]旧接口' } } };
    calls.length = 0;
    assert.deepEqual(await ncm.lyricFull('124'), { lrc: '[00:02]旧接口', yrc: '', tlrc: '' });
    assert.deepEqual(calls, ['/lyric/new', '/lyric']);
    // 记住：同一首再问不打网易云
    calls.length = 0;
    routes = {};
    assert.equal((await ncm.lyricFull('123')).yrc, '[1000,500](1000,500,0)行');
    assert.deepEqual(calls, []);
    // 逐字接口报错退回普通歌词：标 partial、不记，下次再问
    let fail = true;
      routes = { '/lyric': { lrc: { lyric: '[00:03]退回' } } };
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => (fail && String(input).includes('/lyric/new') ? new Response('x', { status: 500 }) : origFetch(input, init));
    const first = await ncm.lyricFull('125');
    assert.equal(first.partial, true);
    assert.equal(first.lrc, '[00:03]退回');
    fail = false;
    routes = { '/lyric/new': { lrc: { lyric: '[00:03]新' }, yrc: { lyric: '[3000,500](3000,500,0)新' } } };
    assert.equal((await ncm.lyricFull('125')).yrc, '[3000,500](3000,500,0)新');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('cachedLyric：同一首只取一次（在途也共用），失败的不记', async () => {
  const calls = [];
  let fail = true;
  const get = cachedLyric(async (id) => { calls.push(id); if (id === '9' && fail) throw new Error('x'); return { lrc: id, yrc: '', tlrc: '' }; });
  const [a, b] = await Promise.all([get('1'), get(1)]);
  assert.equal(a, b);
  await get('1');
  assert.deepEqual(calls, ['1']);
  await assert.rejects(get('9'));
  fail = false;
  assert.equal((await get('9')).lrc, '9');
  assert.deepEqual(calls, ['1', '9', '9']);
  // 服务端说只拿到一半的也不记
  const seen = [];
  const half = cachedLyric(async (id) => { seen.push(id); return { lrc: 'x', partial: seen.length === 1 }; });
  await half('7'); await half('7'); await half('7');
  assert.deepEqual(seen, ['7', '7']);
});

test('paneBase：字号跟栏宽走，窄栏不小于 18，宽栏封顶 76，矮栏按高度收', () => {
  assert.equal(paneBase('float', 600, 700), 57);
  assert.equal(paneBase('float', 150, 700), 18);
  assert.equal(paneBase('drift', 2000, 2000), 76);
  assert.ok(paneBase('float', 800, 200) <= 36);
});


test('resolveMood：手动优先；自动时 定时关 → 睡前，窄窗 → 极静，22:30–06:00 进沉浸 → 夜间，其余明亮', () => {
  assert.deepEqual(MOODS, ['auto', 'bright', 'sleep', 'calm']);
  assert.equal(resolveMood({ manual: 'calm', sleepOn: true }), 'calm');
  assert.equal(resolveMood({ sleepOn: true, narrow: true }), 'sleep');
  assert.equal(resolveMood({ narrow: true, immersive: true, minutes: 23 * 60 }), 'calm');
  assert.equal(resolveMood({ immersive: true, minutes: 22 * 60 + 30 }), 'night');
  assert.equal(resolveMood({ immersive: true, minutes: 5 * 60 + 59 }), 'night');
  assert.equal(resolveMood({ immersive: true, minutes: 6 * 60 }), 'bright');
  assert.equal(resolveMood({ immersive: false, minutes: 23 * 60 }), 'bright');
  // 氛围只改亮度、快慢、染色和默认预设
  for (const scene of Object.values(MOOD_SCENES)) for (const k of Object.keys(scene)) assert.ok(['preset', 'light', 'tempo', 'tint'].includes(k), k);
  assert.equal(MOOD_SCENES.sleep.preset, 'float');
  assert.ok(MOOD_SCENES.sleep.light < MOOD_SCENES.night.light);
});

test('高分屏锐利排版与 3D 纵深轨迹：焦平面零旋转、运镜前向推进不重叠', () => {
  const tl = buildTimeline({ yrc: YRC });
  for (const motion of ['drift', 'float', 'column']) {
    const lay = layoutLine(tl.lines[0], { motion, seed: 99, base: 72, maxW: 1280, maxH: 600 });
    assert.equal(lay.tilt, 0, `${motion} 焦平面整句零旋转`);
    assert.ok(lay.tokens.every((t) => t.rot === 0), `${motion} 焦平面单字零旋转`);
  }
  const pts = [0, 1, 2, 3].map((i) => lineAnchor(i, { motion: 'drift', seed: 11, vw: 1280, vh: 600, pace: 'mid' }));
  for (let i = 1; i < pts.length; i += 1) {
    assert.ok(pts[i].x > pts[i - 1].x, 'drift 锚点单向递进，前后句不会来回撞在同一位置');
    assert.ok(pts[i].y > pts[i - 1].y, 'drift 锚点纵向缓步推进，前后句自然错层');
  }
});

test('样式防回归：无全局 body::before 点阵污染、含 3D 景深层、Windows 字体与细滚动条', () => {
  const css = fs.readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');
  assert.ok(!/body::before\s*\{[^}]*radial-gradient/i.test(css), '普通页不再全局叠点阵背景');
  assert.ok(/\.cine\[data-bg="dots"\]/.test(css), '点阵仅在专属 dots 样式中生效');
  assert.ok(/perspective:\s*\d+px/.test(css) && /preserve-3d/.test(css), '银幕歌词启用真实 3D 透视舞台');
  for (const depth of ['-2', '-1', '0', '1']) {
    assert.ok(css.includes(`[data-depth="${depth}"]`), `缺少景深层 data-depth="${depth}"`);
  }
  assert.ok(!/"SimSun"/.test(css), 'Windows 衬线字体栈不再回落锯齿 SimSun');
  assert.ok(css.includes('::-webkit-scrollbar-thumb'), '包含自定义深浅色细滚动条，消除 Windows 白色粗滚动条');
});

test('公用版静态缓存策略：HTML 保持 no-cache 协商、匹配内容哈希的 ?v= 走强缓存 immutable、无版本或旧版本回落 no-cache', async () => {
  const { applyStaticCacheHeaders } = await import('../server/static-cache.js');
  const runHeader = (filePath, url, expectedVersion = '') => {
    const headers = {};
    applyStaticCacheHeaders(
      { setHeader: (k, v) => { headers[k.toLowerCase()] = v; } },
      filePath,
      { url },
      { expectedVersion },
    );
    return headers['cache-control'];
  };
  assert.equal(runHeader('/web/index.html', '/'), 'no-cache');
  assert.equal(runHeader('/web/styles.css', '/styles.css?v=abcd1234', 'abcd1234'), 'public, max-age=31536000, immutable');
  assert.equal(runHeader('/web/styles.css', '/styles.css?v=stale000', 'abcd1234'), 'no-cache');
  assert.equal(runHeader('/web/styles.css', '/styles.css'), 'no-cache');
  assert.equal(runHeader('/web/public.js', '/public.js?v=abcd1234', 'abcd1234'), 'public, max-age=31536000, immutable');
  const src = fs.readFileSync(new URL('../server/public/app.js', import.meta.url), 'utf8');
  assert.ok(src.includes('createWebAssets') && src.includes('applyStaticCacheHeaders'), '公用版静态服务必须接入内容哈希版本化与统一缓存头策略');
});
