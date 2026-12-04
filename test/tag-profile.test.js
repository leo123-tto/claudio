import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-tagprofile-'));
process.env.CLAUDIO_DATA_DIR = root;
process.env.CLAUDIO_RESOURCE_ROOT = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const {
  actionOf, createOverrideStore, decayFactor, deriveTagProfile, matchScore, rankPrivatePool, soft, tagPreferences, tagProfileText, tagScore, vaultSongs,
} = await import('../server/tag-profile.js');
const { filterCandidates } = await import('../server/recommendation.js');
const { topCombos, parseNominations, nominationPrompt } = await import('../server/private-recs.js');

const NOW = new Date('2026-12-04T12:00:00Z');
const ago = (days) => new Date(NOW.getTime() - days * 86400_000).toISOString();
const song = (title, artist = '某歌手') => ({ title, artist });
const TAGS = {
  '钢琴|甲': ['lang:华语', 'genre:古典/新古典', 'mood:清冷疏离', 'energy:极慢/静谧', 'vocal:钢琴主导'],
  '电音|乙': ['lang:英语', 'genre:电子/合成器', 'mood:燃/推进感', 'energy:偏快/动感', 'vocal:电子铺底'],
};
const tagsOf = (s) => TAGS[`${s.title}|${s.artist}`] || [];

test('行为分类：进度 / 停止 / 心跳 / 垫场歌不算；秒切要「不到 20 秒且不到 20%」；朋友推荐的照常分类（算分时打三折）', () => {
  assert.equal(actionOf({ type: 'play_progress', song: song('a'), listenRatio: 0.5 }), '');
  assert.equal(actionOf({ type: 'play_stopped', song: song('a') }), '');
  assert.equal(actionOf({ type: 'play_heartbeat', song: song('a') }), '');
  assert.equal(actionOf({ type: 'play_completed', song: song('a'), listenRatio: 1, source: 'filler' }), '');
  assert.equal(actionOf({ type: 'play_completed', song: song('a'), listenRatio: 0.95 }), 'complete');
  assert.equal(actionOf({ type: 'skip', song: song('a'), listenedSec: 8, listenRatio: 0.03 }), 'quick');
  assert.equal(actionOf({ type: 'skip', song: song('a'), listenedSec: 25, listenRatio: 0.1 }), '');
  assert.equal(actionOf({ type: 'skip', song: song('a'), listenedSec: 120, listenRatio: 0.5 }), 'partial');
  assert.equal(actionOf({ type: 'play_completed', song: song('a'), listenRatio: 1, discoveryType: 'friend' }), 'complete');
  assert.equal(actionOf({ type: 'favorite', song: song('a'), discoveryType: 'friend' }), 'like');
  assert.equal(actionOf({ type: 'explicit_dislike', song: song('a') }), 'dislike');
});

test('双半衰期：隐性 30 天减半；明确表态 120 天、留 25% 底；收藏冷启动不衰减；单标签平滑封顶在 ±100', () => {
  assert.equal(decayFactor('implicit', 30), 0.5);
  assert.equal(decayFactor('explicit', 120), 0.625);
  assert.ok(Math.abs(decayFactor('explicit', 10_000) - 0.25) < 1e-6);
  assert.equal(decayFactor('none', 999), 1);
  assert.ok(soft(5000) <= 100 && soft(5000) > 99);
  assert.ok(Math.abs(soft(20) - 20) < 0.6);
});

