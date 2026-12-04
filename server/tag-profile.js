// 私有标签加权（包 2）：只用老板自己的行为给歌、歌手、标签打分，再按分给发现池排序。
// 分数每次从事件日志现算（不存累加值）：半衰期、晚到的标签、撤销红心都自然生效。
// 手动调整（包 3 的界面用）：cache/tag-overrides.json，多推 +45 / 少推 -45 / 暂时屏蔽；只是可撤销的偏置，不改历史。
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { activeTasteEvents, isFillerEvent, isFriendEvent } from './profile.js';
import { DIM_KEYS, TAG_DIMS, isValidTag, songKey, splitTag } from './song-tags.js';

const DAY_MS = 24 * 3600_000;

// 行为 → 歌曲 / 歌手 / 每枚标签的分（方案 3.2）。explicit 的按 120 天半衰期、留 25% 底；其余 30 天半衰期；seed（收藏冷启动）不衰减。
export const ACTION_WEIGHTS = Object.freeze({
  like: { song: 100, artist: 40, tag: 20, decay: 'explicit' },
  dislike: { song: -100, artist: -50, tag: -22, decay: 'explicit' },
  seed: { song: 60, artist: 25, tag: 10, decay: 'none' },
  replay: { song: 50, artist: 20, tag: 12, decay: 'implicit' },
  complete: { song: 20, artist: 8, tag: 5, decay: 'implicit' },
  partial: { song: 3, artist: 1, tag: 1, decay: 'implicit' },
  quick: { song: -25, artist: -10, tag: -8, decay: 'implicit' },
});
export const HALF_LIFE_DAYS = Object.freeze({ implicit: 30, explicit: 120 });
export const EXPLICIT_FLOOR = 0.25;
// 维度配权：语种 ×0.6、年代 ×0.7，其余 ×1.0（防「华语」一枝独秀）
export const DIM_WEIGHT = Object.freeze({ lang: 0.6, era: 0.7, genre: 1, mood: 1, energy: 1, vocal: 1 });
export const OVERRIDE_BIAS = 45;
// 语种、年代是大类：一次喜欢 / 不喜欢只记一半（2026-12-04 老板定：华语不该因为一次不喜欢掉 20 分），情绪、曲风、人声编曲照旧
export const BROAD_DIMS = Object.freeze(new Set(['lang', 'era']));
export const BROAD_EXPLICIT_RATE = 0.5;
const OVERRIDE_STATES = new Set(['more', 'less', 'block']);
const SAME_PLAY_MS = 10 * 60_000;

// 一条事件算哪种行为；不算的回空。play_progress 不算（和听完 / 跳过是同一次播放，算了就重复记账）；
// 停止、心跳（包 1 加的 play_stopped / play_heartbeat）、垫场歌、朋友推荐没表态的一律 0。
export function actionOf(event = {}) {
  if (!event?.song?.title || isFillerEvent(event)) return '';
  const explicit = ['favorite', 'explicit_like', 'dislike', 'explicit_dislike'].includes(event.type);
  if (isFriendEvent(event) && !explicit) return '';
  if (event.type === 'favorite' || event.type === 'explicit_like') return 'like';
  if (event.type === 'dislike' || event.type === 'explicit_dislike') return 'dislike';
  if (event.type === 'replay' || event.type === 'repeated_request') return 'replay';
  if (event.type === 'play_completed') {
    const ratio = Number(event.listenRatio);
    return !Number.isFinite(ratio) || ratio >= 0.8 ? 'complete' : '';
  }
  if (event.type === 'skip') {
    const sec = Number(event.listenedSec);
    const ratio = Number(event.listenRatio);
    if (Number.isFinite(sec) && Number.isFinite(ratio) && sec < 20 && ratio < 0.2) return 'quick';
    if (Number.isFinite(ratio) && ratio >= 0.35 && ratio < 0.8) return 'partial';
  }
  return '';
}

