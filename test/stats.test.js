import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyTime, backfillFromEvents, createStatsStore, dayOf, hourOf, summarize, weekStartDay,
} from '../server/stats.js';
import { formatDuration, durationText } from '../web/stats-view.js';
import { activeTasteEvents, deriveProfile } from '../server/profile.js';
import { sanitize } from '../server/events.js';

const at = (iso) => new Date(iso).toISOString();
const song = { title: 'Anchor', artist: 'Novo Amor' };
const beat = (playId, deltaSec, when, extra = {}) => ({ type: 'play_heartbeat', playId, deltaSec, at: when, song, durationSec: 257, ...extra });
const fresh = () => ({ version: 1, days: {}, total: { sec: 0, plays: 0, firstDay: null }, songs: {}, open: {} });

test('按北京时间切日：UTC 20:30 已经是北京时间第二天凌晨', () => {
  assert.equal(dayOf(Date.parse('2026-12-03T16:30:00Z')), '2026-12-04');
  assert.equal(dayOf(Date.parse('2026-12-03T15:59:00Z')), '2026-12-03');
  assert.equal(hourOf(Date.parse('2026-12-03T16:30:00Z')), 0);
  // 2026-12-04 是周五，周一是 11-30
  assert.equal(weekStartDay(Date.parse('2026-12-04T03:00:00Z')), '2026-11-30');
  assert.equal(weekStartDay(Date.parse('2026-11-29T10:00:00Z')), '2026-11-23'); // 北京时间周日傍晚
  assert.equal(weekStartDay(Date.parse('2026-11-29T20:00:00Z')), '2026-11-30'); // 北京时间周一凌晨 4 点
});

test('心跳 + 听完按增量累加，同一首不重复记账', () => {
  const ledger = fresh();
  applyTime(ledger, beat('a', 30, at('2026-12-04T02:00:30Z')));
  applyTime(ledger, beat('a', 30, at('2026-12-04T02:01:00Z')));
  applyTime(ledger, { type: 'play_completed', playId: 'a', deltaSec: 197, listenRatio: 1, at: at('2026-12-04T02:04:20Z'), song, durationSec: 257, discoveryType: 'adjacent' });
  const day = ledger.days['2026-12-04'];
  assert.equal(day.sec, 257);
  assert.equal(day.plays, 1);
  assert.equal(day.completed, 1);
  assert.equal(ledger.total.sec, 257);
  assert.equal(ledger.total.plays, 1);
  assert.equal(day.byArtist['Novo Amor'], 257);
  assert.equal(day.byHour[10], 257);
});

test('单次播放封顶 max(时长×3, 30 分钟)，增量上限 1 小时', () => {
  const ledger = fresh();
  applyTime(ledger, beat('b', 99999, at('2026-12-04T02:00:00Z'), { durationSec: 200 }));
  assert.equal(ledger.total.sec, 1800);
  applyTime(ledger, beat('b', 500, at('2026-12-04T02:10:00Z'), { durationSec: 200 }));
  assert.equal(ledger.total.sec, 1800);
});

test('不满 30 秒不算听了一首；点停止的时长照记', () => {
  const ledger = fresh();
  applyTime(ledger, { type: 'play_stopped', playId: 'c', deltaSec: 12, at: at('2026-12-04T02:00:00Z'), song });
  assert.equal(ledger.total.sec, 12);
  assert.equal(ledger.total.plays, 0);
});

