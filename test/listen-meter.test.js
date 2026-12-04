import test from 'node:test';
import assert from 'node:assert/strict';
import { createMeter, createListenLog } from '../web/listen-meter.js';

const run = (steps) => {
  const meter = createMeter();
  let total = 0;
  for (const [pos, playing, now] of steps) total += meter.tick({ pos, playing, now });
  return Math.round(total * 10) / 10;
};

test('正常播放：位置走多少算多少', () => {
  assert.equal(run([[0, true, 0], [1, true, 1000], [2, true, 2000], [3.1, true, 3100]]), 3.1);
});

test('暂停和缓冲卡住不走表，恢复后接着算', () => {
  // 暂停 10 秒（位置不动），再接着放
  assert.equal(run([[5, true, 0], [5, false, 1000], [5, false, 11000], [6, true, 12000]]), 1);
  // 播放态但卡住转圈：位置不动
  assert.equal(run([[5, true, 0], [5, true, 4000], [5, true, 8000]]), 0);
});

test('往前拖进度条不白赚，往回拖重听照实算', () => {
  // 3 秒内位置从 10 跳到 180：不算
  assert.equal(run([[10, true, 0], [11, true, 1000], [180, true, 2000], [181, true, 3000]]), 2);
  // 往回拖到 30，再听 2 秒
  assert.equal(run([[100, true, 0], [101, true, 1000], [30, true, 2000], [31, true, 3000], [32, true, 4000]]), 3);
});

test('锁屏后台定时器隔很久才醒：位置和墙钟走得一样多就照实算', () => {
  assert.equal(run([[10, true, 0], [190, true, 180000]]), 181.5 > 180 ? 180 : 181.5);
});

test('锁屏醒来时位置比墙钟快很多（后台里被拖过）不算', () => {
  assert.equal(run([[10, true, 0], [300, true, 60000]]), 0);
});

test('心跳每满 30 秒到期，取走后清零，累计不丢', () => {
  const log = createListenLog({ newId: () => 'p1' });
  assert.equal(log.playId, 'p1');
  log.add(29.5);
  assert.equal(log.due(), false);
  log.add(1);
  assert.equal(log.due(), true);
  assert.equal(log.take(), 30.5);
  assert.equal(log.pendingSec, 0);
  assert.equal(log.actualSec, 30.5);
  log.add(4);
  assert.equal(log.take(), 4);
  assert.equal(log.actualSec, 34.5);
});