export function decayFactor(kind, ageDays) {
  const age = Math.max(0, Number(ageDays) || 0);
  if (kind === 'none') return 1;
  if (kind === 'explicit') return EXPLICIT_FLOOR + (1 - EXPLICIT_FLOOR) * Math.pow(0.5, age / HALF_LIFE_DAYS.explicit);
  return Math.pow(0.5, age / HALF_LIFE_DAYS.implicit);
}

// 平滑封顶到 [-100, 100]
export const soft = (x) => 100 * Math.tanh((Number(x) || 0) / 100);

// 一枚标签的自动分 = 收藏先验（0–30）+ 收听口碑（−50–50）+ 明确表态（±100 平滑封顶），合计封顶 ±100。三块分开算，是因为：
// - 收藏 335 首要是按次累加（每首每枚 +10），几乎所有标签都顶到 100，再点喜欢 / 不喜欢也纹丝不动（2026-12-04 副本实测：不喜欢一首，同类歌分数变化不到 1）。
//   所以收藏只当「这一维里他收藏得多的是哪几枚」的先验：按这一维里收藏最多那枚的比例给 0–30。
// - 听完 / 秒切 / 重播是口碑：按出现过这枚标签的那些次的平均好坏算（带收缩，次数少时往 0 靠），听得多不会自己顶满。
// - 喜欢 / 不喜欢按方案的固定尺度：每次 ±20 / −22 记进去再平滑封顶，一次不喜欢就让这几枚标签当场掉约 20 分。
export const PRIOR_MAX = 30;
const IMPLICIT_SCALE = 5;
const IMPLICIT_SHRINK = 3;
const clamp100 = (x) => Math.max(-100, Math.min(100, x));

export function artistsOf(song = {}) {
  return String(song.artist || '').split(/\s*[/／、,&]\s*/).map((name) => name.trim().toLocaleLowerCase()).filter(Boolean);
}

function bump(map, key, value, scene) {
  const item = map.get(key) || { raw: 0, n: 0, scenes: {} };
  item.raw += value;
  item.n += 1;
  if (scene) item.scenes[scene] = (item.scenes[scene] || 0) + value;
  map.set(key, item);
}

function tagItem(tags, tag) {
  let item = tags.get(tag);
  if (!item) { item = { raw: 0, n: 0, fav: 0, num: 0, den: 0, exp: 0, scenes: {} }; tags.set(tag, item); }
  return item;
}

function addTagSignal(item, action, value, factor) {
  item.raw += value * factor;
  item.n += 1;
  if (ACTION_WEIGHTS[action].decay === 'explicit') item.exp += value * factor;
  else { item.num += value * factor; item.den += factor; }
}

