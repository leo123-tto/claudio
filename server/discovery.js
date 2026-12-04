import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import * as ncm from './ncm.js';
import { VERSION_RE, isCoverTitle } from './ncm.js';
import { DISCOVERY_LANES, parseFavoriteSongs } from './recommendation.js';
import { readEvents } from './events.js';
import { actionOf, artistsOf, deriveTagProfile, soft } from './tag-profile.js';
import { activeTasteEvents } from './profile.js';

// 私有候选池（包 2，2026-12-04 起）：不再拉网易云热歌榜和各语种榜单，只从老板自己的口味长出来——
//   本命深挖（高分歌手按发行时间翻，不看热度）· 标签定向（盒子模型按高分标签组合提名，解析时才验能不能放）
//   · 相似延伸（只拿他点过喜欢 / 收藏 / 听完的歌当种子找相似）。旧爱重逢不进池，排序时从收藏里现挑。
// 排序在 server/tag-profile.js 的 rankPrivatePool；池子只管「有哪些歌」。
const FILE = path.join(config.paths.cache, 'discovery-pool.json');
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CACHE_VERSION = 3;
const DEEP_ARTISTS = 2;
const DEEP_KEEP = 4;
// 相似接口按相似度排；只留每颗种子最像的前 20 首，后面的多是沾边的热门口水歌
const SIMILAR_KEEP = 20;
const RETRY_MIN_MS = 30 * 1000;
const RETRY_MAX_MS = 10 * 60 * 1000;
// 旧版本池子里的榜单歌（热歌榜、各语种榜），读出时一律丢掉
export const CHART_SOURCES = Object.freeze(new Set(['netease-hot', 'netease-korean', 'netease-japanese', 'netease-western', 'netease-hk-tw', 'netease-classic-zh']));
export const PRIVATE_SOURCES = Object.freeze(['deep-cut', 'tag-guided', 'seeded']);
let refreshing = null;
let retry = null;
let retryDelay = RETRY_MIN_MS;
let nominator = null;

// 标签定向流的提名函数（index.js 接上盒子模型）；没接就跳过这一流
export function useNominator(fn) { nominator = typeof fn === 'function' ? fn : null; }

function songKey(song) {
  return `${String(song?.title || '').trim().toLocaleLowerCase()}|${String(song?.artist || '').trim().toLocaleLowerCase()}`;
}

function readFavorites() {
  try { return parseFavoriteSongs(fs.readFileSync(path.join(config.paths.user, 'favorites.md'), 'utf8')); }
  catch { return []; }
}

function readCache() {
  try {
    const cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(cache.songs) ? cache : { updatedAt: null, songs: [], version: CACHE_VERSION };
  } catch { return { updatedAt: null, songs: [], version: CACHE_VERSION }; }
}

const isChart = (song) => CHART_SOURCES.has(song?.source);

// 口水歌 / 翻唱 / 同人改编（2026-12-04 老板定：别让它们挤进主力位）：翻唱和「歌名-原唱」、Live / DJ / 抖音 / 各种「xx版」、
// 角色曲 / 念白 / 群像 / 同人这类改编、五位以上歌手的群像合唱、超长的描述式歌名、带《》且写着原创 / 同人 / 改编的
const JUNK_TITLE_RE = /角色曲|念白|群像|同人|定稿|demo|试听|广播剧|手书|剧情版|bgm|0\.\d+x|慢速|变速|治愈版|伤感版|热门|完整版/i;
export function isJunkSong(song = {}) {
  const title = String(song.title || '').trim();
  if (!title) return true;
  if (isCoverTitle(title, song.artist) || VERSION_RE.test(`${title} ${song.album || ''}`) || JUNK_TITLE_RE.test(title)) return true;
  if (/《[^》]+》/.test(title) && /原创|同人|改编|填词|翻|群像|角色/.test(title)) return true;
  if (artistsOf(song).length > 4) return true;
  return [...title].length > 28;
}

