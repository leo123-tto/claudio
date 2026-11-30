// iPhone 被别的 App 打断：只认系统停的；回来时接着放 / 踢一下 / 等会话恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import { isSystemPause, planOnReturn, rewindTarget } from '../web/interruption.js';

const base = { ios: true, hidden: true, interrupted: false, isActive: true, paused: false, stopped: false, switching: false, heldForVoice: false, ended: false, loading: false };

test('后台里正在响的那路被停：算系统打断', () => {
  assert.equal(isSystemPause(base), true);
  assert.equal(isSystemPause({ ...base, hidden: false, interrupted: true }), true);
});

test('我们自己停的、放完的、换歌的、为口播让路的、前台的、不是 iPhone 的：都不算', () => {
  for (const k of ['paused', 'stopped', 'switching', 'heldForVoice', 'ended', 'loading']) assert.equal(isSystemPause({ ...base, [k]: true }), false, k);
  assert.equal(isSystemPause({ ...base, isActive: false }), false);
  assert.equal(isSystemPause({ ...base, hidden: false }), false);
  assert.equal(isSystemPause({ ...base, ios: false }), false);
});

test('回到页面：会话还被占着就等，记下暂停就接着放，假在放就踢一下', () => {
  assert.equal(planOnReturn({ systemPause: { pos: 10 }, interrupted: true }), 'wait');
  assert.equal(planOnReturn({ systemPause: { pos: 10 } }), 'resume');
  assert.equal(planOnReturn({ evidence: { pos: 10 }, playing: true }), 'kick');
  assert.equal(planOnReturn({ evidence: { pos: 10 }, playing: false }), 'none');
  assert.equal(planOnReturn({}), 'none');
});

test('进度白走了才退回去', () => {
  assert.equal(rewindTarget(40, 70), 40);
  assert.equal(rewindTarget(40, 40.5), null);
  assert.equal(rewindTarget(undefined, 70), null);
});