test('新发现：第一次听到的非垫场歌；垫场、朋友推的、收藏库的不算；喜欢记在歌上', () => {
  const ledger = fresh();
  applyTime(ledger, beat('d1', 60, at('2026-12-02T02:00:00Z'), { discoveryType: 'explore' }));
  applyTime(ledger, beat('d2', 60, at('2026-12-02T03:00:00Z'), { song: { title: 'Filler', artist: 'f' }, discoveryType: 'filler' }));
  applyTime(ledger, beat('d3', 60, at('2026-12-03T03:00:00Z'), { song: { title: 'Fav', artist: 'f' }, discoveryType: 'favorite' }));
  applyTime(ledger, beat('d4', 60, at('2026-12-03T04:00:00Z'), { discoveryType: 'explore' })); // 同一首再听，不再算新
  const store = createStatsStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cl-stats-')), 's.json'), { now: () => Date.parse('2026-12-04T03:00:00Z') });
  store.replace(ledger);
  store.noteLike(song, true);
  const summary = store.summary();
  assert.equal(summary.discoveries.count, 1);
  assert.equal(summary.discoveries.liked, 1);
  store.noteLike(song, false);
  assert.equal(store.summary().discoveries.liked, 0);
});

test('收藏库里本来就有的歌、familiar 的歌不算新发现', () => {
  const ledger = fresh();
  const known = (x) => x.title === '老歌';
  applyTime(ledger, beat('k1', 60, at('2026-12-03T02:00:00Z'), { song: { title: '老歌', artist: 'a' }, discoveryType: 'adjacent' }), { known });
  applyTime(ledger, beat('k2', 60, at('2026-12-03T03:00:00Z'), { song: { title: '熟歌', artist: 'a' }, discoveryType: 'familiar' }), { known });
  applyTime(ledger, beat('k3', 60, at('2026-12-03T04:00:00Z'), { song: { title: '新歌', artist: 'a' }, discoveryType: 'explore' }), { known });
  assert.equal(summarize(ledger, Date.parse('2026-12-04T03:00:00Z')).discoveries.count, 1);
});

test('summarize：今天 / 本周 / 总共，本周柱子周一起，歌手只列前三且至少一分钟', () => {
  const ledger = fresh();
  const events = [
    ['2026-11-29T02:00:00Z', 600, 'A'], // 上周日
    ['2026-11-30T02:00:00Z', 1200, 'A'], // 周一
    ['2026-12-02T12:00:00Z', 600, 'B'],
    ['2026-12-04T02:00:00Z', 300, 'C'],
    ['2026-12-04T03:00:00Z', 200, 'D'],
    ['2026-12-04T04:00:00Z', 30, 'E'], // 不足一分钟，不上榜
  ];
  events.forEach(([when, sec, artist], i) => applyTime(ledger, beat(`s${i}`, sec, at(when), { song: { title: `t${i}`, artist }, durationSec: 5000 })));
  const summary = summarize(ledger, Date.parse('2026-12-04T05:00:00Z'));
  assert.equal(summary.today.sec, 530);
  assert.equal(summary.week.sec, 1200 + 600 + 530);
  assert.equal(summary.total.sec, 600 + 1200 + 600 + 530);
  assert.equal(summary.total.days, 6);
  assert.deepEqual(summary.week.bars.map((b) => b.sec), [1200, 0, 600, 0, 530, 0, 0]);
  assert.equal(summary.week.bars[4].today, true);
  assert.deepEqual(summary.topArtists.map((a) => a.artist), ['A', 'B', 'C']);
});

test('常听时段：最近 14 天最集中的连续 3 小时，数据太少不说', () => {
  const ledger = fresh();
  applyTime(ledger, beat('h0', 300, at('2026-12-03T14:00:00Z'))); // 北京 22:00
  assert.equal(summarize(ledger, Date.parse('2026-12-04T03:00:00Z')).busyHours, null);
  for (let i = 0; i < 6; i += 1) applyTime(ledger, beat(`h${i + 1}`, 600, at(`2026-12-0${i % 3 + 1}T${14 + (i % 3)}:00:00Z`), { song: { title: `x${i}`, artist: 'z' } }));
  const hours = summarize(ledger, Date.parse('2026-12-04T03:00:00Z')).busyHours;
  assert.equal(hours.label, '22:00–01:00');
  assert.equal(hours.name, '深夜');
  assert.ok(hours.share >= 90);
});