export function collectPoolSongs({ deepCuts = [], guided = [], similar = [], favorites = [], existing = [], heard = [] } = {}) {
  const skip = new Set([...favorites, ...heard].map(songKey));
  const unique = new Map();
  const add = (song, source) => {
    const title = String(song?.title || '').trim();
    const artist = String(song?.artist || '').trim();
    const key = songKey({ title, artist });
    if (!key || key === '|' || skip.has(key) || unique.has(key)) return;
    if (CHART_SOURCES.has(source)) return;
    // 翻唱、Live、DJ 版、「xx版」、同人改编不进池：大脑会照抄池里的歌名（带「翻自」），放出来是网友翻唱
    if (isJunkSong({ title, artist, album: song?.album })) return;
    unique.set(key, { title, artist, source: source || 'seeded', ...(song?.seed ? { seed: song.seed } : {}) });
  };
  for (const song of deepCuts) add(song, 'deep-cut');
  for (const song of guided) add(song, 'tag-guided');
  for (const song of similar) add(song, 'seeded');
  for (const song of existing) add(song, song.source === 'netease-similar' ? 'seeded' : song.source);
  return [...unique.values()].slice(0, 200);
}

export function getDiscoveryPool(limit = 40) {
  // 旧池子里已经混进去的翻唱和榜单歌也滤掉（池子一天才刷一次）
  return readCache().songs
    .filter((song) => !isChart(song) && !isJunkSong(song))
    .map(({ lane, ...song }) => (DISCOVERY_LANES.includes(lane) ? { ...song, lane } : song))
    .slice(0, limit);
}

function pickRandom(items, count, rng = Math.random) {
  const pool = items.slice();
  const picked = [];
  while (pool.length && picked.length < count) picked.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]);
  return picked;
}

// 老板自己的口味：种子歌（红心 > 听完 > 收藏）、高分歌手、听过的歌（深挖时不再给）
export function privateTaste({ events = [], favorites = [], now = new Date() } = {}) {
  const liked = [];
  const completed = [];
  const heard = [];
  for (const event of events) {
    if (!event?.song?.title) continue;
    const action = actionOf(event);
    if (action === 'like') liked.push(event.song);
    else if (action === 'complete' || action === 'replay') completed.push(event.song);
    if (['play_started', 'play_completed', 'skip'].includes(event.type)) heard.push(event.song);
  }
  const profile = deriveTagProfile(events, { favorites, now });
  const disliked = new Set(activeTasteEvents(events).filter((e) => actionOf(e) === 'dislike').map((e) => songKey(e.song)));
  const topArtists = [...profile.artists].filter(([, item]) => soft(item.raw) > 20)
    .sort((a, b) => b[1].raw - a[1].raw).map(([name]) => name);
  return {
    seeds: [...liked, ...completed, ...favorites].filter((song) => !disliked.has(songKey(song))),
    likedFirst: liked.length,
    topArtists,
    heard,
  };
}

function pickSeeds(taste, count = 4, rng = Math.random) {
  const unique = new Map();
  for (const song of taste.seeds) if (!unique.has(songKey(song))) unique.set(songKey(song), song);
  const list = [...unique.values()];
  // 一半从红心 / 听完的歌里挑（更新鲜的口味），一半从全部（含收藏）里挑
  const recentPart = pickRandom(list.slice(0, Math.max(taste.likedFirst, 8)), Math.ceil(count / 2), rng);
  const rest = list.filter((song) => !recentPart.includes(song));
  return [...recentPart, ...pickRandom(rest, count - recentPart.length, rng)];
}

async function loadDeepCuts(taste, client, onSuccess, rng = Math.random) {
  const heard = new Set(taste.heard.map(songKey));
  const artists = pickRandom(taste.topArtists.slice(0, 8), DEEP_ARTISTS, rng);
  const groups = await Promise.all(artists.map(async (name) => {
    try {
      const hits = await client.search(name, 5);
      onSuccess();
      const hit = hits.find((song) => artistsOf(song).includes(name) && song.artistIds?.length);
      const index = hit ? artistsOf(hit).indexOf(name) : -1;
      const id = hit?.artistIds?.[index] ?? hit?.artistIds?.[0];
      if (!id) return [];
      const songs = await client.artistSongs(id, { limit: 100 });
      onSuccess();
      return pickRandom(songs.filter((song) => !heard.has(songKey(song)) && !isJunkSong(song)), DEEP_KEEP, rng);
    } catch (error) {
      console.warn(`[discovery] 深挖失败 ${name}:`, error.message);
      return [];
    }
  }));
  return groups.flat();
}

