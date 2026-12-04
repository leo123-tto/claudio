// 听歌统计账本：cache/listening-stats.json，按北京时间切日，只增不截断。
// 时间只认前端实听秒表发来的增量（deltaSec，按 playId 归单次播放），不看进度条位置，也不靠流水日志。
// 流水日志 listening-events.jsonl 仍管口味打分；这里只管「听了多久」。
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const TZ_MS = 8 * 3600 * 1000; // 北京时间，没有夏令时
const DAY_MS = 24 * 3600 * 1000;
const VALID_SEC = 30; // 单次播放累计满这么久才算「听了一首」
const MAX_DELTA = 3600; // 单个增量上限（锁屏回来一次补交）
const OPEN_KEEP_MS = 2 * DAY_MS;
// 不算「新发现」的来源：垫场、朋友推的、从收藏库放出来的
// discoveryType 实际出现的值：familiar（熟悉的）/ adjacent / explore / filler / friend
const NOT_DISCOVERY = new Set(['familiar', 'filler', 'friend', 'favorite', 'vault']);

export const TIME_TYPES = new Set(['play_heartbeat', 'play_completed', 'skip', 'play_stopped']);

const pad = (n) => String(n).padStart(2, '0');
const shifted = (ms) => new Date(ms + TZ_MS);
export const dayOf = (ms) => shifted(ms).toISOString().slice(0, 10);
export const hourOf = (ms) => shifted(ms).getUTCHours();
const dayStartMs = (day) => Date.parse(`${day}T00:00:00Z`) - TZ_MS;
// 本周从周一算
export function weekStartDay(ms) {
  const weekday = (shifted(ms).getUTCDay() + 6) % 7; // 周一 = 0
  return dayOf(ms - weekday * DAY_MS);
}
const addDays = (day, n) => dayOf(dayStartMs(day) + n * DAY_MS + 12 * 3600 * 1000);

const text = (value) => String(value || '').replace(/\s+/g, ' ').trim();
export const songKey = (song) => `${text(song?.title).toLocaleLowerCase()}|${text(song?.artist).toLocaleLowerCase()}`;

function emptyLedger() {
  return { version: 1, tz: 'Asia/Shanghai', days: {}, total: { sec: 0, plays: 0, firstDay: null }, songs: {}, open: {} };
}
function emptyDay() {
  return { sec: 0, plays: 0, completed: 0, byHour: Array(24).fill(0), byArtist: {} };
}
const round1 = (n) => Math.round(n * 10) / 10;

// 把一条带时间的事件记进账本（原地改）。返回实际记入的秒数。
// known(song)：这首是不是本来就在他的收藏库里（在就不算新发现）
export function applyTime(ledger, event, { known = null } = {}) {
  const delta = Number(event?.deltaSec);
  const playId = text(event?.playId).slice(0, 64);
  const at = Date.parse(event?.at);
  if (!playId || !Number.isFinite(at)) return 0;
  const duration = Number(event.durationSec) || 0;
  const entry = ledger.open[playId] || { sec: 0, at, counted: false, done: false };
  const cap = Math.max(duration * 3, 1800);
  let add = Number.isFinite(delta) && delta > 0 ? Math.min(delta, MAX_DELTA, Math.max(0, cap - entry.sec)) : 0;
  add = round1(add);
  entry.sec = round1(entry.sec + add);
  entry.at = at;
  const day = (ledger.days[dayOf(at)] ||= emptyDay());
  if (add > 0) {
    day.sec = round1(day.sec + add);
    day.byHour[hourOf(at)] = round1(day.byHour[hourOf(at)] + add);
    const artist = text(event.song?.artist);
    if (artist) day.byArtist[artist] = round1((day.byArtist[artist] || 0) + add);
    ledger.total.sec = round1(ledger.total.sec + add);
    if (!ledger.total.firstDay || dayOf(at) < ledger.total.firstDay) ledger.total.firstDay = dayOf(at);
  }
  const completed = event.type === 'play_completed' && Number(event.listenRatio) >= 0.8;
  if (!entry.counted && (entry.sec >= VALID_SEC || completed)) {
    entry.counted = true;
    day.plays += 1;
    ledger.total.plays += 1;
    const key = songKey(event.song);
    if (key !== '|' && !ledger.songs[key]) {
      const kind = text(event.discoveryType || event.song?.discoveryType);
      const old = NOT_DISCOVERY.has(kind) || Boolean(known?.(event.song));
      ledger.songs[key] = { d: dayOf(at), ...(old ? { n: 1 } : {}) };
    }
  }
  if (completed && !entry.done) { entry.done = true; day.completed += 1; }
  ledger.open[playId] = entry;
  return add;
}