test('红心 +20 / 不喜欢 -22 记到每枚标签，歌手单独算；撤销红心就不算；10 分钟内同一行为只算一次；按场景分桶', () => {
  const events = [
    { type: 'favorite', source: 'button', song: song('钢琴', '甲'), at: ago(0), scene: 'work' },
    { type: 'play_completed', song: song('钢琴', '甲'), listenRatio: 1, at: ago(0), scene: 'work' },
    { type: 'play_completed', song: song('钢琴', '甲'), listenRatio: 1, at: ago(0), scene: 'work' },
    { type: 'dislike', song: song('电音', '乙'), at: ago(0), scene: 'evening' },
  ];
  const profile = deriveTagProfile(events, { tagsOf, now: NOW });
  assert.equal(profile.tags.get('vocal:钢琴主导').raw, 25);
  assert.equal(profile.tags.get('vocal:钢琴主导').scenes.work.raw, 25);
  assert.equal(profile.tags.get('vocal:电子铺底').raw, -22);
  assert.equal(profile.artists.get('甲').raw, 48);
  assert.equal(profile.artists.get('乙').raw, -50);
  const undone = deriveTagProfile([...events, { type: 'unfavorite', source: 'button', song: song('钢琴', '甲'), at: ago(0) }], { tagsOf, now: NOW });
  assert.equal(undone.tags.get('vocal:钢琴主导').raw, 5);
  // 包 1 的「撤销不喜欢」：那条按钮不喜欢不再扣分
  const undisliked = deriveTagProfile([{ type: 'dislike', source: 'button', song: song('电音', '乙'), at: ago(0) }, { type: 'undo_dislike', song: song('电音', '乙'), at: ago(0) }], { tagsOf, now: NOW });
  assert.equal(undisliked.tags.get('vocal:电子铺底'), undefined);
});

test('别人推荐来的歌（好友 / 广场）算进口味但分量轻：听完三次也比不上自己一次红心；自己点的红心照旧全算', () => {
  const at = ago(0);
  const shared = (type, discoveryType, extra = {}) => ({ type, song: song('钢琴', '甲'), discoveryType, at, ...extra });
  // 三次听完（隔开 10 分钟以上，免得被去重）
  const passive = ['friend', 'plaza', 'friend'].map((d, i) => ({ ...shared('play_completed', d, { listenRatio: 1 }), at: ago(i * 0.05) }));
  const fromShared = deriveTagProfile(passive, { tagsOf, now: NOW });
  const ownLike = deriveTagProfile([{ type: 'favorite', source: 'button', song: song('钢琴', '甲'), at }], { tagsOf, now: NOW });
  const ownPlays = deriveTagProfile(passive.map(({ discoveryType, ...e }) => e), { tagsOf, now: NOW });
  const tag = 'vocal:钢琴主导';
  assert.ok(tagScore(fromShared, tag) > 0, '算进去了');
  assert.ok(tagScore(fromShared, tag) < tagScore(ownLike, tag), '比不上自己一次红心');
  assert.ok(tagScore(fromShared, tag) < tagScore(ownPlays, tag) * 0.5, '比自己听完同样三次轻得多');
  assert.ok(Math.abs(fromShared.tags.get(tag).raw - ownPlays.tags.get(tag).raw * 0.3) < 0.01);
  // 推荐来的歌，自己点了红心：全算
  const liked = deriveTagProfile([shared('favorite', 'friend', { source: 'button' })], { tagsOf, now: NOW });
  assert.equal(liked.tags.get(tag).raw, ownLike.tags.get(tag).raw);
});