function scheduleRetry(options) {
  if (retry) return;
  const delay = retryDelay;
  const timer = options.setTimeoutFn(() => {
    retry = null;
    // 后台恢复只更新池，不丢掉已经备好的节目。
    return ensureDiscoveryPool({ ...options, force: true }).catch(() => {});
  }, delay);
  timer.unref();
  retry = { timer, clearTimeoutFn: options.clearTimeoutFn };
  retryDelay = Math.min(delay * 2, RETRY_MAX_MS);
  console.warn(`[discovery] 刷新全部失败，${delay / 1000} 秒后重试`);
}

async function refresh(options) {
  const { client } = options;
  let successfulCalls = 0;
  const onSuccess = () => { successfulCalls += 1; };
  const favorites = readFavorites();
  const taste = privateTaste({ events: options.events(), favorites });
  const seeds = pickSeeds(taste);
  if (!seeds.length && !taste.topArtists.length) {
    // 还没有任何口味种子（新装、没导入收藏）：不去网易云瞎找，也不当失败反复重试
    console.log('[discovery] 还没有收藏或听过的歌，私有候选池先空着');
    return [];
  }
  const similarGroups = await Promise.all(seeds.map(async (seed) => {
    try {
      const hits = await client.search(`${seed.title} ${seed.artist}`, 3);
      onSuccess();
      const hit = hits[0];
      if (!hit?.id) return [];
      const songs = await client.similarSongs(hit.id);
      onSuccess();
      return songs.slice(0, SIMILAR_KEEP).map((song) => ({ ...song, seed: `${seed.title} — ${seed.artist}` }));
    } catch (error) {
      console.warn(`[discovery] 种子失败 ${seed.title}:`, error.message);
      return [];
    }
  }));
  const deepCuts = await loadDeepCuts(taste, client, onSuccess);
  if (!successfulCalls) {
    scheduleRetry(options);
    throw new Error('发现池刷新失败：网易云暂不可用');
  }
  let guided = [];
  const nominate = options.nominate === undefined ? nominator : options.nominate;
  if (nominate) {
    try { guided = (await nominate({ avoid: [...favorites, ...taste.heard] })) || []; }
    catch (error) { console.warn('[discovery] 标签定向提名失败：', String(error?.message || error).slice(0, 120)); }
  }
  const songs = collectPoolSongs({
    deepCuts,
    guided,
    similar: similarGroups.flat(),
    favorites,
    heard: taste.heard,
    existing: readCache().songs,
  });
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const temp = `${FILE}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({
    version: CACHE_VERSION,
    updatedAt: new Date().toISOString(),
    seeds,
    songs,
  }, null, 2));
  fs.renameSync(temp, FILE);
  const count = (source) => songs.filter((song) => song.source === source).length;
  console.log(`[discovery] 私有候选池已刷新：${songs.length} 首（深挖 ${count('deep-cut')}、标签定向 ${count('tag-guided')}、相似延伸 ${count('seeded')}；不含榜单）`);
  return songs;
}

export function ensureDiscoveryPool({ force = false, client = ncm, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, events = () => readEvents(), nominate } = {}) {
  if (refreshing) return refreshing;
  const cache = readCache();
  const age = cache.updatedAt ? Date.now() - new Date(cache.updatedAt).getTime() : Infinity;
  const current = cache.version === CACHE_VERSION;
  const charted = cache.songs.some(isChart);
  if (!force && current && !charted && cache.songs.length >= 20 && age < MAX_AGE_MS) {
    return Promise.resolve({ songs: cache.songs, refreshed: false });
  }
  refreshing = refresh({ client, setTimeoutFn, clearTimeoutFn, events, nominate })
    .then((songs) => {
      if (retry) retry.clearTimeoutFn(retry.timer);
      retry = null;
      retryDelay = RETRY_MIN_MS;
      return { songs, refreshed: true };
    })
    .finally(() => { refreshing = null; });
  return refreshing;
}
