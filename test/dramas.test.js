import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import express from 'express';

import {
  ALLOWED_DRAMA_RATES,
  chineseNumeral,
  computeVisibleChapter,
  createDramaStore,
  mountDramaRoutes,
  normalizeChapterProgress,
  resolveSafeAssetPath,
  validateDramaManifest,
} from '../server/dramas.js';
import { createPublicApp } from '../server/public/app.js';
import { createMemberStore } from '../server/public/members.js';
import { createHubClient, HubError } from '../server/public/hub-client.js';
import { createPodcastStore } from '../server/podcasts.js';
import { computeResumePosition } from '../web/scrubber.js';
import {
  activeSceneIndex,
  formatChapterListStatus,
  formatClock,
  formatRateLabel,
  formatShortClock,
  hasDramaStarted,
  mergeDramaChapterProgress,
  pickTrailerVariant,
} from '../web/drama.js';

function makeTempDir(prefix = 'claudio-drama-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 构造纯合成占位剧目（不含任何真实作品或剧情文本）
function seedSyntheticDrama(dramasDir, {
  id = 'sample-drama',
  spoilerMode = 'published',
  publishChapter2 = false,
} = {}) {
  const root = path.join(dramasDir, id);
  fs.mkdirSync(path.join(root, 'images', 'avatars'), { recursive: true });
  fs.mkdirSync(path.join(root, 'audio', 'voices'), { recursive: true });
  fs.mkdirSync(path.join(root, 'video'), { recursive: true });

  const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const fakeMp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(4096, 0x55)]);
  const fakeMp4 = Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom'), Buffer.alloc(2048, 0xaa)]);

  fs.writeFileSync(path.join(root, 'images', 'cover-wide.jpg'), fakeJpg);
  fs.writeFileSync(path.join(root, 'images', 'cover-square.jpg'), fakeJpg);
  fs.writeFileSync(path.join(root, 'images', 'scene-2.jpg'), fakeJpg);
  fs.writeFileSync(path.join(root, 'images', 'avatars', 'char-a.jpg'), fakeJpg);
  fs.writeFileSync(path.join(root, 'images', 'avatars', 'char-b.jpg'), fakeJpg);
  fs.writeFileSync(path.join(root, 'audio', 'ch01.mp3'), fakeMp3);
  fs.writeFileSync(path.join(root, 'audio', 'ch02.mp3'), fakeMp3);
  fs.writeFileSync(path.join(root, 'audio', 'voices', 'a-intro.mp3'), fakeMp3);
  fs.writeFileSync(path.join(root, 'audio', 'voices', 'a-ch01.mp3'), fakeMp3);
  fs.writeFileSync(path.join(root, 'audio', 'voices', 'a-ch02.mp3'), fakeMp3);
  fs.writeFileSync(path.join(root, 'audio', 'voices', 'b-intro.mp3'), fakeMp3);
  fs.writeFileSync(path.join(root, 'video', 'trailer-16x9.mp4'), fakeMp4);
  fs.writeFileSync(path.join(root, 'video', 'trailer-9x16.mp4'), fakeMp4);

  const manifest = {
    schemaVersion: 1,
    id,
    universe: { id: 'demo-world', title: '测试宇宙' },
    title: '测试有声剧',
    eyebrow: '多人有声剧 · 内部试听',
    author: '原著 示例作者',
    footerNote: '内部试听，请勿外传 · AI 合成',
    spoilerMode,
    cover: {
      wide: 'images/cover-wide.jpg',
      square: 'images/cover-square.jpg',
      objectPosition: '50% 40%',
    },
    trailer: {
      title: '预告片',
      durationSec: 60,
      landscape: 'video/trailer-16x9.mp4',
      portrait: 'video/trailer-9x16.mp4',
      poster: 'images/cover-wide.jpg',
    },
    chapters: [
      {
        id: 'ch01',
        number: 1,
        numeral: '一',
        label: '第一章',
        title: '雨夜来客',
        status: 'published',
        durationSec: 600,
        audio: 'audio/ch01.mp3',
        audioVersion: 'v1',
        cast: ['char-a', 'char-b'],
        scenes: [
          { id: 's01', startSec: 0, title: '窗前', subtitle: '傍晚' },
          { id: 's02', startSec: 210, title: '走廊尽头', subtitle: '雨停前', image: 'images/scene-2.jpg' },
        ],
      },
      publishChapter2
        ? {
          id: 'ch02',
          number: 2,
          numeral: '二',
          label: '第二章',
          title: '旧档案',
          status: 'published',
          durationSec: 720,
          audio: 'audio/ch02.mp3',
          audioVersion: 'v1',
          cast: ['char-a', 'char-b'],
          scenes: [{ id: 's01', startSec: 0, title: '阅览室' }],
        }
        : {
          id: 'ch02',
          number: 2,
          numeral: '二',
          label: '第二章',
          title: '旧档案',
          status: 'upcoming',
        },
    ],
    characters: [
      {
        id: 'char-a',
        name: '甲角色',
        shortRole: '讲述者',
        role: '讲述者 · 主角',
        avatar: 'images/avatars/char-a.jpg',
        firstChapter: 1,
        bioSegments: [
          { upToChapter: 1, text: '第一章内的克制短小传。' },
          { upToChapter: 2, text: '第二章才公开的后续身世，不可提前泄露。' },
        ],
        voices: [
          { id: 'intro', kind: 'intro', label: '他自己说两句', audio: 'audio/voices/a-intro.mp3', durationSec: 20 },
          { id: 'ch01', kind: 'excerpt', label: '第一章里的一句', audio: 'audio/voices/a-ch01.mp3', durationSec: 8, upToChapter: 1 },
          { id: 'ch02', kind: 'excerpt', label: '第二章里的一句', audio: 'audio/voices/a-ch02.mp3', durationSec: 9, upToChapter: 2 },
        ],
      },
      {
        id: 'char-b',
        name: '乙角色',
        shortRole: '神秘访客',
        role: '第二章登场的证人',
        avatar: 'images/avatars/char-b.jpg',
        firstChapter: 2,
        bioSegments: [{ upToChapter: 2, text: '第二章才解锁的小传，不应在第一章出现。' }],
        voices: [
          { id: 'intro', kind: 'intro', label: '自我介绍', audio: 'audio/voices/b-intro.mp3', durationSec: 18 },
        ],
      },
    ],
  };

  fs.writeFileSync(path.join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { root, manifest };
}

