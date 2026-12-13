// 通用 Vera 语音短句兜底包（个人版冷启兜底 + 公用版 5090 休眠兜底共用）。
// 离线用 5090 Fish Drama 3（claudio 音色）预先合成 26 条短句放进 web/voice-pack/*.mp3，
// 配合静态强缓存（?v=1, immutable），0 算力成本、0 等待时间，让 5090 未就绪时依然有真实温润的 Vera 人声。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const VOICE_PACK_VERSION = 1;

const BEIJING_OFFSET_MS = 8 * 3600_000;

export const VOICE_PACK_LINES = [
  // 清晨 / 早上（北京时间 05:00–11:59）
  { id: 'morning-1', category: 'morning', style: '[bright, fresh morning radio host, light and crisp, gentle energy]', text: '早安，新的一天开始了，我先放一首轻松的陪你醒醒神。' },
  { id: 'morning-2', category: 'morning', style: '[bright, fresh morning radio host, light and crisp, gentle energy]', text: '早上好，先听点舒服的，慢慢进入状态。' },
  { id: 'morning-3', category: 'morning', style: '[bright, fresh morning radio host, light and crisp, gentle energy]', text: '早，外面的节奏再快，耳机里先留一点慢的给你。' },

  // 午间 / 下午（北京时间 12:00–17:59）
  { id: 'afternoon-1', category: 'afternoon', style: '[warm, relaxed radio host, natural and easygoing]', text: '午安，歇一会儿吧，这首放给你垫垫背景。' },
  { id: 'afternoon-2', category: 'afternoon', style: '[warm, relaxed radio host, natural and easygoing]', text: '下午好，干活或者发呆都行，歌我来帮你接上。' },
  { id: 'afternoon-3', category: 'afternoon', style: '[warm, relaxed radio host, natural and easygoing]', text: '午后的光最适合听点不吵的，来听这首。' },

  // 傍晚 / 夜晚（北京时间 18:00–22:59）
  { id: 'evening-1', category: 'evening', style: '[warm, relaxed evening radio host, unhurried, slightly lazy and smooth]', text: '晚上好，辛苦一天了，先靠着听首歌松口气。' },
  { id: 'evening-2', category: 'evening', style: '[warm, relaxed evening radio host, unhurried, slightly lazy and smooth]', text: '傍晚收工了吧，这首接上，慢慢把今天放下来。' },
  { id: 'evening-3', category: 'evening', style: '[warm, relaxed evening radio host, unhurried, slightly lazy and smooth]', text: '夜色下来了，我挑了首顺耳的陪你待一会儿。' },

  // 深夜 / 晚安（北京时间 23:00–04:59）
  { id: 'night-1', category: 'night', style: '[soft, low, gentle late-night radio host, slow and calm]', text: '这么晚还没睡呀，声音调轻一点，我陪你听这首。' },
  { id: 'night-2', category: 'night', style: '[soft, low, gentle late-night radio host, slow and calm]', text: '深夜适合安静一点的歌，别急，慢慢听。' },
  { id: 'night-3', category: 'night', style: '[soft, low, gentle late-night radio host, slow and calm]', text: '夜深了，听完这首早点休息，晚安。' },
  { id: 'night-4', category: 'night', style: '[soft, low, gentle late-night radio host, slow and calm]', text: '晚安，剩下的夜就交给音乐吧。' },

  // 换首继续 / 自动续播
  { id: 'next-1', category: 'next', style: '[warm, relaxed radio host, natural and easygoing]', text: '接着往下听，换一首换个气口。' },
  { id: 'next-2', category: 'next', style: '[warm, relaxed radio host, natural and easygoing]', text: '下一首接上，听听合不合你胃口。' },
  { id: 'next-3', category: 'next', style: '[warm, relaxed radio host, natural and easygoing]', text: '这首放完，我给你接了首顺耳的。' },
  { id: 'next-4', category: 'next', style: '[warm, relaxed radio host, natural and easygoing]', text: '继续放着，不打扰你，喜欢就点个红心。' },
  { id: 'next-5', category: 'next', style: '[warm, relaxed radio host, natural and easygoing]', text: '再来一首，节奏刚刚好。' },
  { id: 'next-6', category: 'next', style: '[warm, relaxed radio host, natural and easygoing]', text: '顺着刚才的感觉，下一首来了。' },

  // 点歌 / 找歌回应
  { id: 'req-1', category: 'request', style: '[warm, relaxed radio host, natural and easygoing]', text: '收到，这就把歌给你接上。' },
  { id: 'req-2', category: 'request', style: '[warm, relaxed radio host, natural and easygoing]', text: '好嘞，我这就放给你听。' },
  { id: 'req-3', category: 'request', style: '[warm, relaxed radio host, natural and easygoing]', text: '明白，挑好了，直接开放。' },
  { id: 'req-4', category: 'request', style: '[warm, relaxed radio host, natural and easygoing]', text: '稍等一下，歌已经找好了，这就来。' },

  // 广场提示
  { id: 'plaza-1', category: 'plaza', style: '[warm, relaxed radio host, natural and easygoing]', text: '广场上有人推荐了首歌，要听吗？' },

  // 好友推荐兜底
  { id: 'friend-1', category: 'friend', style: '[warm, relaxed radio host, natural and easygoing]', text: '有朋友给你推荐了首歌，我这就放上。' },
  { id: 'friend-2', category: 'friend', style: '[warm, relaxed radio host, natural and easygoing]', text: '朋友挑了首歌给你，听听看合不合心意。' },
];

