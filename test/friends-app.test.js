// 好友互荐（事项 26）接到公用版和老板内部口之后的整条链路：加好友、推荐、插播、报幕、反馈、隐私、清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createMemberStore, parseVaultKey } from '../server/public/members.js';
import { createPublicApp, syncWithHub } from '../server/public/app.js';
import { createFriendStore, OWNER_ID } from '../server/public/friends.js';
import { createOwnerApp, parseRecText, matchFriend, checkNick } from '../server/public/friends-routes.js';
import { HubError } from '../server/public/hub-client.js';
import { buildPrompt } from '../server/public/brain.js';
import { recIntro, withNote, VOICE_MAX } from '../server/public/voice.js';

const KEY = parseVaultKey('22'.repeat(32));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-friends-'));
const A = 'mem_0000000a';
const B = 'mem_0000000b';
const C = 'mem_0000000c';

function fakeHub() {
  const members = new Map();
  const devices = new Map();
  let seq = 0;
  const hub = {
    members,
    addMember(id, name) { members.set(id, { id, name, daily_total: 50, used: 0, max_devices: 3, status: 'active' }); },
    link: new Map(),
    view(m) { return { id: m.id, name: m.name, remaining: m.daily_total - m.used, daily_total: m.daily_total, devices: 1, max_devices: 3, expires: '' }; },
    async redeemLink(token) {
      const mid = hub.link.get(token);
      if (!mid) throw new HubError(403, 'invalid');
      const dt = `dev-${++seq}`;
      devices.set(dt, { id: `dev_${seq}`, member: mid });
      return { device_token: dt, device_id: `dev_${seq}`, member: hub.view(members.get(mid)) };
    },
    async verify(token) {
      const d = devices.get(token);
      if (!d) throw new HubError(403, 'invalid');
      const m = members.get(d.member);
      if (m.status !== 'active') throw new HubError(403, m.status);
      return { device_id: d.id, member: hub.view(m) };
    },
    forget() {},
    async consume(mid) { const m = members.get(mid); m.used += 1; return { remaining: m.daily_total - m.used }; },
    async states() { return { members: [...members.values()].map((m) => ({ id: m.id, status: m.status })) }; },
    async report() { return {}; },
  };
  return hub;
}

