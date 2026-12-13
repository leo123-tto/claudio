/**
 * 银幕歌词（沉浸歌词的另一种样式，两版共用）：暗场里一词一词按真实时间亮起，镜头跟着字走，旧句虚化退场；
 * 背景是按封面取色的烟雾，加颗粒、暗角，台式机全屏再加电影画幅和甩镜头的拖影。
 *
 * 纯函数（node --test 可测）：
 *   parseYrc(text) → [{ t, d, segs: [{ t, d, text }] }]   网易云逐字歌词，秒
 *   buildTimeline({ lrc, yrc, tlrc }) → { mode: 'word'|'line'|'none', lines: [{ t, end, text, trans, words }] }
 *     有逐字时间就用，没有就按行：一行的词同一时刻出现，不编逐字时间。
 *   songPace(lines) → 'slow' | 'mid' | 'fast'   按字密度：慢歌字像呼吸一样淡入，快歌字弹出来
 *   layoutLine(line, { motion, seed, base, maxW, maxH }) → { tokens, w, h }   同样输入同样输出（seek、换尺寸都能重算）
 * 界面：
 *   createCinema({ document, fetchLyric, pane, buttons, moodButtons, defaultStyle }) → { setSong(song), setTime(t), setStyle(s), getStyle(), getMood(), setScene({light, tempo, tint}), setSleep(msLeft), goodnight(ms), destroy() }
 *   氛围（MOODS / resolveMood）：自动 / 明亮 / 睡前 / 极静，按钮循环，只改亮度、快慢、染色和默认预设。
 *   setTime 由播放引擎的歌词时钟每帧调（暂停、后台标签页时时钟本来就停），这里不另起常驻 RAF。
 *   两处放：沉浸时铺满整屏（screen，挂在 .backdrop）；普通页挂进舞台栏（pane，传了 pane 才有），按栏宽排字，
 *   不要黑边、颗粒、甩镜头拖影、烟雾、暗场底（CSS 按 data-place 关）。同一个实例来回挪，样式一处切两处一致。
 *   fetchLyricFull(id)：逐字歌词按歌 id 缓存（连同在途请求），同一首在这一页只取一次；两个播放引擎的普通歌词也走它。
 */
import { parseLrc, isCreditLine } from './lyrics.js?v=68';

// 预设：动法（motion：drift 一镜到底 / float 原地浮现 / column 竖排一列列往左）× 背景（bg：fog 封面烟雾 / glass 纯黑玻璃 / dots 点阵）。
// 加一种预设只要在这里加一行、在 styles.css 里按 data-preset 配色；按钮按 STYLES 的顺序循环，DEFAULT_STYLE 是第一次打开时的样式。
// 场景参数（每个预设都可以带，setScene 还能临时盖掉）：light 整体亮度 0–1、tempo 动画快慢（<1 更慢）、tint 封面染色强度 0–1。
export const SCENE_DEFAULTS = { light: 1, tempo: 1, tint: 1 };
export const PRESETS = {
  cinema: { name: '影院', motion: 'drift', bg: 'fog', bars: true, grain: true, doodle: false },
  float: { name: '悬浮', motion: 'float', bg: 'glass', bars: false, grain: false, doodle: false },
  dots: { name: '点阵', motion: 'float', bg: 'dots', bars: false, grain: false, doodle: false },
  column: { name: '竖排', motion: 'column', bg: 'fog', bars: true, grain: true, doodle: false },
};
export const STYLES = [...Object.keys(PRESETS), 'classic'];
export const STYLE_NAMES = { ...Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, v.name])), classic: '经典' };
export const DEFAULT_STYLE = 'float';
const STORE_KEY = 'claudio-lyric-style';

// 氛围（场景，方案见 docs/research/2026-12-04-歌词沉浸模式/场景配置_Gemini.md）：只改亮度、快慢、染色强度和默认预设。
// 「自动」按老板本来就会做的动作猜：开了定时关 → 睡前；窗口拖窄（不是真全屏）→ 极静；22:30–06:00 进沉浸 → 柔暗兜底；其余明亮。不按设备判断。
// 手动点过就这一次打开页面里一直用它（刷新、或关掉定时关后回到自动）。按钮按 MOODS 的顺序循环。
export const MOODS = ['auto', 'bright', 'sleep', 'calm'];
export const MOOD_NAMES = { auto: '自动', bright: '明亮', sleep: '睡前', calm: '极静', night: '夜间' };
export const MOOD_SCENES = {
  bright: {},
  night: { light: 0.8, tempo: 0.9, tint: 0.6 }, // 只在「自动」里出现：夜里进沉浸先柔一点
  sleep: { preset: 'float', light: 0.62, tempo: 0.72, tint: 0.25 },
  calm: { light: 0.9, tempo: 0.8, tint: 0.35 }, // 不换预设：窄窗、手机一打开就是极静，不能把自己存的样式顶掉
};
export const NARROW_WIDTH = 900;
export function resolveMood({ manual = 'auto', sleepOn = false, narrow = false, immersive = false, minutes = 12 * 60 } = {}) {
  if (manual !== 'auto' && MOOD_SCENES[manual]) return manual;
  if (sleepOn) return 'sleep';
  if (narrow) return 'calm';
  if (immersive && (minutes >= 22 * 60 + 30 || minutes < 6 * 60)) return 'night';
  return 'bright';
}
// 歌词时钟整体提前 0.25 秒（给滚动留余量）；逐词点亮只提前一点，入场动画刚好压在字头上
const WORD_LEAD = 0.12;

// ── 解析 ──

export function parseYrc(text) {
  if (!text) return [];
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('{')) continue; // 开头的 JSON 行是作词作曲署名
    const head = line.match(/^\[(\d+),(\d+)\]/);
    if (!head) continue;
    const segs = [];
    for (const m of line.slice(head[0].length).matchAll(/\((\d+),(\d+),[^)]*\)([^(]*)/g)) {
      if (m[3]) segs.push({ t: Number(m[1]) / 1000, d: Number(m[2]) / 1000, text: m[3] });
    }
    const body = segs.map((s) => s.text).join('').trim();
    if (!body || isCreditLine(body)) continue;
    out.push({ t: Number(head[1]) / 1000, d: Number(head[2]) / 1000, segs });
  }
  return out.sort((a, b) => a.t - b.t);
}

const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;
const PUNCT = /^[\s\p{P}\p{S}]+$/u;
const LATIN = /[A-Za-z]/;

// 一行字切成「词」（中文按分词，英文按空格）；返回每个词在原串里的 [起, 止)
function splitWords(text) {
  const words = [];
  if (segmenter) {
    for (const part of segmenter.segment(text)) words.push({ text: part.segment, a: part.index, b: part.index + part.segment.length });
  } else {
    let i = 0;
    for (const ch of text) { words.push({ text: ch, a: i, b: i + ch.length }); i += ch.length; }
  }
  return words.filter((w) => !PUNCT.test(w.text)).map((w) => ({ ...w, text: w.text.trim() }));
}

// 逐字时间合成词：词的开始 = 覆盖它的第一个字的开始，结束 = 最后一个字的结束（只用真实时间，不插值）
function wordsFromSegs(segs) {
  let text = '';
  const spans = segs.map((s) => { const a = text.length; text += s.text; return { ...s, a, b: text.length }; });
  return splitWords(text).map((w) => {
    const hit = spans.filter((s) => s.b > w.a && s.a < w.b);
    const t = Math.min(...hit.map((s) => s.t));
    const end = Math.max(...hit.map((s) => s.t + s.d));
    return { text: w.text, t, d: Math.max(0, end - t) };
  });
}

