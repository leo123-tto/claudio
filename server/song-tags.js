// 歌曲标签（包 2）：6 维受控词表，一首歌 5–8 个标签，存数据目录 cache/song-tags.json（同一首歌只打一次）。
// 语种 / 年代 / 曲风先按网易云给的曲风和年份规则直出；情绪 / 节奏 / 人声编曲（以及规则拿不到的语种、年代、曲风）
// 交家里盒子本地模型后台按批打：一次一批、批间隔开、前台在忙就让，不拖慢切歌。模型写出词表外的词一律丢掉。
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { songIdentity } from './bans.js';

export const TAG_DIMS = Object.freeze({
  lang: { name: '语种', max: 1, words: ['华语', '粤语', '英语', '日语', '韩语', '纯音乐', '其他语种'] },
  era: { name: '年代', max: 1, words: ['80s及以前', '90s', '2000s', '2010s', '2020s'] },
  genre: { name: '曲风', max: 2, words: ['抒情流行', '民谣', 'R&B', '摇滚', '独立/Indie', '电子/合成器', '爵士', '古典/新古典', '轻音乐/氛围', '影视原声', '说唱', 'City Pop'] },
  mood: { name: '情绪', max: 2, words: ['温柔治愈', '微郁深沉', '清冷疏离', '温暖怀旧', '松弛惬意', '明亮轻快', '燃/推进感', '克制冷静'] },
  energy: { name: '节奏', max: 1, words: ['极慢/静谧', '中慢/舒缓', '中速/律动', '偏快/动感'] },
  vocal: { name: '人声编曲', max: 2, words: ['清澈女声', '磁性/叙事男声', '乐队/合唱', '钢琴主导', '原声吉他', '电子铺底', '弦乐/电影感'] },
});
export const DIM_KEYS = Object.freeze(Object.keys(TAG_DIMS));
const MODEL_DIMS = ['mood', 'energy', 'vocal'];

// 标签统一写成「维:词」，比如 mood:温柔治愈
export const tagKey = (dim, word) => `${dim}:${word}`;
export function splitTag(tag = '') {
  const at = String(tag).indexOf(':');
  return at > 0 ? { dim: tag.slice(0, at), word: tag.slice(at + 1) } : { dim: '', word: String(tag) };
}
export function isValidTag(tag) {
  const { dim, word } = splitTag(tag);
  return Boolean(TAG_DIMS[dim]?.words.includes(word));
}

export function songKey(song) {
  return songIdentity(song);
}

// 网易云曲风串（如「摇滚-流行摇滚 / 国语」「流行-欧美流行 / 英语」）→ 词表里的曲风。泛泛的「流行」不直出，交模型判断。
const GENRE_RULES = [
  [/r&b|r＆b|节奏布鲁斯|灵魂乐|soul/i, 'R&B'],
  [/city ?pop/i, 'City Pop'],
  [/说唱|嘻哈|hip.?hop|rap|trap/i, '说唱'],
  [/民谣|folk/i, '民谣'],
  [/独立|indie/i, '独立/Indie'],
  [/摇滚|rock|朋克|punk|金属|metal/i, '摇滚'],
  [/电子|电音|合成器|舞曲|edm|house|techno|synth|dance/i, '电子/合成器'],
  [/爵士|jazz|布鲁斯|blues/i, '爵士'],
  [/古典|新古典|classical|交响|室内乐/i, '古典/新古典'],
  [/轻音乐|新世纪|new ?age|氛围|ambient|lo-?fi|纯音乐/i, '轻音乐/氛围'],
  [/原声|影视|ost|soundtrack|动漫|游戏/i, '影视原声'],
  [/抒情/i, '抒情流行'],
];

export function langFrom(song = {}) {
  const tags = String(song.genre || '');
  if (/粤语/.test(tags)) return '粤语';
  if (/日语|日本|J-?pop/i.test(tags)) return '日语';
  if (/韩语|韩国|K-?pop/i.test(tags)) return '韩语';
  if (/欧美|英语|英文/.test(tags)) return '英语';
  if (/华语|国语|中文|闽南/.test(tags)) return '华语';
  if (/纯音乐|轻音乐|新世纪/.test(tags)) return '纯音乐';
  const text = `${song.title || ''} ${song.artist || ''}`;
  if (/[぀-ヿ]/.test(text)) return '日语';
  if (/[가-힯]/.test(text)) return '韩语';
  // 只有汉字分不清国语还是粤语，留给模型
  if (/[一-鿿]/.test(text)) return '';
  return /^[\x20-\x7e]+$/.test(text.trim()) && /[A-Za-z]/.test(text) ? '英语' : '';
}

