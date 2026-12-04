// 私有标签加权推荐（包 2）的接线：标签库 + 后台打标 + 给提示词的私有候选 + 标签定向提名 + 包 3 用的读写口。
// 只在个人版用（server/index.js）；公用版不加载。
import express from 'express';
import { callLocalRaw } from './llm/local.js';
import { getSecret } from './secrets.js';
import { factStore } from './song-meta.js';
import { readEvents } from './events.js';
import { createTagStore, createTagger, DIM_KEYS, TAG_DIMS, songKey, splitTag } from './song-tags.js';
import {
  deriveTagProfile, overrideStore, rankPrivatePool, tagPreferences, tagProfileText, tagScore, vaultSongs,
} from './tag-profile.js';

export const tagStore = createTagStore(undefined, { facts: (song) => factStore.lookup(song) });

const tagsOf = (song) => tagStore.tagsOf(song);

// 点喜欢 / 不喜欢时浮条要报的标签名：这首歌身上最有「口味」的 2 枚（人声编曲 > 曲风 > 情绪 > 节奏 > 语种 > 年代），还没打过标签就空
const FEEDBACK_ORDER = ['vocal', 'genre', 'mood', 'energy', 'lang', 'era'];
export function pickFeedbackTags(tags = [], limit = 2) {
  const own = tags.map((tag) => ({ tag, ...splitTag(tag) }));
  return FEEDBACK_ORDER.flatMap((dim) => own.filter((t) => t.dim === dim)).slice(0, limit).map(({ tag, word }) => ({ tag, word }));
}
export const feedbackTags = (song, limit = 2) => pickFeedbackTags(tagsOf(song), limit);

export function currentTagProfile({ events = readEvents(), favorites = [], now = new Date() } = {}) {
  return deriveTagProfile(events, { favorites, tagsOf, now });
}

// 给 buildPromptBundle：发现池按私人匹配分排出前 12 首（带轨位和标签），外加画像里的标签那几行
export function privateRecommendation({ pool = [], favorites = [], events = readEvents(), scene = '', recentArtists = [], exclude = new Set(), rng = Math.random, now = new Date() } = {}) {
  const profile = currentTagProfile({ events, favorites, now });
  const overrides = overrideStore.read();
  const vault = vaultSongs({ favorites, events, now: now.getTime() }).filter((song) => !exclude.has(songKey(song)));
  const songs = rankPrivatePool(pool, { profile, tagsOf, scene, overrides, recentArtists, vault, rng });
  return { songs, profileText: tagProfileText(profile, { overrides, scene }) };
}

let tagger = null;

// 后台打标：走家里盒子本地模型（没配 key 就不开）。busy() 为真时让路。
export function startTagging({ busy = () => false, favorites = () => [], pool = () => [], events = () => readEvents(), log = console } = {}) {
  if (tagger || !getSecret('localLlmApiKey')) return null;
  tagger = createTagger({
    store: tagStore,
    busy,
    call: (prompt) => callLocalRaw(prompt, { timeout: 90_000, maxTokens: 1800, sampling: { temperature: 0.2 } }),
    log,
  });
  // 冷启动回填：收藏、听过的歌、发现池；已经打过的会被跳过
  const heard = events().filter((e) => e?.song?.title && ['play_completed', 'favorite', 'explicit_like', 'replay', 'skip', 'dislike'].includes(e.type)).map((e) => e.song);
  const added = tagger.enqueue([...heard.reverse(), ...favorites(), ...pool()]);
  if (added) log.log?.(`[tags] 排队打标 ${added} 首（已有标签 ${tagStore.size()} 首）`);
  return tagger;
}

// 新见到的歌（解析出来要放的、刷新出来的池子）排进打标队列
export function noteSongs(songs = []) {
  return tagger ? tagger.enqueue(songs) : 0;
}

export function taggingStats() {
  return { songs: tagStore.size(), ...(tagger ? tagger.stats() : { pending: 0, running: false, off: true }) };
}