// 一行长歌词按句中的空格（英文按逗号 / 双空格）拆成几个短句，各用自己第一个字的真实时间；按行的歌词不拆（拆了就得猜时间）
const CJK = /[\u3040-\u30ff\u3400-\u9fff]/; // 韩文词间有空格，按英文处理
export function splitPhrases(line) {
  const cjk = CJK.test(line.segs.map((s) => s.text).join(''));
  const cut = (text) => (cjk ? /\s$/.test(text) : /[,，;；]\s*$|\s{2,}$/.test(text));
  const parts = [];
  let cur = [];
  for (const seg of line.segs) {
    cur.push(seg);
    if (cut(seg.text)) { parts.push(cur); cur = []; }
  }
  if (cur.length) parts.push(cur);
  // 太碎的（一两个字）并回前一句
  const merged = [];
  for (const part of parts) {
    const n = charCount(part.map((s) => s.text).join(''));
    if (merged.length && n <= 2) merged[merged.length - 1].push(...part);
    else if (n) merged.push(part);
  }
  if (merged.length <= 1) return [{ ...line, first: true }];
  return merged.map((segs, k) => {
    const t = segs[0].t, last = segs[segs.length - 1];
    return { t, d: last.t + last.d - t, segs, first: k === 0 };
  });
}

export function buildTimeline({ lrc = '', yrc = '', tlrc = '' } = {}) {
  const trans = (parseLrc(tlrc) || []).filter((l) => l.t != null && l.text && l.text !== '//');
  const transAt = (t) => {
    let best = null;
    for (const l of trans) if (Math.abs(l.t - t) <= 0.6 && (!best || Math.abs(l.t - t) < Math.abs(best.t - t))) best = l;
    return best?.text || '';
  };
  const yrcLines = parseYrc(yrc).flatMap(splitPhrases);
  if (yrcLines.length) {
    const lines = yrcLines.map((l, i) => {
      const words = wordsFromSegs(l.segs);
      const next = yrcLines[i + 1]?.t ?? Infinity;
      return { t: l.t, end: Math.min(next, l.t + l.d), text: l.segs.map((s) => s.text).join('').trim(), trans: l.first ? transAt(l.t) : '', words };
    }).filter((l) => l.words.length);
    if (lines.length) return { mode: 'word', lines };
  }
  const plain = (parseLrc(lrc) || []).filter((l) => l.t != null);
  if (!plain.length) return { mode: 'none', lines: [] };
  const lines = plain.map((l, i) => {
    // 按行：词的时间都是这一行的时间（不编逐字时间）；一行拆成 2–3 个意群（phrase），入场时依次浮现，只是入场动画
    // 行尾封顶：后面是长间奏时，最后一句不一直挂着
    const end = Math.min(plain[i + 1]?.t ?? l.t + 6, l.t + Math.max(4.5, charCount(l.text) * 0.5));
    const words = splitWords(l.text);
    const parts = l.text.split(/\s+/).filter(Boolean);
    let phrase = (w) => { let at = 0; for (let k = 0; k < parts.length; k += 1) { at = l.text.indexOf(parts[k], at) + parts[k].length; if (w.a < at) return Math.min(k, 3); } return 0; };
    if (parts.length < 2) {
      const groups = words.length >= 6 ? 3 : words.length >= 3 ? 2 : 1;
      phrase = (_w, k) => Math.floor((k * groups) / words.length);
    }
    return { t: l.t, end, text: l.text, trans: transAt(l.t), words: words.map((w, k) => ({ text: w.text, t: l.t, d: Math.max(0, end - l.t), phrase: phrase(w, k) })) };
  });
  return { mode: 'line', lines };
}

const charCount = (text) => [...String(text).replace(/\s+/g, '')].length;

export function songPace(lines) {
  let chars = 0, secs = 0;
  for (const l of lines || []) {
    const span = Math.min(l.end - l.t, 12);
    if (!(span > 0.3)) continue;
    chars += charCount(l.text);
    secs += span;
  }
  if (!secs) return 'mid';
  const cps = chars / secs;
  return cps < 2.4 ? 'slow' : cps > 4.6 ? 'fast' : 'mid';
}

// ── 排版 ──

// 种子随机：同一首歌同一行每次都排成一样
export function rng(seed) {
  let s = (seed >>> 0) || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}