test('标签分 = 收藏先验（0–30）+ 收听口碑 + 明确表态；一次不喜欢当场掉约 20 分，收藏再多也压不住；场景 70/30；多推 / 少推 / 屏蔽', () => {
  const favorites = Array.from({ length: 300 }, (_, i) => song(i % 10 ? '电音' : '钢琴', i % 10 ? '乙' : '甲'));
  const base = deriveTagProfile([], { favorites, tagsOf, now: NOW });
  // 收藏只给先验：收藏最多的那枚 30，十分之一的 3
  assert.equal(Math.round(tagScore(base, 'vocal:电子铺底')), 30);
  assert.equal(Math.round(tagScore(base, 'vocal:钢琴主导')), 3);
  // 一次不喜欢：那几枚标签当场掉约 22 分（不再被 300 首收藏稀释）
  const disliked = deriveTagProfile([{ type: 'dislike', song: song('电音', '乙'), at: ago(0) }], { favorites, tagsOf, now: NOW });
  const drop = tagScore(base, 'vocal:电子铺底') - tagScore(disliked, 'vocal:电子铺底');
  assert.ok(drop > 20 && drop < 23, String(drop));
  // 一次喜欢 +约 20；听完是口碑（平均好坏），听再多也只到 +25 上下，不会自己顶满
  const liked = deriveTagProfile([{ type: 'favorite', song: song('钢琴', '甲'), at: ago(0) }], { favorites, tagsOf, now: NOW });
  assert.ok(tagScore(liked, 'vocal:钢琴主导') - tagScore(base, 'vocal:钢琴主导') > 19);
  const listened = deriveTagProfile(Array.from({ length: 200 }, (_, i) => ({ type: 'play_completed', listenRatio: 1, song: song('钢琴', '甲'), at: ago(i) })), { tagsOf, now: NOW });
  const heard = tagScore(listened, 'vocal:钢琴主导');
  assert.ok(heard > 15 && heard <= 25, String(heard));
  // 场景：有这个场景的记录时 70% 全局 + 30% 场景（场景分不含收藏先验）
  const scened = deriveTagProfile([{ type: 'favorite', song: song('钢琴', '甲'), at: ago(0), scene: 'work' }], { tagsOf, now: NOW });
  const g = tagScore(scened, 'mood:清冷疏离');
  assert.ok(Math.abs(g - soft(20)) < 1e-9);
  assert.ok(Math.abs(tagScore(scened, 'mood:清冷疏离', { scene: 'work' }) - soft(20)) < 1e-9);
  assert.equal(tagScore(scened, 'mood:清冷疏离', { scene: 'late' }), g);
  assert.ok(Math.abs(tagScore(scened, 'mood:清冷疏离', { overrides: { 'mood:清冷疏离': 'more' } }) - (g + 45)) < 1e-9);
  assert.ok(Math.abs(tagScore(scened, 'mood:清冷疏离', { overrides: { 'mood:清冷疏离': 'less' } }) - (g - 45)) < 1e-9);
  assert.equal(tagScore(scened, 'mood:清冷疏离', { overrides: { 'mood:清冷疏离': 'block' } }), null);
  assert.equal(matchScore(song('钢琴', '甲'), { profile: scened, tags: tagsOf(song('钢琴', '甲')), overrides: { 'vocal:钢琴主导': 'block' } }), null);
});

test('语种只占 0.6 权重：收藏全是华语也压不过同样喜欢的曲风 / 情绪', () => {
  const favorites = Array.from({ length: 300 }, (_, i) => song(`华语${i}`, `歌手${i}`));
  const tagsOfMany = (s) => (s.title.startsWith('华语') ? ['lang:华语'] : s.title === '日语钢琴' ? ['lang:日语', 'vocal:钢琴主导'] : ['lang:华语', 'genre:说唱']);
  const profile = deriveTagProfile([
    ...Array.from({ length: 5 }, (_, i) => ({ type: 'favorite', song: song(`钢琴${i}`, `p${i}`), at: ago(i) })),
  ], { favorites, tagsOf: (s) => (s.title.startsWith('钢琴') ? ['vocal:钢琴主导'] : tagsOfMany(s)), now: NOW });
  assert.ok(soft(profile.tags.get('lang:华语').raw) <= 100);
  const jp = matchScore(song('日语钢琴', 'z'), { profile, tags: tagsOfMany(song('日语钢琴', 'z')) });
  const zhRap = matchScore(song('说唱歌', 'y'), { profile, tags: tagsOfMany(song('说唱歌', 'y')) });
  assert.ok(jp > zhRap, `${jp} vs ${zhRap}`);
});

function poolOf(n, tags) {
  return Array.from({ length: n }, (_, i) => ({ title: `${tags[0]}-${i}`, artist: `歌手${tags[0]}${i}`, _tags: tags }));
}