async function listenApp(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('路径安全校验拦截目录穿越、绝对路径、非法后缀与越界软链', () => {
  const dir = makeTempDir();
  try {
    const dramaDir = path.join(dir, 'sample');
    const outside = path.join(dir, 'secret.jpg');
    fs.mkdirSync(path.join(dramaDir, 'images'), { recursive: true });
    fs.writeFileSync(outside, 'secret');
    fs.writeFileSync(path.join(dramaDir, 'images', 'ok.jpg'), 'ok');
    fs.writeFileSync(path.join(dramaDir, 'images', 'bad.txt'), 'nope');
    fs.symlinkSync(outside, path.join(dramaDir, 'images', 'link.jpg'));

    assert.ok(resolveSafeAssetPath(dramaDir, 'images/ok.jpg', new Set(['.jpg'])));
    assert.equal(resolveSafeAssetPath(dramaDir, '../secret.jpg', new Set(['.jpg'])), null);
    assert.equal(resolveSafeAssetPath(dramaDir, outside, new Set(['.jpg'])), null);
    assert.equal(resolveSafeAssetPath(dramaDir, 'images/bad.txt', new Set(['.jpg'])), null);
    assert.equal(resolveSafeAssetPath(dramaDir, 'images/link.jpg', new Set(['.jpg'])), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manifest 校验与防剧透分层：未登场人物与未解锁章节在服务端彻底剥离', () => {
  const dir = makeTempDir();
  try {
    const { root, manifest } = seedSyntheticDrama(dir, { spoilerMode: 'published', publishChapter2: false });
    assert.equal(validateDramaManifest(manifest, root).ok, true);
    assert.equal(chineseNumeral(1), '一');
    assert.equal(chineseNumeral(12), '十二');

    const store = createDramaStore({ dir, auditLog: false });
    const list = store.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].universe.id, 'demo-world');
    assert.equal(list[0].publishedCount, 1);
    assert.equal(list[0].chapterCount, 2);

    const detail = store.get('sample-drama');
    assert.equal(detail.visibleChapter, 1);
    assert.equal(detail.cover.squareType, 'image/jpeg');
    // 第一章 cast 只含已登场的甲角色，乙角色被滤掉
    assert.deepEqual(detail.chapters[0].cast, ['char-a']);
    // 第二章为制作中，无音频地址与场景
    assert.equal(detail.chapters[1].status, 'upcoming');
    assert.equal(detail.chapters[1].audioUrl, undefined);

    const charA = detail.characters.find((c) => c.id === 'char-a');
    assert.equal(charA.debuted, true);
    assert.equal(charA.bioSegments.length, 1);
    assert.doesNotMatch(charA.bio, /不可提前泄露/);
    assert.deepEqual(charA.voices.map((v) => v.id), ['intro', 'ch01']);

    const charB = detail.characters.find((c) => c.id === 'char-b');
    assert.equal(charB.debuted, false);
    assert.equal(charB.role, undefined);
    assert.equal(charB.bio, undefined);
    assert.equal(charB.voices, undefined);
    // 服务端资产解析也拒绝未登场人物声音与制作中章节音频
    assert.equal(store.resolveAsset('sample-drama', 'character-voice', { charId: 'char-b', voiceId: 'intro' }), null);
    assert.equal(store.resolveAsset('sample-drama', 'character-voice', { charId: 'char-a', voiceId: 'ch02' }), null);
    assert.equal(store.resolveAsset('sample-drama', 'chapter-audio', { chapterId: 'ch02' }), null);
    assert.ok(store.resolveAsset('sample-drama', 'character-voice', { charId: 'char-a', voiceId: 'intro' }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('全本上架后 spoilerMode=progress 按个人已听最远章逐步释放人物小传与声音', () => {
  const dir = makeTempDir();
  try {
    seedSyntheticDrama(dir, { spoilerMode: 'progress', publishChapter2: true });
    const store = createDramaStore({ dir, auditLog: false });

    const atCh1 = store.get('sample-drama');
    assert.equal(atCh1.visibleChapter, 1);
    assert.equal(atCh1.characters.find((c) => c.id === 'char-b').debuted, false);

    store.saveProgress('sample-drama', 'ch02', { positionSec: 45, playbackRate: 1.25 });
    const atCh2 = store.get('sample-drama');
    assert.equal(atCh2.visibleChapter, 2);
    assert.equal(atCh2.playbackRate, 1.25);
    assert.equal(atCh2.characters.find((c) => c.id === 'char-a').bioSegments.length, 2);
    assert.equal(atCh2.characters.find((c) => c.id === 'char-b').debuted, true);
    assert.ok(store.resolveAsset('sample-drama', 'character-voice', { charId: 'char-b', voiceId: 'intro' }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('个人版 HTTP 路由：Range 206 音频与预告片、访问审计、倍速封顶 1.25× 与改版进度换算', async () => {
  const dir = makeTempDir();
  const auditLines = [];
  const app = express();
  app.use(express.json());
  try {
    seedSyntheticDrama(dir);
    const store = createDramaStore({ dir, auditLog: true, log: (line) => auditLines.push(line) });
    mountDramaRoutes(app, { store, mode: 'personal', log: () => {} });
    const srv = await listenApp(app);
    try {
      const listRes = await fetch(`${srv.base}/api/dramas`);
      assert.equal(listRes.status, 200);
      assert.equal(listRes.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(listRes.headers.get('cache-control'), 'no-store');
      const listJson = await listRes.json();
      assert.equal(listJson.dramas[0].id, 'sample-drama');

      // Range 206 章节音频
      const audioRes = await fetch(`${srv.base}/api/dramas/sample-drama/chapters/ch01/audio`, {
        headers: { Range: 'bytes=0-127' },
      });
      assert.equal(audioRes.status, 206);
      assert.equal(audioRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(audioRes.headers.get('cache-control'), 'private, no-cache');
      assert.match(audioRes.headers.get('content-range') || '', /^bytes 0-127\//);
      const buf = Buffer.from(await audioRes.arrayBuffer());
      assert.equal(buf.length, 128);
      assert.ok(auditLines.some((l) => l.includes('kind=chapter') && l.includes('item=ch01')));
      assert.ok(fs.existsSync(path.join(dir, 'access.log')));

      // 无效 Range 返回 416
      const badRange = await fetch(`${srv.base}/api/dramas/sample-drama/chapters/ch01/audio`, {
        headers: { Range: 'bytes=999999-1000000' },
      });
      assert.equal(badRange.status, 416);

      // 预告片、封面、角色头像、角色声音与未登场 404
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama/trailer/landscape`, { headers: { Range: 'bytes=0-63' } })).status, 206);
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama/cover/square`)).status, 200);
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama/chapters/ch01/scenes/s02/image`)).status, 200);
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama/characters/char-a/avatar`)).status, 200);
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama/characters/char-a/voice/intro`)).status, 200);
      const hiddenVoice = await fetch(`${srv.base}/api/dramas/sample-drama/characters/char-b/voice/intro`);
      assert.equal(hiddenVoice.status, 404);
      assert.equal((await hiddenVoice.json()).message, '不存在');

      // 进度保存：只认 1.0× 和 1.25×（传入 1.5 会回落 1）
      const saveRes = await fetch(`${srv.base}/api/dramas/sample-drama/chapters/ch01/progress`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: 300, playbackRate: 1.5, audioVersion: 'v1' }),
      });
      assert.equal(saveRes.status, 200);
      const saved = await saveRes.json();
      assert.equal(saved.playbackRate, 1);
      assert.equal(saved.chapter.positionSec, 300);

      // 音频改版（时长从 600s 改为 500s，audioVersion 升为 v2）：进度按比例换算为 250s
      const manifestPath = path.join(dir, 'sample-drama', 'manifest.json');
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      m.chapters[0].durationSec = 500;
      m.chapters[0].audioVersion = 'v2';
      fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2));
      const reloaded = await (await fetch(`${srv.base}/api/dramas/sample-drama`)).json();
      assert.equal(reloaded.drama.chapters[0].progress.positionSec, 250);
      assert.equal(reloaded.drama.chapters[0].progress.rescaledNotice, true);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('公用版防呆：一期默认完全隐身 404；二期只听剧成员仅见有声剧，绝不触碰电台/听讲/网易云', async () => {
  const dir = makeTempDir();
  try {
    const dramasDir = path.join(dir, 'dramas');
    const membersDir = path.join(dir, 'members');
    const podcastsDir = path.join(dir, 'podcasts');
    seedSyntheticDrama(dramasDir);

    let ncmTouched = 0;
    const fakeNcm = {
      borrowsOwner: true,
      resolve: async () => { ncmTouched += 1; return null; },
      songUrl: async () => { ncmTouched += 1; return null; },
      qrStart: async () => { ncmTouched += 1; return { key: 'k', img: '' }; },
      levels: async () => { ncmTouched += 1; return null; },
    };
    const fakeBrain = { ask: async () => ({ say: '', intent: 'chat', play: [] }) };
    const members = createMemberStore({ root: membersDir, vaultKey: Buffer.alloc(32, 0x11) });
    const podcasts = createPodcastStore({ dir: podcastsDir });

    const tokenMap = new Map([
      ['tok-normal', { device_id: 'dev1', member: { id: 'mem_00000001', name: '普通朋友', remaining: 50, daily_total: 50, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-drama-only', { device_id: 'dev2', member: { id: 'mem_00000002', name: '只听剧朋友', drama: true, drama_only: true, remaining: 0, daily_total: 0, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-drama-only-num', { device_id: 'dev4', member: { id: 'mem_00000004', name: '数字只听剧', drama_only: 1, remaining: 50, daily_total: 50, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-drama-only-str', { device_id: 'dev5', member: { id: 'mem_00000005', name: '字串只听剧', drama_only: 'true', remaining: 50, daily_total: 50, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-both', { device_id: 'dev3', member: { id: 'mem_00000003', name: '全开朋友', drama: true, remaining: 50, daily_total: 50, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
    ]);
    const hub = {
      verify: async (tok) => {
        const hit = tokenMap.get(tok);
        if (!hit) throw new Error('invalid');
        return hit;
      },
      forget: () => {},
      states: async () => ({ members: [] }),
    };

    // 1) 一期默认：不传 dramas，公用版彻底隐身，任何访问一律 404 不存在；
    //    即使未挂载有声剧，标了 drama_only 的成员也必须默认拒绝访问电台/听讲/默认音源
    const phase1 = createPublicApp({ hub, ncm: fakeNcm, brain: fakeBrain, members, podcasts, webRoot: path.resolve('web'), cookieSecure: false });
    const srv1 = await listenApp(phase1.app);
    try {
      const mode1 = await (await fetch(`${srv1.base}/api/mode`)).json();
      assert.equal(mode1.features.drama, undefined);
      const anonDrama = await fetch(`${srv1.base}/api/dramas`);
      assert.equal(anonDrama.status, 404);
      const normalDrama = await fetch(`${srv1.base}/api/dramas/sample-drama`, { headers: { Cookie: 'dj_dev=tok-normal' } });
      assert.equal(normalDrama.status, 404);
      assert.equal((await normalDrama.json()).message, '不存在');
      const meNormal = await (await fetch(`${srv1.base}/api/me`, { headers: { Cookie: 'dj_dev=tok-normal' } })).json();
      assert.equal(meNormal.drama, undefined);

      // 回归测试：未挂载 dramas 时，drama_only 为 true / 1 / "true" 的成员都绝不能拿到电台或借用运营者默认音源
      for (const tok of ['tok-drama-only', 'tok-drama-only-num', 'tok-drama-only-str']) {
        const meDramaOnlyPhase1 = await (await fetch(`${srv1.base}/api/me`, { headers: { Cookie: `dj_dev=${tok}` } })).json();
        assert.equal(meDramaOnlyPhase1.drama, undefined);
        assert.equal(meDramaOnlyPhase1.dramaOnly, true);
        assert.equal(meDramaOnlyPhase1.canAsk, false);
        assert.equal(meDramaOnlyPhase1.bound, false);
        assert.equal(meDramaOnlyPhase1.remaining, 0);
        assert.equal(meDramaOnlyPhase1.dailyTotal, 0);
        assert.equal((await fetch(`${srv1.base}/api/dramas`, { headers: { Cookie: `dj_dev=${tok}` } })).status, 404);
        assert.equal((await fetch(`${srv1.base}/api/notebook`, { headers: { Cookie: `dj_dev=${tok}` } })).status, 404);
        assert.equal((await fetch(`${srv1.base}/api/podcasts`, { headers: { Cookie: `dj_dev=${tok}` } })).status, 404);
        assert.equal((await fetch(`${srv1.base}/api/chat`, { method: 'POST', headers: { Cookie: `dj_dev=${tok}`, 'Content-Type': 'application/json' }, body: '{"text":"来首歌"}' })).status, 404);
        assert.equal((await fetch(`${srv1.base}/api/ncm/qr`, { method: 'POST', headers: { Cookie: `dj_dev=${tok}` } })).status, 404);
        assert.equal((await fetch(`${srv1.base}/api/song/12345`, { headers: { Cookie: `dj_dev=${tok}` } })).status, 404);
        assert.equal((await fetch(`${srv1.base}/media/12345`, { headers: { Cookie: `dj_dev=${tok}` } })).status, 404);
      }
      assert.equal(ncmTouched, 0);
    } finally {
      await srv1.close();
    }

    // 2) 二期架构：传入 dramaStore，按成员权限严格隔离
    const dramaStore = createDramaStore({ dir: dramasDir, auditLog: false });
    const phase2 = createPublicApp({ hub, ncm: fakeNcm, brain: fakeBrain, members, podcasts, dramas: dramaStore, webRoot: path.resolve('web'), cookieSecure: false });
    const srv2 = await listenApp(phase2.app);
    try {
      // 未登录和未授权普通成员一律回 404（绝不回 401，绝不露剧名）
      assert.equal((await fetch(`${srv2.base}/api/dramas`)).status, 404);
      assert.equal((await fetch(`${srv2.base}/api/dramas`, { headers: { Cookie: 'dj_dev=tok-normal' } })).status, 404);
      assert.equal((await fetch(`${srv2.base}/api/dramas/sample-drama`, { headers: { Cookie: 'dj_dev=tok-normal' } })).status, 404);

      // 只听剧成员：/api/me 明确 dramaOnly=true 且 canAsk=false（不借用运营者默认音源）
      const meDramaOnly = await (await fetch(`${srv2.base}/api/me`, { headers: { Cookie: 'dj_dev=tok-drama-only' } })).json();
      assert.equal(meDramaOnly.drama, true);
      assert.equal(meDramaOnly.dramaOnly, true);
      assert.equal(meDramaOnly.canAsk, false);

      // 只听剧成员：可正常访问有声剧列表、音频与进度保存（存入本人成员目录）
      const listOk = await fetch(`${srv2.base}/api/dramas`, { headers: { Cookie: 'dj_dev=tok-drama-only' } });
      assert.equal(listOk.status, 200);
      assert.equal((await listOk.json()).dramas[0].id, 'sample-drama');
      const audioOk = await fetch(`${srv2.base}/api/dramas/sample-drama/chapters/ch01/audio`, {
        headers: { Cookie: 'dj_dev=tok-drama-only', Range: 'bytes=0-31' },
      });
      assert.equal(audioOk.status, 206);
      const progSave = await fetch(`${srv2.base}/api/dramas/sample-drama/chapters/ch01/progress`, {
        method: 'POST',
        headers: { Cookie: 'dj_dev=tok-drama-only', 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: 120, playbackRate: 1.25 }),
      });
      assert.equal(progSave.status, 200);
      assert.equal(members.memory('mem_00000002').dramaProgress['sample-drama'].chapters.ch01.positionSec, 120);

      // 只听剧成员：访问电台、听讲、笔记本、网易云、音频代理全部 404，ncm 零调用
      assert.equal((await fetch(`${srv2.base}/api/podcasts`, { headers: { Cookie: 'dj_dev=tok-drama-only' } })).status, 404);
      assert.equal((await fetch(`${srv2.base}/api/notebook`, { headers: { Cookie: 'dj_dev=tok-drama-only' } })).status, 404);
      assert.equal((await fetch(`${srv2.base}/api/chat`, { method: 'POST', headers: { Cookie: 'dj_dev=tok-drama-only', 'Content-Type': 'application/json' }, body: '{"text":"来首歌"}' })).status, 404);
      assert.equal((await fetch(`${srv2.base}/api/ncm/qr`, { method: 'POST', headers: { Cookie: 'dj_dev=tok-drama-only' } })).status, 404);
      assert.equal((await fetch(`${srv2.base}/api/song/12345`, { headers: { Cookie: 'dj_dev=tok-drama-only' } })).status, 404);
      assert.equal((await fetch(`${srv2.base}/media/12345`, { headers: { Cookie: 'dj_dev=tok-drama-only' } })).status, 404);
      assert.equal(ncmTouched, 0);

      // 回归测试：二期即使已挂载有声剧，drama_only 为 1 / "true" 仍必须拒绝电台与运营者默认音源，且不误放行有声剧
      for (const tok of ['tok-drama-only-num', 'tok-drama-only-str']) {
        assert.equal((await fetch(`${srv2.base}/api/notebook`, { headers: { Cookie: `dj_dev=${tok}` } })).status, 404);
        assert.equal((await fetch(`${srv2.base}/api/song/12345`, { headers: { Cookie: `dj_dev=${tok}` } })).status, 404);
        assert.equal((await fetch(`${srv2.base}/api/dramas`, { headers: { Cookie: `dj_dev=${tok}` } })).status, 404);
      }
      assert.equal(ncmTouched, 0);

      // 全开成员：既能听剧也能看听讲，且个人进度与只听剧成员相互隔离
      const bothDetail = await (await fetch(`${srv2.base}/api/dramas/sample-drama`, { headers: { Cookie: 'dj_dev=tok-both' } })).json();
      assert.equal(bothDetail.drama.chapters[0].progress.positionSec, 0);
      assert.equal((await fetch(`${srv2.base}/api/podcasts`, { headers: { Cookie: 'dj_dev=tok-both' } })).status, 200);
    } finally {
      await srv2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('续播自动回退 10 秒与前端纯函数、听讲更新频率文案', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  // 隔了超过 3 分钟：往回退 10 秒
  assert.equal(computeResumePosition(120, '2026-12-12T11:50:00Z', { now }), 110);
  // 刚暂停 30 秒：留在原位
  assert.equal(computeResumePosition(120, '2026-12-12T11:59:30Z', { now }), 120);
  // 刚开头（<15 秒）：不回退
  assert.equal(computeResumePosition(8, '2026-12-12T10:00:00Z', { now }), 8);
  // 不会退成负数
  assert.equal(computeResumePosition(15, '2026-12-12T10:00:00Z', { now, rewindSec: 20 }), 0);

  assert.equal(formatClock(332), '05:32');
  assert.equal(formatShortClock(22), '0:22');
  assert.equal(formatRateLabel(1), '1.0×');
  assert.equal(formatRateLabel(1.25), '1.25×');
  assert.equal(ALLOWED_DRAMA_RATES.has(1.5), false);
  assert.equal(activeSceneIndex([{ startSec: 0 }, { startSec: 160 }, { startSec: 250 }], 180), 1);
  assert.equal(pickTrailerVariant({ landscapeUrl: '/l.mp4', portraitUrl: '/p.mp4' }, { width: 382, height: 580 }), '/p.mp4');
  assert.equal(pickTrailerVariant({ landscapeUrl: '/l.mp4', portraitUrl: '/p.mp4' }, { width: 951, height: 585 }), '/l.mp4');

  assert.deepEqual(
    formatChapterListStatus({ status: 'upcoming', title: '下章' }),
    { text: '制作中', cls: 'soon' },
  );
  assert.deepEqual(
    formatChapterListStatus({ status: 'published', durationSec: 600, progress: { positionSec: 300, finished: false } }),
    { text: '听到一半 · 10 分钟', cls: 'now' },
  );
  const merged = mergeDramaChapterProgress(
    { positionSec: 200, finished: false, audioVersion: 'v2', updatedAt: '2026-12-12T10:00:00Z' },
    { positionSec: 300, finished: false, audioVersion: 'v1', updatedAt: '2026-12-12T11:00:00Z' },
    { durationSec: 500, audioVersion: 'v2' },
  );
  assert.equal(merged.positionSec, 200);

  // 确认听讲页面已同步为周日、周二、周五晚更新
  const podcastsJs = fs.readFileSync(path.resolve(import.meta.dirname, '../web/podcasts.js'), 'utf8');
  assert.match(podcastsJs, /周日、周二、周五晚更新/);
  assert.doesNotMatch(podcastsJs, /周四、周六晚更新/);
  assert.equal(normalizeChapterProgress({ positionSec: 999 }, 600).finished, true);
});

test('规则 7：有声剧无收听记录时保持冷态剧目页（不被服务端默认 resume.chapterId 误判为已开听），且无残留 mini 类名', () => {
  const dir = makeTempDir();
  try {
    seedSyntheticDrama(dir, { publishChapter2: true });
    fs.writeFileSync(path.join(dir, 'progress.json'), '{}');
    const store = createDramaStore({ dir, auditLog: false });

    // 全新用户：progress.json 为 {} 时，服务端 resume.chapterId 默认指向第一章，但 hasProgress/finished/positionSec/updatedAt 全空
    const freshView = store.get('sample-drama');
    assert.equal(freshView.resume.chapterId, 'ch01');
    assert.equal(freshView.resume.hasProgress, false);
    assert.equal(hasDramaStarted(freshView, null, null), false);
    assert.equal(hasDramaStarted(freshView, null, {}), false);
    assert.equal(
      hasDramaStarted(freshView, null, { chapters: { ch01: { positionSec: 0, finished: false, updatedAt: '' } } }),
      false,
    );

    // 当次会话已选章（点「开始听」或某章后）
    assert.equal(hasDramaStarted(freshView, freshView.chapters[0], null), true);

    // 仅本机 localStorage 有记录
    assert.equal(hasDramaStarted(freshView, null, { lastChapterId: 'ch01', chapters: {} }), true);
    assert.equal(hasDramaStarted(freshView, null, { chapters: { ch01: { positionSec: 5, finished: false } } }), true);

    // 服务端有哪怕几秒的播放记录（未满 10 秒 hasProgress=false 也算已开听）
    store.saveProgress('sample-drama', 'ch01', { positionSec: 3, finished: false });
    const shortPlayed = store.get('sample-drama');
    assert.equal(shortPlayed.resume.hasProgress, false);
    assert.equal(hasDramaStarted(shortPlayed, null, null), true);

    // 第一章听完且第二章已上架：resume 推进到未听的第二章（positionSec=0），但第一章已完播仍算已开听
    store.saveProgress('sample-drama', 'ch01', { positionSec: 600, finished: true });
    const afterCh1Done = store.get('sample-drama');
    assert.equal(afterCh1Done.resume.chapterId, 'ch02');
    assert.equal(afterCh1Done.resume.positionSec, 0);
    assert.equal(hasDramaStarted(afterCh1Done, null, null), true);

    // 确认无残留 [class*=mini] 类名引起误会
    const dramaJs = fs.readFileSync(path.resolve(import.meta.dirname, '../web/drama.js'), 'utf8');
    const dramaCss = fs.readFileSync(path.resolve(import.meta.dirname, '../web/drama.css'), 'utf8');
    assert.doesNotMatch(dramaJs, /drama-who-mini|pod-mini|drama-mini/);
    assert.doesNotMatch(dramaCss, /\.drama-who-mini|\.pod-mini|\.drama-mini/);
    assert.match(dramaJs, /drama-who-avatars/);
    assert.match(dramaCss, /\.drama-who-avatars/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mountDramaRoutes 非个人版未传 authorize 时默认拒绝（fail-closed）', async () => {
  const dir = makeTempDir();
  try {
    seedSyntheticDrama(dir);
    const store = createDramaStore({ dir, auditLog: false });

    const appPublic = express();
    assert.equal(mountDramaRoutes(appPublic, { store, mode: 'public', log: () => {} }), false);
    const srvPublic = await listenApp(appPublic);
    try {
      assert.equal((await fetch(`${srvPublic.base}/api/dramas`)).status, 404);
    } finally {
      await srvPublic.close();
    }

    const appCustom = express();
    assert.equal(mountDramaRoutes(appCustom, { store, mode: 'shared', log: () => {} }), false);
    const srvCustom = await listenApp(appCustom);
    try {
      assert.equal((await fetch(`${srvCustom.base}/api/dramas`)).status, 404);
    } finally {
      await srvCustom.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('公开导出闸门：排除 dramas/ 目录，拦截音视频/非白名单 png/剧情词，且剧情黑名单缺失或为空即中止', (t) => {
  // .gitignore 必须忽略本地剧照截图目录 /docs/verify-drama/
  const gitignore = fs.readFileSync(path.resolve(import.meta.dirname, '../.gitignore'), 'utf8');
  assert.match(gitignore, /^\/docs\/verify-drama\/$/m);

  const exportScript = path.resolve(import.meta.dirname, '../publish/export.sh');
  if (!fs.existsSync(exportScript)) {
    t.skip('公开快照副本不含 publish/ 目录');
    return;
  }

  const work = makeTempDir('claudio-gate-');
  try {
    const repo = path.join(work, 'repo');
    fs.mkdirSync(path.join(repo, 'publish', 'overlay'), { recursive: true });
    fs.copyFileSync(exportScript, path.join(repo, 'publish', 'export.sh'));
    fs.chmodSync(path.join(repo, 'publish', 'export.sh'), 0o755);
    fs.copyFileSync(path.resolve(import.meta.dirname, '../publish/exclude.txt'), path.join(repo, 'publish', 'exclude.txt'));
    fs.writeFileSync(path.join(repo, 'publish', 'overlay', 'AGENTS.md'), '# test\n');
    fs.writeFileSync(path.join(repo, 'publish', 'overlay', 'CLAUDE.md'), '# test\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# test\n');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# test\n');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'gate-test', scripts: { test: 'node -e "process.exit(0)"' } }));
    fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
    // 白名单内的合法 png（图标与说明图）必须放行
    fs.mkdirSync(path.join(repo, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'web'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', 'images'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'assets', 'mascot.png'), 'png-ok');
    fs.writeFileSync(path.join(repo, 'web', 'favicon.png'), 'png-ok');
    fs.writeFileSync(path.join(repo, 'docs', 'images', 'desktop.png'), 'png-ok');
    // 放入 dramas/ 下文件，验证 exclude.txt 自动剔除
    fs.mkdirSync(path.join(repo, 'dramas', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dramas', 'demo', 'manifest.json'), '{}');

    const denyFile = path.join(work, 'deny.txt');
    const dramaDenyFile = path.join(work, 'drama-deny.txt');
    const emptyDramaDenyFile = path.join(work, 'drama-deny-empty.txt');
    fs.writeFileSync(denyFile, 'NEVER_MATCH_BASE_TOKEN\n');
    fs.writeFileSync(dramaDenyFile, 'SECRET_STORY_PHRASE_XYZ\n');
    fs.writeFileSync(emptyDramaDenyFile, '# 仅注释，没有实际词条\n\n   \n');

    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('add', '-A');
    git('commit', '-qm', 'clean base');

    const env = { ...process.env, PUBLISH_DENYLIST: denyFile, PUBLISH_DRAMA_DENYLIST: dramaDenyFile };

    // 1) 干净提交（dramas/ 被 exclude.txt 排除，白名单 png 放行）：导出通过，输出中不含 dramas/
    const outClean = path.join(work, 'out-clean');
    execFileSync('bash', [path.join(repo, 'publish', 'export.sh'), outClean, 'HEAD'], { cwd: repo, env, stdio: 'pipe' });
    assert.equal(fs.existsSync(path.join(outClean, 'dramas')), false);
    assert.equal(fs.existsSync(path.join(outClean, 'web', 'favicon.png')), true);

    // 2) 回归测试：外置剧情黑名单缺失或过滤后为空，必须直接报错退出（退出码 2），不得静默跳过
    assert.throws(
      () => execFileSync('bash', [path.join(repo, 'publish', 'export.sh'), path.join(work, 'out-missing-deny'), 'HEAD'], {
        cwd: repo,
        env: { ...process.env, PUBLISH_DENYLIST: denyFile, PUBLISH_DRAMA_DENYLIST: path.join(work, 'does-not-exist.txt') },
        stdio: 'pipe',
      }),
      (err) => err.status === 2 && /缺剧情黑名单/.test(String(err.stderr || '')),
    );
    assert.throws(
      () => execFileSync('bash', [path.join(repo, 'publish', 'export.sh'), path.join(work, 'out-empty-deny'), 'HEAD'], {
        cwd: repo,
        env: { ...process.env, PUBLISH_DENYLIST: denyFile, PUBLISH_DRAMA_DENYLIST: emptyDramaDenyFile },
        stdio: 'pipe',
      }),
      (err) => err.status === 2 && /剧情黑名单为空/.test(String(err.stderr || '')),
    );

    // 3) 回归测试：按完整路径白名单校验 png，连 web/、assets/、docs/images/ 根目录下新放的 png 也必须拦下（退出码 4）
    fs.mkdirSync(path.join(repo, 'web', 'avatars'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'web', 'leak.png'), 'fake-png');
    fs.writeFileSync(path.join(repo, 'assets', 'still.png'), 'fake-png');
    fs.writeFileSync(path.join(repo, 'docs', 'images', 'avatar.png'), 'fake-png');
    fs.writeFileSync(path.join(repo, 'web', 'avatars', 'leak.png'), 'fake-png');
    fs.writeFileSync(path.join(repo, 'docs', 'still.png'), 'fake-png');
    git('add', 'web/leak.png', 'assets/still.png', 'docs/images/avatar.png', 'web/avatars/leak.png', 'docs/still.png');
    git('commit', '-qm', 'leak png');
    assert.throws(
      () => execFileSync('bash', [path.join(repo, 'publish', 'export.sh'), path.join(work, 'out-png'), 'HEAD'], { cwd: repo, env, stdio: 'pipe' }),
      (err) => {
        const out = String(err.stdout || '') + String(err.stderr || '');
        return err.status === 4
          && /未在白名单的 png 命中 web\/leak\.png/.test(out)
          && /未在白名单的 png 命中 assets\/still\.png/.test(out)
          && /未在白名单的 png 命中 docs\/images\/avatar\.png/.test(out)
          && /未在白名单的 png 命中 web\/avatars\/leak\.png/.test(out)
          && /未在白名单的 png 命中 docs\/still\.png/.test(out);
      },
    );
    git('rm', '-q', 'web/leak.png', 'assets/still.png', 'docs/images/avatar.png', 'web/avatars/leak.png', 'docs/still.png');
    git('commit', '-qm', 'remove leak png');

    // 4) 误把 mp3 / avif 放进 web/：必须被红线闸门 1 拦下（退出码 4）
    fs.writeFileSync(path.join(repo, 'web', 'leak.mp3'), 'fake-audio');
    fs.writeFileSync(path.join(repo, 'web', 'leak.avif'), 'fake-img');
    git('add', 'web/leak.mp3', 'web/leak.avif');
    git('commit', '-qm', 'leak audio and avif');
    assert.throws(
      () => execFileSync('bash', [path.join(repo, 'publish', 'export.sh'), path.join(work, 'out-mp3'), 'HEAD'], { cwd: repo, env, stdio: 'pipe' }),
      (err) => {
        const out = String(err.stdout || '') + String(err.stderr || '');
        return err.status === 4
          && /有声剧素材命中 web\/leak\.mp3/.test(out)
          && /有声剧素材命中 web\/leak\.avif/.test(out);
      },
    );
    git('rm', '-q', 'web/leak.mp3', 'web/leak.avif');
    git('commit', '-qm', 'remove leak audio and avif');

    // 5) 误把剧情词写进 README.md：必须被红线闸门 2 拦下（退出码 4，无白名单豁免）
    fs.writeFileSync(path.join(repo, 'README.md'), '这里不小心出现了 SECRET_STORY_PHRASE_XYZ\n');
    git('add', 'README.md');
    git('commit', '-qm', 'leak story');
    assert.throws(
      () => execFileSync('bash', [path.join(repo, 'publish', 'export.sh'), path.join(work, 'out-story'), 'HEAD'], { cwd: repo, env, stdio: 'pipe' }),
      (err) => err.status === 4 && /剧情词命中/.test(String(err.stdout || '') + String(err.stderr || '')),
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('公用版开放有声剧：fail-closed、独立进度与审计文件、并发限速 4、零触发 5090 TTS、空基础黑名单拦截', async () => {
  const dir = makeTempDir('claudio-drama-pub-');
  try {
    const dramasDir = path.join(dir, 'dramas');
    const membersDir = path.join(dir, 'members');
    const auditFile = path.join(dir, 'public-data', 'drama-access.log');
    seedSyntheticDrama(dramasDir, { publishChapter2: true });
    // 放一份个人版进度文件在 dramasDir，确认公用版读写绝不触碰它
    const personalProgPath = path.join(dramasDir, 'progress.json');
    const personalProgInit = `${JSON.stringify({ 'sample-drama': { lastChapterId: 'ch02', furthestChapter: 2, playbackRate: 1.25, chapters: { ch01: { positionSec: 555, finished: true, durationSec: 600, updatedAt: '2026-12-15T00:00:00Z' } } } }, null, 2)}\n`;
    fs.writeFileSync(personalProgPath, personalProgInit);

    const members = createMemberStore({ root: membersDir, vaultKey: Buffer.alloc(32, 0x22) });
    let hubDown = false;
    const tokenMap = new Map([
      ['tok-zhang', { device_id: 'dev-z', member: { id: 'mem_10000001', name: '张三', drama: true, drama_only: false, remaining: 50, daily_total: 50, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-li', { device_id: 'dev-l', member: { id: 'mem_10000002', name: '李四', drama: false, drama_only: false, remaining: 50, daily_total: 50, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-wang', { device_id: 'dev-w', member: { id: 'mem_10000003', name: '王五', drama: true, drama_only: true, remaining: 0, daily_total: 0, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-missing-flag', { device_id: 'dev-m', member: { id: 'mem_10000004', name: '缺字段', remaining: 50, daily_total: 50, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-explicit-false-only', { device_id: 'dev-f', member: { id: 'mem_10000005', name: '显式关剧只听剧', drama: false, drama_only: true, remaining: 0, daily_total: 0, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
    ]);
    const hub = {
      verify: async (tok) => {
        if (hubDown) throw new HubError(503, 'hub_unreachable', '后台暂时连不上');
        const hit = tokenMap.get(tok);
        if (!hit) throw new HubError(403, 'invalid');
        return hit;
      },
      forget: () => {},
      states: async () => ({ members: [] }),
    };

    const ttsCalls = [];
    const fakeFetch = async (url) => {
      ttsCalls.push(String(url));
      return new Response(JSON.stringify({ ok: true, ttsIdleReady: false }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const fakeNcm = { borrowsOwner: true };
    const fakeBrain = { ask: async () => ({ say: '', intent: 'chat', play: [] }), gate: { full: false } };
    const dramaStore = createDramaStore({ dir: dramasDir, auditFile, auditLog: true, log: () => {} });
    const { app } = createPublicApp({
      hub,
      ncm: fakeNcm,
      brain: fakeBrain,
      members,
      dramas: dramaStore,
      ttsUrl: 'http://127.0.0.1:18099',
      ttsWake: true,
      fetchFn: fakeFetch,
      webRoot: path.resolve('web'),
      cookieSecure: false,
    });
    const srv = await listenApp(app);
    try {
      // 1) 缺字段 / 显式关闭 / 显式 drama:false+drama_only:true / 未登录 / 未知子路径：一律 404「不存在」
      for (const headers of [
        {},
        { Cookie: 'dj_dev=tok-li' },
        { Cookie: 'dj_dev=tok-missing-flag' },
        { Cookie: 'dj_dev=tok-explicit-false-only' },
        { Cookie: 'dj_dev=tok-nonexistent' },
      ]) {
        const r = await fetch(`${srv.base}/api/dramas`, { headers });
        assert.equal(r.status, 404);
        assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
        assert.equal((await r.json()).message, '不存在');
      }
      assert.equal((await fetch(`${srv.base}/api/dramas/unknown/extra/path`, { headers: { Cookie: 'dj_dev=tok-zhang' } })).status, 404);

      // 2) hub 不通时 fail-closed（即使之前授权过的张三也一律 404）
      hubDown = true;
      assert.equal((await fetch(`${srv.base}/api/dramas`, { headers: { Cookie: 'dj_dev=tok-zhang' } })).status, 404);
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama`, { headers: { Cookie: 'dj_dev=tok-wang' } })).status, 404);
      hubDown = false;

      // 3) 张三（有开关）与王五（只听剧）：可看、可播、可保存各自进度；互不串且不碰个人版 progress.json
      const bootZhang = await (await fetch(`${srv.base}/api/boot`, { headers: { Cookie: 'dj_dev=tok-zhang' } })).json();
      assert.equal(bootZhang.features.drama, undefined);
      assert.equal(bootZhang.me.drama, true);
      assert.equal(bootZhang.me.dramaOnly, false);
      assert.match(bootZhang.me.dramaScope, /^[0-9a-f]{12}$/);

      const bootLi = await (await fetch(`${srv.base}/api/boot`, { headers: { Cookie: 'dj_dev=tok-li' } })).json();
      assert.equal(bootLi.me.drama, undefined);
      assert.equal(bootLi.me.dramaScope, undefined);

      const bootWang = await (await fetch(`${srv.base}/api/boot`, { headers: { Cookie: 'dj_dev=tok-wang' } })).json();
      assert.equal(bootWang.me.drama, true);
      assert.equal(bootWang.me.dramaOnly, true);
      assert.notEqual(bootWang.me.dramaScope, bootZhang.me.dramaScope);

      // 张三初看进度为 0（没读到个人版 555s）
      const z0 = await (await fetch(`${srv.base}/api/dramas/sample-drama`, { headers: { Cookie: 'dj_dev=tok-zhang' } })).json();
      assert.equal(z0.drama.chapters[0].progress.positionSec, 0);
      // 张三存 180s、王五存 42s
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama/chapters/ch01/progress`, {
        method: 'POST', headers: { Cookie: 'dj_dev=tok-zhang', 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: 180, playbackRate: 1.25 }),
      })).status, 200);
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama/chapters/ch01/progress`, {
        method: 'POST', headers: { Cookie: 'dj_dev=tok-wang', 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: 42, playbackRate: 1 }),
      })).status, 200);

      const z1 = await (await fetch(`${srv.base}/api/dramas/sample-drama`, { headers: { Cookie: 'dj_dev=tok-zhang' } })).json();
      const w1 = await (await fetch(`${srv.base}/api/dramas/sample-drama`, { headers: { Cookie: 'dj_dev=tok-wang' } })).json();
      assert.equal(z1.drama.chapters[0].progress.positionSec, 180);
      assert.equal(w1.drama.chapters[0].progress.positionSec, 42);
      // 个人版 progress.json 逐字节未变
      assert.equal(fs.readFileSync(personalProgPath, 'utf8'), personalProgInit);

      // 4) 播放章节音频、封面、预告、角色原声：审计日志写到独立 auditFile，绝不写进 dramasDir/access.log
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama/chapters/ch01/audio`, {
        headers: { Cookie: 'dj_dev=tok-zhang', Range: 'bytes=0-63' },
      })).status, 206);
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama/cover/wide`, { headers: { Cookie: 'dj_dev=tok-wang' } })).status, 200);
      assert.equal((await fetch(`${srv.base}/api/dramas/sample-drama/characters/char-a/voice/intro`, {
        headers: { Cookie: 'dj_dev=tok-wang', Range: 'bytes=0-31' },
      })).status, 206);
      assert.equal(fs.existsSync(path.join(dramasDir, 'access.log')), false);
      assert.equal(fs.existsSync(auditFile), true);
      assert.match(fs.readFileSync(auditFile, 'utf8'), /mem_10000001\(张三\)/);

      // 5) 公用版单成员并发流上限为 4：第 5 路同时打开大音频返回 429
      // 写入较大音频文件触发 throttle，确保前 4 路仍在传输中
      const bigAudio = path.join(dramasDir, 'sample-drama', 'audio', 'ch01.mp3');
      fs.writeFileSync(bigAudio, Buffer.alloc(4 * 1024 * 1024, 0x33));
      const openReqs = [];
      const openRes = [];
      try {
        for (let i = 0; i < 4; i += 1) {
          const req = http.get(`${srv.base}/api/dramas/sample-drama/chapters/ch01/audio`, {
            headers: { Cookie: 'dj_dev=tok-zhang' },
          });
          openReqs.push(req);
          const res = await new Promise((resolve, reject) => {
            req.once('response', resolve);
            req.once('error', reject);
          });
          assert.equal(res.statusCode, 200);
          openRes.push(res);
        }
        const fifth = await fetch(`${srv.base}/api/dramas/sample-drama/chapters/ch01/audio`, {
          headers: { Cookie: 'dj_dev=tok-zhang' },
        });
        assert.equal(fifth.status, 429);
      } finally {
        for (const r of openRes) r.destroy();
        for (const q of openReqs) q.destroy();
      }

      // 6) 有声剧全程绝不触发 5090 TTS / /tts/status / /tts/wake
      assert.deepEqual(ttsCalls, []);
    } finally {
      await srv.close();
    }

    // 7) 导出闸门补充验证：基础黑名单为空也必须 exit 2
    const exportScript = path.resolve(import.meta.dirname, '../publish/export.sh');
    if (fs.existsSync(exportScript)) {
      const emptyDeny = path.join(dir, 'empty-deny.txt');
      const okDramaDeny = path.join(dir, 'ok-drama-deny.txt');
      fs.writeFileSync(emptyDeny, '# 仅注释\n\n');
      fs.writeFileSync(okDramaDeny, 'SECRET_X\n');
      assert.throws(
        () => execFileSync('bash', [exportScript, path.join(dir, 'out-empty-base-deny'), 'HEAD'], {
          cwd: path.resolve(import.meta.dirname, '..'),
          env: { ...process.env, PUBLISH_DENYLIST: emptyDeny, PUBLISH_DRAMA_DENYLIST: okDramaDeny },
          stdio: 'pipe',
        }),
        (err) => err.status === 2 && /黑名单为空/.test(String(err.stderr || '')),
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('公用版有声剧复查加固：真实 createHubClient 零窗口撤权、严格布尔 drama、CF-Connecting-IP 审计与图片 no-cache+304', async () => {
  const dir = makeTempDir('claudio-drama-hardening-');
  try {
    const dramasDir = path.join(dir, 'dramas');
    const membersDir = path.join(dir, 'members');
    const auditFile = path.join(dir, 'drama-access.log');
    fs.mkdirSync(dramasDir, { recursive: true });
    fs.mkdirSync(membersDir, { recursive: true });
    seedSyntheticDrama(dramasDir);

    const store = createDramaStore({ dir: dramasDir, auditFile, log: () => {} });
    const members = createMemberStore({ root: membersDir, vaultKey: Buffer.alloc(32, 0x33) });

    let hubDown = false;
    let verifyHits = 0;
    const hubState = new Map([
      ['tok-live', { device_id: 'dev-live', member: { id: 'mem_20000001', name: '张三', drama: true, drama_only: false, remaining: 50, daily_total: 50, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-missing-drama', { device_id: 'dev-m1', member: { id: 'mem_20000002', name: '缺键只听剧', drama_only: true, remaining: 0, daily_total: 0, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-str-drama', { device_id: 'dev-m2', member: { id: 'mem_20000003', name: '字串开关', drama: 'true', drama_only: true, remaining: 0, daily_total: 0, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-null-drama', { device_id: 'dev-m3', member: { id: 'mem_20000004', name: '空值开关', drama: null, drama_only: true, remaining: 0, daily_total: 0, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
      ['tok-num-drama', { device_id: 'dev-m4', member: { id: 'mem_20000005', name: '数字开关', drama: 1, drama_only: true, remaining: 0, daily_total: 0, devices: 1, max_devices: 3, expires: '2027-01-01' } }],
    ]);

    // 固定时钟（now 不推进）：验证在默认 5000ms verify 缓存窗口内，关开关后下一次有声剧请求即 404
    const frozenNow = () => 1_700_000_000_000;
    const hub = createHubClient({
      base: 'http://hub.local',
      key: 'svc-key',
      verifyTtlMs: 5000,
      now: frozenNow,
      fetchFn: async (url, init) => {
        if (hubDown) throw new Error('ECONNREFUSED');
        const pathname = new URL(url).pathname;
        if (pathname === '/claudio/v1/device/verify') {
          verifyHits += 1;
          const body = JSON.parse(String(init?.body || '{}'));
          const hit = hubState.get(body.device_token);
          if (!hit) {
            return new Response(JSON.stringify({ error: { type: 'invalid_device', message: 'invalid' } }), { status: 403 });
          }
          return new Response(JSON.stringify(hit), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ members: [] }), { status: 200 });
      },
    });

    const pub = createPublicApp({
      hub,
      ncm: { borrowsOwner: false, resolve: async () => null, songUrl: async () => null, qrStart: async () => ({ key: 'k', img: '' }), levels: async () => null },
      brain: { ask: async () => ({ say: '', intent: 'chat', play: [] }) },
      members,
      dramas: store,
      webRoot: path.resolve('web'),
      cookieSecure: false,
      now: frozenNow,
    });
    const srv = await listenApp(pub.app);
    try {
      // 1) 正常开通成员：剧目 JSON / 音频（含 CF-Connecting-IP 审计）/ 图片（private, no-cache + ETag 304）
      assert.equal((await fetch(`${srv.base}/api/dramas`, { headers: { Cookie: 'dj_dev=tok-live' } })).status, 200);
      const audioRes = await fetch(`${srv.base}/api/dramas/sample-drama/chapters/ch01/audio`, {
        headers: { Cookie: 'dj_dev=tok-live', Range: 'bytes=0-63', 'CF-Connecting-IP': '203.0.113.42' },
      });
      assert.equal(audioRes.status, 206);
      assert.match(fs.readFileSync(auditFile, 'utf8'), /ip=203\.0\.113\.42/);

      const img1 = await fetch(`${srv.base}/api/dramas/sample-drama/cover/wide`, { headers: { Cookie: 'dj_dev=tok-live' } });
      assert.equal(img1.status, 200);
      assert.equal(img1.headers.get('cache-control'), 'private, no-cache');
      const etag = img1.headers.get('etag');
      assert.ok(etag, 'cover image should include ETag');

      const img304 = await new Promise((resolve, reject) => {
        const u = new URL(`${srv.base}/api/dramas/sample-drama/cover/wide`);
        http.get({
          host: u.hostname,
          port: u.port,
          path: u.pathname,
          headers: { Cookie: 'dj_dev=tok-live', 'If-None-Match': etag },
        }, (res) => {
          res.resume();
          resolve(res);
        }).on('error', reject);
      });
      assert.equal(img304.statusCode, 304);
      assert.equal(img304.headers['cache-control'], 'private, no-cache');

      // 2) 零窗口即时撤权：now 一毫秒都不推进（仍在 5 秒缓存窗口内），关掉 drama 开关，下一次请求立刻 404
      const hitsBeforeRevoke = verifyHits;
      hubState.get('tok-live').member.drama = false;
      for (const reqSpec of [
        { path: '/api/dramas' },
        { path: '/api/dramas/sample-drama' },
        { path: '/api/dramas/sample-drama/chapters/ch01/audio', headers: { Range: 'bytes=0-31' } },
        { path: '/api/dramas/sample-drama/trailer/landscape', headers: { Range: 'bytes=0-31' } },
      ]) {
        const res = await fetch(`${srv.base}${reqSpec.path}`, {
          headers: { Cookie: 'dj_dev=tok-live', ...(reqSpec.headers || {}) },
        });
        assert.equal(res.status, 404, `${reqSpec.path} should fail-closed immediately after drama=false`);
        assert.equal((await res.json()).message, '不存在');
      }
      // 携带 If-None-Match 的图片条件请求，关开关后也必须先过 gate 立刻 404（绝不回 304）
      const imgRevoked = await new Promise((resolve, reject) => {
        const u = new URL(`${srv.base}/api/dramas/sample-drama/cover/wide`);
        http.get({
          host: u.hostname,
          port: u.port,
          path: u.pathname,
          headers: { Cookie: 'dj_dev=tok-live', 'If-None-Match': etag },
        }, (res) => {
          let body = '';
          res.on('data', (c) => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        }).on('error', reject);
      });
      assert.equal(imgRevoked.status, 404);
      assert.equal(imgRevoked.body.message, '不存在');
      assert.equal(verifyHits, hitsBeforeRevoke + 5, 'each drama request must bypass verifyCache via fresh:true');

      // 3) hub 突发不可达：即便刚校验通过（0ms 缓存内），下一次有声剧请求也立刻 404
      hubState.get('tok-live').member.drama = true;
      assert.equal((await fetch(`${srv.base}/api/dramas`, { headers: { Cookie: 'dj_dev=tok-live' } })).status, 200);
      hubDown = true;
      assert.equal((await fetch(`${srv.base}/api/dramas`, { headers: { Cookie: 'dj_dev=tok-live' } })).status, 404);
      hubDown = false;

      // 4) hasDramaAccess 严格只认布尔 drama === true：即使 drama_only: true，缺失或非布尔 drama 一律拒访（同时电台仍 404）
      for (const tok of ['tok-missing-drama', 'tok-str-drama', 'tok-null-drama', 'tok-num-drama']) {
        assert.equal((await fetch(`${srv.base}/api/dramas`, { headers: { Cookie: `dj_dev=${tok}` } })).status, 404);
        assert.equal((await fetch(`${srv.base}/api/chat`, { method: 'POST', headers: { Cookie: `dj_dev=${tok}`, 'Content-Type': 'application/json' }, body: '{}' })).status, 404);
        const me = await (await fetch(`${srv.base}/api/me`, { headers: { Cookie: `dj_dev=${tok}` } })).json();
        assert.equal(me.drama, undefined);
        assert.equal(me.dramaOnly, true);
      }
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