export function eraFrom(year) {
  const y = Number(year);
  if (!Number.isFinite(y) || y < 1900 || y > 2100) return '';
  if (y < 1990) return '80s及以前';
  if (y < 2000) return '90s';
  if (y < 2010) return '2000s';
  if (y < 2020) return '2010s';
  return '2020s';
}

export function genresFrom(genre = '') {
  const text = String(genre || '');
  const out = [];
  for (const [re, word] of GENRE_RULES) {
    if (re.test(text) && !out.includes(word)) out.push(word);
    if (out.length >= TAG_DIMS.genre.max) break;
  }
  return out;
}

// 规则标签：facts 是网易云拿到的 { year, genre }（song-facts.json / 解析时带的）
export function ruleTags(song = {}, facts = {}) {
  const merged = { ...song, ...facts };
  const out = [];
  const lang = langFrom(merged);
  if (lang) out.push(tagKey('lang', lang));
  const era = eraFrom(merged.year);
  if (era) out.push(tagKey('era', era));
  for (const word of genresFrom(merged.genre)) out.push(tagKey('genre', word));
  return out;
}

// 模型回的一首歌 → 词表内的标签（每维按上限截断，词表外的丢掉）
export function cleanModelTags(item = {}) {
  const out = [];
  for (const dim of DIM_KEYS) {
    const raw = item?.[dim];
    const list = (Array.isArray(raw) ? raw : [raw]).map((word) => String(word || '').trim()).filter(Boolean);
    const valid = [...new Set(list.filter((word) => TAG_DIMS[dim].words.includes(word)))].slice(0, TAG_DIMS[dim].max);
    for (const word of valid) out.push(tagKey(dim, word));
  }
  return out;
}

