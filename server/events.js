import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { deriveProfile, isFillerEvent } from './profile.js';
import { currentScene } from './scene.js';

const EVENT_TYPES = new Set([
  'play_started', 'play_progress', 'play_completed', 'skip', 'replay',
  'favorite', 'unfavorite', 'dislike', 'explicit_like', 'explicit_dislike', 'repeated_request',
  'memory_inferred', 'memory_cited', 'recommendation', 'play_failed',
  'play_heartbeat', 'play_stopped', 'undo_dislike',
]);

function clean(value, max = 200) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function finiteNumber(value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : undefined;
}

export function sanitize(event) {
  const type = clean(event?.type, 40);
  if (!EVENT_TYPES.has(type)) throw new TypeError(`不支持的行为事件：${type || '空'}`);
  const songTitle = clean(event.song?.title);
  const songArtist = clean(event.song?.artist);
  const output = {
    id: randomUUID(),
    at: new Date().toISOString(),
    type,
  };
  if (songTitle || songArtist) output.song = { title: songTitle, artist: songArtist };
  const listenRatio = finiteNumber(event.listenRatio, { min: 0, max: 1 });
  const listenedSec = finiteNumber(event.listenedSec, { min: 0, max: 24 * 60 * 60 });
  const durationSec = finiteNumber(event.durationSec, { min: 0, max: 24 * 60 * 60 });
  if (listenRatio !== undefined) output.listenRatio = listenRatio;
  if (listenedSec !== undefined) output.listenedSec = listenedSec;
  if (durationSec !== undefined) output.durationSec = durationSec;
  const deltaSec = finiteNumber(event.deltaSec, { min: 0, max: 3600 });
  const actualSec = finiteNumber(event.actualSec, { min: 0, max: 24 * 60 * 60 });
  if (deltaSec !== undefined) output.deltaSec = Math.round(deltaSec * 10) / 10;
  if (actualSec !== undefined) output.actualSec = Math.round(actualSec * 10) / 10;
  if (clean(event.playId, 64)) output.playId = clean(event.playId, 64);
  if (clean(event.key, 80)) output.key = clean(event.key, 80);
  if (clean(event.value)) output.value = clean(event.value);
  if (clean(event.evidenceId, 100)) output.evidenceId = clean(event.evidenceId, 100);
  const discoveryType = clean(event.discoveryType || event.song?.discoveryType || event.song?.meta?.discoveryType, 30);
  if (discoveryType) output.discoveryType = discoveryType;
  if (clean(event.fingerprint, 80)) output.fingerprint = clean(event.fingerprint, 80);
  if (clean(event.source, 40)) output.source = clean(event.source, 40);
  if (isFillerEvent(event)) output.filler = true;
  if (['main', 'near', 'surprise'].includes(clean(event.lane, 20))) output.lane = clean(event.lane, 20);
  if (/^[a-z]{2,12}$/.test(clean(event.scene, 12))) output.scene = clean(event.scene, 12);
  return output;
}

// 每条行为都带上当时的场景（工作 / 午休 / 周末…），以后同场景参考。
// 流水只增不删（口味打分从它现算，不能截）。以前每次读都把整个文件读进内存再切，文件越长越慢越占内存；
// 现在只记住最后几千行，文件长了只读新增的那段，重开 / 被换掉时从文件尾往回读。
export function createTailReader(file, { keep = 5000, chunk = 256 * 1024 } = {}) {
  // partial 存原始字节：写到一半的行可能断在一个汉字中间，先转字符串会变成乱码
  let ino = -1, size = 0, lines = [], partial = Buffer.alloc(0), head = '';
  function readRange(fd, start, end) {
    const buf = Buffer.alloc(Math.max(0, end - start));
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  }
  // 开头 64 字节当指纹：同一个 inode 被原地整个重写（不是追加）时它会变
  const headOf = (fd, st) => readRange(fd, 0, Math.min(64, st.size)).toString('hex');
  function split(buf) {
    const out = [];
    let from = 0;
    for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, from)) {
      if (i > from) out.push(buf.subarray(from, i).toString('utf8'));
      from = i + 1;
    }
    return { out, rest: Buffer.from(buf.subarray(from)) };
  }
  function reload(fd, st) {
    let pos = st.size, newlines = 0;
    const chunks = [];
    while (pos > 0 && newlines <= keep) {
      const start = Math.max(0, pos - chunk);
      const buf = readRange(fd, start, pos);
      chunks.unshift(buf);
      for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) newlines += 1;
      pos = start;
    }
    let all = Buffer.concat(chunks);
    if (pos > 0) all = all.subarray(all.indexOf(10) + 1); // 第一行是半截
    const { out, rest } = split(all);
    lines = out.slice(-keep);
    partial = rest;
  }
  return {
    lines(limit) {
      const st = fs.statSync(file);
      const fd = fs.openSync(file, 'r');
      try {
        const sig = headOf(fd, st);
        if (st.ino !== ino || st.size < size || (size > 0 && sig.slice(0, head.length) !== head)) {
          reload(fd, st);
        } else if (st.size > size) {
          const { out, rest } = split(Buffer.concat([partial, readRange(fd, size, st.size)]));
          partial = rest;
          lines.push(...out);
          if (lines.length > keep) lines = lines.slice(-keep);
        }
        head = sig;
      } finally { fs.closeSync(fd); }
      ino = st.ino; size = st.size;
      return lines.slice(-Math.min(limit, keep));
    },
  };
}

