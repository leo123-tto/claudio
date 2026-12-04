import test from 'node:test';
import assert from 'node:assert/strict';

import { collectPoolSongs } from '../server/discovery.js';

test('私有候选池：深挖、标签定向、相似延伸依次合并，排除收藏和听过的，旧池里的榜单歌丢掉', () => {
  const songs = collectPoolSongs({
    deepCuts: [{ title: '专辑曲', artist: '甲' }],
    guided: [{ title: '提名', artist: '己' }, { title: '听过', artist: '庚' }],
    similar: [
      { title: '相似', artist: '甲' },
      { title: '收藏', artist: '乙' },
    ],
    favorites: [{ title: '收藏', artist: '乙' }],
    heard: [{ title: '听过', artist: '庚' }],
    existing: [
      { title: '旧池', artist: '戊', source: 'netease-similar' },
      { title: '热歌', artist: '丙', source: 'netease-hot', lane: 'popular' },
      { title: '老歌', artist: '丁', source: 'netease-classic-zh', lane: 'classic' },
    ],
  });
  assert.deepEqual(songs.map((item) => item.title), ['专辑曲', '提名', '相似', '旧池']);
  assert.deepEqual(songs.map((item) => item.source), ['deep-cut', 'tag-guided', 'seeded', 'seeded']);
  assert.ok(songs.every((item) => item.lane === undefined));
});

test('发现池不收翻唱、男女声版、DJ 版、Live：大脑会照抄池里带「翻自」的歌名', () => {
  const songs = collectPoolSongs({
    similar: [
      { title: '好歌', artist: '甲' },
      { title: '某歌（翻自 原唱甲）', artist: '翻唱乙' },
      { title: '另一首', artist: '丙', album: '某某 Live 现场' },
    ],
    deepCuts: [{ title: '潜规则 【男版】', artist: '丁' }, { title: '专辑好歌', artist: '戊' }],
  });
  assert.deepEqual(songs.map((song) => song.title), ['专辑好歌', '好歌']);
});

test('「歌名-原唱」式翻唱认得出；歌手本人、带空格的副标题不误伤', async () => {
  const { isCoverTitle } = await import('../server/ncm.js');
  assert.equal(isCoverTitle('怎么了-周兴哲', 'Jason维维'), true);
  assert.equal(isCoverTitle('十年－陈奕迅', '某翻唱'), true);
  assert.equal(isCoverTitle('后来 (原唱：刘若英)', '某翻唱'), true);
  assert.equal(isCoverTitle('怎么了-周兴哲', '周兴哲'), false);
  assert.equal(isCoverTitle('Meant To Be - 命中注定', 'Arc North'), false);
  assert.equal(isCoverTitle('夜空中最亮的星', '逃跑计划'), false);
  assert.equal(isCoverTitle('Love Story', 'Taylor Swift'), false);
});

test('口水歌 / 同人改编 / 群像合唱不进池：主力位只留正经原唱', async () => {
  const { isJunkSong } = await import('../server/discovery.js');
  const junk = [
    { title: '怎么了-周兴哲', artist: 'Jason维维' },
    { title: '过情关《甄嬛传》原创后妃群像', artist: '甲 / 乙 / 丙 / 丁 / 戊' },
    { title: '这一秒只想在爱里沉溺（治愈《恋愛の資格》日语念白-溯 (Reverse).feat', artist: '某人' },
    { title: '薛桐角色曲--笼中狮-独白版 定稿', artist: '某工作室' },
    { title: '晴天 (DJ版)', artist: '某DJ' },
    { title: '起风了 抖音热门', artist: '某人' },
    { title: '某歌 0.8x', artist: '某人' },
    { title: '五人合唱', artist: 'A / B / C / D / E' },
  ];
  for (const song of junk) assert.equal(isJunkSong(song), true, song.title);
  for (const song of [{ title: '贪图', artist: '蔡健雅' }, { title: '光年之外', artist: 'G.E.M.邓紫棋' }, { title: '이 별로부터', artist: 'IU' }, { title: 'Something Just Like This', artist: 'The Chainsmokers / Coldplay' }]) {
    assert.equal(isJunkSong(song), false, song.title);
  }
  const songs = collectPoolSongs({ similar: [...junk, { title: '贪图', artist: '蔡健雅' }] });
  assert.deepEqual(songs.map((s) => s.title), ['贪图']);
});