// events：listening-events；favorites：收藏曲库（冷启动锚点）；tagsOf(song) → ['mood:温柔治愈', …]
export function deriveTagProfile(events = [], { favorites = [], tagsOf = () => [], now = new Date() } = {}) {
  const tags = new Map();
  const artists = new Map();
  const songs = new Map();
  const nowMs = now.getTime();
  for (const song of favorites) {
    if (!song?.title || !song?.artist) continue;
    const w = ACTION_WEIGHTS.seed;
    bump(songs, songKey(song), w.song, '');
    for (const name of artistsOf(song)) bump(artists, name, w.artist, '');
    for (const tag of tagsOf(song)) { const item = tagItem(tags, tag); item.fav += 1; item.raw += w.tag; }
  }
  const lastSeen = new Map();
  for (const event of activeTasteEvents(events)) {
    const action = actionOf(event);
    if (!action) continue;
    const at = Date.parse(event.at);
    const when = Number.isFinite(at) ? at : nowMs;
    // 同一首同一种行为 10 分钟内只算一次（接力、重报）
    const dedupe = `${songKey(event.song)}#${action}`;
    if (Math.abs(when - (lastSeen.get(dedupe) ?? -Infinity)) < SAME_PLAY_MS) continue;
    lastSeen.set(dedupe, when);
    const w = ACTION_WEIGHTS[action];
    const factor = decayFactor(w.decay, (nowMs - when) / DAY_MS);
    const scene = /^[a-z]{2,12}$/.test(event.scene || '') ? event.scene : '';
    bump(songs, songKey(event.song), w.song * factor, '');
    for (const name of artistsOf(event.song)) bump(artists, name, w.artist * factor, scene);
    for (const tag of tagsOf(event.song)) {
      const item = tagItem(tags, tag);
      const value = w.decay === 'explicit' && BROAD_DIMS.has(splitTag(tag).dim) ? w.tag * BROAD_EXPLICIT_RATE : w.tag;
      addTagSignal(item, action, value, factor);
      if (scene) {
        item.scenes[scene] = item.scenes[scene] || { raw: 0, n: 0, num: 0, den: 0, exp: 0 };
        addTagSignal(item.scenes[scene], action, value, factor);
      }
    }
  }
  // 每维收藏最多的那枚有多少首（先验按它的比例给）
  const favMax = {};
  for (const [tag, item] of tags) {
    const { dim } = splitTag(tag);
    favMax[dim] = Math.max(favMax[dim] || 0, item.fav);
  }
  return { generatedAt: now.toISOString(), tags, artists, songs, favMax };
}

function behaviorScore(part) {
  if (!part) return 0;
  const implicit = part.den ? Math.max(-50, Math.min(50, IMPLICIT_SCALE * part.num / (part.den + IMPLICIT_SHRINK))) : 0;
  return implicit + soft(part.exp);
}

// 一枚标签不带手动偏置的全局分 / 场景分（场景分不含收藏先验）
function autoScore(profile, tag, scene = '') {
  const { dim } = splitTag(tag);
  const item = profile.tags.get(tag);
  const prior = item?.fav && profile.favMax?.[dim] ? PRIOR_MAX * item.fav / profile.favMax[dim] : 0;
  const global = clamp100(prior + behaviorScore(item));
  const part = scene ? item?.scenes?.[scene] : undefined;
  return { global, scene: part ? clamp100(behaviorScore(part)) : undefined };
}

export function createOverrideStore(file = path.join(config.paths.cache, 'tag-overrides.json')) {
  function read() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const tags = {};
      for (const [tag, state] of Object.entries(data?.tags || {})) if (isValidTag(tag) && OVERRIDE_STATES.has(state)) tags[tag] = state;
      return tags;
    } catch { return {}; }
  }
  return {
    file,
    read,
    // state: more / less / block；auto（或空）= 回到自然学习
    set(tag, state) {
      if (!isValidTag(tag)) throw new TypeError(`不认识的标签：${tag}`);
      if (state && state !== 'auto' && !OVERRIDE_STATES.has(state)) throw new TypeError(`不认识的状态：${state}`);
      const tags = read();
      if (!state || state === 'auto') delete tags[tag]; else tags[tag] = state;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ updatedAt: new Date().toISOString(), tags }, null, 2), { mode: 0o600 });
      fs.renameSync(temp, file);
      return tags;
    },
  };
}

export const overrideStore = createOverrideStore();

// 一枚标签此刻的有效分：有这个场景的记录时 70% 全局 + 30% 场景，再加手动偏置；屏蔽回 null
export function tagScore(profile, tag, { scene = '', overrides = {} } = {}) {
  if (overrides[tag] === 'block') return null;
  const auto = autoScore(profile, tag, scene);
  const base = auto.scene === undefined ? auto.global : 0.7 * auto.global + 0.3 * auto.scene;
  const bias = overrides[tag] === 'more' ? OVERRIDE_BIAS : overrides[tag] === 'less' ? -OVERRIDE_BIAS : 0;
  return Math.max(-100, Math.min(100, base + bias));
}