// 标签定向流：拿高分标签组合请盒子模型提名原唱曲目（不验能不能放，解析那一步会验、放不了就丢）
export function nominationPrompt(combos = [], avoid = []) {
  return `你是熟悉华语和世界音乐的电台编辑。听众最偏爱下面几组口味（每组是一种组合）：
${combos.map((combo, i) => `${i + 1}. ${combo.join(' + ')}`).join('\n')}
给每组提名 4 首符合这组口味的歌：要原唱原版、确实存在、网易云上常见；不要翻唱、Live、DJ 版；不要下面这些他已经听过的歌；不要只挑榜单热歌，口碑好的专辑曲更好。
已听过（不要选）：${avoid.slice(0, 40).map((song) => `${song.title}—${song.artist}`).join('；') || '无'}
只输出 JSON：{"songs":[{"title":"歌名","artist":"歌手","group":1}]}`;
}

export function topCombos(profile, { overrides = {}, count = 3 } = {}) {
  const best = (dim) => [...profile.tags.keys()].filter((tag) => splitTag(tag).dim === dim)
    .map((tag) => ({ tag, score: tagScore(profile, tag, { overrides }) }))
    .filter((item) => item.score !== null && item.score > 5)
    .sort((a, b) => b.score - a.score).map((item) => splitTag(item.tag).word);
  const lang = best('lang'); const mood = best('mood'); const vocal = best('vocal'); const genre = best('genre'); const era = best('era');
  const combos = [];
  for (let i = 0; i < count; i += 1) {
    const combo = [lang[i % Math.max(lang.length, 1)], era[i] || era[0], genre[i] || genre[0], mood[i] || mood[0], vocal[i] || vocal[0]].filter(Boolean);
    if (combo.length >= 2) combos.push([...new Set(combo)]);
  }
  return combos;
}

export function parseNominations(text = '') {
  try {
    const raw = String(text);
    const data = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    return (Array.isArray(data?.songs) ? data.songs : [])
      .map((song) => ({ title: String(song?.title || '').trim(), artist: String(song?.artist || '').trim() }))
      .filter((song) => song.title && song.artist && song.title.length <= 60 && song.artist.length <= 60)
      .slice(0, 16);
  } catch { return []; }
}

export function createNominator({
  favorites = () => [], busy = () => false, waitMs = 180_000, pollMs = 5_000,
  call = (prompt) => callLocalRaw(prompt, { timeout: 90_000, maxTokens: 1200, sampling: { temperature: 0.7 } }),
} = {}) {
  return async ({ avoid = [] } = {}) => {
    if (!getSecret('localLlmApiKey')) return [];
    // 前台点歌 / 后台在备节目时先等一等，3 分钟还在忙就这次不提名（池子照样用别的流刷新）
    for (let waited = 0; busy(); waited += pollMs) {
      if (waited >= waitMs) return [];
      await new Promise((resolve) => setTimeout(resolve, pollMs).unref?.());
    }
    const profile = currentTagProfile({ favorites: favorites() });
    const combos = topCombos(profile, { overrides: overrideStore.read() });
    if (!combos.length) return [];
    return parseNominations(await call(nominationPrompt(combos, avoid)));
  };
}

// 包 3 的读写口：GET 看每枚标签的自动分 / 手动状态，POST {tag, state: more|less|block|auto} 改手动偏置
export function tasteTagRouter({ favorites = () => [], onChange = () => {}, scene = () => '' } = {}) {
  const router = express.Router();
  router.get('/api/taste/tags', (_req, res) => {
    const profile = currentTagProfile({ favorites: favorites() });
    res.json({ ok: true, dims: tagPreferences(profile, { overrides: overrideStore.read(), scene: scene() }), tagging: taggingStats() });
  });
  router.post('/api/taste/tags', (req, res) => {
    try {
      const tags = overrideStore.set(String(req.body?.tag || ''), String(req.body?.state || 'auto'));
      onChange();
      res.json({ ok: true, overrides: tags });
    } catch (error) {
      res.status(400).json({ ok: false, error: String(error?.message || error) });
    }
  });
  return router;
}

export { DIM_KEYS, TAG_DIMS };
