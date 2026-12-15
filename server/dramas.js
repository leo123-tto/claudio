// 有声剧模块：数据目录 dramas/ 读取、结构与路径安全校验、防剧透内容分层、Range 206 限速流式传输、访问审计与 HTTP 接口。
// 剧目、章节音频、预告片、封面与人物头像一律只放服务器数据目录 dramas/（不进 git、不进公开快照）。
// 接口按「以后会有只听剧成员」设计：无权限或未开启时一律回 404「不存在」，不泄露剧名与任何元数据。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { config } from './config.js';
import { parseByteRange } from './ncm-shared.js';
import { throttle } from './public/media.js';

export const SAFE_DRAMA_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
export const SAFE_ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const ALLOWED_DRAMA_RATES = new Set([1, 1.25]);

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.ogg']);
const VIDEO_EXTS = new Set(['.mp4', '.webm']);

const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const RATE_X = 4;
const BURST_BYTES = 2 * 1024 * 1024;
const BURST_SECONDS = 20;
const AUDIT_DEDUP_MS = 15_000;

export function chineseNumeral(num) {
  const n = Math.trunc(Number(num) || 0);
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (n <= 0) return String(num || '');
  if (n < 10) return digits[n];
  if (n < 20) return n === 10 ? '十' : `十${digits[n % 10]}`;
  if (n < 100) {
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    return `${digits[tens]}十${ones ? digits[ones] : ''}`;
  }
  return String(n);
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

function beijingTimestamp(date = new Date()) {
  const shifted = new Date(date.getTime() + 8 * 3600_000);
  return shifted.toISOString().replace('Z', '+08:00');
}

export function resolveSafeAssetPath(dramaDir, relPath, allowedExts) {
  if (!dramaDir || typeof relPath !== 'string') return null;
  const trimmed = relPath.trim();
  if (!trimmed || trimmed.includes('\0') || path.isAbsolute(trimmed)) return null;
  const normalized = trimmed.replace(/\\/g, '/');
  if (normalized.split('/').some((seg) => seg === '..' || seg === '')) return null;

  const baseDir = path.resolve(dramaDir);
  const resolved = path.resolve(baseDir, normalized);
  if (!resolved.startsWith(baseDir + path.sep)) return null;

  const ext = path.extname(resolved).toLowerCase();
  if (allowedExts && !allowedExts.has(ext)) return null;

  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;
    const realBase = fs.realpathSync(baseDir);
    const realTarget = fs.realpathSync(resolved);
    if (!realTarget.startsWith(realBase + path.sep)) return null;
    return {
      filePath: realTarget,
      contentType: MIME_TYPES[ext] || 'application/octet-stream',
      size: stat.size,
      mtime: stat.mtime,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

function normalizeCharacterVoices(rawVoices) {
  if (!rawVoices) return [];
  const list = [];
  if (Array.isArray(rawVoices)) {
    for (const item of rawVoices) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || '').trim();
      const audio = String(item.audio || '').trim();
      if (!SAFE_ITEM_ID.test(id) || !audio) continue;
      list.push({
        id,
        kind: item.kind === 'intro' ? 'intro' : 'excerpt',
        label: String(item.label || (item.kind === 'intro' ? '自我介绍' : '剧中原声')).trim(),
        audio,
        durationSec: Math.max(0, Number(item.durationSec) || 0),
        upToChapter: Number.isInteger(Number(item.upToChapter)) && Number(item.upToChapter) > 0
          ? Number(item.upToChapter)
          : (Number.isInteger(Number(item.chapter)) && Number(item.chapter) > 0 ? Number(item.chapter) : 0),
      });
    }
    return list;
  }
  if (typeof rawVoices === 'object') {
    for (const key of ['intro', 'excerpt']) {
      const item = rawVoices[key];
      if (!item || typeof item !== 'object' || !item.audio) continue;
      list.push({
        id: String(item.id || key).trim(),
        kind: key,
        label: String(item.label || (key === 'intro' ? '他自己说两句' : '剧中原声')).trim(),
        audio: String(item.audio).trim(),
        durationSec: Math.max(0, Number(item.durationSec) || 0),
        upToChapter: Number.isInteger(Number(item.upToChapter)) && Number(item.upToChapter) > 0
          ? Number(item.upToChapter)
          : (Number.isInteger(Number(item.chapter)) && Number(item.chapter) > 0 ? Number(item.chapter) : 0),
      });
    }
  }
  return list;
}

export function validateDramaManifest(manifest, dramaDir = '') {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['manifest 必须是对象'] };
  }
  if (Number(manifest.schemaVersion) !== 1) {
    errors.push('schemaVersion 必须为 1');
  }
  const id = String(manifest.id || '').trim();
  if (!SAFE_DRAMA_ID.test(id)) {
    errors.push('id 格式不合法（需 2–64 位字母/数字/连字符/下划线）');
  }
  const title = String(manifest.title || '').trim();
  if (!title || title.length > 100) {
    errors.push('title 不能为空且不超过 100 字');
  }
  if (!manifest.cover || typeof manifest.cover !== 'object' || !String(manifest.cover.wide || '').trim()) {
    errors.push('cover.wide 不能为空');
  } else if (dramaDir && !resolveSafeAssetPath(dramaDir, manifest.cover.wide, IMAGE_EXTS)) {
    errors.push(`cover.wide 文件不存在或路径非法：${manifest.cover.wide}`);
  }
  if (dramaDir && manifest.cover?.square && !resolveSafeAssetPath(dramaDir, manifest.cover.square, IMAGE_EXTS)) {
    errors.push(`cover.square 文件不存在或路径非法：${manifest.cover.square}`);
  }

  if (!Array.isArray(manifest.chapters) || manifest.chapters.length === 0) {
    errors.push('chapters 必须是非空数组');
  } else {
    const seenIds = new Set();
    const seenNums = new Set();
    for (const [i, ch] of manifest.chapters.entries()) {
      if (!ch || typeof ch !== 'object') { errors.push(`chapters[${i}] 必须是对象`); continue; }
      const chId = String(ch.id || '').trim();
      if (!SAFE_ITEM_ID.test(chId) || seenIds.has(chId)) errors.push(`chapters[${i}].id 非法或重复`);
      else seenIds.add(chId);
      const num = Number(ch.number);
      if (!Number.isInteger(num) || num <= 0 || seenNums.has(num)) errors.push(`chapters[${i}].number 必须是唯一正整数`);
      else seenNums.add(num);
      if (!String(ch.title || '').trim()) errors.push(`chapters[${i}].title 不能为空`);
      if (ch.status !== 'published' && ch.status !== 'upcoming') {
        errors.push(`chapters[${i}].status 必须是 published 或 upcoming`);
      }
      if (ch.status === 'published') {
        const dur = Number(ch.durationSec);
        if (!Number.isFinite(dur) || dur <= 0) errors.push(`chapters[${i}].durationSec 必须是正数`);
        if (!String(ch.audio || '').trim()) {
          errors.push(`chapters[${i}].audio 不能为空`);
        } else if (dramaDir && !resolveSafeAssetPath(dramaDir, ch.audio, AUDIO_EXTS)) {
          errors.push(`chapters[${i}].audio 文件不存在或路径非法：${ch.audio}`);
        }
        if (Array.isArray(ch.scenes)) {
          let prevStart = -1;
          for (const [si, sc] of ch.scenes.entries()) {
            const st = Number(sc?.startSec);
            if (!String(sc?.title || '').trim()) errors.push(`chapters[${i}].scenes[${si}].title 不能为空`);
            if (!Number.isFinite(st) || st < 0) errors.push(`chapters[${i}].scenes[${si}].startSec 必须是非负数字`);
            else if (st < prevStart) errors.push(`chapters[${i}].scenes[${si}].startSec 未按升序排列`);
            else prevStart = st;
          }
        }
      }
    }
  }

  if (manifest.characters !== undefined && !Array.isArray(manifest.characters)) {
    errors.push('characters 必须是数组');
  } else if (Array.isArray(manifest.characters)) {
    const seenChars = new Set();
    for (const [i, c] of manifest.characters.entries()) {
      if (!c || typeof c !== 'object') { errors.push(`characters[${i}] 必须是对象`); continue; }
      const cid = String(c.id || '').trim();
      if (!SAFE_ITEM_ID.test(cid) || seenChars.has(cid)) errors.push(`characters[${i}].id 非法或重复`);
      else seenChars.add(cid);
      if (!String(c.name || '').trim()) errors.push(`characters[${i}].name 不能为空`);
      const fc = Number(c.firstChapter);
      if (!Number.isInteger(fc) || fc <= 0) errors.push(`characters[${i}].firstChapter 必须是正整数`);
      if (!String(c.avatar || '').trim()) {
        errors.push(`characters[${i}].avatar 不能为空`);
      } else if (dramaDir && !resolveSafeAssetPath(dramaDir, c.avatar, IMAGE_EXTS)) {
        errors.push(`characters[${i}].avatar 文件不存在或路径非法：${c.avatar}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function normalizeChapterProgress(input = {}, durationSec = 0) {
  const rawPos = Number(input.positionSec);
  let positionSec = Number.isFinite(rawPos) && rawPos >= 0 ? Math.round(rawPos * 10) / 10 : 0;
  if (durationSec > 0 && positionSec > durationSec) positionSec = durationSec;
  const finished = Boolean(input.finished) || (durationSec > 10 && positionSec >= durationSec - 5);
  const audioVersion = String(input.audioVersion || '').trim();
  const prevDur = Number(input.durationSec) || 0;
  return {
    positionSec: finished && durationSec > 0 ? Math.round(durationSec) : positionSec,
    finished,
    durationSec: durationSec > 0 ? Math.round(durationSec * 10) / 10 : prevDur,
    ...(audioVersion ? { audioVersion } : {}),
    ...(input.rescaledNotice ? { rescaledNotice: true } : {}),
    updatedAt: input.updatedAt ? String(input.updatedAt) : new Date().toISOString(),
  };
}

function adaptChapterProgress(rawProg, chapter) {
  if (!rawProg || typeof rawProg !== 'object') {
    return { positionSec: 0, finished: false, durationSec: chapter.durationSec || 0, updatedAt: '' };
  }
  const curDur = Number(chapter.durationSec) || 0;
  const curVer = String(chapter.audioVersion || '').trim();
  const oldVer = String(rawProg.audioVersion || '').trim();
  const oldDur = Number(rawProg.durationSec) || 0;
  let pos = Math.max(0, Number(rawProg.positionSec) || 0);
  let finished = Boolean(rawProg.finished);
  let rescaledNotice = Boolean(rawProg.rescaledNotice);

  if (curVer && oldVer && curVer !== oldVer && oldDur > 0 && curDur > 0 && Math.abs(oldDur - curDur) > 2) {
    if (finished) {
      pos = curDur;
    } else if (pos > 0) {
      pos = Math.min(Math.max(0, curDur - 5), Math.round(((pos / oldDur) * curDur) * 10) / 10);
      rescaledNotice = true;
    }
  }
  if (curDur > 0 && pos > curDur) pos = curDur;
  return {
    positionSec: pos,
    finished,
    durationSec: curDur,
    ...(curVer ? { audioVersion: curVer } : (oldVer ? { audioVersion: oldVer } : {})),
    ...(rescaledNotice ? { rescaledNotice: true } : {}),
    updatedAt: String(rawProg.updatedAt || ''),
  };
}

export function computeVisibleChapter(manifest, dramaProgress = null) {
  const chapters = Array.isArray(manifest?.chapters) ? manifest.chapters : [];
  const published = chapters.filter((c) => c?.status === 'published');
  if (!published.length) return 0;
  const publishedMax = Math.max(...published.map((c) => Number(c.number) || 0));
  const allPublished = published.length === chapters.length;
  if (manifest.spoilerMode === 'progress' && allPublished) {
    const furthest = Math.max(1, Math.trunc(Number(dramaProgress?.furthestChapter) || 1));
    return Math.min(publishedMax, furthest);
  }
  return publishedMax;
}

function buildResumeSummary(chapters, dramaProgress) {
  const published = chapters.filter((c) => c.status === 'published');
  if (!published.length) return null;
  const lastId = String(dramaProgress?.lastChapterId || '');
  let target = published.find((c) => c.id === lastId) || null;
  if (!target) {
    target = published.find((c) => c.progress && !c.progress.finished && c.progress.positionSec >= 10)
      || published.find((c) => !c.progress?.finished)
      || published[0];
  }
  // 如果上次听的那一章已听完，且下一章已上架，首页主按钮引导到下一章
  if (target?.progress?.finished) {
    const nextPublished = published.find((c) => c.number > target.number && !c.progress?.finished);
    if (nextPublished) target = nextPublished;
  }
  const dur = Number(target.durationSec) || 0;
  const pos = target.progress?.finished ? dur : Math.max(0, Number(target.progress?.positionSec) || 0);
  const rem = Math.max(0, dur - pos);
  return {
    chapterId: target.id,
    chapterNumber: target.number,
    chapterLabel: target.label,
    chapterTitle: target.title,
    positionSec: pos,
    durationSec: dur,
    remainingSec: rem,
    hasProgress: !target.progress?.finished && pos >= 10,
    finished: Boolean(target.progress?.finished),
    updatedAt: target.progress?.updatedAt || '',
  };
}

export function createDramaStore({
  dir = config.paths.dramas,
  auditFile = '',
  auditLog = true,
  now = () => new Date(),
  log = (line) => console.log(line),
} = {}) {
  const progressFile = path.join(dir, 'progress.json');
  const auditPath = auditFile ? path.resolve(auditFile) : path.join(dir, 'access.log');
  const recentAudit = new Map();

  function dramaDirOf(dramaId) {
    if (!SAFE_DRAMA_ID.test(String(dramaId || ''))) return null;
    const resolved = path.resolve(dir, dramaId);
    if (!resolved.startsWith(path.resolve(dir) + path.sep)) return null;
    return resolved;
  }

  function readAllProgress() {
    const raw = readJsonSafe(progressFile, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  // 每个请求（含一页十几张头像、每次 Range）都要 manifest：按 mtime + size 记住解析和整剧校验（几百次 stat），
  // 30 秒内不重验。取具体文件时 resolveAsset 还会单独核对那一个文件，缺了照样 404。
  const manifestCache = new Map();
  const MANIFEST_TTL_MS = 30_000;
  function readManifestRaw(dramaId) {
    const dDir = dramaDirOf(dramaId);
    if (!dDir) return null;
    const manifestFile = path.join(dDir, 'manifest.json');
    let st;
    try { st = fs.statSync(manifestFile); } catch { manifestCache.delete(manifestFile); return null; }
    const sig = `${st.mtimeMs}|${st.size}`;
    const hit = manifestCache.get(manifestFile);
    if (hit && hit.sig === sig && Date.now() - hit.at < MANIFEST_TTL_MS) {
      return hit.manifest ? { dDir, manifest: structuredClone(hit.manifest) } : null;
    }
    const raw = readJsonSafe(manifestFile);
    const manifest = raw && raw.id === dramaId && validateDramaManifest(raw, dDir).ok ? raw : null;
    manifestCache.set(manifestFile, { sig, at: Date.now(), manifest });
    return manifest ? { dDir, manifest: structuredClone(manifest) } : null;
  }

  function buildDramaView(dramaId, { progressMap = null, summaryOnly = false } = {}) {
    const loaded = readManifestRaw(dramaId);
    if (!loaded) return null;
    const { dDir, manifest } = loaded;
    const allProg = progressMap || readAllProgress();
    const dramaProg = allProg[dramaId] && typeof allProg[dramaId] === 'object' ? allProg[dramaId] : {};
    const visibleChapter = computeVisibleChapter(manifest, dramaProg);
    const encDrama = encodeURIComponent(dramaId);

    const wideAsset = resolveSafeAssetPath(dDir, manifest.cover.wide, IMAGE_EXTS);
    const squareAsset = (manifest.cover?.square && resolveSafeAssetPath(dDir, manifest.cover.square, IMAGE_EXTS)) || null;
    const cover = {
      wideUrl: `/api/dramas/${encDrama}/cover/wide`,
      squareUrl: squareAsset ? `/api/dramas/${encDrama}/cover/square` : `/api/dramas/${encDrama}/cover/wide`,
      squareType: (squareAsset || wideAsset)?.contentType || 'image/jpeg',
      objectPosition: String(manifest.cover?.objectPosition || '50% 38%'),
    };

    let trailer = null;
    if (manifest.trailer && typeof manifest.trailer === 'object') {
      const hasLand = Boolean(manifest.trailer.landscape && resolveSafeAssetPath(dDir, manifest.trailer.landscape, VIDEO_EXTS));
      const hasPort = Boolean(manifest.trailer.portrait && resolveSafeAssetPath(dDir, manifest.trailer.portrait, VIDEO_EXTS));
      if (hasLand || hasPort) {
        const hasPoster = Boolean(manifest.trailer.poster && resolveSafeAssetPath(dDir, manifest.trailer.poster, IMAGE_EXTS));
        trailer = {
          title: String(manifest.trailer.title || '预告片').trim(),
          durationSec: Math.max(0, Number(manifest.trailer.durationSec) || 60),
          ...(hasLand ? { landscapeUrl: `/api/dramas/${encDrama}/trailer/landscape` } : {}),
          ...(hasPort ? { portraitUrl: `/api/dramas/${encDrama}/trailer/portrait` } : {}),
          posterUrl: hasPoster ? `/api/dramas/${encDrama}/cover/poster` : cover.wideUrl,
        };
      }
    }

    const rawCharacters = Array.isArray(manifest.characters) ? manifest.characters : [];
    const debutedIds = new Set(
      rawCharacters
        .filter((c) => Number(c.firstChapter) <= visibleChapter)
        .map((c) => String(c.id)),
    );

    const chapters = [...manifest.chapters]
      .sort((a, b) => Number(a.number) - Number(b.number))
      .map((ch) => {
        const num = Number(ch.number);
        const numeral = String(ch.numeral || chineseNumeral(num)).trim();
        const label = String(ch.label || `第${numeral}章`).trim();
        if (ch.status !== 'published') {
          return {
            id: String(ch.id),
            number: num,
            numeral,
            label,
            title: String(ch.title).trim(),
            status: 'upcoming',
          };
        }
        const chProg = adaptChapterProgress(dramaProg.chapters?.[ch.id], ch);
        const encCh = encodeURIComponent(ch.id);
        const audioVer = String(ch.audioVersion || '').trim();
        const hasChCover = Boolean(ch.cover && resolveSafeAssetPath(dDir, ch.cover, IMAGE_EXTS));
        const scenes = (Array.isArray(ch.scenes) ? ch.scenes : []).map((sc, idx) => {
          const scId = SAFE_ITEM_ID.test(String(sc.id || '')) ? String(sc.id) : `s${String(idx + 1).padStart(2, '0')}`;
          const hasSceneImg = Boolean(sc.image && resolveSafeAssetPath(dDir, sc.image, IMAGE_EXTS));
          return {
            id: scId,
            startSec: Math.max(0, Number(sc.startSec) || 0),
            title: String(sc.title).trim(),
            ...(sc.subtitle ? { subtitle: String(sc.subtitle).trim() } : {}),
            ...(hasSceneImg ? { imageUrl: `/api/dramas/${encDrama}/chapters/${encCh}/scenes/${encodeURIComponent(scId)}/image` } : {}),
          };
        });
        const cast = (Array.isArray(ch.cast) ? ch.cast : [])
          .map((cid) => String(cid))
          .filter((cid) => debutedIds.has(cid));

        return {
          id: String(ch.id),
          number: num,
          numeral,
          label,
          title: String(ch.title).trim(),
          status: 'published',
          durationSec: Number(ch.durationSec),
          ...(audioVer ? { audioVersion: audioVer } : {}),
          audioUrl: `/api/dramas/${encDrama}/chapters/${encCh}/audio${audioVer ? `?v=${encodeURIComponent(audioVer)}` : ''}`,
          coverUrl: hasChCover ? `/api/dramas/${encDrama}/chapters/${encCh}/cover` : cover.wideUrl,
          coverPosition: String(ch.coverPosition || cover.objectPosition),
          cast,
          scenes,
          progress: chProg,
        };
      });

    const publishedChapters = chapters.filter((c) => c.status === 'published');
    const resume = buildResumeSummary(chapters, dramaProg);
    const universe = manifest.universe && typeof manifest.universe === 'object' && manifest.universe.id
      ? {
        id: String(manifest.universe.id).trim(),
        title: String(manifest.universe.title || manifest.universe.id).trim(),
      }
      : { id: dramaId, title: String(manifest.title).trim() };

    const base = {
      id: dramaId,
      universe,
      title: String(manifest.title).trim(),
      eyebrow: String(manifest.eyebrow || '多人有声剧 · 内部试听').trim(),
      author: String(manifest.author || '').trim(),
      footerNote: String(manifest.footerNote || '内部试听，请勿外传 · AI 合成').trim(),
      spoilerMode: manifest.spoilerMode === 'progress' ? 'progress' : 'published',
      visibleChapter,
      cover,
      trailer,
      chapterCount: chapters.length,
      publishedCount: publishedChapters.length,
      playbackRate: ALLOWED_DRAMA_RATES.has(Number(dramaProg.playbackRate)) ? Number(dramaProg.playbackRate) : 1,
      resume,
    };

    if (summaryOnly) return base;

    const hasMoreChapters = chapters.some((c) => c.number > visibleChapter);
    const characters = rawCharacters.map((c) => {
      const cid = String(c.id);
      const encChar = encodeURIComponent(cid);
      const firstChapter = Number(c.firstChapter) || 1;
      const debuted = firstChapter <= visibleChapter;
      const avatarUrl = `/api/dramas/${encDrama}/characters/${encChar}/avatar`;
      if (!debuted) {
        return {
          id: cid,
          name: String(c.name).trim(),
          avatarUrl,
          firstChapter,
          debuted: false,
        };
      }

      const bioSegments = (Array.isArray(c.bioSegments) ? c.bioSegments : [])
        .filter((seg) => seg && typeof seg === 'object' && Number(seg.upToChapter) <= visibleChapter && String(seg.text || '').trim())
        .sort((a, b) => Number(a.upToChapter) - Number(b.upToChapter))
        .map((seg) => ({
          upToChapter: Number(seg.upToChapter),
          text: String(seg.text).trim(),
        }));

      const voices = normalizeCharacterVoices(c.voices)
        .filter((v) => (!v.upToChapter || v.upToChapter <= visibleChapter))
        .filter((v) => Boolean(resolveSafeAssetPath(dDir, v.audio, AUDIO_EXTS)))
        .map((v) => ({
          id: v.id,
          kind: v.kind,
          label: v.label,
          durationSec: v.durationSec,
          audioUrl: `/api/dramas/${encDrama}/characters/${encChar}/voice/${encodeURIComponent(v.id)}`,
        }));

      const appearedSet = new Set();
      for (const ch of publishedChapters) {
        if (ch.number <= visibleChapter && Array.isArray(ch.cast) && ch.cast.includes(cid)) {
          appearedSet.add(ch.number);
        }
      }
      if (Array.isArray(c.appearedChapters)) {
        for (const num of c.appearedChapters) {
          const n = Number(num);
          if (Number.isInteger(n) && n > 0 && n <= visibleChapter) appearedSet.add(n);
        }
      }
      const appearedChapters = publishedChapters
        .filter((ch) => appearedSet.has(ch.number))
        .map((ch) => ({
          id: ch.id,
          number: ch.number,
          label: ch.label,
          title: ch.title,
        }));

      return {
        id: cid,
        name: String(c.name).trim(),
        shortRole: String(c.shortRole || c.role || '').trim(),
        role: String(c.role || c.shortRole || '').trim(),
        avatarUrl,
        firstChapter,
        debuted: true,
        bioSegments,
        bio: bioSegments.map((s) => s.text).join('\n'),
        voices,
        appearedChapters,
        hasMoreChapters,
      };
    });

    return {
      ...base,
      chapters,
      characters,
      hasMoreChapters,
    };
  }

  function list({ progressMap = null } = {}) {
    if (!fs.existsSync(dir)) return [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const dramas = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_DRAMA_ID.test(entry.name)) continue;
      const summary = buildDramaView(entry.name, { progressMap, summaryOnly: true });
      if (summary) dramas.push(summary);
    }
    dramas.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    return dramas;
  }

  function get(dramaId, { progressMap = null } = {}) {
    return buildDramaView(dramaId, { progressMap, summaryOnly: false });
  }

  function resolveAsset(dramaId, kind, params = {}, { progressMap = null } = {}) {
    const loaded = readManifestRaw(dramaId);
    if (!loaded) return null;
    const { dDir, manifest } = loaded;
    const allProg = progressMap || readAllProgress();
    const dramaProg = allProg[dramaId] && typeof allProg[dramaId] === 'object' ? allProg[dramaId] : {};
    const visibleChapter = computeVisibleChapter(manifest, dramaProg);

    if (kind === 'cover') {
      const slot = String(params.slot || '');
      if (slot === 'wide') return resolveSafeAssetPath(dDir, manifest.cover.wide, IMAGE_EXTS);
      if (slot === 'square') {
        return (manifest.cover.square && resolveSafeAssetPath(dDir, manifest.cover.square, IMAGE_EXTS))
          || resolveSafeAssetPath(dDir, manifest.cover.wide, IMAGE_EXTS);
      }
      if (slot === 'poster') {
        return (manifest.trailer?.poster && resolveSafeAssetPath(dDir, manifest.trailer.poster, IMAGE_EXTS))
          || resolveSafeAssetPath(dDir, manifest.cover.wide, IMAGE_EXTS);
      }
      return null;
    }

    if (kind === 'trailer') {
      const variant = String(params.variant || '');
      if (variant !== 'landscape' && variant !== 'portrait') return null;
      const rel = manifest.trailer?.[variant];
      if (!rel) return null;
      const file = resolveSafeAssetPath(dDir, rel, VIDEO_EXTS);
      if (!file) return null;
      return { ...file, bitrate: 1_500_000 };
    }

    if (kind === 'chapter-audio' || kind === 'chapter-cover' || kind === 'scene-image') {
      const chapterId = String(params.chapterId || '');
      if (!SAFE_ITEM_ID.test(chapterId)) return null;
      const ch = (manifest.chapters || []).find((item) => String(item.id) === chapterId && item.status === 'published');
      if (!ch) return null;

      if (kind === 'chapter-audio') {
        const file = resolveSafeAssetPath(dDir, ch.audio, AUDIO_EXTS);
        if (!file) return null;
        const estBitrate = ch.durationSec > 0 ? Math.round((file.size * 8) / ch.durationSec) : 192_000;
        return { ...file, bitrate: Math.max(96_000, Math.min(512_000, estBitrate)), chapter: ch };
      }
      if (kind === 'chapter-cover') {
        return (ch.cover && resolveSafeAssetPath(dDir, ch.cover, IMAGE_EXTS))
          || resolveSafeAssetPath(dDir, manifest.cover.wide, IMAGE_EXTS);
      }
      if (kind === 'scene-image') {
        const sceneId = String(params.sceneId || '');
        if (!SAFE_ITEM_ID.test(sceneId)) return null;
        const scenes = Array.isArray(ch.scenes) ? ch.scenes : [];
        const sc = scenes.find((item, idx) => {
          const id = SAFE_ITEM_ID.test(String(item.id || '')) ? String(item.id) : `s${String(idx + 1).padStart(2, '0')}`;
          return id === sceneId;
        });
        if (!sc?.image) return null;
        return resolveSafeAssetPath(dDir, sc.image, IMAGE_EXTS);
      }
    }

    if (kind === 'character-avatar' || kind === 'character-voice') {
      const charId = String(params.charId || '');
      if (!SAFE_ITEM_ID.test(charId)) return null;
      const c = (manifest.characters || []).find((item) => String(item.id) === charId);
      if (!c) return null;

      if (kind === 'character-avatar') {
        return resolveSafeAssetPath(dDir, c.avatar, IMAGE_EXTS);
      }
      if (kind === 'character-voice') {
        // 防剧透硬闸门：未登场人物或未解锁章节的原声一律返回不存在
        if (Number(c.firstChapter) > visibleChapter) return null;
        const voiceId = String(params.voiceId || '');
        if (!SAFE_ITEM_ID.test(voiceId)) return null;
        const voices = normalizeCharacterVoices(c.voices);
        const v = voices.find((item) => item.id === voiceId);
        if (!v) return null;
        if (v.upToChapter && v.upToChapter > visibleChapter) return null;
        const file = resolveSafeAssetPath(dDir, v.audio, AUDIO_EXTS);
        if (!file) return null;
        return { ...file, bitrate: 160_000, voice: v };
      }
    }

    return null;
  }

  function saveProgress(dramaId, chapterId, patch = {}, { readMap = null, writeMap = null } = {}) {
    const loaded = readManifestRaw(dramaId);
    if (!loaded) return null;
    const { manifest } = loaded;
    const ch = (manifest.chapters || []).find((item) => String(item.id) === String(chapterId) && item.status === 'published');
    if (!ch) return null;

    const all = readMap ? { ...(readMap() || {}) } : readAllProgress();
    const prevDrama = all[dramaId] && typeof all[dramaId] === 'object' ? all[dramaId] : {};
    const prevChapters = prevDrama.chapters && typeof prevDrama.chapters === 'object' ? { ...prevDrama.chapters } : {};
    const prevCh = prevChapters[ch.id] || {};

    const nextCh = normalizeChapterProgress({
      positionSec: patch.positionSec ?? prevCh.positionSec ?? 0,
      finished: patch.finished ?? false,
      durationSec: ch.durationSec,
      audioVersion: patch.audioVersion || ch.audioVersion || prevCh.audioVersion || '',
      updatedAt: now().toISOString(),
    }, ch.durationSec);

    prevChapters[ch.id] = nextCh;
    const rawRate = Number(patch.playbackRate);
    const playbackRate = ALLOWED_DRAMA_RATES.has(rawRate)
      ? rawRate
      : (ALLOWED_DRAMA_RATES.has(Number(prevDrama.playbackRate)) ? Number(prevDrama.playbackRate) : 1);

    const nextDrama = {
      lastChapterId: ch.id,
      furthestChapter: Math.max(Number(prevDrama.furthestChapter) || 1, Number(ch.number) || 1),
      playbackRate,
      chapters: prevChapters,
      updatedAt: now().toISOString(),
    };
    all[dramaId] = nextDrama;

    if (writeMap) {
      writeMap(all);
    } else {
      writeJsonAtomic(progressFile, all, 0o600);
    }
    return {
      chapter: nextCh,
      playbackRate,
      lastChapterId: nextDrama.lastChapterId,
      furthestChapter: nextDrama.furthestChapter,
    };
  }

  function recordAccess({ who = 'owner', dramaId = '-', kind = 'chapter', itemId = '-', range = '', ip = '-' } = {}) {
    const t = now();
    const key = `${who}|${dramaId}|${kind}|${itemId}`;
    const last = recentAudit.get(key) || 0;
    if (t.getTime() - last < AUDIT_DEDUP_MS) return false;
    recentAudit.set(key, t.getTime());
    if (recentAudit.size > 2000) recentAudit.delete(recentAudit.keys().next().value);

    const clean = (s) => String(s || '-').replace(/[\r\n\t]+/g, ' ').slice(0, 80);
    const line = `[drama-access] ${beijingTimestamp(t)} who=${clean(who)} drama=${clean(dramaId)} kind=${clean(kind)} item=${clean(itemId)} range=${clean(range || 'full')} ip=${clean(ip)}`;
    try { log(line); } catch { /* ignore */ }
    if (auditLog) {
      try {
        fs.mkdirSync(path.dirname(auditPath), { recursive: true });
        fs.appendFileSync(auditPath, `${line}\n`, { mode: 0o600 });
      } catch { /* ignore */ }
    }
    return true;
  }

  return {
    dir,
    list,
    get,
    resolveAsset,
    saveProgress,
    recordAccess,
  };
}

export function mountDramaRoutes(app, {
  store = createDramaStore(),
  mode = 'personal',
  authorize = null,
  getProgressAdapter = null,
  getClientIp = (req) => req.ip || req.socket?.remoteAddress || '-',
  maxStreams = mode === 'personal' ? 8 : 4,
  log = (line) => console.log(line),
} = {}) {
  // 个人版路由挂载防呆：在 CLAUDIO_MODE=public 时绝不误挂无鉴权版本
  if (mode === 'personal' && process.env.CLAUDIO_MODE === 'public') return false;
  // 非个人版默认拒绝（fail-closed）：未显式提供 authorize 鉴权函数时绝不挂载，也不回退为 owner
  if (mode !== 'personal' && typeof authorize !== 'function') return false;

  const activeStreams = new Map();
  const stealthNotFound = (res) => res.status(404).json({ ok: false, error: 'not_found', message: '不存在' });

  async function gate(req, res, next) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (mode !== 'personal' || authorize) {
      if (typeof authorize !== 'function') return stealthNotFound(res);
      try {
        const actor = await authorize(req);
        if (!actor) return stealthNotFound(res);
        req.dramaActor = actor;
        return next();
      } catch {
        return stealthNotFound(res);
      }
    }
    req.dramaActor = { id: 'owner', name: 'owner' };
    return next();
  }

  function progressAdapterFor(req) {
    if (!getProgressAdapter) return null;
    return getProgressAdapter(req) || null;
  }

  function readProgressMap(req) {
    const adapter = progressAdapterFor(req);
    if (adapter) return adapter.read();
    // 非个人版绝不回退读服务器目录里的 progress.json（防串到老板个人进度）
    return mode === 'personal' ? null : {};
  }

  async function streamMedia(req, res, asset, { auditKind, dramaId, itemId }) {
    const actorId = String(req.dramaActor?.id || 'owner');
    const open = activeStreams.get(actorId) || 0;
    if (open >= maxStreams) return res.status(429).json({ ok: false, error: 'too_many_streams' });
    activeStreams.set(actorId, open + 1);

    const controller = new AbortController();
    let released = false;
    let fileStream = null;
    const release = () => {
      if (released) return;
      released = true;
      controller.abort();
      fileStream?.destroy();
      const left = (activeStreams.get(actorId) || 1) - 1;
      if (left > 0) activeStreams.set(actorId, left);
      else activeStreams.delete(actorId);
    };
    res.once('close', release);

    try {
      const range = parseByteRange(req.headers.range, asset.size);
      if (!range.ok) {
        res.setHeader('Content-Range', `bytes */${asset.size}`);
        release();
        return res.status(416).end();
      }
      store.recordAccess({
        who: req.dramaActor?.name ? `${actorId}(${req.dramaActor.name})` : actorId,
        dramaId,
        kind: auditKind,
        itemId,
        range: req.headers.range ? String(req.headers.range) : 'full',
        ip: String((typeof getClientIp === 'function' ? getClientIp(req) : '') || req.ip || req.socket?.remoteAddress || '-'),
      });

      res.status(range.partial ? 206 : 200);
      res.setHeader('Content-Type', asset.contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', String(range.end - range.start + 1));
      res.setHeader('Last-Modified', asset.mtime.toUTCString());
      res.setHeader('ETag', `W/"${asset.size}-${Math.trunc(asset.mtimeMs)}"`);
      // 温和缓存策略（同听讲）：允许浏览器做 Range 缓冲与 iPhone 锁屏续播，不做跨人共享缓存
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (range.partial) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${asset.size}`);
      if (req.method === 'HEAD') {
        release();
        return res.end();
      }

      fileStream = fs.createReadStream(asset.filePath, { start: range.start, end: range.end });
      const mediaBytesPerSec = (asset.bitrate || 192_000) / 8;
      const bytesPerSec = Math.max(128 * 1024, mediaBytesPerSec * RATE_X);
      const burst = Math.max(BURST_BYTES, mediaBytesPerSec * BURST_SECONDS);
      await pipeline(throttle(fileStream, { bytesPerSec, burst }), res);
      release();
    } catch (error) {
      const aborted = controller.signal.aborted;
      release();
      if (aborted) return;
      try { log(`[drama-stream-error] ${dramaId}/${itemId} ${error?.code || error?.message || 'err'}`); } catch { /* ignore */ }
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    }
  }

  function sendImage(res, asset) {
    res.setHeader('Content-Type', asset.contentType);
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.sendFile(asset.filePath, { cacheControl: false, etag: true, lastModified: true });
  }

  app.get('/api/dramas', gate, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const dramas = store.list({ progressMap: readProgressMap(req) });
    const universes = [];
    const seen = new Set();
    for (const d of dramas) {
      if (d.universe?.id && !seen.has(d.universe.id)) {
        seen.add(d.universe.id);
        universes.push(d.universe);
      }
    }
    res.json({ ok: true, dramas, universes });
  });

  app.get('/api/dramas/:dramaId', gate, (req, res) => {
    const drama = store.get(req.params.dramaId, { progressMap: readProgressMap(req) });
    if (!drama) return stealthNotFound(res);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, drama });
  });

  app.get('/api/dramas/:dramaId/cover/:slot', gate, (req, res) => {
    const asset = store.resolveAsset(req.params.dramaId, 'cover', { slot: req.params.slot }, { progressMap: readProgressMap(req) });
    if (!asset) return stealthNotFound(res);
    return sendImage(res, asset);
  });

  app.get('/api/dramas/:dramaId/chapters/:chapterId/cover', gate, (req, res) => {
    const asset = store.resolveAsset(req.params.dramaId, 'chapter-cover', { chapterId: req.params.chapterId }, { progressMap: readProgressMap(req) });
    if (!asset) return stealthNotFound(res);
    return sendImage(res, asset);
  });

  app.get('/api/dramas/:dramaId/chapters/:chapterId/scenes/:sceneId/image', gate, (req, res) => {
    const asset = store.resolveAsset(
      req.params.dramaId,
      'scene-image',
      { chapterId: req.params.chapterId, sceneId: req.params.sceneId },
      { progressMap: readProgressMap(req) },
    );
    if (!asset) return stealthNotFound(res);
    return sendImage(res, asset);
  });

  const handleChapterAudio = (req, res) => {
    const asset = store.resolveAsset(req.params.dramaId, 'chapter-audio', { chapterId: req.params.chapterId }, { progressMap: readProgressMap(req) });
    if (!asset) return stealthNotFound(res);
    return streamMedia(req, res, asset, { auditKind: 'chapter', dramaId: req.params.dramaId, itemId: req.params.chapterId });
  };
  app.get('/api/dramas/:dramaId/chapters/:chapterId/audio', gate, handleChapterAudio);
  app.head('/api/dramas/:dramaId/chapters/:chapterId/audio', gate, handleChapterAudio);

  app.get('/api/dramas/:dramaId/characters/:charId/avatar', gate, (req, res) => {
    const asset = store.resolveAsset(req.params.dramaId, 'character-avatar', { charId: req.params.charId }, { progressMap: readProgressMap(req) });
    if (!asset) return stealthNotFound(res);
    return sendImage(res, asset);
  });

  const handleCharacterVoice = (req, res) => {
    const asset = store.resolveAsset(
      req.params.dramaId,
      'character-voice',
      { charId: req.params.charId, voiceId: req.params.voiceId },
      { progressMap: readProgressMap(req) },
    );
    if (!asset) return stealthNotFound(res);
    return streamMedia(req, res, asset, {
      auditKind: 'voice',
      dramaId: req.params.dramaId,
      itemId: `${req.params.charId}/${req.params.voiceId}`,
    });
  };
  app.get('/api/dramas/:dramaId/characters/:charId/voice/:voiceId', gate, handleCharacterVoice);
  app.head('/api/dramas/:dramaId/characters/:charId/voice/:voiceId', gate, handleCharacterVoice);

  const handleTrailer = (req, res) => {
    const asset = store.resolveAsset(req.params.dramaId, 'trailer', { variant: req.params.variant }, { progressMap: readProgressMap(req) });
    if (!asset) return stealthNotFound(res);
    return streamMedia(req, res, asset, { auditKind: 'trailer', dramaId: req.params.dramaId, itemId: req.params.variant });
  };
  app.get('/api/dramas/:dramaId/trailer/:variant', gate, handleTrailer);
  app.head('/api/dramas/:dramaId/trailer/:variant', gate, handleTrailer);

  app.post('/api/dramas/:dramaId/chapters/:chapterId/progress', gate, (req, res) => {
    const adapter = progressAdapterFor(req);
    if (mode !== 'personal' && !adapter) return stealthNotFound(res);
    const saved = store.saveProgress(
      req.params.dramaId,
      req.params.chapterId,
      req.body || {},
      adapter ? { readMap: adapter.read, writeMap: adapter.write } : {},
    );
    if (!saved) return stealthNotFound(res);
    res.json({ ok: true, ...saved });
  });

  return true;
}
