// 每周听讲：单源数据读写、结构校验、轻量关键词安全网（仅客户名与案号，告警不阻断）、下期预告与个人版 HTTP 接口。
// 音频、结构化 JSON、课程表存数据目录下的 podcasts/（不进仓库、不进公开快照）。
// 个人版与公用版听同一套节目（单源）：公用版通过 server/public/app.js 挂载只读接口并剥离私有工程字段；
// 本文件的 mountPodcastRoutes 仍仅供个人版使用（公用模式拒绝挂载）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { createTopicQueue } from './podcast-topics.js';
import {
  loadContentBlocklist,
  resolveBlocklistPath,
  scanPodcastContent,
  scanUpcomingTopic,
} from './podcast-content-guard.js';

export const SAFE_PODCAST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{2,79}$/;
export const V3_GLOSSARY_MIN = 2;
export const V3_GLOSSARY_MAX = 5;
export const PODCAST_SCHEDULE_NOTE = '周日、周二、周五晚更新';
export function podcastScheduleNote() {
  const raw = String(process.env.PODCAST_SCHEDULE_NOTE || '').trim();
  return raw || PODCAST_SCHEDULE_NOTE;
}
export function audioMimeType(filePath) {
  return /\.m4a$/i.test(String(filePath || '')) ? 'audio/mp4' : 'audio/mpeg';
}
function detectAudioExt(audioSource, declaredFile = '') {
  if (typeof audioSource === 'string' && /\.m4a$/i.test(audioSource)) return 'm4a';
  if (Buffer.isBuffer(audioSource) && audioSource.length >= 12 && audioSource.subarray(4, 8).toString('latin1') === 'ftyp') return 'm4a';
  if (/\.m4a$/i.test(String(declaredFile || ''))) return 'm4a';
  return 'mp3';
}
function resolveEpisodeAudioFile(epDir, meta = null) {
  const candidates = [];
  const declared = meta?.audioFile ? path.basename(String(meta.audioFile)) : '';
  if (declared && /\.(m4a|mp3)$/i.test(declared)) candidates.push(declared);
  for (const name of ['audio.m4a', 'audio.mp3']) {
    if (!candidates.includes(name)) candidates.push(name);
  }
  for (const name of candidates) {
    const full = path.join(epDir, name);
    if (fs.existsSync(full)) return full;
  }
  return null;
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_RATES = new Set([0.85, 0.9, 1, 1.25, 1.5]);
const HOST_NOTE_KINDS = new Set(['inference', 'metaphor', 'limits', 'scope']);

function spokenWeight(text) {
  let n = 0;
  for (const ch of String(text || '')) {
    if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(ch)) n += 1;
    else if (/[A-Za-z0-9]/.test(ch)) n += 0.5;
    else if (/\S/.test(ch)) n += 0.35;
  }
  return Math.max(1, n);
}

function estimateGapSec(prevTurn, nextTurn) {
  if (prevTurn?.pause === 'long') return 1.3;
  if (prevTurn?.pause === 'beat') return 0.9;
  if (nextTurn?.speaker === 'B' || prevTurn?.speaker === 'B') return 0.68;
  return 0.45;
}