// 合并：语种、年代以规则为准；曲风规则在前、模型补位；情绪 / 节奏 / 人声编曲只看模型
export function mergeTags(rule = [], model = []) {
  const out = [];
  for (const dim of DIM_KEYS) {
    const fromRule = rule.filter((tag) => splitTag(tag).dim === dim);
    const fromModel = model.filter((tag) => splitTag(tag).dim === dim);
    const pick = ['lang', 'era'].includes(dim) && fromRule.length ? fromRule : [...new Set([...fromRule, ...fromModel])];
    out.push(...pick.slice(0, TAG_DIMS[dim].max));
  }
  return out;
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function createTagStore(file = path.join(config.paths.cache, 'song-tags.json'), { facts = () => ({}) } = {}) {
  let cache = null;
  let mtime = -1;
  function load() {
    try {
      const stat = fs.statSync(file);
      if (cache && stat.mtimeMs === mtime) return cache;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      cache = data && typeof data.songs === 'object' ? data : { version: 1, songs: {} };
      mtime = stat.mtimeMs;
    } catch { cache = cache || { version: 1, songs: {} }; }
    return cache;
  }
  function save(data) {
    writeAtomic(file, data);
    cache = data;
    try { mtime = fs.statSync(file).mtimeMs; } catch { mtime = -1; }
  }
  function entry(song) {
    return load().songs[songKey(song)] || null;
  }
  return {
    file,
    // 这首歌现在的标签：存下的模型标签 + 此刻能拿到的规则标签（年份曲风后到也能用上）
    tagsOf(song) {
      const saved = entry(song);
      const rule = ruleTags(song, { ...facts(song), ...(saved?.facts || {}) });
      return mergeTags(rule, saved?.model || []);
    },
    // 模型打过（或者试了几次都打不出来）就不再排队
    done(song, maxTries = 2) {
      const saved = entry(song);
      return Boolean(saved && (saved.model?.length || (saved.tries || 0) >= maxTries));
    },
    remember(song, { model = null, tried = false } = {}) {
      const key = songKey(song);
      if (!key || key === '|') return;
      const data = load();
      const old = data.songs[key] || { title: String(song.title || ''), artist: String(song.artist || '') };
      const next = { ...old };
      if (song.id && !next.id) next.id = String(song.id);
      if (Array.isArray(model) && model.length) { next.model = model.filter(isValidTag); next.at = new Date().toISOString(); }
      if (tried) next.tries = (old.tries || 0) + 1;
      data.songs[key] = next;
      save({ version: 1, songs: data.songs });
    },
    size() { return Object.keys(load().songs).length; },
    all() { return load().songs; },
  };
}

// 给盒子模型的提示词：一批歌，按词表打情绪 / 节奏 / 人声编曲，规则拿不到的语种 / 年代 / 曲风顺带判断
export function taggingPrompt(songs = [], { known = () => [] } = {}) {
  const vocab = DIM_KEYS.map((dim) => `- ${dim}（${TAG_DIMS[dim].name}，最多 ${TAG_DIMS[dim].max} 个）：${TAG_DIMS[dim].words.join(' / ')}`).join('\n');
  const list = songs.map((song, i) => {
    const facts = known(song).map((tag) => splitTag(tag).word).join('、');
    return `${i}. ${song.title} — ${song.artist}${facts ? `（已知：${facts}）` : ''}`;
  }).join('\n');
  return `你是音乐编目员。给下面每首歌按受控词表打标签，只能用词表里的原词，不要自造词。
词表：
${vocab}
规则：
- 每首歌 mood、energy、vocal 都要给；lang、era、genre 已知的照抄已知，不知道的按你的了解判断。
- 不认识这首歌、拿不准就给空数组，不要猜。
- 只输出 JSON：{"songs":[{"i":0,"lang":"华语","era":"2010s","genre":["民谣"],"mood":["温柔治愈"],"energy":"中慢/舒缓","vocal":["原声吉他"]}]}
歌曲：
${list}`;
}

export function parseTagging(text = '', count = 0) {
  let data = null;
  try {
    const raw = String(text);
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    data = JSON.parse(raw.slice(start, end + 1));
  } catch { return []; }
  const out = Array.from({ length: count }, () => []);
  for (const item of Array.isArray(data?.songs) ? data.songs : []) {
    const i = Number(item?.i);
    if (!Number.isInteger(i) || i < 0 || i >= count) continue;
    out[i] = cleanModelTags(item);
  }
  return out;
}

// 后台打标：一次只跑一批（单飞），批与批至少隔 gapMs；busy() 为真（前台点歌、后台在备节目）就晚点再来。
// call(prompt, { signal }) → 模型原文；拿不到（没 key、盒子不通）就记一次失败，过一阵再试。
export function createTagger({
  store, call, busy = () => false, known = (song) => store.tagsOf(song),
  batchSize = 12, gapMs = 20_000, retryMs = 60_000, maxTries = 2, maxQueue = 1500,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, log = console,
} = {}) {
  const queue = new Map();
  let running = false;
  let timer = null;
  let lastRun = 0;
  let stats = { batches: 0, tagged: 0, failed: 0, lastMs: 0 };

  function schedule(delay) {
    if (timer) return;
    timer = setTimeoutFn(() => { timer = null; void pump(); }, Math.max(0, delay));
    timer?.unref?.();
  }

  async function pump() {
    if (running || !queue.size) return;
    const wait = lastRun + gapMs - Date.now();
    if (wait > 0) { schedule(wait); return; }
    if (busy()) { schedule(5_000); return; }
    running = true;
    const batch = [...queue.values()].slice(0, batchSize);
    for (const song of batch) queue.delete(songKey(song));
    const started = Date.now();
    try {
      const text = await call(taggingPrompt(batch, { known }));
      const tags = parseTagging(text, batch.length);
      batch.forEach((song, i) => {
        if (tags[i]?.some((tag) => MODEL_DIMS.includes(splitTag(tag).dim))) { store.remember(song, { model: tags[i] }); stats.tagged += 1; }
        else store.remember(song, { tried: true });
      });
      stats.batches += 1;
      stats.lastMs = Date.now() - started;
      log.log?.(`[tags] 打标 ${batch.length} 首，${tags.filter((t) => t.length).length} 首有结果，${stats.lastMs}ms，还剩 ${queue.size}`);
    } catch (error) {
      stats.failed += 1;
      // 盒子不通：放回队尾，过一阵再试；不算这几首的失败次数
      for (const song of batch) if (!store.done(song, maxTries)) queue.set(songKey(song), song);
      log.warn?.('[tags] 打标失败：', String(error?.message || error).slice(0, 120));
      lastRun = Date.now() + retryMs - gapMs;
      running = false;
      schedule(retryMs);
      return;
    }
    lastRun = Date.now();
    running = false;
    if (queue.size) schedule(gapMs);
  }

  return {
    enqueue(songs = []) {
      let added = 0;
      for (const song of songs) {
        const key = songKey(song);
        if (!song?.title || !song?.artist || key === '|' || queue.has(key) || queue.size >= maxQueue) continue;
        if (store.done(song, maxTries)) continue;
        queue.set(key, { title: String(song.title), artist: String(song.artist), ...(song.id ? { id: song.id } : {}) });
        added += 1;
      }
      if (added) schedule(0);
      return added;
    },
    pending: () => queue.size,
    stats: () => ({ ...stats, pending: queue.size, running }),
    stop() { if (timer) clearTimeoutFn(timer); timer = null; queue.clear(); },
    pump,
  };
}
