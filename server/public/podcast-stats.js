// 公用版听讲匿名播放/完播聚合统计（podcasts-stats.json）：
// 只记录 play_start / 50% / 90% 三个里程碑，按期数汇总播放数、独立人数与完播率；
// 成员标识用单向加盐 HMAC 摘要去重，绝不落任何成员 id / 昵称 / 个人明细，也不扣每日额度。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SAFE_PODCAST_ID } from '../podcasts.js';

export const PODCAST_BEACON_EVENTS = ['play_start', '50%', '90%'];
const ALLOWED_EVENTS = new Set(PODCAST_BEACON_EVENTS);
const MAX_DIGESTS_PER_EP = 5000;

export function createPodcastStats({ file, salt = null, now = () => Date.now() } = {}) {
  let state = { salt: '', episodes: {} };

  function load() {
    if (!file || !fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          salt: typeof parsed.salt === 'string' ? parsed.salt : '',
          episodes: parsed.episodes && typeof parsed.episodes === 'object' ? parsed.episodes : {},
        };
      }
    } catch { /* 损坏文件从空开始 */ }
  }
  load();

  function effectiveSalt() {
    if (salt) return Buffer.isBuffer(salt) ? salt : Buffer.from(String(salt));
    if (!state.salt) state.salt = crypto.randomBytes(16).toString('hex');
    return Buffer.from(state.salt, 'utf8');
  }

  function save() {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  function digest(episodeId, memberId) {
    return crypto.createHmac('sha256', effectiveSalt()).update(`${episodeId}:${memberId}`).digest('hex').slice(0, 12);
  }

  function addUnique(list, value) {
    if (list.includes(value)) return false;
    if (list.length < MAX_DIGESTS_PER_EP) list.push(value);
    return true;
  }

  function record(episodeId, memberId, event) {
    const id = String(episodeId || '');
    const ev = String(event || '');
    if (!SAFE_PODCAST_ID.test(id) || !ALLOWED_EVENTS.has(ev)) return { ok: false, reason: 'invalid' };
    const mid = String(memberId || '');
    if (!mid) return { ok: false, reason: 'invalid' };

    const ep = state.episodes[id] || { plays: 0, listeners: [], half: [], completed: [], updatedAt: '' };
    const key = digest(id, mid);
    let changed = !state.episodes[id];
    if (ev === 'play_start') {
      ep.plays = (Number(ep.plays) || 0) + 1;
      addUnique(ep.listeners, key);
      changed = true;
    } else if (ev === '50%') {
      if (addUnique(ep.listeners, key)) changed = true;
      if (addUnique(ep.half, key)) changed = true;
    } else if (ev === '90%') {
      if (addUnique(ep.listeners, key)) changed = true;
      if (addUnique(ep.half, key)) changed = true;
      if (addUnique(ep.completed, key)) changed = true;
    }
    if (changed) {
      ep.updatedAt = new Date(now()).toISOString();
      state.episodes[id] = ep;
      save();
    }
    return { ok: true };
  }

  function summary() {
    const out = {};
    for (const [id, ep] of Object.entries(state.episodes)) {
      const uniqueListeners = Array.isArray(ep.listeners) ? ep.listeners.length : 0;
      const reached50 = Array.isArray(ep.half) ? ep.half.length : 0;
      const reached90 = Array.isArray(ep.completed) ? ep.completed.length : 0;
      out[id] = {
        plays: Number(ep.plays) || 0,
        uniqueListeners,
        reached50,
        reached90,
        completionRate: uniqueListeners > 0 ? Math.round((reached90 / uniqueListeners) * 1000) / 1000 : 0,
        updatedAt: ep.updatedAt || '',
      };
    }
    return out;
  }

  return { record, summary };
}