export function extractEpisodeAnnotations({ meta, script, brief }) {
  const chapters = Array.isArray(script?.chapters) ? script.chapters : [];
  if (!chapters.length) return { quotes: [], hostNotes: [] };
  const metaChapters = Array.isArray(meta?.chapters) ? meta.chapters : [];
  const totalDur = Number(meta?.durationSec) || 0;
  const briefQuotes = Array.isArray(brief?.quotes) ? brief.quotes : [];
  const quoteById = new Map(briefQuotes.filter((q) => q?.id).map((q) => [String(q.id), q]));

  const quotes = [];
  const hostNotes = [];

  for (let ci = 0; ci < chapters.length; ci += 1) {
    const ch = chapters[ci] || {};
    const turns = Array.isArray(ch.turns) ? ch.turns : [];
    if (!turns.length) continue;

    const chStart = Number(metaChapters[ci]?.startSec ?? ch.startSec) || 0;
    const nextStart = ci + 1 < metaChapters.length
      ? Number(metaChapters[ci + 1]?.startSec) || 0
      : totalDur;
    const chEnd = ci + 1 < metaChapters.length
      ? Math.max(chStart, nextStart - 1.7)
      : Math.max(chStart, nextStart);
    const chSpan = Math.max(0, chEnd - chStart);

    let totalGaps = 0;
    for (let ti = 1; ti < turns.length; ti += 1) {
      totalGaps += estimateGapSec(turns[ti - 1], turns[ti]);
    }
    const weights = turns.map((t) => spokenWeight(t?.text));
    const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
    const spokenSpan = Math.max(0, chSpan - Math.min(totalGaps, chSpan * 0.4));
    const gapScale = totalGaps > 0 && totalGaps > chSpan * 0.4 ? (chSpan * 0.4) / totalGaps : 1;

    let cursor = chStart;
    for (let ti = 0; ti < turns.length; ti += 1) {
      const turn = turns[ti] || {};
      if (ti > 0) cursor += estimateGapSec(turns[ti - 1], turn) * gapScale;
      const startSec = Number.isFinite(Number(turn.startSec)) && Number(turn.startSec) >= 0
        ? Math.round(Number(turn.startSec) * 10) / 10
        : Math.round(cursor * 10) / 10;

      const text = String(turn.text || '').trim();
      const qid = String(turn.quoteId || '').trim();
      if (turn.speaker === 'B' || qid) {
        const bq = (qid && quoteById.get(qid))
          || briefQuotes.find((q) => String(q?.zh || '').trim() === text)
          || null;
        if (text) {
          quotes.push({
            id: qid || String(bq?.id || `q${quotes.length + 1}`),
            zh: String(bq?.zh || text).trim(),
            ...(bq?.quote ? { quote: String(bq.quote).trim() } : {}),
            ...(bq?.who ? { who: String(bq.who).trim() } : {}),
            ...(Number(bq?.sourceIndex) > 0 ? { sourceIndex: Number(bq.sourceIndex) } : {}),
            chapterIndex: ci,
            startSec,
          });
        }
      } else if (turn.speaker === 'A' && HOST_NOTE_KINDS.has(String(turn.kind || '')) && text) {
        hostNotes.push({
          kind: String(turn.kind),
          text,
          chapterIndex: ci,
          startSec,
        });
      }

      cursor += (weights[ti] / totalWeight) * spokenSpan;
    }
  }

  return { quotes, hostNotes };
}

function sanitizeSourcePublic(s) {
  return {
    title: s.title,
    ...(s.authors ? { authors: s.authors } : {}),
    ...(s.journal ? { journal: s.journal } : {}),
    ...(s.volume ? { volume: s.volume } : {}),
    ...(s.issue ? { issue: s.issue } : {}),
    ...(s.pages ? { pages: s.pages } : {}),
    ...(s.citation ? { citation: s.citation } : {}),
    ...(s.doi ? { doi: s.doi } : {}),
    ...(s.year ? { year: s.year } : {}),
    url: s.url,
    ...(s.readScope ? { readScope: s.readScope } : {}),
    ...(s.kind ? { kind: s.kind } : {}),
  };
}

export function toPublicListItem(meta) {
  return {
    id: meta.id,
    date: meta.date,
    kind: meta.kind || 'knowledge',
    domain: meta.domain || '',
    ...(meta.form ? { form: meta.form } : {}),
    title: meta.title,
    summary: meta.summary,
    durationSec: meta.durationSec,
    chapters: (meta.chapters || []).map((ch) => ({
      title: ch.title,
      startSec: ch.startSec,
    })),
    chapterCount: meta.chapters.length,
    glossaryCount: meta.glossary.length,
    sourceCount: meta.sources.length,
    createdAt: meta.createdAt || '',
    ...(meta.revoicedAt ? { revoicedAt: meta.revoicedAt } : {}),
  };
}

