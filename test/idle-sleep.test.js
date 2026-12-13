import test from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_SLEEP_MS, createIdleSleepState, stepIdleSleep } from '../web/idle-sleep.js';

test('暂停未满 10 分钟不发 /api/sleep，满 10 分钟只发一次', () => {
  assert.equal(IDLE_SLEEP_MS, 10 * 60 * 1000);
  let state = createIdleSleepState();

  // 正在放音乐：不计时、不休眠
  state = stepIdleSleep(state, { now: 1_000, musicPlaying: true });
  assert.equal(state.idleSince, null);
  assert.equal(state.shouldSleep, false);

  // 暂停：开始计时
  state = stepIdleSleep(state, { now: 10_000, musicPlaying: false });
  assert.equal(state.idleSince, 10_000);
  assert.equal(state.shouldSleep, false);
  assert.equal(state.waitMs, IDLE_SLEEP_MS);

  // 过了 9 分 59 秒：还不发
  state = stepIdleSleep(state, { now: 10_000 + IDLE_SLEEP_MS - 1_000, musicPlaying: false });
  assert.equal(state.shouldSleep, false);
  assert.equal(state.waitMs, 1_000);

  // 满 10 分钟：触发一次
  state = stepIdleSleep(state, { now: 10_000 + IDLE_SLEEP_MS, musicPlaying: false });
  assert.equal(state.shouldSleep, true);
  assert.equal(state.sent, true);
  assert.equal(state.waitMs, 0);

  // 继续暂停：不再重复发
  state = stepIdleSleep(state, { now: 10_000 + IDLE_SLEEP_MS + 60_000, musicPlaying: false });
  assert.equal(state.shouldSleep, false);
  assert.equal(state.sent, true);
});

test('听讲或有声剧在响不算暂停，停下来后重新计满 10 分钟才休眠', () => {
  let state = createIdleSleepState();

  // 音乐暂停 5 分钟
  state = stepIdleSleep(state, { now: 0 });
  state = stepIdleSleep(state, { now: 5 * 60 * 1000 });
  assert.equal(state.shouldSleep, false);

  // 切去听听讲：清空空闲计时
  state = stepIdleSleep(state, { now: 6 * 60 * 1000, podcastPlaying: true });
  assert.equal(state.idleSince, null);
  assert.equal(state.shouldSleep, false);

  // 听讲持续 20 分钟都不休眠
  state = stepIdleSleep(state, { now: 26 * 60 * 1000, podcastPlaying: true });
  assert.equal(state.shouldSleep, false);

  // 听讲停了，马上切有声剧也不休眠
  state = stepIdleSleep(state, { now: 27 * 60 * 1000, dramaPlaying: true });
  assert.equal(state.idleSince, null);
  assert.equal(state.shouldSleep, false);

  // 有声剧停了：从此刻重新算 10 分钟
  state = stepIdleSleep(state, { now: 30 * 60 * 1000 });
  assert.equal(state.idleSince, 30 * 60 * 1000);
  assert.equal(state.shouldSleep, false);

  state = stepIdleSleep(state, { now: 39 * 60 * 1000 });
  assert.equal(state.shouldSleep, false);

  state = stepIdleSleep(state, { now: 40 * 60 * 1000 });
  assert.equal(state.shouldSleep, true);
});

test('只打开页面未播放任何一路时不计时、永不发 /api/sleep；remotePlaying 时不计时', () => {
  let state = createIdleSleepState();
  state = stepIdleSleep(state, { now: 0 });
  assert.equal(state.armed, false);
  assert.equal(state.idleSince, null);
  assert.equal(state.shouldSleep, false);
  assert.equal(state.waitMs, 0);

  state = stepIdleSleep(state, { now: 60 * 60 * 1000 });
  assert.equal(state.shouldSleep, false);
  assert.equal(state.sent, false);

  // 本页放过音乐后，若另一台设备接管（remotePlaying=true），清空计时且不发休眠
  state = stepIdleSleep(state, { now: 61 * 60 * 1000, musicPlaying: true });
  assert.equal(state.armed, true);
  state = stepIdleSleep(state, { now: 62 * 60 * 1000, remotePlaying: true });
  assert.equal(state.idleSince, null);
  assert.equal(state.shouldSleep, false);
  state = stepIdleSleep(state, { now: 90 * 60 * 1000, remotePlaying: true });
  assert.equal(state.shouldSleep, false);
});

test('休眠后再播放会复位，下次再暂停满 10 分钟会重新发一次；已由停止/定时发过的不重复发', () => {
  let state = createIdleSleepState();
  state = stepIdleSleep(state, { now: 0, musicPlaying: true });
  state = stepIdleSleep(state, { now: 1_000 });
  state = stepIdleSleep(state, { now: 1_000 + IDLE_SLEEP_MS });
  assert.equal(state.shouldSleep, true);

  // 恢复播放：复位
  state = stepIdleSleep(state, { now: 1_000 + IDLE_SLEEP_MS + 5_000, musicPlaying: true });
  assert.equal(state.sent, false);
  assert.equal(state.idleSince, null);

  // 再次暂停满 10 分钟：再发一次
  state = stepIdleSleep(state, { now: 1_000 + IDLE_SLEEP_MS + 10_000 });
  state = stepIdleSleep(state, { now: 1_000 + 2 * IDLE_SLEEP_MS + 10_000 });
  assert.equal(state.shouldSleep, true);

  // 外部已经发过 /api/sleep（alreadyDormant）：不再重复触发
  let dormant = stepIdleSleep(createIdleSleepState(), { now: 0, musicPlaying: true });
  dormant = stepIdleSleep(dormant, { now: 1_000, alreadyDormant: true });
  assert.equal(dormant.shouldSleep, false);
  assert.equal(dormant.sent, true);
  dormant = stepIdleSleep(dormant, { now: 1_000 + IDLE_SLEEP_MS + 1_000 });
  assert.equal(dormant.shouldSleep, false);
});
