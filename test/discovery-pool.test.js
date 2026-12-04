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