export function toPublicEpisode(meta) {
  const pubCarry = {};
  if (meta.carry && typeof meta.carry === 'object') {
    const oneLine = String(meta.carry.oneLine || '').trim();
    const roadQuestion = String(meta.carry.roadQuestion || '').trim();
    if (oneLine) pubCarry.oneLine = oneLine;
    if (roadQuestion) pubCarry.roadQuestion = roadQuestion;
  }
  const quotes = Array.isArray(meta.quotes)
    ? meta.quotes.map((q) => ({
      id: String(q.id || ''),
      zh: String(q.zh || ''),
      ...(q.quote ? { quote: String(q.quote) } : {}),
      ...(q.who ? { who: String(q.who) } : {}),
      ...(Number(q.sourceIndex) > 0 ? { sourceIndex: Number(q.sourceIndex) } : {}),
      ...(Number.isInteger(q.chapterIndex) ? { chapterIndex: q.chapterIndex } : {}),
      startSec: Math.max(0, Number(q.startSec) || 0),
    })).filter((q) => q.zh)
    : [];
  const hostNotes = Array.isArray(meta.hostNotes)
    ? meta.hostNotes.map((n) => ({
      kind: String(n.kind || ''),
      text: String(n.text || ''),
      ...(Number.isInteger(n.chapterIndex) ? { chapterIndex: n.chapterIndex } : {}),
      startSec: Math.max(0, Number(n.startSec) || 0),
    })).filter((n) => HOST_NOTE_KINDS.has(n.kind) && n.text)
    : [];
  return {
    id: meta.id,
    date: meta.date,
    kind: meta.kind || 'knowledge',
    domain: meta.domain || '',
    ...(meta.form ? { form: meta.form } : {}),
    title: meta.title,
    summary: meta.summary,
    durationSec: meta.durationSec,
    chapters: meta.chapters.map((ch) => ({
      title: ch.title,
      startSec: ch.startSec,
      ...(ch.summary ? { summary: ch.summary } : {}),
    })),
    glossary: meta.glossary.map((g) => ({
      term: g.term,
      ...(g.en ? { en: g.en } : {}),
      definition: g.definition,
    })),
    sources: meta.sources.map(sanitizeSourcePublic),
    ...(quotes.length ? { quotes } : {}),
    ...(hostNotes.length ? { hostNotes } : {}),
    ...(Object.keys(pubCarry).length ? { carry: pubCarry } : {}),
    audioUrl: `/api/podcasts/${encodeURIComponent(meta.id)}/audio${meta.revoicedAt ? `?v=${encodeURIComponent(meta.revoicedAt)}` : ''}`,
    createdAt: meta.createdAt || '',
    ...(meta.revoicedAt ? { revoicedAt: meta.revoicedAt } : {}),
  };
}

