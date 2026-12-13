import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHandoffStore } from '../server/handoff.js';
import { deviceIdentity, deviceName } from '../web/handoff.js';

const song = (title) => ({ url: `https://m.126.net/${title}.mp3`, meta: { id: title, title, artist: '甲' } });
const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-handoff-')), 'playback.json');

test('设备名按浏览器和系统自动认，设备号记在本机', () => {
  assert.equal(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'), 'Mac Chrome');
  assert.equal(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'), 'iPhone Safari');
  assert.equal(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'), 'Mac Safari');
  assert.equal(deviceName(''), '另一台设备');
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const a = deviceIdentity({ storage, makeId: () => 'dev-1' });
  const b = deviceIdentity({ storage, makeId: () => 'dev-2' });
  assert.equal(a.id, 'dev-1');
  assert.equal(b.id, 'dev-1');
});

test('一台开始响就叫别的停；被叫停那台的暂停上报不改进度', () => {
  let t = 1_000_000;
  const store = createHandoffStore(file(), { now: () => t });
  const mac = { deviceId: 'mac', deviceName: 'Mac Chrome' };
  const phone = { deviceId: 'phone', deviceName: 'iPhone Safari' };
  assert.equal(store.report({ ...mac, playing: true, song: song('A'), position: 10, queue: [song('B')] }).taken, true);
  t += 5000;
  assert.equal(store.report({ ...mac, playing: true, song: song('A'), position: 15 }).taken, false);
  t += 2000;
  assert.equal(Math.round(store.position()), 17);
  assert.equal(store.report({ ...phone, playing: true, song: song('A'), position: 17 }).taken, true);
  t += 300;
  assert.equal(store.report({ ...mac, playing: false, song: song('A'), position: 17.3 }).ignored, true);
  assert.equal(store.get().deviceId, 'phone');
  assert.equal(store.get().playing, true);
});

test('暂停后进度留着，重启（重新读文件）也不丢，接着放时不当在响', () => {
  let t = 2_000_000;
  const f = file();
  const store = createHandoffStore(f, { now: () => t });
  store.report({ deviceId: 'mac', deviceName: 'Mac Chrome', playing: true, song: song('A'), position: 50, queue: [song('B'), song('C')] });
  t += 10_000;
  store.report({ deviceId: 'mac', deviceName: 'Mac Chrome', playing: false, song: song('A'), position: 60 });
  t += 3_600_000;
  assert.equal(store.position(), 60);
  const reopened = createHandoffStore(f, { now: () => t });
  const state = reopened.get();
  assert.equal(state.song.meta.title, 'A');
  assert.equal(state.position, 60);
  assert.equal(state.playing, false);
  assert.deepEqual(state.queue.map((q) => q.meta.title), ['B', 'C']);
});

test('在响的设备 30 秒没报就当它停了：别的设备暂停上报能更新，进度也不再往前推', () => {
  let t = 3_000_000;
  const store = createHandoffStore(file(), { now: () => t });
  store.report({ deviceId: 'mac', playing: true, song: song('A'), position: 0 });
  t += 120_000;
  assert.equal(store.position(), 30);
  assert.equal(store.report({ deviceId: 'phone', playing: false, song: song('B'), position: 5 }).ignored, undefined);
  assert.equal(store.get().song.meta.title, 'B');
});

test('锁屏漏了通知还在响的那台：心跳（takeover:false）抢不回去，回 yield 叫它停；听众主动点的才接手', () => {
  let t = 5_000_000;
  const store = createHandoffStore(file(), { now: () => t });
  const mac = { deviceId: 'mac', deviceName: 'Mac Chrome' };
  const phone = { deviceId: 'phone', deviceName: 'iPhone Safari' };
  store.report({ ...phone, playing: true, takeover: true, song: song('A'), position: 10 });
  t += 2000;
  assert.equal(store.report({ ...mac, playing: true, takeover: true, song: song('A'), position: 12 }).taken, true);
  t += 3000;
  const beat = store.report({ ...phone, playing: true, takeover: false, song: song('A'), position: 15 });
  assert.equal(beat.yield, true);
  assert.equal(beat.state.deviceId, 'mac');
  assert.equal(store.get().deviceId, 'mac');
  t += 1000;
  assert.equal(store.report({ ...phone, playing: true, takeover: true, song: song('B'), position: 0 }).taken, true);
  assert.equal(store.get().deviceId, 'phone');
  // 老网页不带 takeover：照旧按「开始响就接手」
  t += 1000;
  assert.equal(store.report({ ...mac, playing: true, song: song('B'), position: 1 }).taken, true);
});

test('听讲 / 有声剧在另一台开始响：歌的进度留着，旧设备的心跳被叫停', () => {
  let t = 6_000_000;
  const store = createHandoffStore(file(), { now: () => t });
  store.report({ deviceId: 'mac', deviceName: 'Mac Chrome', playing: true, takeover: true, song: song('A'), position: 40 });
  t += 1000;
  const claim = store.claimSound({ deviceId: 'phone', deviceName: 'iPhone Safari' });
  assert.equal(claim.taken, true);
  assert.equal(store.get().song.meta.title, 'A');
  assert.equal(store.get().playing, false);
  t += 4000;
  assert.equal(store.report({ deviceId: 'mac', deviceName: 'Mac Chrome', playing: true, takeover: false, song: song('A'), position: 45 }).yield, true);
});

test('听讲在另一台放着：原来放歌那台被叫停后的暂停上报不改归属；续期时被别人接手了回 yield', () => {
  let t = 7_000_000;
  const store = createHandoffStore(file(), { now: () => t });
  store.report({ deviceId: 'mac', deviceName: 'Mac Chrome', playing: true, takeover: true, song: song('A'), position: 40 });
  t += 1000;
  store.claimSound({ deviceId: 'phone', deviceName: 'iPhone Safari' });
  t += 550;
  assert.equal(store.report({ deviceId: 'mac', deviceName: 'Mac Chrome', playing: false, song: song('A'), position: 41 }).ignored, true);
  assert.equal(store.get().deviceId, 'phone');
  t += 20_000;
  assert.equal(store.claimSound({ deviceId: 'phone', deviceName: 'iPhone Safari', renew: true }).taken, false);
  t += 20_000;
  // 还在续期：30 秒保护一直在
  assert.equal(store.report({ deviceId: 'mac', deviceName: 'Mac Chrome', playing: true, takeover: false, song: song('A'), position: 41 }).yield, true);
  // 听众在 Mac 上主动点了播放：Mac 接手；手机锁屏还在续期，回 yield
  assert.equal(store.report({ deviceId: 'mac', deviceName: 'Mac Chrome', playing: true, takeover: true, song: song('A'), position: 41 }).taken, true);
  t += 5000;
  assert.equal(store.claimSound({ deviceId: 'phone', deviceName: 'iPhone Safari', renew: true }).yield, true);
  assert.equal(store.get().deviceId, 'mac');
});
