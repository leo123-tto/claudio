// 语音状态点：口播出不来时要说清楚原因，并且问题没解决前一直挂着。
import test from 'node:test';
import assert from 'node:assert/strict';
import { laneView } from '../web/lane-status.js';

test('显存被占、不在线、被占用各有说法，且常驻', () => {
  const vram = laneView({ state: 'error', message: '5090 语音没起来：GPU 已被占用 8600 MiB，加上语音档最少要的 23400 MiB 超过 30720 MiB 上限，拒绝启动' });
  assert.equal(vram.label, '5090 显存被占');
  assert.equal(vram.sticky, true);
  assert.match(vram.detail, /只放歌/);
  assert.equal(laneView({ state: 'offline', message: '连不上 5090：隧道没开起来' }).label, '5090 不在线');
  assert.equal(laneView({ state: 'offline' }).label, '5090 不在线');
  assert.equal(laneView({ state: 'error', message: '5090 正被别的任务占着，语音暂时用不了：[arbiter] 不抢' }).label, '5090 被占用');
});

test('启动中常驻，排队短显，降级常驻，正常只闪一下', () => {
  assert.equal(laneView({ state: 'starting' }).sticky, true);
  assert.equal(laneView({ state: 'busy' }).sticky, false);
  const degraded = laneView({ state: 'ready', degraded: true });
  assert.equal(degraded.label, '降级语音');
  assert.equal(degraded.sticky, true);
  assert.equal(laneView({ state: 'ready' }).holdMs, 2500);
  assert.equal(laneView({ state: 'weird' }), null);
});

test('只有冷启动在播放区说一句', () => {
  assert.equal(laneView({ state: 'starting' }).note, '语音在启动，约 1 分半');
  for (const state of ['ready', 'busy', 'offline', 'error']) assert.equal(laneView({ state }).note, undefined);
});