test('老流水回填：三笔记录合成一次播放、只有起点的记 0、按北京时间归日', () => {
  const events = [
    { type: 'play_started', at: at('2026-12-03T16:10:00Z'), song },
    { type: 'play_progress', at: at('2026-12-03T16:12:00Z'), song, listenedSec: 90, durationSec: 257, listenRatio: 0.35 },
    { type: 'play_completed', at: at('2026-12-03T16:14:20Z'), song, listenedSec: 257, durationSec: 257, listenRatio: 1, discoveryType: 'adjacent' },
    { type: 'play_started', at: at('2026-12-03T17:00:00Z'), song: { title: 'only', artist: 'z' } },
    { type: 'favorite', at: at('2026-12-03T16:15:00Z'), song, source: 'button' },
  ];
  const ledger = backfillFromEvents(events);
  assert.equal(ledger.total.sec, 257);
  assert.equal(ledger.days['2026-12-04'].sec, 257); // UTC 16:10 = 北京次日 00:10
  assert.equal(ledger.days['2026-12-03'], undefined);
  assert.equal(ledger.total.plays, 1);
  assert.equal(ledger.songs['anchor|novo amor'].l, 1);
  // 同一首隔了很久再听，是两次
  const again = backfillFromEvents([...events, { type: 'play_completed', at: at('2026-12-05T02:00:00Z'), song, listenedSec: 100, durationSec: 257, listenRatio: 0.4 }]);
  assert.equal(again.total.sec, 357);
});

test('账本落盘，重新打开接着算；坏文件当空账本', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-stats-'));
  const file = path.join(dir, 's.json');
  try {
    const one = createStatsStore(file);
    one.ingest(beat('p', 40, at('2026-12-04T02:00:00Z')));
    const two = createStatsStore(file);
    assert.equal(two.get().total.sec, 40);
    two.ingest(beat('p', 20, at('2026-12-04T02:01:00Z')));
    assert.equal(two.get().total.sec, 60);
    assert.equal(two.get().total.plays, 1);
    fs.writeFileSync(file, '{坏的');
    assert.equal(createStatsStore(file).get().total.sec, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('事件字段：playId / deltaSec / actualSec 保留，新类型可用', () => {
  const event = sanitize({ type: 'play_heartbeat', playId: 'abc', deltaSec: 30.04, actualSec: 61, song });
  assert.equal(event.playId, 'abc');
  assert.equal(event.deltaSec, 30);
  assert.equal(event.actualSec, 61);
  assert.equal(sanitize({ type: 'undo_dislike', song }).type, 'undo_dislike');
  assert.throws(() => sanitize({ type: 'nope' }));
});

test('撤销不喜欢：把上一条按钮不喜欢从口味里去掉，之后重新点还是有效', () => {
  const dislike = { type: 'dislike', source: 'button', song, at: '2026-12-04T01:00:00Z' };
  const undo = { type: 'undo_dislike', song, at: '2026-12-04T01:00:03Z' };
  assert.equal(activeTasteEvents([dislike, undo]).length, 0);
  assert.equal(deriveProfile([dislike, undo]).songs.length, 0);
  const again = { ...dislike, at: '2026-12-04T02:00:00Z' };
  assert.equal(activeTasteEvents([dislike, undo, again]).length, 1);
  assert.equal(deriveProfile([dislike, undo, again]).songs[0].score, -80);
});

test('点停止、点不喜欢后的时长事件不再给口味扣分', () => {
  const stopped = { type: 'play_stopped', song, listenedSec: 5, at: '2026-12-04T01:00:00Z' };
  assert.equal(deriveProfile([stopped]).songs.length, 0);
});

test('时长文字：不足一小时只写分，满百小时只写小时', () => {
  assert.deepEqual(formatDuration(0), { big: '0', unit: '分' });
  assert.deepEqual(formatDuration(30), { big: '不到 1', unit: '分' });
  assert.equal(durationText(48 * 60), '48分');
  assert.equal(durationText(84 * 60), '1时24分');
  assert.equal(durationText(146 * 3600 + 20 * 60), '146小时');
});