export function isValidHttpUrl(value) {
  try {
    const parsed = new URL(String(value || '').trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

// 校验单期听讲 JSON 结构。
// strictKnowledge=true（课程表常规期）额外检查：名词卡 10–20 个且每条带英文原名 en。
export function validateEpisode(episode, { strictKnowledge = false, strictWeekly = false } = {}) {
  const strict = Boolean(strictKnowledge || strictWeekly);
  const errors = [];
  if (!episode || typeof episode !== 'object' || Array.isArray(episode)) {
    return { ok: false, errors: ['episode 必须是对象'] };
  }
  if (!SAFE_PODCAST_ID.test(String(episode.id || ''))) {
    errors.push('id 格式不合法（需 3–80 位字母/数字/连字符/下划线）');
  }
  if (!DATE_RE.test(String(episode.date || ''))) {
    errors.push('date 必须是 YYYY-MM-DD');
  }
  const title = String(episode.title || '').trim();
  if (!title || title.length > 100) {
    errors.push('title 不能为空且不超过 100 字');
  }
  const summary = String(episode.summary || '').trim();
  if (!summary) {
    errors.push('summary 不能为空');
  } else if ([...summary].length > 150) {
    errors.push(`summary 超过 150 字（当前 ${[...summary].length} 字）`);
  }
  const durationSec = Number(episode.durationSec);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    errors.push('durationSec 必须是正数');
  }

  if (!Array.isArray(episode.chapters) || episode.chapters.length === 0) {
    errors.push('chapters 必须是非空数组');
  } else {
    let prevStart = -1;
    for (const [i, ch] of episode.chapters.entries()) {
      if (!ch || typeof ch !== 'object') { errors.push(`chapters[${i}] 必须是对象`); continue; }
      if (!String(ch.title || '').trim()) errors.push(`chapters[${i}].title 不能为空`);
      const start = Number(ch.startSec);
      if (!Number.isFinite(start) || start < 0) {
        errors.push(`chapters[${i}].startSec 必须是非负数字`);
      } else if (start < prevStart) {
        errors.push(`chapters[${i}].startSec 未按时间升序排列`);
      } else {
        prevStart = start;
      }
    }
  }

  if (!Array.isArray(episode.glossary)) {
    errors.push('glossary 必须是数组');
  } else {
    const isV3 = Number(episode.formatVersion) >= 3;
    const min = isV3 ? V3_GLOSSARY_MIN : (strict ? 10 : 1);
    const max = isV3 ? V3_GLOSSARY_MAX : (strict ? 20 : 30);
    if (episode.glossary.length < min || episode.glossary.length > max) {
      errors.push(`glossary 数量需在 ${min}–${max} 之间（当前 ${episode.glossary.length}）`);
    }
    for (const [i, item] of episode.glossary.entries()) {
      if (!item || typeof item !== 'object') { errors.push(`glossary[${i}] 必须是对象`); continue; }
      if (!String(item.term || '').trim()) errors.push(`glossary[${i}].term 不能为空`);
      if (strict && !String(item.en || '').trim()) errors.push(`glossary[${i}].en（英文原名）不能为空`);
      if (!String(item.definition || '').trim()) errors.push(`glossary[${i}].definition 不能为空`);
    }
  }

  if (!Array.isArray(episode.sources)) {
    errors.push('sources 必须是数组');
  } else {
    for (const [i, src] of episode.sources.entries()) {
      if (!src || typeof src !== 'object') { errors.push(`sources[${i}] 必须是对象`); continue; }
      if (!String(src.title || '').trim()) errors.push(`sources[${i}].title 不能为空`);
      if (!isValidHttpUrl(src.url)) errors.push(`sources[${i}].url 必须是合法的 http/https 链接`);
    }
  }

  return { ok: errors.length === 0, errors };
}

function readJsonSafe(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function normalizeProgress(input = {}, durationSec = 0) {
  const rawPos = Number(input.positionSec);
  let positionSec = Number.isFinite(rawPos) && rawPos >= 0 ? Math.round(rawPos * 10) / 10 : 0;
  if (durationSec > 0 && positionSec > durationSec) positionSec = durationSec;
  const rawRate = Number(input.playbackRate);
  const playbackRate = ALLOWED_RATES.has(rawRate) ? rawRate : 1;
  const finished = Boolean(input.finished) || (durationSec > 10 && positionSec >= durationSec - 5);
  const audioVersion = String(input.audioVersion || '').trim();
  return {
    positionSec: finished && durationSec > 0 ? Math.round(durationSec) : positionSec,
    finished,
    playbackRate,
    ...(audioVersion ? { audioVersion } : {}),
    ...(input.rescaledNotice ? { rescaledNotice: true } : {}),
    ...(input.updatedNotice ? { updatedNotice: true } : {}),
    updatedAt: new Date().toISOString(),
  };
}

export function createPodcastStore({ dir = config.paths.podcasts, blocklistFile = '' } = {}) {
  const progressFile = path.join(dir, 'progress.json');
  const topicQueue = createTopicQueue({ dir });
  const publicGuardCache = new Map(); // id -> { sig, approved }

  function mtimeOf(file) {
    try { return fs.statSync(file).mtimeMs || 0; } catch { return 0; }
  }

  function readAllProgress() {
    const data = readJsonSafe(progressFile, {});
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  }

  function episodeDir(id) {
    if (!SAFE_PODCAST_ID.test(String(id || ''))) return null;
    const resolved = path.resolve(dir, id);
    if (!resolved.startsWith(path.resolve(dir) + path.sep)) return null;
    return resolved;
  }

  // 每次列表 / 详情都要读每期的 episode.json：按 mtime + size 记住解析和校验结果，文件没动就不重读。
  const episodeCache = new Map();
  function readEpisodeRaw(id) {
    const epDir = episodeDir(id);
    if (!epDir) return null;
    const metaFile = path.join(epDir, 'episode.json');
    let st;
    try { st = fs.statSync(metaFile); } catch { episodeCache.delete(metaFile); return null; }
    const sig = `${st.mtimeMs}|${st.size}`;
    let meta = episodeCache.get(metaFile)?.sig === sig ? episodeCache.get(metaFile).meta : undefined;
    if (meta === undefined) {
      const raw = readJsonSafe(metaFile);
      meta = raw && validateEpisode(raw).ok ? raw : null;
      episodeCache.set(metaFile, { sig, meta });
    }
    if (!meta) return null;
    if (!resolveEpisodeAudioFile(epDir, meta)) return null;
    return structuredClone(meta);
  }

  // 单源公用版读取：公用版受邀听众听同一套节目（仅显式标记 publicPublish === false 时隐藏）；
  // 轻量安全网（只盯客户名与案号）按 mtime 扫描并打印告警，不阻断播放。
  function readPublicEpisodeRaw(id) {
    const meta = readEpisodeRaw(id);
    if (!meta || meta.publicPublish === false) return null;
    const epDir = episodeDir(id);
    const metaFile = path.join(epDir, 'episode.json');
    const scriptFile = path.join(epDir, path.basename(String(meta.scriptFile || 'script.json')));
    const resolvedBlocklist = resolveBlocklistPath({ dir, blocklistFile });
    const sig = `${mtimeOf(metaFile)}|${mtimeOf(scriptFile)}|${mtimeOf(resolvedBlocklist)}`;
    const cached = publicGuardCache.get(id);
    if (!cached || cached.sig !== sig) {
      const script = fs.existsSync(scriptFile) ? readJsonSafe(scriptFile, null) : null;
      const scan = scanPodcastContent({ episode: meta, script, dir, blocklistFile });
      publicGuardCache.set(id, { sig, warned: !scan.passed });
      if (!scan.passed) {
        console.warn(`[podcast safety-net] ${id} ${scan.summary}（仅告警不阻断）`);
      }
    }
    return meta;
  }

  function list() {
    if (!fs.existsSync(dir)) return [];
    const progressMap = readAllProgress();
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const episodes = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_PODCAST_ID.test(entry.name)) continue;
      const meta = readEpisodeRaw(entry.name);
      if (!meta) continue;
      const prog = progressMap[meta.id] || null;
      episodes.push({
        id: meta.id,
        date: meta.date,
        kind: meta.kind || 'knowledge',
        domain: meta.domain || '',
        ...(meta.form ? { form: meta.form } : {}),
        title: meta.title,
        summary: meta.summary,
        durationSec: meta.durationSec,
        ttsProvider: meta.ttsProvider || '',
        voices: Array.isArray(meta.voices) ? meta.voices : [],
        chapters: (meta.chapters || []).map((ch) => ({
          title: ch.title,
          startSec: ch.startSec,
        })),
        chapterCount: meta.chapters.length,
        glossaryCount: meta.glossary.length,
        sourceCount: meta.sources.length,
        createdAt: meta.createdAt || '',
        ...(meta.revoicedAt ? { revoicedAt: meta.revoicedAt } : {}),
        ...(typeof meta.publicPublish === 'boolean' ? { publicPublish: meta.publicPublish } : {}),
        progress: prog ? {
          positionSec: Number(prog.positionSec) || 0,
          finished: Boolean(prog.finished),
          playbackRate: ALLOWED_RATES.has(Number(prog.playbackRate)) ? Number(prog.playbackRate) : 1,
          ...(prog.audioVersion ? { audioVersion: String(prog.audioVersion) } : {}),
          ...(prog.rescaledNotice ? { rescaledNotice: true } : {}),
          ...(prog.updatedNotice ? { updatedNotice: true } : {}),
          updatedAt: prog.updatedAt || '',
        } : { positionSec: 0, finished: false, playbackRate: 1, updatedAt: '' },
      });
    }
    episodes.sort((a, b) => {
      const byDate = String(b.date).localeCompare(String(a.date));
      if (byDate !== 0) return byDate;
      return String(b.createdAt || b.id).localeCompare(String(a.createdAt || a.id));
    });
    return episodes;
  }

  function listPublic() {
    if (!fs.existsSync(dir)) return [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const episodes = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_PODCAST_ID.test(entry.name)) continue;
      const meta = readPublicEpisodeRaw(entry.name);
      if (!meta) continue;
      episodes.push(toPublicListItem(meta));
    }
    episodes.sort((a, b) => {
      const byDate = String(b.date).localeCompare(String(a.date));
      if (byDate !== 0) return byDate;
      return String(b.createdAt || b.id).localeCompare(String(a.createdAt || a.id));
    });
    return episodes;
  }

  function upcoming(limit = 2) {
    return topicQueue.upcoming(limit);
  }

  function upcomingPublic(limit = 2) {
    const raw = topicQueue.upcoming(limit);
    if (!raw.length) return [];
    const loaded = loadContentBlocklist({ dir, blocklistFile });
    for (const t of raw) {
      const scan = scanUpcomingTopic(t, { blocklistEntries: loaded.entries });
      if (!scan.passed) {
        console.warn(`[podcast safety-net] 预告 ${t.id || t.title} ${scan.summary}（仅告警不阻断）`);
      }
    }
    return raw;
  }

  function attachAnnotations(id, meta) {
    if (!meta) return null;
    if (Array.isArray(meta.quotes) && Array.isArray(meta.hostNotes)) return meta;
    const epDir = episodeDir(id);
    if (!epDir) return meta;
    const scriptFile = path.join(epDir, path.basename(String(meta.scriptFile || 'script.json')));
    const briefFile = path.join(epDir, path.basename(String(meta.briefFile || 'brief.json')));
    const script = fs.existsSync(scriptFile) ? readJsonSafe(scriptFile, null) : null;
    if (!script) return meta;
    const brief = fs.existsSync(briefFile) ? readJsonSafe(briefFile, null) : null;
    const { quotes, hostNotes } = extractEpisodeAnnotations({ meta, script, brief });
    return {
      ...meta,
      ...(quotes.length ? { quotes } : {}),
      ...(hostNotes.length ? { hostNotes } : {}),
    };
  }

  function get(id) {
    const raw = readEpisodeRaw(id);
    if (!raw) return null;
    const meta = attachAnnotations(id, raw);
    const prog = readAllProgress()[meta.id] || null;
    return {
      ...meta,
      audioUrl: `/api/podcasts/${encodeURIComponent(meta.id)}/audio${meta.revoicedAt ? `?v=${encodeURIComponent(meta.revoicedAt)}` : ''}`,
      progress: prog ? {
        positionSec: Number(prog.positionSec) || 0,
        finished: Boolean(prog.finished),
        playbackRate: ALLOWED_RATES.has(Number(prog.playbackRate)) ? Number(prog.playbackRate) : 1,
        ...(prog.audioVersion ? { audioVersion: String(prog.audioVersion) } : {}),
        ...(prog.rescaledNotice ? { rescaledNotice: true } : {}),
        ...(prog.updatedNotice ? { updatedNotice: true } : {}),
        updatedAt: prog.updatedAt || '',
      } : { positionSec: 0, finished: false, playbackRate: 1, updatedAt: '' },
    };
  }

  function getPublic(id) {
    const raw = readPublicEpisodeRaw(id);
    if (!raw) return null;
    return toPublicEpisode(attachAnnotations(id, raw));
  }

  function audioPath(id) {
    const epDir = episodeDir(id);
    if (!epDir) return null;
    const meta = readJsonSafe(path.join(epDir, 'episode.json'), null);
    return resolveEpisodeAudioFile(epDir, meta);
  }

  function audioPathPublic(id) {
    const meta = readPublicEpisodeRaw(id);
    if (!meta) return null;
    return audioPath(meta.id);
  }

  // 原子落盘一期听讲：先写临时目录，验证 JSON，连同完整台词 script.json 与底稿 brief.json 一起改名，避免服务端读到半成品。
  function saveEpisode(episode, audioSource, { script = null, brief = null, strictKnowledge = false, strictWeekly = false } = {}) {
    const check = validateEpisode(episode, { strictKnowledge: strictKnowledge || strictWeekly });
    if (!check.ok) {
      throw new Error(`听讲 JSON 校验未通过：${check.errors.join('；')}`);
    }
    const targetDir = episodeDir(episode.id);
    if (!targetDir) throw new Error(`非法的听讲 id：${episode.id}`);
    fs.mkdirSync(dir, { recursive: true });
    const tmpDir = path.join(dir, `.tmp-${episode.id}-${crypto.randomUUID()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
      const ext = detectAudioExt(audioSource, episode.audioFile);
      const audioName = `audio.${ext}`;
      const audioDest = path.join(tmpDir, audioName);
      if (Buffer.isBuffer(audioSource)) {
        fs.writeFileSync(audioDest, audioSource);
      } else if (typeof audioSource === 'string' && fs.existsSync(audioSource)) {
        fs.copyFileSync(audioSource, audioDest);
      } else {
        throw new Error('缺少音频文件');
      }
      const meta = {
        ...episode,
        audioFile: audioName,
        ...(script ? { scriptFile: 'script.json' } : {}),
        ...(brief ? { briefFile: 'brief.json' } : {}),
        createdAt: episode.createdAt || new Date().toISOString(),
      };
      fs.writeFileSync(path.join(tmpDir, 'episode.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
      if (script) {
        fs.writeFileSync(path.join(tmpDir, 'script.json'), `${JSON.stringify(script, null, 2)}\n`, 'utf8');
      }
      if (brief) {
        fs.writeFileSync(path.join(tmpDir, 'brief.json'), `${JSON.stringify(brief, null, 2)}\n`, 'utf8');
      }
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(tmpDir, targetDir);
      return get(episode.id);
    } catch (error) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw error;
    }
  }

  function latestCarry(domain, beforeDate = '') {
    if (!domain || !fs.existsSync(dir)) return null;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_PODCAST_ID.test(entry.name)) continue;
      const meta = readEpisodeRaw(entry.name);
      if (!meta || meta.domain !== domain || !meta.carry || typeof meta.carry !== 'object') continue;
      if (beforeDate && String(meta.date || '') >= String(beforeDate)) continue;
      if (!meta.carry.recapQuestion && !meta.carry.oneLine) continue;
      candidates.push(meta);
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      const byDate = String(b.date).localeCompare(String(a.date));
      if (byDate !== 0) return byDate;
      return String(b.createdAt || b.id).localeCompare(String(a.createdAt || a.id));
    });
    return {
      episodeId: candidates[0].id,
      date: candidates[0].date,
      title: candidates[0].title,
      ...candidates[0].carry,
    };
  }

  function clearProgress(id) {
    if (!SAFE_PODCAST_ID.test(String(id || ''))) return false;
    const all = readAllProgress();
    if (!(id in all)) return false;
    delete all[id];
    writeJsonAtomic(progressFile, all, 0o600);
    return true;
  }

  // 重配音（同稿换声导致总时长变化）时按比例换算原进度，避免多端旧进度跳错或误标已听完。
  function rescaleProgress(id, prevDurationSec, nextDurationSec, audioVersion = '') {
    if (!SAFE_PODCAST_ID.test(String(id || ''))) return null;
    const all = readAllProgress();
    const prev = all[id];
    if (!prev) return null;
    const prevDur = Number(prevDurationSec) || 0;
    const nextDur = Number(nextDurationSec) || 0;
    const prevPos = Number(prev.positionSec) || 0;
    let nextPos = 0;
    let rescaledNotice = false;
    if (prev.finished && nextDur > 0) {
      nextPos = Math.round(nextDur);
    } else if (prevPos > 0 && prevDur > 0 && nextDur > 0) {
      const scaled = (prevPos / prevDur) * nextDur;
      nextPos = Math.min(Math.max(0, nextDur - 5), Math.round(scaled * 10) / 10);
      rescaledNotice = true;
    }
    const next = normalizeProgress({
      positionSec: nextPos,
      finished: Boolean(prev.finished),
      playbackRate: prev.playbackRate ?? 1,
      audioVersion: String(audioVersion || '').trim(),
      rescaledNotice,
    }, nextDur);
    all[id] = next;
    writeJsonAtomic(progressFile, all, 0o600);
    return next;
  }

  // 整期重写（稿件内容已更换）时标记为重新听，并推进 updatedAt 覆盖客户端旧缓存。
  function resetProgressForUpdate(id, audioVersion = '') {
    if (!SAFE_PODCAST_ID.test(String(id || ''))) return null;
    const all = readAllProgress();
    const prev = all[id];
    if (!prev) return null;
    const next = normalizeProgress({
      positionSec: 0,
      finished: false,
      playbackRate: prev.playbackRate ?? 1,
      audioVersion: String(audioVersion || '').trim(),
      updatedNotice: true,
    }, 0);
    all[id] = next;
    writeJsonAtomic(progressFile, all, 0o600);
    return next;
  }

  function saveProgress(id, patch) {
    const meta = readEpisodeRaw(id);
    if (!meta) return null;
    const all = readAllProgress();
    const prev = all[meta.id] || {};
    const next = normalizeProgress({
      positionSec: patch?.positionSec ?? prev.positionSec ?? 0,
      finished: patch?.finished ?? false,
      playbackRate: patch?.playbackRate ?? prev.playbackRate ?? 1,
      audioVersion: patch?.audioVersion || meta.revoicedAt || meta.createdAt || prev.audioVersion || '',
    }, meta.durationSec);
    all[meta.id] = next;
    writeJsonAtomic(progressFile, all, 0o600);
    return next;
  }

  // 仅个人版：从 cost.log 读取最近一次未恢复的生成失败记录（忽略 revoice），供列表底栏温和提示。
  function lastRunFailure(published = null) {
    const logFile = path.join(dir, 'cost.log');
    let raw = '';
    try { raw = fs.readFileSync(logFile, 'utf8'); } catch { return null; }
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return null;
    const publishedIds = new Set((published || list()).map((e) => e.id));
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const cols = lines[i].split('\t');
      const date = DATE_RE.test(cols[0]) ? cols[0] : '';
      const fields = {};
      for (const col of cols.slice(1)) {
        const eq = col.indexOf('=');
        if (eq > 0) fields[col.slice(0, eq)] = col.slice(eq + 1);
      }
      const status = String(fields.status || '');
      if (!status || status === 'revoice') continue;
      if (status === 'ok' || status === 'warn_safety_net') return null;
      if (status.startsWith('failed')) {
        const epId = String(fields.id || '');
        if (epId && publishedIds.has(epId)) return null;
        return {
          date,
          episodeId: epId,
          status,
          title: String(fields.title || '').trim(),
        };
      }
    }
    return null;
  }

  function auditionDir() {
    return path.resolve(dir, 'audition');
  }

  // 临时试音包（只在数据目录存在 podcasts/audition/audition.json 时暴露；老板选完删目录即自动消失）
  function audition() {
    const aDir = auditionDir();
    const manifestFile = path.join(aDir, 'audition.json');
    if (!fs.existsSync(manifestFile)) return null;
    const raw = readJsonSafe(manifestFile);
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
    const items = [];
    for (const item of raw.items) {
      const id = String(item?.id || '').trim();
      const audioFile = path.basename(String(item?.audioFile || ''));
      if (!SAFE_PODCAST_ID.test(id) || !audioFile) continue;
      const fullPath = path.resolve(aDir, audioFile);
      if (!fullPath.startsWith(aDir + path.sep) || !fs.existsSync(fullPath)) continue;
      items.push({
        id,
        name: String(item.name || id).trim(),
        originalName: String(item.originalName || '').trim(),
        source: String(item.source || '').trim(),
        voiceId: String(item.voiceId || '').trim(),
        url: isValidHttpUrl(item.url) ? String(item.url).trim() : '',
        style: String(item.style || '').trim(),
        note: String(item.note || '').trim(),
        durationSec: Number(item.durationSec) || 0,
        audioUrl: `/api/podcasts/audition/${encodeURIComponent(id)}/audio`,
      });
    }
    if (!items.length) return null;
    return {
      title: String(raw.title || '第二主播男声试音').trim(),
      subtitle: String(raw.subtitle || '').trim(),
      scriptExcerpt: String(raw.scriptExcerpt || '').trim(),
      howToSwitch: String(raw.howToSwitch || '').trim(),
      items,
    };
  }

  function auditionAudioPath(id) {
    if (!SAFE_PODCAST_ID.test(String(id || ''))) return null;
    const aDir = auditionDir();
    const raw = readJsonSafe(path.join(aDir, 'audition.json'));
    if (!raw || !Array.isArray(raw.items)) return null;
    const item = raw.items.find((x) => String(x?.id || '') === String(id));
    if (!item?.audioFile) return null;
    const fullPath = path.resolve(aDir, path.basename(String(item.audioFile)));
    if (!fullPath.startsWith(aDir + path.sep) || !fs.existsSync(fullPath)) return null;
    return fullPath;
  }

  return {
    dir,
    topicQueue,
    list,
    listPublic,
    upcoming,
    upcomingPublic,
    get,
    getPublic,
    audioPath,
    audioPathPublic,
    saveEpisode,
    saveProgress,
    clearProgress,
    rescaleProgress,
    resetProgressForUpdate,
    lastRunFailure,
    latestCarry,
    audition,
    auditionAudioPath,
  };
}

export function mountPodcastRoutes(app, { store = createPodcastStore() } = {}) {
  // 公用版绝不开放听讲接口（防误挂）。
  if (process.env.CLAUDIO_MODE === 'public') return false;

  app.get('/api/podcasts', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const episodes = store.list();
    res.json({
      ok: true,
      episodes,
      upcoming: store.upcoming(2),
      scheduleNote: podcastScheduleNote(),
      audition: store.audition(),
      lastFailure: store.lastRunFailure(episodes),
    });
  });

  app.get('/api/podcasts/audition/:id/audio', (req, res) => {
    const file = store.auditionAudioPath(req.params.id);
    if (!file) return res.status(404).json({ ok: false, error: '试音音频不存在' });
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(file);
  });

  app.get('/api/podcasts/:id', (req, res) => {
    const episode = store.get(req.params.id);
    if (!episode) return res.status(404).json({ ok: false, error: '没找到这一期听讲' });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, episode });
  });

  app.get('/api/podcasts/:id/audio', (req, res) => {
    const file = store.audioPath(req.params.id);
    if (!file) return res.status(404).json({ ok: false, error: '音频文件不存在' });
    res.setHeader('Cache-Control', 'private, no-cache');
    res.type(audioMimeType(file));
    res.sendFile(file);
  });

  app.post('/api/podcasts/:id/progress', (req, res) => {
    const saved = store.saveProgress(req.params.id, req.body || {});
    if (!saved) return res.status(404).json({ ok: false, error: '没找到这一期听讲' });
    res.json({ ok: true, progress: saved });
  });

  return true;
}