test('私有排序：12 首 = 主力 8 + 邻近 3 + 意外 1；点了不喜欢的方向立刻沉底；屏蔽的标签整首不进', () => {
  const liked = ['lang:华语', 'genre:民谣', 'mood:温柔治愈', 'energy:中慢/舒缓', 'vocal:原声吉他'];
  const near = ['lang:日语', 'genre:民谣', 'mood:温柔治愈', 'energy:中慢/舒缓', 'vocal:原声吉他'];
  const blank = ['lang:韩语', 'genre:爵士', 'mood:松弛惬意', 'energy:中慢/舒缓', 'vocal:乐队/合唱'];
  const hated = ['lang:英语', 'genre:说唱', 'mood:燃/推进感', 'energy:偏快/动感', 'vocal:电子铺底'];
  const pool = [...poolOf(20, liked), ...poolOf(6, near), ...poolOf(4, blank), ...poolOf(10, hated)];
  const byTitle = new Map(pool.map((s) => [s.title, s._tags]));
  const of = (s) => byTitle.get(s.title) || [];
  const events = [
    ...Array.from({ length: 6 }, (_, i) => ({ type: 'favorite', song: pool[i], at: ago(i) })),
    ...Array.from({ length: 3 }, (_, i) => ({ type: 'skip', song: pool[30 + i], listenedSec: 5, listenRatio: 0.02, at: ago(1) })),
  ];
  const profile = deriveTagProfile(events, { tagsOf: of, now: NOW });
  let seed = 7;
  const rng = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const picked = rankPrivatePool(pool, { profile, tagsOf: of, rng, vaultRate: 0 });
  assert.equal(picked.length, 12);
  const lanes = picked.reduce((acc, s) => ({ ...acc, [s.lane]: (acc[s.lane] || 0) + 1 }), {});
  assert.deepEqual(lanes, { main: 8, near: 3, surprise: 1 });
  assert.ok(picked.filter((s) => s.lane === 'near').every((s) => s.title.startsWith('lang:日语')));
  assert.ok(picked.filter((s) => s.lane === 'surprise').every((s) => s.title.startsWith('lang:韩语')));
  assert.ok(!picked.some((s) => s.title.startsWith('lang:英语')), '秒切过的方向不进前 12');
  assert.ok(picked.every((s) => Number.isFinite(s.match) && Array.isArray(s.tags)));

  // 点一下「不喜欢」（明确表态）：同类标签当场降，重排时那一类全都靠后
  const before = matchScore(pool[0], { profile, tags: of(pool[0]) });
  const after = deriveTagProfile([...events, { type: 'dislike', song: pool[7], at: ago(0) }, { type: 'dislike', song: pool[8], at: ago(0) }, { type: 'dislike', song: pool[9], at: ago(0) }], { tagsOf: of, now: NOW });
  assert.ok(matchScore(pool[0], { profile: after, tags: of(pool[0]) }) < before);

  const blocked = rankPrivatePool(pool, { profile, tagsOf: of, rng, vaultRate: 0, overrides: { 'genre:民谣': 'block' } });
  assert.ok(!blocked.some((s) => of(s).includes('genre:民谣')));
});

test('意外盲盒：碰过负分标签的不选；上班 / 深夜只从慢歌里选', () => {
  const quietBlank = ['lang:韩语', 'genre:爵士', 'energy:极慢/静谧'];
  const loudBlank = ['lang:其他语种', 'genre:摇滚', 'energy:偏快/动感'];
  const pool = [...poolOf(3, quietBlank), ...poolOf(3, loudBlank)];
  const byTitle = new Map(pool.map((s) => [s.title, s._tags]));
  const of = (s) => byTitle.get(s.title) || [];
  const profile = deriveTagProfile([], { tagsOf: of, now: NOW });
  const work = rankPrivatePool(pool, { profile, tagsOf: of, scene: 'work', rng: () => 0.5, vaultRate: 0, mainCount: 0, size: 1 });
  assert.equal(work[0].lane, 'surprise');
  assert.ok(work[0].title.startsWith('lang:韩语'));
});

test('旧爱重逢：收藏 / 红心歌 14 天没放过才回来，不喜欢过的不回；排序时偶尔换掉一首主力，收藏拦截对它放行', () => {
  const favorites = [song('老友'), song('刚听过'), song('讨厌了')];
  const events = [
    { type: 'play_started', song: song('刚听过'), at: ago(3) },
    { type: 'play_started', song: song('老友'), at: ago(30) },
    { type: 'dislike', song: song('讨厌了'), at: ago(1) },
  ];
  const vault = vaultSongs({ favorites, events, now: NOW.getTime() });
  assert.deepEqual(vault.map((s) => s.title), ['老友']);
  const profile = deriveTagProfile(events, { favorites, now: NOW });
  const pool = Array.from({ length: 12 }, (_, i) => song(`池${i}`, `p${i}`));
  const picked = rankPrivatePool(pool, { profile, vault, rng: () => 0.01 });
  const back = picked.find((s) => s.vault);
  assert.equal(back?.title, '老友');
  assert.equal(filterCandidates([back], { favoriteSongs: favorites }).length, 1);
  assert.equal(filterCandidates([song('老友')], { favoriteSongs: favorites }).length, 0);
});