function prune(ledger, nowMs) {
  for (const [id, entry] of Object.entries(ledger.open)) {
    if (nowMs - entry.at > OPEN_KEEP_MS) delete ledger.open[id];
  }
}

// 老流水日志 → 账本。同一首歌 15 分钟内的 started / progress / completed / skip 合成一次播放，
// 取其中最大的 listenedSec；只有 play_started 的（没有任何秒数）记 0，不再按半首估。
export function backfillFromEvents(events = []) {
  const ledger = emptyLedger();
  const groups = [];
  const lastByKey = new Map();
  const listen = (Array.isArray(events) ? events : [])
    .filter((e) => ['play_started', 'play_progress', 'play_completed', 'skip'].includes(e?.type) && e.song && Number.isFinite(Date.parse(e.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const event of listen) {
    const key = songKey(event.song);
    if (key === '|') continue;
    const at = Date.parse(event.at);
    let group = lastByKey.get(key);
    if (!group || at - group.last > 15 * 60 * 1000 || (event.type === 'play_started' && group.sawEnd)) {
      group = { key, song: event.song, start: at, last: at, sec: 0, duration: 0, type: event.type, kind: '', completed: false, sawEnd: false };
      groups.push(group);
      lastByKey.set(key, group);
    }
    group.last = at;
    const listened = Number(event.listenedSec);
    if (Number.isFinite(listened) && listened > group.sec) group.sec = Math.min(listened, 4 * 3600);
    if (Number(event.durationSec) > group.duration) group.duration = Number(event.durationSec);
    if (event.discoveryType && !group.kind) group.kind = text(event.discoveryType);
    if (event.type === 'play_completed' && Number(event.listenRatio) >= 0.8) group.completed = true;
    if (['play_completed', 'skip'].includes(event.type)) group.sawEnd = true;
  }
  groups.forEach((group, index) => {
    if (group.duration > 0) group.sec = Math.min(group.sec, group.duration * 1.2);
    applyTime(ledger, {
      type: group.completed ? 'play_completed' : 'skip',
      playId: `legacy-${index}`,
      at: new Date(group.start).toISOString(),
      deltaSec: group.sec,
      durationSec: group.duration,
      listenRatio: group.completed ? 1 : 0,
      song: group.song,
      discoveryType: group.kind,
    });
  });
  for (const event of events) {
    if (event?.type === 'favorite' && event.song) {
      const entry = ledger.songs[songKey(event.song)];
      if (entry) entry.l = 1;
    }
    if (event?.type === 'unfavorite' && event.song) {
      const entry = ledger.songs[songKey(event.song)];
      if (entry) delete entry.l;
    }
  }
  ledger.open = {};
  return ledger;
}

function sumDays(ledger, from, to) {
  let sec = 0;
  let plays = 0;
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const d = ledger.days[day];
    if (d) { sec += d.sec; plays += d.plays; }
  }
  return { sec: Math.round(sec), plays };
}

function likeRate(ledger, from, to) {
  let found = 0;
  let liked = 0;
  for (const entry of Object.values(ledger.songs)) {
    if (entry.n || entry.d < from || entry.d > to) continue;
    found += 1;
    if (entry.l) liked += 1;
  }
  return { found, liked };
}

const SEGMENTS = [[5, '清晨'], [8, '上午'], [12, '午间'], [14, '下午'], [18, '傍晚'], [21, '晚上'], [23, '深夜']];
function segmentName(hour) {
  if (hour < 5) return '深夜';
  let name = '深夜';
  for (const [from, label] of SEGMENTS) if (hour >= from) name = label;
  return name;
}

// 最近 14 天里最集中的连续 3 小时
function busyHours(ledger, nowMs) {
  const hours = Array(24).fill(0);
  const today = dayOf(nowMs);
  for (let i = 0; i < 14; i += 1) {
    const d = ledger.days[addDays(today, -i)];
    if (d) d.byHour.forEach((sec, h) => { hours[h] += sec; });
  }
  const all = hours.reduce((a, b) => a + b, 0);
  if (all < 20 * 60) return null;
  let best = 0;
  let bestSum = -1;
  for (let h = 0; h < 24; h += 1) {
    const sum = hours[h] + hours[(h + 1) % 24] + hours[(h + 2) % 24];
    if (sum > bestSum) { bestSum = sum; best = h; }
  }
  const share = Math.round((bestSum / all) * 100);
  return { from: best, to: (best + 3) % 24, share, label: `${pad(best)}:00–${pad((best + 3) % 24)}:00`, name: segmentName((best + 1) % 24) };
}

export function summarize(ledger, nowMs = Date.now()) {
  const today = dayOf(nowMs);
  const weekFrom = weekStartDay(nowMs);
  const weekTo = addDays(weekFrom, 6);
  const todaySum = sumDays(ledger, today, today);
  const weekSum = sumDays(ledger, weekFrom, today);
  const bars = [];
  for (let i = 0; i < 7; i += 1) {
    const day = addDays(weekFrom, i);
    bars.push({ day, sec: Math.round(ledger.days[day]?.sec || 0), today: day === today, future: day > today });
  }
  const artists = new Map();
  for (let day = weekFrom; day <= today; day = addDays(day, 1)) {
    for (const [name, sec] of Object.entries(ledger.days[day]?.byArtist || {})) artists.set(name, (artists.get(name) || 0) + sec);
  }
  const topArtists = [...artists.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
    .filter(([, sec]) => sec >= 60).map(([artist, sec]) => ({ artist, sec: Math.round(sec) }));
  const thisWeek = likeRate(ledger, weekFrom, weekTo);
  const lastWeek = likeRate(ledger, addDays(weekFrom, -7), addDays(weekFrom, -1));
  const rate = (r) => (r.found >= 3 ? Math.round((r.liked / r.found) * 100) : null);
  const first = ledger.total.firstDay;
  return {
    generatedAt: new Date(nowMs).toISOString(),
    today: todaySum,
    week: { ...weekSum, bars },
    total: {
      sec: Math.round(ledger.total.sec), plays: ledger.total.plays,
      days: first ? Math.floor((dayStartMs(today) - dayStartMs(first)) / DAY_MS) + 1 : 0,
    },
    discoveries: { count: thisWeek.found, liked: thisWeek.liked },
    likeRate: { rate: rate(thisWeek), prev: rate(lastWeek) },
    topArtists,
    busyHours: busyHours(ledger, nowMs),
  };
}

export function createStatsStore(file = path.join(config.paths.cache, 'listening-stats.json'), { now = () => Date.now(), known = null } = {}) {
  let ledger = null;
  let knownFn = known;
  function load() {
    if (ledger) return ledger;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      ledger = { ...emptyLedger(), ...data };
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[stats] 账本读取失败，当作空账本：', error.message);
      ledger = emptyLedger();
    }
    return ledger;
  }
  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(ledger));
      fs.renameSync(tmp, file);
    } catch (error) {
      console.warn('[stats] 账本写入失败：', error.message);
    }
  }
  return {
    file,
    get: () => load(),
    ingest(event) {
      if (!TIME_TYPES.has(event?.type)) return 0;
      const data = load();
      const add = applyTime(data, event, { known: knownFn });
      prune(data, now());
      save();
      return add;
    },
    noteLike(song, on) {
      const entry = load().songs[songKey(song)];
      if (!entry) return;
      if (on) entry.l = 1; else delete entry.l;
      save();
    },
    summary: () => summarize(load(), now()),
    replace(next) { ledger = next; save(); },
    setKnown(fn) { knownFn = fn; },
  };
}

export const statsStore = createStatsStore();
