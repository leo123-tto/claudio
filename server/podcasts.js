// 每周听讲（只个人版）：数据读写、结构校验、下期预告与 HTTP 接口。
// 音频、结构化 JSON、课程表存数据目录下的 podcasts/（不进仓库、不进公开快照）。
// 公用版（CLAUDIO_MODE=public）拒绝挂载，接口不存在（404）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { createTopicQueue } from './podcast-topics.js';

export const SAFE_PODCAST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{2,79}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_RATES = new Set([1, 1.25, 1.5]);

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
    const min = strict ? 10 : 1;
    const max = strict ? 20 : 30;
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
  return {
    positionSec: finished && durationSec > 0 ? Math.round(durationSec) : positionSec,
    finished,
    playbackRate,
    updatedAt: new Date().toISOString(),
  };
}

export function createPodcastStore({ dir = config.paths.podcasts } = {}) {
  const progressFile = path.join(dir, 'progress.json');
  const topicQueue = createTopicQueue({ dir });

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

  function readEpisodeRaw(id) {
    const epDir = episodeDir(id);
    if (!epDir) return null;
    const metaFile = path.join(epDir, 'episode.json');
    const audioFile = path.join(epDir, 'audio.mp3');
    if (!fs.existsSync(metaFile) || !fs.existsSync(audioFile)) return null;
    const meta = readJsonSafe(metaFile);
    if (!meta || !validateEpisode(meta).ok) return null;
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
        title: meta.title,
        summary: meta.summary,
        durationSec: meta.durationSec,
        ttsProvider: meta.ttsProvider || '',
        voices: Array.isArray(meta.voices) ? meta.voices : [],
        chapterCount: meta.chapters.length,
        glossaryCount: meta.glossary.length,
        sourceCount: meta.sources.length,
        createdAt: meta.createdAt || '',
        progress: prog ? {
          positionSec: Number(prog.positionSec) || 0,
          finished: Boolean(prog.finished),
          playbackRate: ALLOWED_RATES.has(Number(prog.playbackRate)) ? Number(prog.playbackRate) : 1,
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

  function upcoming(limit = 2) {
    return topicQueue.upcoming(limit);
  }

  function get(id) {
    const meta = readEpisodeRaw(id);
    if (!meta) return null;
    const prog = readAllProgress()[meta.id] || null;
    return {
      ...meta,
      audioUrl: `/api/podcasts/${encodeURIComponent(meta.id)}/audio`,
      progress: prog ? {
        positionSec: Number(prog.positionSec) || 0,
        finished: Boolean(prog.finished),
        playbackRate: ALLOWED_RATES.has(Number(prog.playbackRate)) ? Number(prog.playbackRate) : 1,
        updatedAt: prog.updatedAt || '',
      } : { positionSec: 0, finished: false, playbackRate: 1, updatedAt: '' },
    };
  }

  function audioPath(id) {
    const epDir = episodeDir(id);
    if (!epDir) return null;
    const file = path.join(epDir, 'audio.mp3');
    return fs.existsSync(file) ? file : null;
  }

  // 原子落盘一期听讲：先写临时目录，验证 JSON，连同完整台词 script.json 一起改名，避免服务端读到半成品。
  function saveEpisode(episode, audioSource, { script = null, strictKnowledge = false, strictWeekly = false } = {}) {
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
      const audioDest = path.join(tmpDir, 'audio.mp3');
      if (Buffer.isBuffer(audioSource)) {
        fs.writeFileSync(audioDest, audioSource);
      } else if (typeof audioSource === 'string' && fs.existsSync(audioSource)) {
        fs.copyFileSync(audioSource, audioDest);
      } else {
        throw new Error('缺少音频文件');
      }
      const meta = {
        ...episode,
        audioFile: 'audio.mp3',
        ...(script ? { scriptFile: 'script.json' } : {}),
        createdAt: episode.createdAt || new Date().toISOString(),
      };
      fs.writeFileSync(path.join(tmpDir, 'episode.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
      if (script) {
        fs.writeFileSync(path.join(tmpDir, 'script.json'), `${JSON.stringify(script, null, 2)}\n`, 'utf8');
      }
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(tmpDir, targetDir);
      return get(episode.id);
    } catch (error) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw error;
    }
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
    }, meta.durationSec);
    all[meta.id] = next;
    writeJsonAtomic(progressFile, all, 0o600);
    return next;
  }

  return { dir, topicQueue, list, upcoming, get, audioPath, saveEpisode, saveProgress };
}

export function mountPodcastRoutes(app, { store = createPodcastStore() } = {}) {
  // 公用版绝不开放听讲接口（防误挂）。
  if (process.env.CLAUDIO_MODE === 'public') return false;

  app.get('/api/podcasts', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, episodes: store.list(), upcoming: store.upcoming(2) });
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
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(file);
  });

  app.post('/api/podcasts/:id/progress', (req, res) => {
    const saved = store.saveProgress(req.params.id, req.body || {});
    if (!saved) return res.status(404).json({ ok: false, error: '没找到这一期听讲' });
    res.json({ ok: true, progress: saved });
  });

  return true;
}