async function startApp({ judge = async () => true, playable = () => true, askIdle = null, ttsCalls = null } = {}) {
  const hub = fakeHub();
  const members = createMemberStore({ root: tmp(), vaultKey: KEY });
  // 好友数据用自己的钟（北京时间上午，跑多久都不跨天）；skip(ms) 往后拨
  const clock = { off: 0, start: Date.now() };
  const friendsNow = () => Date.parse('2026-12-04T02:00:00Z') + (Date.now() - clock.start) + clock.off;
  const friends = createFriendStore({ file: path.join(tmp(), 'friends.enc'), vaultKey: KEY, ownerName: '站长', now: friendsNow });
  const webRoot = tmp();
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html>');
  const calls = [];
  const ncm = {
    freeChart: async () => [{ id: 11, title: '榜上歌', artist: 'C' }],
    playById: async (song, o) => {
      calls.push(`id:${song.id}:${o.cookie || ''}`);
      return playable(song) ? { ...song, url: `https://m.music.126.net/${song.id}.mp3`, playable: true } : { ...song, playable: false, reason: 'no-url' };
    },
    like: async () => true,
    lyric: async () => '',
  };
  const brain = {
    gate: { full: false },
    ask: async () => { throw new Error('不该叫大脑'); },
    judge: async (prompt) => judge(prompt),
    ...(askIdle ? { askIdle } : {}),
  };
  const fetchFn = async (url, init) => {
    if (!String(url).endsWith('/tts')) return new Response('', { status: 404 });
    ttsCalls?.push(JSON.parse(init.body).text);
    return new Response(new Uint8Array([9]), { status: 200 });
  };
  const { app, recommendFriend } = createPublicApp({
    hub, members, ncm, brain, webRoot, cookieSecure: false, friends, friendWords: () => ['坏词'], ownerName: '站长',
    ttsUrl: ttsCalls ? 'http://127.0.0.1:8099' : '', fetchFn,
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = http.createServer(createOwnerApp({ friends, recommend: recommendFriend, words: () => [] }));
  await new Promise((r) => owner.listen(0, '127.0.0.1', r));
  const ownerBase = `http://127.0.0.1:${owner.address().port}`;
  const call = async (root, pathname, { method = 'GET', body, cookie } = {}) => {
    const res = await fetch(root + pathname, {
      method: body ? 'POST' : method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const req = (p, o) => call(base, p, o);
  const own = (p, body) => call(ownerBase, p, body === undefined ? {} : { body });
  const join = async (mid, name) => {
    hub.addMember(mid, name);
    hub.link.set(`link-${mid}`, mid);
    const res = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: `link-${mid}` }) });
    return res.headers.get('set-cookie').split(';')[0];
  };
  const listen = (cookie, song) => req('/api/play/started', { body: song, cookie });
  const incoming = async (cookie, body = {}) => (await req('/api/friends/incoming', { body, cookie })).data.song;
  const befriend = async (ca, cb) => {
    const { data } = await req('/api/friends/code', { body: {}, cookie: ca });
    return req('/api/friends/add', { body: { code: data.code }, cookie: cb });
  };
  return {
    hub, members, friends, calls, req, own, join, listen, incoming, befriend, base, ownerBase, skip: (ms) => { clock.off += ms; },
    close: () => { server.close(); owner.close(); },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test('网页：/api/mode 露出 friends；没设备 401', async () => {
  const t = await startApp();
  try {
    assert.equal((await t.req('/api/mode')).data.features.friends, true);
    assert.equal((await t.req('/api/friends')).status, 401);
  } finally { t.close(); }
});

test('加好友、推荐、插队到下一首、报幕带名字和附言、开播算已播、红心算好听；推荐人看不到跳过', async () => {
  const ttsCalls = [];
  const t = await startApp({ ttsCalls });
  try {
    const a = await t.join(A, '小王');
    const b = await t.join(B, '小李');
    assert.equal((await t.befriend(a, b)).data.friend.name, '小王');
    assert.deepEqual((await t.req('/api/friends', { cookie: a })).data.friends.map((f) => f.name), ['小李']);
    // 只能推荐自己听过的
    assert.equal((await t.req('/api/friends/recommend', { body: { to: B, songId: 777 }, cookie: a })).data.error, 'bad-song');
    await t.listen(a, { id: 777, title: '晴天', artist: '周杰伦', cover: 'https://p1.music.126.net/a/b.jpg' });
    // 本地规则不过：整条不发
    const bad = await t.req('/api/friends/recommend', { body: { to: B, songId: 777, note: '加我微信' }, cookie: a });
    assert.equal(bad.status, 400);
    assert.equal(bad.data.error, 'note-contact');
    const ok = await t.req('/api/friends/recommend', { body: { to: B, songId: 777, note: '下雨天[laugh]听这个' }, cookie: a });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.rec.note, '下雨天听这个');
    await settle();
    assert.equal((await t.req('/api/friends', { cookie: a })).data.sent[0].noteState, 'ok');
    // 自动续播的那批不再夹推荐（插队另走 incoming）
    assert.ok(!(await t.req('/api/chat', { body: { text: '' }, cookie: b })).data.songs.some((s) => s.rec));
    // B 的网页每分钟问一次：推荐的歌排到下一首，用 B 自己的登录态（没绑定 = 空 cookie）去取
    const song = await t.incoming(b);
    const batch = { songs: [song] };
    assert.equal(song.id, 777);
    assert.equal(song.rec.from, '小王');
    assert.equal(song.rec.note, '下雨天听这个');
    assert.equal(song.say, '小王给你推荐了周杰伦的《晴天》：「下雨天听这个」');
    assert.ok(song.voice);
    assert.ok(t.calls.includes('id:777:'));
    assert.match(ttsCalls.at(-1), /小王给你推荐了《晴天》.*小王留了句话：下雨天听这个/);
    assert.ok(!ttsCalls.at(-1).includes('要听吗'), '不再问要不要听');
    // 下一分钟不再给（这条已经交出去了）
    assert.equal(await t.incoming(b), null);
    // 发出去还没放：A 看到「已送达」；B 开播、红心
    assert.equal((await t.req('/api/friends', { cookie: a })).data.sent[0].status, 'sent');
    await t.listen(b, { id: 777, title: '晴天', artist: '周杰伦', rec: batch.songs[0].rec.id });
    assert.equal((await t.req('/api/friends', { cookie: a })).data.sent[0].status, 'played');
    await t.req('/api/fav', { body: { id: 777, title: '晴天', artist: '周杰伦' }, cookie: b });
    const sent = (await t.req('/api/friends', { cookie: a })).data.sent[0];
    assert.equal(sent.liked, true);
    assert.deepEqual(Object.keys(sent).sort(), ['at', 'id', 'liked', 'note', 'noteState', 'song', 'status', 'to']);
    // 隐私：C 拿不到 A、B 之间的任何东西，也不能替 B 点好听
    const c = await t.join(C, '小陈');
    const cView = (await t.req('/api/friends', { cookie: c })).data;
    assert.deepEqual([cView.friends, cView.inbox, cView.sent], [[], [], []]);
    assert.equal((await t.req('/api/friends/like', { body: { rec: batch.songs[0].rec.id }, cookie: c })).status, 404);
    assert.equal((await t.req('/api/friends/recommend', { body: { to: B, songId: 777 }, cookie: c })).data.error, 'bad-song');
  } finally { t.close(); }
});

test('附言大脑判不过 / 判不了：只推荐歌，收的人看不到、不念；推荐人看到没通过', async () => {
  for (const verdict of [false, null]) {
    const ttsCalls = [];
    const t = await startApp({ judge: async () => verdict, ttsCalls });
    try {
      const a = await t.join(A, '小王');
      const b = await t.join(B, '小李');
      await t.befriend(a, b);
      await t.listen(a, { id: 5, title: '歌五', artist: '某' });
      await t.req('/api/friends/recommend', { body: { to: B, songId: 5, note: '一句话' }, cookie: a });
      await settle();
      assert.equal((await t.req('/api/friends', { cookie: a })).data.sent[0].noteState, 'rejected');
      const song = await t.incoming(b);
      assert.equal(song.rec.note, '');
      assert.equal(song.say, '小王给你推荐了某的《歌五》。');
      assert.ok(!ttsCalls.at(-1).includes('一句话'));
    } finally { t.close(); }
  }
});

test('对 DJ 说「把这首推荐给小李，说……」：不打大脑、不扣次数；没这个好友就问', async () => {
  const t = await startApp();
  try {
    const a = await t.join(A, '小王');
    const b = await t.join(B, '小李');
    await t.befriend(a, b);
    await t.listen(a, { id: 9, title: '歌九', artist: '某' });
    const used = t.hub.members.get(A).used;
    const r = (await t.req('/api/chat', { body: { text: '把这首推荐给小李，说早点睡' }, cookie: a })).data;
    assert.match(r.say, /《歌九》推荐给小李了/);
    assert.equal(r.remaining, null);
    assert.equal(t.hub.members.get(A).used, used);
    assert.equal((await t.req('/api/friends', { cookie: a })).data.sent[0].note, '早点睡');
    const miss = (await t.req('/api/chat', { body: { text: '把这首推荐给老张' }, cookie: a })).data;
    assert.match(miss.say, /没找到「老张」/);
    // 没说「这首」、名字也不是好友：照常交给大脑（这里的假大脑会抛错 → 降级搜歌，不会回「没找到」）
    const normal = (await t.req('/api/chat', { body: { text: '推荐给大伙儿几首老歌' }, cookie: a })).data;
    assert.ok(!/没找到/.test(normal.say || ''));
  } finally { t.close(); }
});

test('放不了：标出来不再给，不卡这一批', async () => {
  const t = await startApp({ playable: (s) => s.id !== 66 });
  try {
    const a = await t.join(A, '小王');
    const b = await t.join(B, '小李');
    await t.befriend(a, b);
    await t.listen(a, { id: 66, title: '灰歌', artist: '某' });
    await t.req('/api/friends/recommend', { body: { to: B, songId: 66 }, cookie: a });
    assert.equal(await t.incoming(b), null);
    assert.equal((await t.req('/api/friends', { cookie: b })).data.inbox[0].status, 'unplayable');
    assert.equal(await t.incoming(b), null);
  } finally { t.close(); }
});

test('口播频率「几乎不说」：别的歌不报，好友推荐照样报幕', async () => {
  const t = await startApp({ ttsCalls: [] });
  try {
    const a = await t.join(A, '小王');
    const b = await t.join(B, '小李');
    await t.befriend(a, b);
    await t.req('/api/talk', { body: { level: 'minimal' }, cookie: b });
    await t.req('/api/chat', { body: { text: '' }, cookie: b }); // 开头问好那一次
    const quiet = (await t.req('/api/chat', { body: { text: '' }, cookie: b })).data;
    assert.equal(quiet.songs[0].voice, undefined);
    await t.listen(a, { id: 3, title: '歌三', artist: '某' });
    await t.req('/api/friends/recommend', { body: { to: B, songId: 3 }, cookie: a });
    const out = await t.incoming(b);
    assert.equal(out.id, 3);
    assert.ok(out.voice);
    assert.ok(out.say.startsWith('小王给你推荐了'));
  } finally { t.close(); }
});

test('屏蔽：对方照样看到已送达，自己这边永远不来；好友码试错按 IP 限次', async () => {
  const t = await startApp();
  try {
    const a = await t.join(A, '小王');
    const b = await t.join(B, '小李');
    await t.befriend(a, b);
    await t.req('/api/friends/block', { body: { id: A }, cookie: b });
    await t.listen(a, { id: 8, title: '歌八', artist: '某' });
    const r = await t.req('/api/friends/recommend', { body: { to: B, songId: 8 }, cookie: a });
    assert.equal(r.data.rec.status, 'sent', '被屏蔽的人照样看到已送达');
    assert.deepEqual((await t.req('/api/friends', { cookie: a })).data.friends, [], '屏蔽同时解除好友');
    assert.deepEqual((await t.req('/api/friends', { cookie: b })).data.inbox, []);
    assert.equal(await t.incoming(b), null);
    for (let i = 0; i < 10; i++) await t.req('/api/friends/add', { body: { code: '000000' }, cookie: a });
    assert.equal((await t.req('/api/friends/add', { body: { code: '000000' }, cookie: a })).status, 429);
  } finally { t.close(); }
});

test('昵称：过本地规则，不能冒充站长', async () => {
  const t = await startApp();
  try {
    const a = await t.join(A, '小王');
    assert.equal((await t.req('/api/friends/profile', { body: { nick: '站长' }, cookie: a })).data.error, 'nick-owner');
    assert.equal((await t.req('/api/friends/profile', { body: { nick: '坏词哥' }, cookie: a })).data.error, 'nick-word');
    assert.equal((await t.req('/api/friends/profile', { body: { nick: '王老五', accept: false }, cookie: a })).data.name, '王老五');
    assert.throws(() => checkNick('13812345678'), /昵称/);
  } finally { t.close(); }
});

test('老板内部口：互加、互推；老板的附言不叫大脑；/owner 不挂在对外口上', async () => {
  let judged = 0;
  const t = await startApp({ judge: async () => { judged += 1; return true; } });
  try {
    const a = await t.join(A, '小王');
    const { data: code } = await t.own('/owner/code', {});
    assert.equal((await t.req('/api/friends/add', { body: { code: code.code }, cookie: a })).data.friend.name, '站长');
    assert.equal((await t.req('/owner/overview')).status, 404, '对外口没有 /owner');
    // 老板推给小王：附言直接算通过
    const sent = await t.own('/owner/recommend', { to: A, song: { id: 42, title: '老板的歌', artist: '某' }, note: '听听这个' });
    assert.equal(sent.data.rec.noteState, 'ok');
    assert.equal(judged, 0);
    assert.equal((await t.req('/api/friends', { cookie: a })).data.inbox[0].note, '听听这个');
    // 小王推给老板
    await t.listen(a, { id: 43, title: '给老板', artist: '某' });
    await t.req('/api/friends/recommend', { body: { to: OWNER_ID, songId: 43 }, cookie: a });
    const next = (await t.own('/owner/next', {})).data.rec;
    assert.equal(next.song.id, 43);
    assert.equal(next.from.name, '小王');
    await t.own('/owner/played', { rec: next.id });
    await t.own('/owner/like-song', { songId: 43 });
    const view = (await t.req('/api/friends', { cookie: a })).data.sent.find((s) => s.song.id === 43);
    assert.equal(view.status, 'played');
    assert.equal(view.liked, true);
    assert.deepEqual(Object.keys((await t.own('/owner/stats')).data).sort(), ['friendPairs', 'playedToday', 'plazaToday', 'recsToday', 'recsTotal']);
    assert.equal((await t.own('/owner/remove', { id: A })).status, 200);
    assert.deepEqual((await t.own('/owner/overview')).data.friends, []);
  } finally { t.close(); }
});

test('每天最多被插队 3 次：超了进列表等他点；点「听」马上给、不占次数；推荐人看不到', async () => {
  const t = await startApp();
  try {
    const a = await t.join(A, '小王');
    const b = await t.join(B, '小李');
    const c = await t.join(C, '小陈');
    await t.befriend(a, b);
    await t.befriend(c, b);
    const recs = [];
    for (const id of [71, 72, 73, 74]) {
      const who = id < 74 ? a : c;
      await t.listen(who, { id, title: `歌${id}`, artist: '某' });
      recs.push((await t.req('/api/friends/recommend', { body: { to: B, songId: id }, cookie: who })).data.rec);
    }
    // 三首依次插队
    for (const id of [71, 72, 73]) {
      const song = await t.incoming(b);
      assert.equal(song.id, id);
      await t.listen(b, { id, title: `歌${id}`, artist: '某', rec: song.rec.id });
      t.skip(11 * 60_000); // 两次插队至少隔 10 分钟
    }
    assert.equal((await t.req('/api/friends', { cookie: b })).data.insertsLeft, 0);
    // 第四首不插了，进列表等他点
    assert.equal(await t.incoming(b), null);
    const held = (await t.req('/api/friends', { cookie: b })).data.inbox.find((r) => r.song.id === 74);
    assert.equal(held.status, 'held');
    assert.equal((await t.req('/api/friends', { cookie: c })).data.sent[0].status, 'sent', '推荐人看不到被放进列表');
    // 别人点不了、推荐人点不了
    assert.equal((await t.req('/api/friends/take', { body: { rec: recs[3].id }, cookie: c })).status, 404);
    assert.equal((await t.req('/api/friends/take', { body: { rec: recs[3].id }, cookie: a })).status, 404);
    const taken = await t.req('/api/friends/take', { body: { rec: recs[3].id }, cookie: b });
    assert.equal(taken.data.song.id, 74);
    assert.equal(taken.data.song.voice, undefined, '点来听的不报幕');
    await t.listen(b, { id: 74, title: '歌74', artist: '某', rec: recs[3].id });
    assert.equal((await t.req('/api/friends', { cookie: c })).data.sent[0].status, 'played');
  } finally { t.close(); }
});

test('关了「好友插队」：推荐照收，都进列表不插队；老板走内部口一样', async () => {
  const t = await startApp();
  try {
    const a = await t.join(A, '小王');
    const b = await t.join(B, '小李');
    await t.befriend(a, b);
    assert.equal((await t.req('/api/friends/profile', { body: { insert: false }, cookie: b })).data.insert, false);
    await t.listen(a, { id: 81, title: '歌81', artist: '某' });
    await t.req('/api/friends/recommend', { body: { to: B, songId: 81 }, cookie: a });
    assert.equal(await t.incoming(b), null);
    assert.equal((await t.req('/api/friends', { cookie: b })).data.inbox[0].status, 'held');
    // 再打开：已经放进列表的不会再自动插（等他点）
    await t.req('/api/friends/profile', { body: { insert: true }, cookie: b });
    assert.equal(await t.incoming(b), null);
    // 老板：小王推给老板，老板关了插队，next 不给；take 能拿
    await t.req('/api/friends/add', { body: { code: (await t.own('/owner/code', {})).data.code }, cookie: a });
    await t.own('/owner/profile', { insert: false });
    await t.listen(a, { id: 82, title: '给老板的', artist: '某' });
    const toOwner = (await t.req('/api/friends/recommend', { body: { to: OWNER_ID, songId: 82 }, cookie: a })).data.rec;
    assert.equal((await t.own('/owner/next', {})).data.rec, null);
    assert.equal((await t.own('/owner/take', { rec: toOwner.id })).data.rec.song.id, 82);
    assert.equal((await t.req('/owner/take', { body: { rec: toOwner.id }, cookie: a })).status, 404, '对外口没有 /owner');
  } finally { t.close(); }
});

test('驾驶模式插队：报幕只念一句（谁推荐的、哪首），不念附言', async () => {
  const ttsCalls = [];
  const t = await startApp({ ttsCalls });
  try {
    const a = await t.join(A, '小王');
    const b = await t.join(B, '小李');
    await t.befriend(a, b);
    await t.listen(a, { id: 61, title: '开车歌', artist: '某' });
    await t.req('/api/friends/recommend', { body: { to: B, songId: 61, note: '这首很适合开车的时候听' }, cookie: a });
    await settle();
    const out = await t.incoming(b, { drive: true });
    assert.equal(out.id, 61);
    assert.ok(ttsCalls.at(-1).includes('小王给你推荐了《开车歌》'), ttsCalls.at(-1));
    assert.ok(!ttsCalls.at(-1).includes('留了句话'));
  } finally { t.close(); }
});

test('内部口只认本机来源', async () => {
  const friends = createFriendStore({ file: path.join(tmp(), 'f.enc'), vaultKey: KEY });
  const app = createOwnerApp({ friends, recommend: () => ({}), words: () => [] });
  const res = { statusCode: 0, status(c) { this.statusCode = c; return this; }, json() { return this; } };
  let passed = false;
  app.handle({ method: 'GET', url: '/owner/overview', headers: {}, socket: { remoteAddress: '203.0.113.9' } }, res, () => { passed = true; });
  assert.equal(res.statusCode, 403);
  assert.equal(passed, false);
});

test('同步：hub 删掉的人从好友圈清掉（只用过好友的也清），老板不动', async () => {
  const t = await startApp();
  try {
    const a = await t.join(A, '小王');
    const b = await t.join(B, '小李');
    await t.befriend(a, b);
    const { data: code } = await t.own('/owner/code', {});
    await t.req('/api/friends/add', { body: { code: code.code }, cookie: a });
    t.hub.members.get(A).status = 'disabled';
    await syncWithHub({ hub: t.hub, members: t.members, friends: t.friends });
    assert.deepEqual(t.friends.friends(B), []);
    assert.deepEqual(t.friends.friends(OWNER_ID), []);
    assert.ok(!t.friends.ids().includes(A));
  } finally { t.close(); }
});

test('报幕：大脑只拿到推荐人名字、拿不到附言；第一句带出处；附言放不下就不念', () => {
  const prompt = buildPrompt({ persona: 'P', memory: {}, bound: true, hour: 10, intro: { title: '晴天', artist: '周杰伦', from: '小王' } });
  assert.match(prompt, /第一句必须是「小王给你推荐了《晴天》」/);
  const { say, speak } = recIntro({ from: '小王', song: { title: '晴天（Live）', artist: '周杰伦 / 某' }, note: '下雨天' }, () => 0);
  assert.equal(say, '小王给你推荐了周杰伦的《晴天》：「下雨天」');
  assert.ok(speak.startsWith('小王给你推荐了《晴天》'));
  assert.ok(!/ta/.test(speak));
  const long = withNote('小王给你推荐了《晴天》。' + '好'.repeat(80) + '。', '小王', '一'.repeat(30));
  assert.ok(!long.includes('一一'));
  assert.ok([...long].length <= VOICE_MAX + 5);
});

test('说法解析：几种「推荐给」', () => {
  assert.deepEqual(parseRecText('把这首推荐给小李'), { name: '小李', note: '', explicit: true });
  assert.deepEqual(parseRecText('推荐给小李，说早点睡。'), { name: '小李', note: '早点睡', explicit: false });
  assert.deepEqual(parseRecText('把这首歌分享给 老张 跟他说 想你了'), { name: '老张', note: '想你了', explicit: true });
  assert.equal(parseRecText('来点推荐'), null);
  assert.equal(parseRecText('给我推荐点歌'), null);
  assert.equal(parseRecText('推荐给我几首周杰伦的歌'), null);
  assert.equal(parseRecText('发给我点轻音乐'), null);
  assert.equal(parseRecText('分享给我一首歌'), null);
  assert.deepEqual(matchFriend([{ name: '小李' }, { name: '小李子' }], '小李').hits.length, 1);
  assert.deepEqual(matchFriend([{ name: '李雷' }, { name: '李华' }], '李').hits.length, 2);
});

test('广场接口：推荐到广场（只能推自己听过的）、别人看得到、点一下插队拿到歌、念一句只合成一次；老板走内部口', async () => {
  const ttsCalls = [];
  const t = await startApp({ ttsCalls });
  try {
    assert.equal((await t.req('/api/mode')).data.features.plaza, true);
    const a = await t.join(A, '小王');
    const b = await t.join(B, '小李');
    assert.equal((await t.req('/api/plaza/post', { body: { songId: 91 }, cookie: a })).data.error, 'bad-song');
    assert.equal((await t.req('/api/friends/recommend', { body: { to: 'plaza', songId: 91 }, cookie: a })).data.error, 'bad-id', '广场只走 /api/plaza/post');
    await t.listen(a, { id: 91, title: '广场歌', artist: '某', cover: 'https://p1.music.126.net/a/b.jpg' });
    assert.equal((await t.req('/api/plaza/post', { body: { songId: 91, note: '加我微信' }, cookie: a })).data.error, 'note-contact');
    const posted = (await t.req('/api/plaza/post', { body: { songId: 91, note: '早安' }, cookie: a })).data.post;
    await settle();
    // 不是好友也看得到；只有称呼
    const view = (await t.req('/api/plaza', { cookie: b })).data;
    assert.equal(view.posts[0].id, posted.id);
    assert.deepEqual(view.posts[0].from, { name: '小王' });
    assert.equal(view.posts[0].note, '早安');
    assert.equal((await t.req('/api/plaza', { cookie: a })).data.dayLeft, 2);
    assert.equal((await t.req('/api/plaza')).status, 401);
    const taken = (await t.req('/api/plaza/take', { body: { id: posted.id }, cookie: b })).data.song;
    assert.equal(taken.id, 91);
    assert.deepEqual(taken.plaza, { id: posted.id, from: '小王' });
    assert.equal((await t.req('/api/plaza', { cookie: a })).data.mine[0].listeners, 1);
    // 广场的不占好友插队：B 的插队次数不变
    assert.equal((await t.req('/api/friends', { cookie: b })).data.insertsLeft, 3);
    // 提示那句：合成一次，第二次直接给
    const before = ttsCalls.length;
    const ask1 = await fetch(`${t.base}/api/plaza/ask`, { headers: { Cookie: b } });
    assert.equal(ask1.status, 200);
    assert.equal((await fetch(`${t.base}/api/plaza/ask`, { headers: { Cookie: a } })).status, 200);
    assert.equal(ttsCalls.length, before + 1);
    assert.match(ttsCalls.at(-1), /有人推荐了首歌，要听吗/);
    // 老板：看得到、能插队、能发（附言不叫大脑）
    assert.equal((await t.own('/owner/plaza')).data.posts[0].id, posted.id);
    assert.equal((await t.own('/owner/plaza/take', { id: posted.id })).data.post.song.id, 91);
    const mine = (await t.own('/owner/plaza/post', { song: { id: 92, title: '老板的', artist: '某' }, note: '听听' })).data.post;
    assert.equal(mine.noteState, 'ok');
    assert.equal((await t.req('/api/plaza', { cookie: b })).data.posts[0].from.name, '站长');
    assert.equal((await t.req('/owner/plaza')).status, 404, '对外口没有 /owner');
    // 撤回
    await t.req('/api/plaza/remove', { body: { id: posted.id }, cookie: a });
    assert.ok(!(await t.req('/api/plaza', { cookie: b })).data.posts.some((p) => p.id === posted.id));
  } finally { t.close(); }
});