export function artistScore(profile, song) {
  const names = artistsOf(song);
  if (!names.length) return 0;
  return names.reduce((sum, name) => sum + soft(profile.artists.get(name)?.raw || 0), 0) / names.length;
}

const QUIET_SCENES = new Set(['work', 'late', 'sleep']);
const MAX_PER_ARTIST = 2;
const LOW_ENERGY = new Set(['energy:极慢/静谧', 'energy:中慢/舒缓']);
// 场景贴合：安静的场景偏好慢歌、躲开快歌；运动偏好快歌；再加这个场景下这些标签自己的记录
export function sceneFit(profile, tags = [], scene = '') {
  let prior = 0;
  if (QUIET_SCENES.has(scene)) {
    if (tags.some((tag) => LOW_ENERGY.has(tag))) prior = 40;
    else if (tags.includes('energy:偏快/动感')) prior = -60;
  } else if (scene === 'workout' && tags.includes('energy:偏快/动感')) prior = 40;
  const own = tags.map((tag) => autoScore(profile, tag, scene).scene).filter((v) => v !== undefined);
  const bucket = own.length ? own.reduce((a, v) => a + v, 0) / own.length : 0;
  return Math.max(-100, Math.min(100, prior + bucket));
}

// 私人匹配分 = 0.55 × 标签加权均分 + 0.25 × 歌手分 + 0.20 × 场景贴合 − 最近歌手重复罚分。撞了屏蔽标签回 null。
export function matchScore(song, { profile, tags = [], scene = '', overrides = {}, recentArtists = [] } = {}) {
  let sum = 0;
  let weight = 0;
  for (const tag of tags) {
    const score = tagScore(profile, tag, { scene, overrides });
    if (score === null) return null;
    const w = DIM_WEIGHT[splitTag(tag).dim] ?? 1;
    sum += w * score;
    weight += w;
  }
  const tagAvg = weight ? sum / weight : 0;
  const recent = new Set(recentArtists.flatMap((name) => artistsOf({ artist: name })));
  const repeat = artistsOf(song).some((name) => recent.has(name)) ? 30 : 0;
  return 0.55 * tagAvg + 0.25 * artistScore(profile, song) + 0.2 * sceneFit(profile, tags, scene) - repeat;
}

function weightedPick(items, count, rng, temperature = 15) {
  const pool = items.slice();
  const picked = [];
  while (pool.length && picked.length < count) {
    const top = Math.max(...pool.map((item) => item.score));
    const weights = pool.map((item) => Math.exp((item.score - top) / temperature));
    let r = rng() * weights.reduce((a, b) => a + b, 0);
    let index = 0;
    while (index < pool.length - 1 && r >= weights[index]) { r -= weights[index]; index += 1; }
    picked.push(pool.splice(index, 1)[0]);
  }
  return picked;
}

const LIKED = 40;
const SWAP_DIMS = ['lang', 'era', 'genre', 'vocal'];
// 「只换一维」：至少两枚他偏爱的标签（≥40），再有一枚语种 / 年代 / 曲风 / 人声编曲是他不常听、但也没讨厌的（-10 到 25）
function isNear(item, profile, opts) {
  const scored = item.tags.map((tag) => ({ tag, score: tagScore(profile, tag, opts) }));
  const liked = scored.filter((s) => s.score >= LIKED).length;
  const fresh = scored.filter((s) => SWAP_DIMS.includes(splitTag(s.tag).dim) && s.score > -10 && s.score < 25).length;
  return liked >= 2 && fresh >= 1;
}

