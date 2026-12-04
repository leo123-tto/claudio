// 老板个人版进好友圈（事项 26）：好友数据在公用版容器里（server/public/friends.js），个人版经盒子本机的内部口去要，
// 不经 hub、不出本机。FRIENDS_URL（盒子上 http://127.0.0.1:8092）不设就整个关掉。
//
// 能跨人传的只有推荐的歌和附言：这里只把「老板要推荐的这首（歌名 / 歌手 / id / 封面）」送过去，
// 只拿回「朋友推荐给老板的歌 + 附言」。老板的口味、记忆、听歌记录一律不送。
// 广场（2026-12-04）也在公用版容器里，同样经内部口取（/owner/plaza*）。
// 朋友 / 广场推荐的歌在个人版里标 discoveryType=friend / plaza：放了 / 听完 / 跳过只按三成算进口味（profile.js），红心照旧全算。
import { randomUUID } from 'node:crypto';
import { recIntro } from './public/voice.js';
import { oneSentence } from './drive.js';
import { ttsText } from './tone.js';

const ROUTES = new Set(['code', 'add', 'remove', 'block', 'unblock', 'profile', 'recommend', 'next', 'take', 'played', 'like', 'like-song', 'unplayable',
  'plaza/post', 'plaza/remove', 'plaza/take']);

export class FriendsLinkError extends Error {
  constructor(status, body) {
    super(body?.message || '好友服务暂时连不上');
    this.status = status;
    this.body = body || { error: 'unreachable', message: this.message };
  }
}

export function createFriendsLink(baseUrl, { fetchFn = fetch, timeout = 2500 } = {}) {
  if (!baseUrl) return null;
  async function call(pathname, body) {
    let res;
    try {
      res = await fetchFn(new URL(pathname, baseUrl), {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new FriendsLinkError(503);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new FriendsLinkError(res.status, data);
    return data;
  }
  return {
    overview: () => call('/owner/overview'),
    plaza: () => call('/owner/plaza'),
    // 网页的 /api/friends/<name> 原样转过去（只认上面列的几个）
    post(name, body = {}) {
      if (!ROUTES.has(name)) throw new FriendsLinkError(404, { error: 'not_found', message: '没有这个操作' });
      return call(`/owner/${name}`, body);
    },
  };
}

// 推荐来的一首（好友 / 广场）取成可播地址：songUrl(id) 按 id 取直链（备用音源 id 也认）；取不到再 resolve(歌名 / 歌手) 搜一次。
// 放不了返回 null；网易云忙照样抛错（好友推荐不算放不了，过半小时再给）。
async function playable(song, { songUrl, resolve }) {
  let audio = await songUrl(song.id);
  if (!audio?.url) {
    const found = await resolve({ title: song.title, artist: song.artist });
    if (found?.playable && found.url) audio = found;
  }
  return audio?.url ? audio : null;
}

// 推荐来的一首做成一期（只这一首）。kind = friend（rec 是好友推荐）/ plaza（rec 是广场那条）。
// intro：好友推荐自动插队时报幕带上是谁推荐的和附言（不叫大脑）；手动点来听的不报幕。
function sharedEpisode({ kind, rec, audio, epoch, tone, drive, intro, cacheHas }) {
  const song = rec.song;
  const from = rec.from?.name || '朋友';
  const line = intro ? recIntro({ from, song, note: rec.note || '' }) : null;
  const speak = line ? (drive ? oneSentence(line.speak) : line.speak) : '';
  const id = audio.id || song.id;
  return {
    id: randomUUID(), epoch, sayWrittenAt: Date.now(),
    say: line?.say || '',
    sayTts: speak && tone ? ttsText(speak, tone) : speak,
    intent: 'recommend', reason: kind,
    voice: { status: speak ? 'pending' : 'skipped' },
    ...(kind === 'friend' ? { friendRec: { id: rec.id, from } } : { plazaPost: { id: rec.id, from } }),
    queue: [{
      type: 'song', url: cacheHas(id) ? `/media/${id}` : audio.url,
      meta: {
        id, title: song.title, artist: song.artist, lyric: '', remoteUrl: audio.url,
        discoveryType: kind, ...(kind === 'friend' ? { friendRec: rec.id } : { plazaPost: rec.id }), friendFrom: from,
        ...(song.cover || audio.cover ? { cover: song.cover || audio.cover } : {}),
        ...(audio.quality ? { quality: audio.quality } : {}),
      },
    }],
  };
}

// 自动插队：问内部口有没有该插队的好友推荐（每天 3 次、隔 10 分钟由公用版那边管），有就做成一期。
// 没有、拿不到、放不了都返回 null。
export async function buildFriendEpisode({ link, songUrl, resolve, epoch, tone = null, drive = false, cacheHas = () => false, banned = () => false, log = () => {} }) {
  if (!link) return null;
  let rec;
  try { rec = (await link.post('next')).rec; } catch { return null; }
  if (!rec?.song?.id) return null;
  // 老板说过以后不放的歌，朋友推荐了也不放（推荐人那边看到「对方放不了」）
  if (banned(rec.song)) {
    link.post('unplayable', { rec: rec.id }).catch(() => {});
    return null;
  }
  let audio;
  try {
    audio = await playable(rec.song, { songUrl, resolve });
  } catch (error) {
    log('friend-rec-busy', error.code || error.name);
    return null;
  }
  if (!audio) {
    link.post('unplayable', { rec: rec.id }).catch(() => {});
    return null;
  }
  return sharedEpisode({ kind: 'friend', rec, audio, epoch, tone, drive, intro: true, cacheHas });
}

// 点一下插队（好友推荐列表里的「听」、广场）：取歌做成一期，不报幕。放不了 / 取不到抛 FriendsLinkError 给网页看
export async function buildTakenEpisode({ link, kind, id, songUrl, resolve, epoch, cacheHas = () => false }) {
  const out = kind === 'plaza' ? await link.post('plaza/take', { id }) : await link.post('take', { rec: id });
  const rec = kind === 'plaza' ? out.post : out.rec;
  if (!rec?.song?.id) throw new FriendsLinkError(404, { error: 'not_found', message: '这条推荐不在了' });
  let audio;
  try {
    audio = await playable(rec.song, { songUrl, resolve });
  } catch {
    throw new FriendsLinkError(503, { error: 'busy', message: '这会儿取不到这首，稍后再试' });
  }
  if (!audio) {
    if (kind === 'friend') link.post('unplayable', { rec: rec.id }).catch(() => {});
    throw new FriendsLinkError(410, { error: 'unplayable', message: '这首放不了' });
  }
  return sharedEpisode({ kind, rec, audio, epoch, intro: false, cacheHas });
}