export function hash(text) {
  let h = 2166136261;
  for (const ch of String(text)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const PARTICLES = new Set('的了着过吗呢啊吧呀哦么也在是就都又还和与把被给让向从对而之其我你他她它们这那个一'.split(''));
const isParticle = (w) => charCount(w.text) === 1 && PARTICLES.has(w.text);
// 估字宽（em）：中日文一字一个 em，拉丁字母约 0.56
function textEm(text) {
  let em = 0;
  for (const ch of String(text)) em += /[\u0000-ɏ]/.test(ch) ? (ch === ' ' ? 0.3 : 0.56) : 1;
  return em;
}

// 每个词的字号倍数：虚词轻盈、拖得长的重词沉稳突出，拉开克制而高级的电影排版层次
function weights(line, rand, motion) {
  const timed = line.words.some((w, i) => i && w.t !== line.words[0].t);
  const ws = line.words.map((w) => {
    const n = Math.max(1, charCount(w.text));
    let score;
    if (isParticle(w)) score = 0;
    else if (timed) score = Math.min(1, Math.max(0, (w.d / n - 0.14) / 0.42)) * 0.78 + (n >= 2 ? 0.22 : 0);
    else score = n === 2 ? 0.62 : n === 1 ? 0.45 : 0.42;
    return score;
  });
  const top = ws.indexOf(Math.max(...ws));
  const [lo, span] = motion === 'float' ? [0.76, 0.36] : motion === 'column' ? [0.68, 0.46] : [0.66, 0.68];
  return ws.map((score, i) => {
    let size = lo + score * span + rand() * 0.08;
    if (isParticle(line.words[i])) size = lo * 0.84;
    if (i === top && !isParticle(line.words[i])) size = Math.max(size, lo + span * 0.86);
    if (LATIN.test(line.words[i].text)) size *= 0.84;
    return size;
  });
}

export function layoutLine(line, { motion = 'drift', seed = 1, base = 64, maxW = 900, maxH = 600 } = {}) {
  const rand = rng(seed);
  const sizes = weights(line, rand, motion);
  const top = sizes.indexOf(Math.max(...sizes));
  // 运镜里极短诗意句偶尔竖排，不频繁乱切
  const vertical = motion === 'column'
    || (motion === 'drift' && charCount(line.text) <= 6 && !LATIN.test(line.text) && rand() < 0.15);
  const tokens = [];
  const gap = base * (motion === 'float' ? 0.12 : 0.16);
  const limit = vertical ? maxH * 0.84 : maxW * (motion === 'float' ? 0.9 : 0.78);
  let main = 0, cross = 0, rowSize = 0, prev = null;
  line.words.forEach((w, i) => {
    const px = sizes[i] * base;
    const em = textEm(w.text);
    // 竖排一字一行，横排一词一块
    const along = vertical ? px * charCount(w.text) * 1.06 : px * em;
    const across = vertical ? px * (LATIN.test(w.text) ? em : 1) : px * 1.24;
    let a, c;
    if (main > 0 && main + gap + along > limit) {
      cross += (rowSize || across) * (vertical ? 1.18 : 1.12);
      main = motion === 'float' ? 0 : rand() * base * 0.45;
      rowSize = 0;
    }
    a = main + (main ? gap : 0) + along / 2;
    // 保持光学基线工整：漂移模式仅做极克制的诗意错落，不把虚词甩成杂乱上标
    c = cross + (motion === 'float' ? 0 : (isParticle(w) ? base * 0.06 : (rand() - 0.5) * base * 0.08));
    main = a + along / 2;
    rowSize = Math.max(rowSize, across);
    const tok = {
      text: w.text, t: w.t, d: w.d, phrase: w.phrase || 0, size: Math.round(px), a, c, along, across,
      // 焦平面零旋转，彻底避免 Windows DirectWrite/Skia 高分屏旋转插值发虚
      rot: 0,
      key: i === top, accent: i === top && rand() < 0.55, // 每句最多一个暖金重词
      vertical,
    };
    tokens.push(tok);
    prev = tok;
  });
  // 竖排一列从右往左数；横排一行从上往下
  for (const tok of tokens) {
    if (vertical) { tok.x = -tok.c; tok.y = tok.a; } else { tok.x = tok.a; tok.y = tok.c; }
  }
  // float：每行各自居中
  if (motion === 'float') {
    const rows = new Map();
    for (const tok of tokens) rows.set(tok.y, Math.max(rows.get(tok.y) || 0, tok.x + tok.along / 2));
    for (const tok of tokens) tok.x -= rows.get(tok.y) / 2;
  }
  // 整组居中到 (0, 0)
  const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
  for (const tok of tokens) {
    const hw = (vertical ? tok.across : tok.along) / 2, hh = (vertical ? tok.along : tok.across) / 2;
    box.x0 = Math.min(box.x0, tok.x - hw); box.x1 = Math.max(box.x1, tok.x + hw);
    box.y0 = Math.min(box.y0, tok.y - hh); box.y1 = Math.max(box.y1, tok.y + hh);
  }
  const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
  for (const tok of tokens) { tok.x = Math.round(tok.x - cx); tok.y = Math.round(tok.y - cy); }
  const w = box.x1 - box.x0, h = box.y1 - box.y0;
  // 一句太长放不下画面（多半是按行的长歌词）：整体缩小重排
  const over = Math.max(w / (maxW * 0.88), h / (maxH * 0.78));
  if (over > 1 && base > 20) return layoutLine(line, { motion, seed, base: Math.max(20, base / over * 0.96), maxW, maxH });
  return { tokens, w, h, vertical, tilt: 0 };
}

// 每行在「世界」里的落点：运镜沿自然递进的电影轨迹推进（前句稳定退向后上方景深、下句从前下方入画，绝不来回撞在同一处）；竖排一列列往左排；浮现原地不动
export function lineAnchor(i, { motion, seed, vw, vh, widths = [], pace = 'mid' }) {
  if (motion === 'float') return { x: 0, y: 0 };
  if (motion === 'column') {
    let x = 0;
    for (let k = 1; k <= i; k += 1) x -= ((widths[k - 1] || 0) + (widths[k] || 0)) / 2 + vw * 0.06;
    return { x, y: 0 };
  }
  let x = 0, y = 0;
  const scale = pace === 'fast' ? 0.66 : pace === 'slow' ? 1 : 0.84;
  for (let k = 1; k <= i; k += 1) {
    const r = rng(seed + k * 7919);
    // 持续向前推进的电影走位（横向在 +34% 左右与轻摆间递进，纵向缓步下行），确保 past-2 / past-1 / current / next-1 各自独立成层、绝不叠压
    const dx = (0.28 + r() * 0.12) * (k % 2 ? 1 : 0.72) * vw * scale;
    const dy = (0.24 + r() * 0.12) * vh * scale;
    x += dx;
    y += dy;
  }
  return { x, y };
}

// ── 封面取色 ──
// 只留色相：饱和度压到 ≤ 28%、亮度压到 10%–16%，背景永远是「带一点冷暖倾向的黑」，亮封面也不会变 KTV
export function tame([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  let h = 0, sat = 0;
  if (d) {
    sat = d / (1 - Math.abs(2 * l - 1));
    h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const S = Math.min(sat, 0.28), L = Math.min(0.16, Math.max(0.1, l * 0.4));
  const c = (1 - Math.abs(2 * L - 1)) * S, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = L - c / 2;
  const [r1, g1, b1] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [r1, g1, b1].map((v) => Math.round((v + m) * 255));
}
const FALLBACK = [[38, 35, 24], [24, 27, 34], [34, 26, 22]];
function palette(img, doc) {
  try {
    const c = doc.createElement('canvas');
    c.width = c.height = 24;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, 24, 24);
    const px = g.getImageData(0, 0, 24, 24).data;
    const buckets = new Map();
    for (let i = 0; i < px.length; i += 4) {
      const [r, gg, b] = [px[i], px[i + 1], px[i + 2]];
      const key = `${r >> 5},${gg >> 5},${b >> 5}`;
      const max = Math.max(r, gg, b), min = Math.min(r, gg, b);
      const e = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0, sat: 0 };
      e.n += 1; e.r += r; e.g += gg; e.b += b; e.sat += max ? (max - min) / max : 0;
      buckets.set(key, e);
    }
    const ranked = [...buckets.values()].map((e) => ({ rgb: [e.r / e.n, e.g / e.n, e.b / e.n], score: e.n * (0.35 + e.sat / e.n) }))
      .sort((a, b) => b.score - a.score).slice(0, 3).map((e) => e.rgb);
    return ranked.map(tame);
  } catch { return FALLBACK; }
}

// 一张 256² 的细腻柔和薄雾纹理，避免低分辨率拉伸发糊（只生成一次）
function smokeTexture(doc) {
  const N = 256, c = doc.createElement('canvas');
  c.width = c.height = N;
  const g = c.getContext('2d');
  const img = g.createImageData(N, N);
  const r = rng(20261204);
  const grid = (s) => Array.from({ length: s * s }, r);
  const octaves = [[4, 0.52], [8, 0.28], [16, 0.13], [32, 0.07]].map(([s, amp]) => ({ s, amp, v: grid(s) }));
  const smooth = (t) => t * t * (3 - 2 * t);
  for (let y = 0; y < N; y += 1) for (let x = 0; x < N; x += 1) {
    let v = 0;
    for (const { s, amp, v: cell } of octaves) {
      const fx = (x / N) * s, fy = (y / N) * s, ix = Math.floor(fx), iy = Math.floor(fy);
      const tx = smooth(fx - ix), ty = smooth(fy - iy);
      const at = (cx, cy) => cell[((cy % s) * s) + (cx % s)];
      const top = at(ix, iy) + (at(ix + 1, iy) - at(ix, iy)) * tx;
      const bot = at(ix, iy + 1) + (at(ix + 1, iy + 1) - at(ix, iy + 1)) * tx;
      v += (top + (bot - top) * ty) * amp;
    }
    const o = (y * N + x) * 4, k = Math.round(Math.max(0, Math.min(1, (v - 0.34) * 1.75)) * 255);
    img.data[o] = img.data[o + 1] = img.data[o + 2] = k; img.data[o + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c.toDataURL();
}
function grainTexture(doc) {
  const N = 160, c = doc.createElement('canvas');
  c.width = c.height = N;
  const g = c.getContext('2d');
  const img = g.createImageData(N, N);
  const r = rng(20261207);
  for (let i = 0; i < img.data.length; i += 4) {
    const k = Math.round(112 + (r() - 0.5) * 90);
    img.data[i] = img.data[i + 1] = img.data[i + 2] = k; img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c.toDataURL();
}

// 每句旁边一笔手绘小记号（圈、叉、波浪），入场时一笔画出来
const DOODLES = [
  'M 20 4 a 16 16 0 1 0 0.1 0',
  'M 20 4 L 23 17 L 36 20 L 23 23 L 20 36 L 17 23 L 4 20 L 17 17 Z',
  'M 2 20 q 6 -12 12 0 t 12 0 t 12 0',
  'M 4 30 C 12 4, 28 4, 36 30',
];
function doodle(rand, lay, base, doc) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 40 40');
  svg.setAttribute('class', 'cine-doodle');
  const path = doc.createElementNS(NS, 'path');
  path.setAttribute('d', DOODLES[Math.floor(rand() * DOODLES.length)]);
  path.setAttribute('pathLength', '1');
  svg.append(path);
  const size = Math.round(base * (0.35 + rand() * 0.35));
  const side = rand() < 0.5 ? -1 : 1;
  svg.style.width = svg.style.height = `${size}px`;
  svg.style.setProperty('--x', `${Math.round(side * (lay.w / 2 + base * (0.4 + rand() * 0.6)))}px`);
  svg.style.setProperty('--y', `${Math.round((rand() - 0.5) * (lay.h + base))}px`);
  svg.style.setProperty('--r', `${Math.round((rand() - 0.5) * 60)}deg`);
  return svg;
}

// ── 界面 ──

async function requestLyric(id) {
  const res = await fetch(`/api/lyric?id=${encodeURIComponent(id)}&full=1`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`lyric ${res.status}`);
  const data = await res.json();
  // 个人版 {lyric, yrc, tlyric}，公用版 {lrc, yrc, tlrc}
  return { lrc: data.lyric ?? data.lrc ?? '', yrc: data.yrc || '', tlrc: data.tlyric ?? data.tlrc ?? '', partial: Boolean(data.partial) };
}
// 按歌 id 记住（连同还在路上的请求）：换歌又切回来、口播插进来又回到这首、进出沉浸都不再打网易云；失败的不记
const LYRIC_CACHE_MAX = 40;
export function cachedLyric(request = requestLyric, cache = new Map()) {
  return (id) => {
    const key = String(id);
    if (cache.has(key)) { const hit = cache.get(key); cache.delete(key); cache.set(key, hit); return hit; }
    const job = Promise.resolve().then(() => request(key));
    cache.set(key, job);
    // 失败的、服务端说只拿到一半（逐字接口没答上来，退回了普通歌词）的不记，下次再问
    const drop = () => { if (cache.get(key) === job) cache.delete(key); };
    job.then((data) => { if (data?.partial) drop(); }, drop);
    while (cache.size > LYRIC_CACHE_MAX) cache.delete(cache.keys().next().value);
    return job;
  };
}
export const fetchLyricFull = cachedLyric();

function readStyle(win, fallback) {
  try { const v = win.localStorage.getItem(STORE_KEY); if (STYLES.includes(v)) return v; } catch { /* 隐私模式 */ }
  return fallback;
}

// 舞台栏里的基准字号：跟栏宽走（浮现约 9.5%，运镜大一点），也不超过栏高的 18%；封顶 76px，免得窄栏挤、宽栏太大
export function paneBase(motion, vw, vh) {
  const k = motion === 'float' ? 0.095 : motion === 'column' ? 0.08 : 0.1;
  const byH = motion === 'column' ? vh * 0.1 : vh * 0.18;
  return Math.round(Math.max(18, Math.min(vw * k, byH, 76)));
}

export function createCinema({ document: doc = globalThis.document, fetchLyric = fetchLyricFull, host, pane, button, buttons = [], moodButtons = [], onStyle, defaultStyle = DEFAULT_STYLE } = {}) {
  const win = doc.defaultView;
  const root = doc.createElement('div');
  root.className = 'cine';
  root.setAttribute('aria-hidden', 'true');
  root.innerHTML = '<canvas class="cine-fog" width="640" height="360"></canvas><div class="cine-smoke"></div>'
    + '<div class="cine-cam"><div class="cine-world"></div></div>'
    + '<div class="cine-fore" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>'
    + '<div class="cine-card"><b></b><span></span><i><b></b><b></b><b></b></i></div>'
    + '<div class="cine-vignette"></div><div class="cine-grain"></div><div class="cine-bars"></div><div class="cine-night"></div>';
  const screenHost = host || doc.querySelector('.backdrop') || doc.body;
  const allButtons = [button, ...buttons].filter(Boolean);
  // 现在挂在哪：沉浸 → screen；普通页有舞台栏 → pane；都不是就不干活
  const place = () => (doc.body.classList.contains('fullscreen') ? 'screen' : pane ? 'pane' : null);
  function mount() {
    const p = place() || 'screen';
    root.dataset.place = p;
    const target = p === 'pane' ? pane : screenHost;
    if (root.parentNode === target) return;
    const stream = p === 'pane' ? target.querySelector(':scope > .stream') : null;
    if (stream) stream.after(root); else target.append(root);
  }
  mount();
  const fog = root.querySelector('.cine-fog');
  const fogCtx = fog.getContext?.('2d');
  const cam = root.querySelector('.cine-cam');
  const world = root.querySelector('.cine-world');
  const fore = root.querySelector('.cine-fore');
  const card = root.querySelector('.cine-card');
  // chosen：自己选的样式（记在本机）；style：现在实际用的（氛围可以临时换默认预设，自己这次点过样式就听自己的）
  let chosen = readStyle(win, STYLES.includes(defaultStyle) ? defaultStyle : DEFAULT_STYLE);
  let style = chosen, pickedThisVisit = false;
  let moodManual = 'auto', mood = 'bright', sleepOn = false, nightHold = false, moodScene = {};
  const motion = () => PRESETS[style]?.motion || 'float';
  let song = null, timeline = { mode: 'none', lines: [] }, pace = 'mid', seed = 1;
  let token = 0, texturesMade = false;
  let current = -2, groups = new Map(), layouts = new Map(), anchors = new Map();
  let camX = 0, camY = 0, lastFrame = 0, lastFog = 0, slowFrames = 0, idleTimer = null;
  let colors = FALLBACK, tier = 'full', forcedLite = false, slow = 1, sleepSlow = 1, sleepDim = 1, scene = {};
  const params = () => ({ ...SCENE_DEFAULTS, ...PRESETS[style], ...moodScene, ...scene });
  // 亮度、快慢 = 预设 / 场景 × 睡眠定时（只有开了定时才会变）
  function applyPaletteVars() {
    const [c0, c1] = [colors[0] || FALLBACK[0], colors[1] || FALLBACK[1]];
    root.style.setProperty('--cine-c0', `${c0[0]}, ${c0[1]}, ${c0[2]}`);
    root.style.setProperty('--cine-c1', `${c1[0]}, ${c1[1]}, ${c1[2]}`);
  }
  function applyMood() {
    const p = params();
    slow = sleepSlow / Math.max(0.2, p.tempo);
    const light = Math.max(0, Math.min(1, p.light)) * sleepDim;
    const tint = Math.max(0, Math.min(1, p.tint)) * sleepDim;
    if (light < 1) root.style.setProperty('--light', light.toFixed(3)); else root.style.removeProperty('--light');
    if (slow !== 1) root.style.setProperty('--slow', slow.toFixed(2)); else root.style.removeProperty('--slow');
    root.style.setProperty('--cine-tint', tint.toFixed(3));
  }
  function setScene(next = {}) { scene = { ...next }; applyMood(); }
  const reduced = win?.matchMedia?.('(prefers-reduced-motion: reduce)');

  function pickTier() {
    const fine = win?.matchMedia?.('(pointer: fine)')?.matches;
    const big = (win?.innerWidth || 0) >= 1024;
    tier = !forcedLite && fine && big && !reduced?.matches ? 'full' : 'lite';
    root.dataset.tier = tier;
  }
  function viewport() {
    if (root.dataset.place === 'pane') {
      // 舞台栏：按栏的实际大小排，字号跟栏宽走；栏藏着（量不到）就先不排
      const vw = root.clientWidth, vh = root.clientHeight;
      if (vw < 60 || vh < 60) return null;
      return { vw, vh, bars: 0, base: paneBase(motion(), vw, vh) };
    }
    const vw = win?.innerWidth || 1280, vh = win?.innerHeight || 720;
    // 宽屏全屏时上下留电影黑边（2.39:1），字排在画幅里
    const bars = PRESETS[style]?.bars && tier === 'full' && vw / vh > 1.5 ? Math.max(0, (vh - vw / 2.39) / 2) : 0;
    const h = vh - bars * 2;
    const m = motion();
    const base = Math.max(26, Math.min(vw * (m === 'float' ? 0.064 : 0.068), h * (m === 'column' ? 0.13 : 0.165), m === 'float' ? 128 : 138));
    return { vw, vh: h, bars, base };
  }
  function applyStyle() {
    doc.body.classList.toggle('lyric-cine', style !== 'classic');
    const preset = PRESETS[style];
    root.dataset.preset = style;
    root.dataset.motion = preset?.motion || '';
    root.dataset.bg = preset?.bg || '';
    root.classList.toggle('grain', Boolean(preset?.grain));
    applyMood();
    for (const b of allButtons) {
      b.textContent = STYLE_NAMES[style];
      b.title = `歌词样式：${STYLE_NAMES[style]}`;
    }
  }
  function setStyle(next) {
    if (!STYLES.includes(next)) return;
    chosen = next; pickedThisVisit = true;
    try { win.localStorage.setItem(STORE_KEY, chosen); } catch { /* 记不住就算了 */ }
    useStyle(next);
  }
  function useStyle(next) {
    if (next === style) return;
    style = next;
    applyStyle();
    wasActive = active();
    relayout();
    ensure();
    onStyle?.(style);
  }
  function cycle() { setStyle(STYLES[(STYLES.indexOf(style) + 1) % STYLES.length]); }

  function refreshMood() {
    const minutes = new Date().getHours() * 60 + new Date().getMinutes();
    const narrow = (win?.innerWidth || 1280) < NARROW_WIDTH && !doc.fullscreenElement;
    mood = resolveMood({ manual: moodManual, sleepOn: sleepOn || nightHold, narrow, immersive: doc.body.classList.contains('fullscreen'), minutes });
    const { preset, ...rest } = MOOD_SCENES[mood] || {};
    moodScene = rest;
    root.dataset.mood = mood;
    const label = moodManual === 'auto' ? MOOD_NAMES.auto : MOOD_NAMES[moodManual];
    for (const b of moodButtons) {
      b.textContent = label;
      b.title = moodManual === 'auto' ? `氛围：自动（现在是${MOOD_NAMES[mood]}）` : `氛围：${label}`;
      b.dataset.mood = mood;
    }
    applyMood();
    useStyle(preset && !pickedThisVisit ? preset : chosen);
  }
  function cycleMood() {
    moodManual = MOODS[(MOODS.indexOf(moodManual) + 1) % MOODS.length];
    refreshMood();
  }

  function makeTextures() {
    if (texturesMade) return;
    texturesMade = true;
    try {
      root.querySelector('.cine-smoke').style.backgroundImage = `url(${smokeTexture(doc)})`;
      root.querySelector('.cine-grain').style.backgroundImage = `url(${grainTexture(doc)})`;
    } catch { /* 画不出纹理就只有渐变 */ }
  }

  function setCover(url) {
    colors = FALLBACK;
    applyPaletteVars();
    if (!url || !win?.Image) return;
    const img = new win.Image();
    img.crossOrigin = 'anonymous';
    const mine = token;
    img.onload = () => { if (mine === token) { colors = palette(img, doc); applyPaletteVars(); drawFog(win?.performance?.now?.() ?? 0); } };
    img.src = url.includes('?') || !/^https?:/.test(url) ? url : `${url}?param=64y64`;
  }

  async function load(target) {
    const mine = ++token;
    timeline = { mode: 'none', lines: [] };
    root.classList.remove('ready');
    resetScene();
    if (!target?.id || style === 'classic') return;
    let data = null;
    try { data = await fetchLyric(target.id); } catch { data = null; }
    if (mine !== token) return;
    if (!data || (!data.yrc && !data.lrc)) data = { lrc: target.lyric || '', yrc: '', tlrc: '' };
    const next = buildTimeline(data);
    // 等这首要用的字（思源宋体 600/700 分片）到了再亮，免得先出系统字体、中途换字形；最多等 1.5 秒
    const sample = [...new Set(next.lines.map((l) => l.text).join(''))].join('');
    if (sample && doc.fonts?.load) {
      await Promise.race([
        Promise.all([
          doc.fonts.load('700 64px "Noto Serif SC"', sample).catch(() => {}),
          doc.fonts.load('600 48px "Noto Serif SC"', sample).catch(() => {}),
        ]),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
      if (mine !== token) return;
    }
    timeline = next;
    pace = songPace(timeline.lines);
    root.dataset.pace = pace;
    root.dataset.timing = timeline.mode;
    root.classList.toggle('ready', timeline.lines.length > 0);
    makeTextures();
  }

  // 不是经典样式、而且有地方放（沉浸，或普通页的舞台栏）才干活：经典样式不取逐字歌词、不排版、不画烟雾
  const active = () => style !== 'classic' && Boolean(place());
  let loadedFor = null;
  function ensure() {
    if (!active() || !song || loadedFor === song.id) return;
    loadedFor = song.id;
    load(song);
    setCover(song.cover || '');
  }
  function setSong(next) {
    const same = next?.id && song?.id === next.id;
    song = next?.id ? next : null;
    if (same) return;
    seed = hash(song ? `${song.id}|${song.title}` : 'none');
    card.firstElementChild.textContent = song?.title || '';
    card.querySelector('span').textContent = song?.artist || '';
    token += 1;
    loadedFor = null;
    timeline = { mode: 'none', lines: [] };
    root.classList.remove('ready');
    resetScene();
    ensure();
  }

  function resetScene() {
    world.replaceChildren();
    groups = new Map(); layouts = new Map(); anchors = new Map();
    current = -2; camX = camY = 0;
    world.style.transform = 'translate3d(0px, 0px, 0)';
    if (fore) fore.style.transform = '';
  }
  function syncFogSize() {
    if (!fog || root.dataset.place === 'pane') return;
    const vw = win?.innerWidth || 1280, vh = win?.innerHeight || 720;
    const dpr = Math.min(win?.devicePixelRatio || 1, 1.5);
    // 按真实宽高比和 DPR 自适应高分辨率画布，彻底告别 160×90 拉伸发糊与色块感
    const maxW = tier === 'full' ? 960 : 384;
    const minW = tier === 'full' ? 540 : 280;
    const cw = Math.min(maxW, Math.max(minW, Math.round(vw * dpr * 0.45)));
    const ch = Math.max(180, Math.round(cw * (vh / Math.max(vw, 1))));
    if (fog.width !== cw || fog.height !== ch) { fog.width = cw; fog.height = ch; }
  }
  function relayout() {
    pickTier();
    syncFogSize();
    const keep = current;
    resetScene();
    const vp = viewport();
    if (keep >= -1 && vp) {
      render(keep, lastT, true, vp);
      const m = motion();
      world.style.transform = `translate3d(${m === 'float' ? 0 : Math.round(-camX)}px, ${m === 'float' ? 0 : Math.round(-camY)}px, 0)`;
    }
    drawFog(win?.performance?.now?.() ?? 0);
  }

  function layoutOf(i, vp) {
    if (!layouts.has(i)) {
      layouts.set(i, layoutLine(timeline.lines[i], { motion: motion(), seed: seed + i * 131, base: vp.base, maxW: vp.vw, maxH: vp.vh }));
    }
    return layouts.get(i);
  }
  function anchorOf(i, vp) {
    if (!anchors.has(i)) {
      const widths = motion() === 'column' ? Array.from({ length: i + 1 }, (_, k) => layoutOf(k, vp).w) : [];
      anchors.set(i, lineAnchor(i, { motion: motion(), seed, vw: vp.vw, vh: vp.vh, widths, pace }));
    }
    return anchors.get(i);
  }

  function buildGroup(i, vp) {
    const line = timeline.lines[i];
    const lay = layoutOf(i, vp);
    const at = anchorOf(i, vp);
    const g = doc.createElement('div');
    g.className = `cine-line${lay.vertical ? ' vertical' : ''}`;
    g.style.setProperty('--lx', `${Math.round(at.x)}px`);
    g.style.setProperty('--ly', `${Math.round(at.y)}px`);
    const nodes = lay.tokens.map((tok) => {
      const s = doc.createElement('span');
      s.className = `tok${tok.key ? ' key' : ''}${tok.accent ? ' accent' : ''}`;
      s.textContent = tok.text;
      s.style.fontSize = `${tok.size}px`;
      s.style.setProperty('--x', `${tok.x}px`);
      s.style.setProperty('--y', `${tok.y}px`);
      s.style.setProperty('--r', `${tok.rot.toFixed(2)}deg`);
      g.append(s);
      return s;
    });
    if (PRESETS[style]?.doodle) g.append(doodle(rng(seed + i * 977), lay, vp.base, doc));
    if (line.trans) {
      const tr = doc.createElement('div');
      tr.className = 'cine-trans';
      tr.textContent = line.trans;
      tr.style.setProperty('--y', `${Math.round(lay.h / 2 + Math.max(16, vp.base * 0.28))}px`);
      g.append(tr);
    }
    world.append(g);
    return { el: g, nodes, lay, at, line, trans: g.querySelector('.cine-trans') };
  }

  let lastT = 0;
  function lineAt(t) {
    const lines = timeline.lines;
    let lo = 0, hi = lines.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (lines[mid].t <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
  }

  function render(i, t, instant, vp) {
    root.style.setProperty('--bars', `${Math.round(vp.bars)}px`);
    const m = motion();
    if (i !== current) {
      current = i;
      // 多层 3D 景深：保留前 2 句（中景回声 / 远景记忆，竖排留 4 句）+ 后 1 句（远景预告），构建立体前后纵深
      const keepPast = m === 'column' ? 4 : 2;
      const keepFuture = 1;
      for (const [k, g] of groups) {
        if (k < i - keepPast || k > i + keepFuture) { g.el.remove(); groups.delete(k); }
      }
      // 预建可见窗口里的前后句（避免快进 / 首次进入时没有上一句景深）
      const minK = Math.max(0, i - keepPast);
      const maxK = Math.min(timeline.lines.length - 1, i + keepFuture);
      for (let k = minK; k <= maxK; k += 1) {
        if (!groups.has(k)) {
          const built = buildGroup(k, vp);
          if (k < i) {
            built.nodes.forEach((n) => n.classList.add('on'));
            built.el.classList.add('lit');
          }
          groups.set(k, built);
        }
      }
      for (const [k, g] of groups) {
        const rel = k - i;
        g.el.dataset.depth = String(Math.max(-2, Math.min(1, rel)));
        g.el.classList.toggle('past', rel < 0);
        g.el.classList.toggle('old', rel < -1);
        g.el.classList.toggle('upcoming', rel > 0);
        if (rel < 0) {
          g.nodes.forEach((n) => { n.classList.add('on'); n.classList.remove('sung'); });
          g.trans?.classList.remove('on');
        } else if (rel > 0) {
          g.nodes.forEach((n) => n.classList.remove('on', 'sung'));
          g.trans?.classList.remove('on');
        }
      }
      // 悬浮 / 点阵：按每句真实排版高度（含双行换行与译文高度）动态计算 --dy，彻底杜绝前后句或译文叠压
      if (m === 'float' && i >= 0) {
        const curG = groups.get(i);
        const curH = curG?.lay?.h || vp.base * 1.2;
        const hasTrans = Boolean(curG?.trans && mood !== 'calm');
        const transExtra = hasTrans ? Math.round(Math.max(16, vp.base * 0.28) + 26) : 0;
        const gap = Math.round(Math.max(22, Math.min(56, vp.base * 0.48)));
        curG?.el.style.setProperty('--dy', '0px');
        const p1 = groups.get(i - 1);
        let p1Y = 0;
        if (p1) {
          p1Y = -Math.round(curH / 2 + (p1.lay.h * 0.82) / 2 + gap);
          p1.el.style.setProperty('--dy', `${p1Y}px`);
        }
        const p2 = groups.get(i - 2);
        if (p2) {
          const baseY = p1 ? p1Y - (p1.lay.h * 0.82) / 2 : -curH / 2 - gap;
          const p2Y = Math.round(baseY - (p2.lay.h * 0.7) / 2 - gap * 0.78);
          p2.el.style.setProperty('--dy', `${p2Y}px`);
        }
        const n1 = groups.get(i + 1);
        if (n1) {
          const n1Y = Math.round(curH / 2 + transExtra + (n1.lay.h * 0.84) / 2 + gap * 1.05);
          n1.el.style.setProperty('--dy', `${n1Y}px`);
        }
      }
      if (instant) { const a = i >= 0 ? anchorOf(i, vp) : { x: 0, y: 0 }; camX = a.x; camY = a.y; }
    }
    const line = timeline.lines[i];
    const nextT = timeline.lines[i + 1]?.t ?? Infinity;
    // 唱完一句后过一会儿柔和退入中景；长间奏超过 5 秒回到歌名卡片
    const resting = line && (t > line.end + 0.9 || (m === 'float' && nextT - t < 0.25));
    const interlude = !line ? t < (timeline.lines[0]?.t ?? 0) - 0.6 : resting && nextT - line.end > 5 && nextT - t > 1.2;
    card.classList.toggle('on', timeline.lines.length > 0 && interlude);
    const g = groups.get(i);
    if (g) {
      g.el.classList.toggle('past', Boolean(resting));
      g.el.dataset.depth = resting ? '-1' : '0';
    }
    // 预告句在长间奏时隐藏，避免和片头歌名卡叠在一起
    const nextG = groups.get(i + 1);
    if (nextG) nextG.el.classList.toggle('hidden-depth', Boolean(interlude || (line && nextT - line.end > 6 && nextT - t > 3)));
    // 按行的歌词：意群依次浮现（每组隔一小会儿，最多 0.4 秒），只是入场动画，不当逐字时间用
    const step = timeline.mode === 'line' && line ? Math.min(0.4, (line.end - line.t) * 0.12) : 0;
    let fx = 0, fy = 0, lit = 0;
    if (g) {
      g.nodes.forEach((node, k) => {
        const tok = g.lay.tokens[k];
        const on = t >= tok.t + tok.phrase * step;
        const now = on && t < tok.t + Math.max(tok.d, 0.28);
        if (node.classList.contains('on') !== on) node.classList.toggle('on', on);
        if (node.classList.contains('sung') !== now) node.classList.toggle('sung', now); // 不叫 now：页面上 .now 是正在播放卡片，沉浸时整个藏起来
        if (on) { fx += tok.x; fy += tok.y; lit += 1; }
      });
      g.trans?.classList.toggle('on', lit > 0 && !resting);
      g.el.classList.toggle('lit', lit > 0);
    }
    // 镜头：落在这句的位置，轻微跟焦
    const a = i >= 0 ? anchorOf(i, vp) : { x: 0, y: 0 };
    const follow = m === 'drift' ? 0.28 : m === 'column' ? 0.15 : 0;
    let tx = a.x + (lit ? (fx / lit) * follow : 0);
    let ty = a.y + (lit ? (fy / lit) * follow : 0);
    // 已经亮起的字都要在画里：快出框就把镜头往那边推
    if (g && lit && m !== 'float') {
      const mx = vp.vw * 0.42, my = vp.vh * 0.4;
      const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
      g.lay.tokens.forEach((tok, k) => {
        if (!g.nodes[k].classList.contains('on')) return;
        const half = tok.size * 0.6;
        box.x0 = Math.min(box.x0, a.x + tok.x - half); box.x1 = Math.max(box.x1, a.x + tok.x + half);
        box.y0 = Math.min(box.y0, a.y + tok.y - half); box.y1 = Math.max(box.y1, a.y + tok.y + half);
      });
      const fit = (lo, hi, c, margin) => (hi - lo > 2 * margin ? (lo + hi) / 2 : Math.min(Math.max(c, hi - margin), lo + margin));
      tx = fit(box.x0, box.x1, tx, mx);
      ty = fit(box.y0, box.y1, ty, my);
    }
    return { tx, ty };
  }

  function drawFog(now) {
    if (!fogCtx || PRESETS[style]?.bg !== 'fog' || root.dataset.place === 'pane') return;
    syncFogSize();
    const W = fog.width, H = fog.height, s = now / 1000;
    const tint = Math.max(0, Math.min(1, params().tint));
    fogCtx.globalCompositeOperation = 'source-over';
    fogCtx.fillStyle = '#06070a';
    fogCtx.fillRect(0, 0, W, H);
    // 宽幅丝滑电影氛围光幕（基于封面低饱和主色，绝不刺眼、绝无低分块感）
    const blobs = [
      [0.26, 0.34, 0.055, 0, 0.56, 0.92],
      [0.76, 0.56, 0.042, 1, 0.52, 0.84],
      [0.52, 0.18, 0.036, 2, 0.44, 0.68],
      [0.22, 0.78, 0.048, 1, 0.46, 0.72],
    ];
    for (const [bx, by, sp, ci, rad, alpha] of blobs) {
      const [r, g, b] = colors[ci % colors.length];
      const x = (bx + Math.sin(s * sp + ci * 2.1) * 0.09) * W;
      const y = (by + Math.cos(s * sp * 1.25 + ci) * 0.08) * H;
      const radius = Math.max(W, H) * rad;
      const grad = fogCtx.createRadialGradient(x, y, 0, x, y, radius);
      const a0 = (alpha * tint).toFixed(3);
      const a1 = (alpha * 0.35 * tint).toFixed(3);
      grad.addColorStop(0, `rgba(${r},${g},${b},${a0})`);
      grad.addColorStop(0.48, `rgba(${r},${g},${b},${a1})`);
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      fogCtx.fillStyle = grad;
      fogCtx.fillRect(0, 0, W, H);
    }
    // 电影宽银幕水平柔光束（极克制的变形镜头空气感）
    if (tint > 0.08) {
      const [r0, g0, b0] = colors[0];
      const beamY = H * (0.48 + Math.sin(s * 0.08) * 0.04);
      const beam = fogCtx.createLinearGradient(0, beamY - H * 0.24, 0, beamY + H * 0.24);
      beam.addColorStop(0, 'rgba(0,0,0,0)');
      beam.addColorStop(0.5, `rgba(${Math.min(255, r0 + 36)},${Math.min(255, g0 + 32)},${Math.min(255, b0 + 28)},${(0.16 * tint).toFixed(3)})`);
      beam.addColorStop(1, 'rgba(0,0,0,0)');
      fogCtx.globalCompositeOperation = 'screen';
      fogCtx.fillStyle = beam;
      fogCtx.fillRect(0, 0, W, H);
    }
    // 多层次远景散景光斑（高分辨率光滑圆形，柔和光学边缘，非粗糙马赛克圆块）
    if (tier === 'full' && mood !== 'calm') {
      fogCtx.globalCompositeOperation = 'screen';
      const minDim = Math.min(W, H);
      for (let k = 0; k < 9; k += 1) {
        const depth = 0.4 + (k % 3) * 0.35; // 远 / 中 / 近三档速度与大小
        const x = (((k * 0.137 + s * 0.004 * depth) % 1.16) - 0.08) * W;
        const y = (0.16 + ((k * 0.23) % 0.68)) * H + Math.sin(s * 0.22 * depth + k * 1.7) * (minDim * 0.035);
        const r = minDim * (0.018 + (k % 4) * 0.014) * depth;
        const warm = k % 2 === 0;
        const rgb = warm ? '248,228,194' : '196,216,246';
        const op = (0.065 + (k % 3) * 0.028) * Math.max(0.35, tint);
        const grad = fogCtx.createRadialGradient(x, y, 0, x, y, r);
        grad.addColorStop(0, `rgba(${rgb},${(op * 0.85).toFixed(3)})`);
        grad.addColorStop(0.62, `rgba(${rgb},${(op * 0.55).toFixed(3)})`);
        grad.addColorStop(0.84, `rgba(${rgb},${(op * 0.22).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${rgb},0)`);
        fogCtx.fillStyle = grad;
        fogCtx.beginPath();
        fogCtx.arc(x, y, r, 0, Math.PI * 2);
        fogCtx.fill();
      }
    }
  }

  function setTime(rawT) {
    if (!active() || !timeline.lines.length) return;
    const t = (Number.isFinite(rawT) ? rawT : 0) - WORD_LEAD;
    lastT = t;
    const vp = viewport();
    if (!vp) return;
    const now = win?.performance?.now?.() ?? Date.now();
    const dt = lastFrame ? Math.min(100, now - lastFrame) : 16;
    lastFrame = now;
    // 帧太慢就自动降一档（去掉颗粒、景深虚化）
    if (tier === 'full') {
      slowFrames = dt > 30 ? slowFrames + 1 : Math.max(0, slowFrames - 2);
      if (slowFrames > 90) { forcedLite = true; pickTier(); }
    }
    root.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => root.classList.add('idle'), 400);

    const i = lineAt(t);
    let { tx, ty } = render(i, t, false, vp);
    const m = motion();
    // 下一句快来了：运镜提前平滑推焦过去，字落下时镜头刚好到位
    const next = timeline.lines[i + 1];
    const whipping = next && next.t - t < 0.36 && m !== 'float';
    if (whipping) { const a = anchorOf(i + 1, vp); tx = a.x; ty = a.y; }
    // 跟焦：丝滑指数缓动；接近静止时对齐整像素，防止高分屏亚像素发虚
    const tau = (whipping || Math.hypot(tx - camX, ty - camY) > 260 ? 190 : pace === 'slow' ? 760 : 500) * slow;
    const k = 1 - Math.exp(-dt / tau);
    camX += (tx - camX) * k;
    camY += (ty - camY) * k;
    const inPane = root.dataset.place === 'pane';
    // 悬浮模式保持零抖动整像素定焦；影院全屏仅保留极轻缓呼吸视差（绝不旋转镜头，确保 Windows 字体刀锋清晰）
    const s = now / 1000;
    const driftAmp = m === 'drift' && !inPane && tier === 'full' && !reduced?.matches && mood !== 'calm' ? 1 : 0;
    const hx = driftAmp ? Math.sin(s * 0.42) * 3.5 : 0;
    const hy = driftAmp ? Math.cos(s * 0.34) * 2.5 : 0;
    const wx = m === 'float' ? 0 : Math.round(-camX + hx);
    const wy = m === 'float' ? 0 : Math.round(-camY + hy);
    world.style.transform = `translate3d(${wx}px, ${wy}px, 0)`;
    if (cam.style.transform) cam.style.transform = '';
    if (fore && driftAmp) {
      const fx = Math.round(camX * 0.06 - hx * 2.2);
      const fy = Math.round(camY * 0.06 - hy * 2.2);
      fore.style.transform = `translate3d(${fx}px, ${fy}px, 0)`;
    }
    if (now - lastFog > (tier === 'full' ? 50 : 120)) { lastFog = now; drawFog(now); }
  }

  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(relayout, 150); };
  let resizeTimer = null;
  win?.addEventListener('resize', onResize);
  // 舞台栏的大小不只跟窗口变：口播小卡折叠、对话展开、侧栏出现都会改
  const sizer = pane && win?.ResizeObserver ? new win.ResizeObserver(onResize) : null;
  sizer?.observe(root);
  const onClick = (event) => { event.stopPropagation(); cycle(); };
  for (const b of allButtons) b.addEventListener('click', onClick);
  const onMoodClick = (event) => { event.stopPropagation(); cycleMood(); };
  for (const b of moodButtons) b.addEventListener('click', onMoodClick);
  // 跨过 22:30 / 06:00、拖窄窗口时自动氛围跟着变
  const moodTimer = setInterval(refreshMood, 60_000);
  const onMoodResize = () => { clearTimeout(moodResize); moodResize = setTimeout(refreshMood, 200); };
  let moodResize = null;
  win?.addEventListener('resize', onMoodResize);
  // 进出沉浸：根节点在整屏和舞台栏之间挪，补取歌词、镜头直接落位；没地方放时停掉背景动画
  const Observer = win?.MutationObserver;
  let wasActive = false, wasPlace = place();
  const watcher = Observer ? new Observer(() => {
    const now = active(), where = place();
    if (now === wasActive && where === wasPlace) return; // 控制条藏 / 露也会改 body 的 class，只管进出沉浸
    const placeChanged = where !== wasPlace;
    wasActive = now; wasPlace = where;
    mount();
    if (placeChanged) refreshMood();
    if (now) { ensure(); relayout(); } else root.classList.add('idle');
  }) : null;
  watcher?.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
  root.classList.add('idle');
  pickTier();
  applyPaletteVars();
  applyStyle();
  refreshMood();
  drawFog(0);

  // 睡眠定时最后 5 分钟：画面一点点压暗（到 35%）、动画放慢；到点停播时整页淡到全黑，碰一下再慢慢亮回来
  const SLEEP_WINDOW = 5 * 60_000;
  // msLeft：剩多少毫秒；Infinity = 开着但不按时间（放完这首）；null = 关了
  function setSleep(msLeft) {
    const on = typeof msLeft === 'number' && msLeft >= 0;
    const k = on && msLeft <= SLEEP_WINDOW ? msLeft / SLEEP_WINDOW : 1;
    if (on !== sleepOn) {
      sleepOn = on;
      if (!on && moodManual !== 'auto') moodManual = 'auto'; // 关掉定时关，回到自动
      refreshMood();
    }
    sleepSlow = 1 + (1 - k) * 0.8;
    sleepDim = 0.35 + 0.65 * k;
    applyMood();
  }
  let veil = null;
  function goodnight(ms = 8000) {
    // 到点停播：氛围停在睡前，直到下一次碰页面（不然样式、亮度会在淡出的那一刻弹回去）
    nightHold = true;
    const release = () => { for (const type of ['pointerdown', 'keydown']) doc.removeEventListener(type, release, true); nightHold = false; refreshMood(); };
    for (const type of ['pointerdown', 'keydown']) doc.addEventListener(type, release, true);
    if (!doc.body.classList.contains('fullscreen')) return;
    veil?.remove();
    veil = doc.createElement('div');
    veil.className = 'night-veil';
    doc.body.append(veil);
    void veil.offsetWidth;
    veil.style.transitionDuration = `${ms}ms`;
    veil.classList.add('on');
    const wake = (event) => {
      event.stopPropagation();
      event.preventDefault();
      const v = veil;
      veil = null;
      for (const type of ['pointerdown', 'keydown']) doc.removeEventListener(type, wake, true);
      // 叫醒的这一下不算点击（不然会顺手退出沉浸）
      if (event.type === 'pointerdown') {
        const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
        doc.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => doc.removeEventListener('click', swallow, true), 800);
      }
      v.style.transitionDuration = '1500ms';
      v.classList.remove('on');
      setTimeout(() => v.remove(), 1600);
    };
    for (const type of ['pointerdown', 'keydown']) doc.addEventListener(type, wake, true);
  }

  return {
    setSong,
    setSleep,
    setScene,
    goodnight,
    setTime,
    setStyle,
    getStyle: () => style,
    getMood: () => mood,
    root,
    destroy() {
      token += 1;
      clearTimeout(idleTimer); clearTimeout(resizeTimer);
      watcher?.disconnect();
      sizer?.disconnect();
      clearInterval(moodTimer); clearTimeout(moodResize);
      win?.removeEventListener('resize', onMoodResize);
      for (const b of moodButtons) b.removeEventListener('click', onMoodClick);
      win?.removeEventListener('resize', onResize);
      for (const b of allButtons) b.removeEventListener('click', onClick);
      root.remove();
    },
  };
}