export function createEventStore(file = path.join(config.paths.cache, 'listening-events.jsonl'), { scene = () => currentScene().key } = {}) {
  const tail = createTailReader(file);
  return {
    file,
    append(event) {
      let tag = event?.scene;
      if (!tag) { try { tag = scene(); } catch { tag = ''; } }
      const safe = sanitize({ ...event, scene: tag });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(safe)}\n`);
      return safe;
    },
    read(limit = 5000) {
      try {
        return tail.lines(Math.max(1, limit))
          .map((line) => { try { return JSON.parse(line); } catch { return null; } })
          .filter(Boolean);
      } catch (error) {
        if (error.code !== 'ENOENT') console.warn('[events] 读取失败：', error.message);
        return [];
      }
    },
  };
}

export const eventStore = createEventStore();

export function logEvent(event) {
  return eventStore.append(event);
}

export function readEvents(limit = 5000) {
  return eventStore.read(limit);
}

export function currentProfile() {
  return deriveProfile(readEvents());
}

const DISLIKE_RE = /(?:不喜欢这首|这首(?:歌)?不喜欢|不好听|难听|听腻|腻了|别再放|不要再放|跳过这类)/i;
const LIKE_RE = /(?:很喜欢|我喜欢|真好听|太好听|爱了|深得我心|收藏这首|记下来|这首不错)/i;
const SHORT_LIKE_RE = /^(?:这首(?:歌)?)?(?:真的|真|太|超|挺)?好听(?:啊|呀|吧|哦)?$|^(?:我)?(?:很|挺|超|好)?喜欢(?:这首(?:歌)?)?(?:啊|呀|吧)?$|^(?:帮我)?记下(?:来)?(?:这首(?:歌)?)?(?:吧)?$|^(?:这首(?:歌)?)?不错(?:啊|呀|吧)?$/;

export function inferExplicitFeedback(input, song) {
  const text = clean(input, 500);
  if (!text || !song?.title) return null;
  if (DISLIKE_RE.test(text)) return { type: 'explicit_dislike', song, source: 'chat' };
  if (/[?？]|好听吗|喜欢吗/.test(text)) return null;
  if (LIKE_RE.test(text) || SHORT_LIKE_RE.test(text)) return { type: 'explicit_like', song, source: 'chat' };
  return null;
}

export function recentListenedSongs(limit = 50) {
  const events = readEvents().filter((event) => ['play_started', 'play_completed'].includes(event.type) && event.song);
  const seen = new Set();
  const result = [];
  for (let index = events.length - 1; index >= 0 && result.length < limit; index -= 1) {
    const song = events[index].song;
    const key = `${song.title.toLocaleLowerCase()}|${song.artist.toLocaleLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(song);
  }
  return result;
}

export function songsPlayedSince(events = [], sinceMs = 0) {
  const seen = new Set();
  const result = [];
  for (const event of events) {
    if (!['play_started', 'play_completed'].includes(event?.type) || !event.song) continue;
    const at = Date.parse(event.at);
    if (!Number.isFinite(at) || at < sinceMs) continue;
    const key = `${event.song.title.toLocaleLowerCase()}|${event.song.artist.toLocaleLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(event.song);
  }
  return result;
}

export function dislikedSongs() {
  return readEvents()
    .filter((event) => ['dislike', 'explicit_dislike'].includes(event.type) && event.song)
    .map((event) => event.song);
}

export function recentFingerprints(limit = 6, events = readEvents()) {
  return events
    .filter((event) => event.type === 'recommendation' && event.fingerprint && !isFillerEvent(event))
    .slice(-limit)
    .map((event) => event.fingerprint);
}

export function recentLanes(limit = 6, events = readEvents()) {
  return events
    .filter((event) => event.type === 'recommendation' && ['main', 'near', 'surprise'].includes(event.lane) && !isFillerEvent(event))
    .slice(-limit)
    .map((event) => event.lane);
}