// 「意外盲盒」：从没讨厌过（所有标签 ≥ -5），而且至少有一枚语种 / 曲风 / 人声编曲是他几乎没碰过的（分 < 20）；
// 越陌生加分越多（UCB 式：证据越少好奇心越大）
function novelty(item, profile, opts) {
  const fresh = item.tags.filter((tag) => SWAP_DIMS.includes(splitTag(tag).dim) && (tagScore(profile, tag, opts) ?? 100) < 20);
  if (!fresh.length) return 0;
  return fresh.reduce((sum, tag) => sum + 1 / Math.sqrt(1 + (profile.tags.get(tag)?.n || 0)), 0) / item.tags.length + 0.2;
}

// 发现池 → 本期给大脑的前 12 首：主力 8（前 25% 里按温度加权随机）+ 邻近 3 + 意外 1；有收藏冷却过的偶尔换掉一首主力（旧爱重逢）。
export function rankPrivatePool(pool = [], {
  profile, tagsOf = () => [], scene = '', overrides = {}, recentArtists = [], vault = [], rng = Math.random,
  size = 12, mainCount = 8, nearCount = 3, surpriseCount = 1, vaultRate = 0.12,
} = {}) {
  const opts = { scene, overrides };
  const seen = new Set();
  const scored = [];
  for (const song of pool) {
    const key = songKey(song);
    if (key === '|' || seen.has(key)) continue;
    seen.add(key);
    const tags = tagsOf(song);
    const score = matchScore(song, { profile, tags, scene, overrides, recentArtists });
    if (score === null) continue;
    scored.push({ song, tags, score });
  }
  scored.sort((a, b) => b.score - a.score);
  // 防越推越窄：12 首里同一位歌手最多 2 首
  const taken = new Set();
  const perArtist = new Map();
  const roomFor = (item) => artistsOf(item.song).every((name) => (perArtist.get(name) || 0) < MAX_PER_ARTIST);
  const take = (items, lane) => items.map((item) => {
    taken.add(songKey(item.song));
    for (const name of artistsOf(item.song)) perArtist.set(name, (perArtist.get(name) || 0) + 1);
    return { song: item.song, tags: item.tags, score: item.score, lane };
  });
  const rest = () => scored.filter((item) => !taken.has(songKey(item.song)) && roomFor(item));

  const quartile = scored.slice(0, Math.max(mainCount * 3, Math.ceil(scored.length / 4)));
  const main = [];
  for (let i = 0; i < mainCount; i += 1) {
    const choice = weightedPick(quartile.filter((item) => !taken.has(songKey(item.song)) && roomFor(item)), 1, rng);
    if (!choice.length) break;
    main.push(...take(choice, 'main'));
  }
  const near = [];
  for (const item of rest().filter((entry) => entry.tags.length && isNear(entry, profile, opts))) {
    if (near.length >= nearCount) break;
    if (roomFor(item)) near.push(...take([item], 'near'));
  }
  const quiet = QUIET_SCENES.has(scene);
  const surprisePool = rest()
    .filter((item) => item.tags.length && item.tags.every((tag) => (tagScore(profile, tag, opts) ?? -100) >= -5))
    .filter((item) => !quiet || item.tags.some((tag) => LOW_ENERGY.has(tag)))
    .map((item) => ({ ...item, ucb: 0.3 * item.score + 60 * novelty(item, profile, opts) }))
    .filter((item) => item.ucb > 0.3 * item.score)
    .sort((a, b) => b.ucb - a.ucb);
  const surprise = take(weightedPick(surprisePool.slice(0, 3).map((item) => ({ ...item, score: item.ucb })), surpriseCount, rng)
    .map((item) => ({ ...item, score: scored.find((entry) => entry.song === item.song)?.score ?? item.score })), 'surprise');
  const picked = [...main, ...near, ...surprise];
  // 补位：邻近 / 意外不够时按分补成主力（同一歌手 2 首的限制照旧，实在不够再放开）
  for (const item of rest()) { if (picked.length >= size) break; picked.push(...take([item], 'main')); }
  for (const item of scored) { if (picked.length >= size) break; if (!taken.has(songKey(item.song))) picked.push(...take([item], 'main')); }
  // 旧爱重逢：约 12% 的期数把最后一首主力换成一首冷却过 14 天的收藏 / 红心歌
  if (vault.length && rng() < vaultRate) {
    const song = vault[Math.floor(rng() * vault.length)];
    const tags = tagsOf(song);
    const score = matchScore(song, { profile, tags, scene, overrides, recentArtists });
    const at = picked.map((item) => item.lane).lastIndexOf('main');
    if (score !== null && at >= 0) picked[at] = { song: { ...song, vault: true }, tags, score, lane: 'main' };
  }
  return picked.slice(0, size).map(({ song, tags, score, lane }) => ({
    ...song,
    lane,
    match: Math.round(score),
    tags: tags.map((tag) => splitTag(tag).word),
  }));
}

