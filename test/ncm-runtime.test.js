import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('容器内置网易云服务只开放 Claudio 需要的九个只读接口（含本命深挖用的歌手全部歌、银幕歌词的逐字歌词）', () => {
  const { buildModuleDefs } = require('../packaging/ncm-modules.cjs');
  const defs = buildModuleDefs('/runtime/NeteaseCloudMusicApi', (file) => file);
  assert.deepEqual(defs.map((item) => item.route), [
    '/search',
    '/song/url/v1',
    '/lyric/new',
    '/lyric',
    '/simi/song',
    '/playlist/track/all',
    '/song/detail',
    '/song/wiki/summary',
    '/artist/songs',
  ]);
  assert.equal(defs.every((item) => item.module.startsWith('/runtime/NeteaseCloudMusicApi/module/')), true);
});
