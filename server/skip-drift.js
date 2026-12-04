// 连着切歌时当场纠偏（2026-12 按评审加）：最近两首都是没听几秒就切掉、而且是同一类（同语种或同一档快慢），
// 下一期就换方向，缓冲里还没放的同类节目作废重备。以前只按歌手各扣 25 分、半衰期 60 天，
// 他连切两首英文快歌，下一期照样推第三位英文快歌歌手。
// 只看事件日志，不存状态：他听完一首，最近两首就不再都是秒切，纠偏自动解除。
import { isFillerEvent, isFriendEvent } from './profile.js';

const QUICK = (event) => Number(event.listenedSec) < 20 || Number(event.listenRatio) < 0.2;
export const DRIFT_WINDOW_MS = 30 * 60_000;

const HIGH = /摇滚|金属|朋克|电子|电音|舞曲|说唱|嘻哈|hip.?hop|rap|edm|dance|rock|metal|punk|trap|drum/i;
const LOW = /民谣|轻音乐|纯音乐|钢琴|古典|新世纪|爵士|氛围|ambient|lo-?fi|folk|jazz|piano|classical|acoustic|抒情|慢/i;

// 语种：先看网易云曲风 / 语种标签，没有再看字。
export function languageOf(song = {}) {
  const tags = String(song.genre || '');
  if (/粤语/.test(tags)) return '粤语';
  if (/日语|日本|J-?pop/i.test(tags)) return '日语';
  if (/韩语|韩国|K-?pop/i.test(tags)) return '韩语';
  if (/欧美|英语|英文/.test(tags)) return '英文';
  if (/华语|国语|中文/.test(tags)) return '华语';
  const text = `${song.title || ''} ${song.artist || ''}`;
  if (/[぀-ヿ]/.test(text)) return '日语';
  if (/[가-힯]/.test(text)) return '韩语';
  if (/[一-鿿]/.test(text)) return '';
  return /[A-Za-z]/.test(text) ? '英文' : '';
}

export function energyOf(song = {}) {
  const tags = String(song.genre || '');
  if (HIGH.test(tags)) return '快';
  if (LOW.test(tags)) return '慢';
  return '';
}

const LANG_HINT = { 英文: '英文歌', 日语: '日语歌', 韩语: '韩语歌', 粤语: '粤语歌', 华语: '华语歌' };

// 他平时主要听的语种（最近听完的歌里最多的那种）：秒切两首这种语种不算「语种不对」，只看快慢
export function dominantLanguage(events = [], { lookup = () => ({}) } = {}) {
  const counts = new Map();
  for (const event of events) {
    if (event?.type !== 'play_completed' || !event.song?.title || isFillerEvent(event) || isFriendEvent(event)) continue;
    const language = languageOf({ ...event.song, ...lookup(event.song) }) || '华语';
    counts.set(language, (counts.get(language) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || '华语';
}

// 最近两首（不算垫场歌和朋友推荐）是不是都在 30 分钟内秒切、同一类。lookup：补年份曲风（factStore）。
// dominant：他平时主要听的语种，两首都是这种时不按语种纠偏（不然会把他的主食全扔掉）。
export function skipDrift(events = [], { now = Date.now(), lookup = () => ({}), dominant = '华语' } = {}) {
  const outcomes = [];
  for (let i = events.length - 1; i >= 0 && outcomes.length < 2; i -= 1) {
    const event = events[i];
    if (!event?.song?.title || !['skip', 'play_completed'].includes(event.type)) continue;
    if (isFillerEvent(event) || isFriendEvent(event)) continue;
    if (now - Date.parse(event.at) > DRIFT_WINDOW_MS) break;
    outcomes.push(event);
  }
  if (outcomes.length < 2 || !outcomes.every((event) => event.type === 'skip' && QUICK(event))) return null;
  const songs = outcomes.reverse().map((event) => ({ ...event.song, ...lookup(event.song) }));
  const [a, b] = songs.map((song) => ({ language: languageOf(song), energy: energyOf(song) }));
  const language = a.language && a.language === b.language && a.language !== dominant ? a.language : '';
  const energy = a.energy && a.energy === b.energy ? a.energy : '';
  return { songs, language, energy, at: outcomes[outcomes.length - 1].at };
}

// 给选歌那一步的一句话（放提示词末尾）
export function driftText(drift) {
  if (!drift) return '';
  const names = drift.songs.map((song) => `《${song.title}》`).join('、');
  const what = [drift.language ? `都是${LANG_HINT[drift.language] || drift.language}` : '', drift.energy ? `都偏${drift.energy}` : ''].filter(Boolean).join('、');
  const away = [drift.language ? `这一期别选${LANG_HINT[drift.language] || drift.language}` : '', drift.energy ? `换成节奏${drift.energy === '快' ? '慢一点、轻一点' : '有推进感一点'}的` : ''].filter(Boolean).join('，');
  return `## 当场纠偏\n他刚才没听几秒就连着切掉了 ${names}${what ? `（${what}）` : ''}，说明现在不想要这个方向。${away || '这一期明显换个方向（语种、年代或快慢至少换一样）'}。`;
}

// 缓冲里这一期是不是和他刚切掉的同一类（要作废重备）
export function sameDirection(songs = [], drift) {
  if (!drift || (!drift.language && !drift.energy)) return false;
  return songs.some((song) => (drift.language && languageOf(song) === drift.language) || (drift.energy && energyOf(song) === drift.energy));
}