// 收藏 / 红心歌里 14 天没放过的（旧爱重逢流）
export function vaultSongs({ favorites = [], events = [], now = Date.now(), cooldownDays = 14 } = {}) {
  const liked = activeTasteEvents(events).filter((e) => actionOf(e) === 'like').map((e) => e.song);
  const lastPlayed = new Map();
  for (const event of events) {
    if (!['play_started', 'play_completed'].includes(event?.type) || !event.song) continue;
    const at = Date.parse(event.at);
    if (Number.isFinite(at)) lastPlayed.set(songKey(event.song), Math.max(at, lastPlayed.get(songKey(event.song)) || 0));
  }
  const banned = new Set(activeTasteEvents(events).filter((e) => actionOf(e) === 'dislike').map((e) => songKey(e.song)));
  const seen = new Set();
  return [...liked, ...favorites].filter((song) => {
    const key = songKey(song);
    if (!song?.title || !song?.artist || seen.has(key) || banned.has(key)) return false;
    seen.add(key);
    return now - (lastPlayed.get(key) || 0) >= cooldownDays * DAY_MS;
  }).map(({ title, artist }) => ({ title, artist }));
}

// 给包 3 的界面：按维度列出每枚标签的自动分、手动状态、有效分
export function tagPreferences(profile, { overrides = {}, scene = '' } = {}) {
  const dims = {};
  for (const dim of DIM_KEYS) {
    dims[dim] = {
      name: TAG_DIMS[dim].name,
      tags: TAG_DIMS[dim].words.map((word) => {
        const tag = `${dim}:${word}`;
        const item = profile.tags.get(tag);
        return {
          tag, word,
          auto: Math.round(autoScore(profile, tag).global),
          evidence: item?.n || 0,
          override: overrides[tag] || 'auto',
          effective: tagScore(profile, tag, { scene, overrides }) === null ? null : Math.round(tagScore(profile, tag, { scene, overrides })),
        };
      }),
    };
  }
  return dims;
}

// 提示词里的一行：最偏爱 / 最躲开的几枚标签
export function tagProfileText(profile, { overrides = {}, scene = '', top = 8 } = {}) {
  const items = [...profile.tags.keys()].filter(isValidTag)
    .map((tag) => ({ tag, score: tagScore(profile, tag, { scene, overrides }) }))
    .filter((item) => item.score !== null);
  const liked = items.filter((item) => item.score >= 15).sort((a, b) => b.score - a.score).slice(0, top);
  const avoided = items.filter((item) => item.score <= -15).sort((a, b) => a.score - b.score).slice(0, 4);
  const blocked = Object.entries(overrides).filter(([, state]) => state === 'block').map(([tag]) => splitTag(tag).word);
  const fmt = (list) => list.map((item) => `${splitTag(item.tag).word}(${Math.round(item.score)})`).join('、');
  return [
    liked.length ? `偏爱的标签：${fmt(liked)}` : '',
    avoided.length ? `躲开的标签：${fmt(avoided)}` : '',
    blocked.length ? `他手动屏蔽了：${blocked.join('、')}（一律不选）` : '',
  ].filter(Boolean).join('\n');
}