export function welcomeCategoryFor(at = Date.now()) {
  const hour = new Date(at + BEIJING_OFFSET_MS).getUTCHours();
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 18) return 'afternoon';
  if (hour >= 18 && hour < 23) return 'evening';
  return 'night';
}

export function createVoicePack({
  dir,
  urlPrefix = '/voice-pack',
  version = '',
  lines = VOICE_PACK_LINES,
} = {}) {
  const byCategory = new Map();
  const byId = new Map();
  const lastPicked = new Map(); // `${key}:${category}` -> last clip id

  function scan() {
    byCategory.clear();
    byId.clear();
    if (!dir || !fs.existsSync(dir)) return;
    for (const item of lines) {
      const filePath = path.join(dir, `${item.id}.mp3`);
      if (!fs.existsSync(filePath)) continue;
      let buf = null;
      try { buf = fs.readFileSync(filePath); } catch { buf = null; }
      if (!buf || buf.length < 100) continue;
      const v = version || crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
      const entry = {
        ...item,
        filePath,
        url: `${urlPrefix}/${item.id}.mp3?v=${v}`,
      };
      byId.set(item.id, entry);
      if (!byCategory.has(item.category)) byCategory.set(item.category, []);
      byCategory.get(item.category).push(entry);
    }
  }
  scan();

  function pick(category, { at = Date.now(), key = 'global', rand = Math.random } = {}) {
    const resolved = category === 'welcome' ? welcomeCategoryFor(at) : category;
    let pool = byCategory.get(resolved) || [];
    if (!pool.length && resolved !== 'next') pool = byCategory.get('next') || [];
    if (!pool.length) return null;
    const memKey = `${key}:${resolved}`;
    const prev = lastPicked.get(memKey);
    const choices = pool.length > 1 && prev ? pool.filter((item) => item.id !== prev) : pool;
    const picked = choices[Math.floor(rand() * choices.length)] || choices[0];
    if (picked) {
      lastPicked.set(memKey, picked.id);
      if (lastPicked.size > 1000) lastPicked.delete(lastPicked.keys().next().value);
    }
    return picked || null;
  }

  function audioBuffer(id) {
    const entry = byId.get(id);
    if (!entry) return null;
    try { return fs.readFileSync(entry.filePath); } catch { return null; }
  }

  return {
    get size() { return byId.size; },
    has: (id) => byId.has(id),
    get: (id) => byId.get(id) || null,
    pick,
    audioBuffer,
    rescan: scan,
  };
}

// 个人版冷启兜底：5090 语音档尚未热起时，先用预合成通用 Vera 短句顶上，不让老板白等；
// 同时后台按不抢占规则唤醒 5090，一两首歌后自动切回现场口播。
export function applyPersonalColdFallback(ep, { voicePack, isFirst = false, at = Date.now() } = {}) {
  if (!ep || !ep.say || ep.muted || ep.voice?.status === 'ready') return ep;
  const clip = voicePack?.pick?.(isFirst ? 'welcome' : 'next', { at, key: 'owner' });
  if (!clip) return ep;
  const nonTts = (ep.queue || []).filter((item) => item.type !== 'tts');
  return {
    ...ep,
    say: clip.text,
    voice: { status: 'ready', fallback: true },
    queue: [{ type: 'tts', url: clip.url, text: clip.text }, ...nonTts],
  };
}