test('手动调整（cache/tag-overrides.json）：多推 / 少推 / 屏蔽 / 回到自然学习；乱写的标签和状态拒收；文件 0600', () => {
  const store = createOverrideStore(path.join(root, 'cache', 'tag-overrides.json'));
  assert.deepEqual(store.set('vocal:钢琴主导', 'more'), { 'vocal:钢琴主导': 'more' });
  store.set('genre:说唱', 'block');
  assert.deepEqual(store.read(), { 'vocal:钢琴主导': 'more', 'genre:说唱': 'block' });
  store.set('vocal:钢琴主导', 'auto');
  assert.deepEqual(store.read(), { 'genre:说唱': 'block' });
  assert.throws(() => store.set('mood:雨夜微醺', 'more'));
  assert.throws(() => store.set('genre:说唱', 'love'));
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  const profile = deriveTagProfile([{ type: 'favorite', song: song('钢琴', '甲'), at: ago(0) }], { tagsOf, now: NOW });
  const prefs = tagPreferences(profile, { overrides: store.read() });
  assert.equal(prefs.vocal.tags.find((t) => t.word === '钢琴主导').auto, 20);
  assert.equal(prefs.genre.tags.find((t) => t.word === '说唱').effective, null);
  assert.match(tagProfileText(profile, { overrides: store.read() }), /偏爱的标签：.*钢琴主导\(20\)[\s\S]*手动屏蔽了：说唱/);
});

test('标签定向流：按高分标签拼组合；提名只收像样的歌名，乱回空', () => {
  const profile = deriveTagProfile([{ type: 'favorite', song: song('钢琴', '甲'), at: ago(0) }], { tagsOf, now: NOW });
  const combos = topCombos(profile);
  assert.ok(combos.length >= 1);
  assert.ok(combos[0].includes('华语') && combos[0].includes('钢琴主导'));
  assert.match(nominationPrompt(combos, [song('听过的')]), /听过的—某歌手/);
  assert.deepEqual(parseNominations('{"songs":[{"title":"甲","artist":"乙"},{"title":"","artist":"丙"}]}'), [{ title: '甲', artist: '乙' }]);
  assert.deepEqual(parseNominations('oops'), []);
});

test('包 3 读写口：GET /api/taste/tags 给六维标签和打标进度；POST 改手动偏置并触发重备；乱写回 400', async (t) => {
  const express = (await import('express')).default;
  const { tasteTagRouter } = await import('../server/private-recs.js');
  let changed = 0;
  const app = express();
  app.use(express.json());
  app.use(tasteTagRouter({ onChange: () => { changed += 1; } }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const got = await (await fetch(`${base}/api/taste/tags`)).json();
  assert.deepEqual(Object.keys(got.dims), ['lang', 'era', 'genre', 'mood', 'energy', 'vocal']);
  assert.ok(Number.isFinite(got.tagging.songs));
  const post = (body) => fetch(`${base}/api/taste/tags`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const ok = await post({ tag: 'mood:温柔治愈', state: 'more' });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).overrides['mood:温柔治愈'], 'more');
  assert.equal(changed, 1);
  assert.equal((await post({ tag: 'mood:乱写', state: 'more' })).status, 400);
  assert.equal(changed, 1);
});

test('语种、年代这类大类：一次喜欢 / 不喜欢只记一半；情绪、曲风、人声编曲照旧', () => {
  const disliked = deriveTagProfile([{ type: 'dislike', song: song('电音', '乙'), at: ago(0) }], { tagsOf, now: NOW });
  assert.ok(Math.abs(tagScore(disliked, 'lang:英语') - soft(-11)) < 1e-9);
  assert.ok(Math.abs(tagScore(disliked, 'mood:燃/推进感') - soft(-22)) < 1e-9);
  const liked = deriveTagProfile([{ type: 'favorite', song: song('钢琴', '甲'), at: ago(0) }], { tagsOf, now: NOW });
  assert.ok(Math.abs(tagScore(liked, 'lang:华语') - soft(10)) < 1e-9);
  assert.ok(Math.abs(tagScore(liked, 'vocal:钢琴主导') - soft(20)) < 1e-9);
  // 听完 / 秒切这类口碑不受影响
  const heard = deriveTagProfile([{ type: 'play_completed', listenRatio: 1, song: song('钢琴', '甲'), at: ago(0) }], { tagsOf, now: NOW });
  assert.equal(tagScore(heard, 'lang:华语'), tagScore(heard, 'vocal:钢琴主导'));
});
