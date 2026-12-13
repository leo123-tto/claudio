import test from 'node:test';
import assert from 'node:assert/strict';
import { nameClose, sameArtist } from '../server/artist-match.js';
import { rankHits, askedForVersion } from '../server/ncm.js';
import { matchHit } from '../server/sources.js';

test('歌手名差一个字也算同一人：记错一个字、音源登记的别名', () => {
  assert.ok(nameClose('陈发儿', '陈一发儿'));
  assert.ok(nameClose('陈发儿', '陈发发儿'));
  assert.ok(nameClose('陈一发儿', '陈发发儿'));
  assert.ok(sameArtist('陈发发儿', '陈一发儿'));
});

test('不该放宽的：3 字只差一个字、2 字名、不同姓、英文名', () => {
  assert.equal(nameClose('周杰伦', '周华伦'), false);
  assert.equal(nameClose('王菲', '王非'), false);
  assert.equal(nameClose('陈一发儿', '林一发儿'), false);
  assert.equal(nameClose('Adele', 'Adelle'), false);
  assert.equal(sameArtist('容祖儿', '陈一发儿'), false);
});

test('网易云排序和备用音源认歌都用近似歌手名；翻唱照样不顶替原唱', () => {
  const hits = [
    { id: 1, title: '童话镇（Cover 陈一发儿）', artist: '落Aki' },
    { id: 2, title: '童话镇', artist: '陈发发儿' },
  ];
  assert.deepEqual(rankHits(hits, { title: '童话镇', artist: '陈一发儿' }).map((h) => h.id), [2]);
  const alt = [
    { id: 'a', title: '童话镇', artist: '暗杠' },
    { id: 'b', title: '童话镇（总有一条蜿蜒在童话里七彩的河）', artist: '陈发发儿' },
  ];
  assert.equal(matchHit(alt, { title: '童话镇', artist: '陈发儿' })?.id, 'b');
  assert.equal(matchHit(alt, { title: '童话镇', artist: '周华伦' }), null);
});

test('听众要别人唱的版本才放翻唱', () => {
  for (const text of ['那听别人唱的版本', '有没有翻唱', '换个版本', '来个 Live 版']) assert.ok(askedForVersion(text), text);
  for (const text of ['我想听童话镇', '别的源呢', '换一首']) assert.equal(askedForVersion(text), false, text);
});
