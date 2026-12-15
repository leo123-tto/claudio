// 公用版 HTTP 路由。只开这里列出来的接口——个人版的设置、设备、记忆、小智、代理一个都不挂。
// 进门靠设备令牌（httpOnly cookie），每个请求都去 hub 核一次（缓存几秒）。
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createCompressionMiddleware } from '../http-compress.js';
import { applyStaticCacheHeaders, createWebAssets } from '../static-cache.js';
import { BrainBusyError, publicTone, relationStage } from './brain.js';
import { NcmBusyError, toHttps } from './ncm-public.js';
import { askedForVersion } from '../ncm.js';
import { HubError } from './hub-client.js';
import { createMediaProxy } from './media.js';
import { createMixer, shuffle, songKey } from './mix.js';
import { createVoice, introLine, recIntro, PLAZA_ASK } from './voice.js';
import { createRecommender, matchFriend, mountFriendRoutes, parseRecText } from './friends-routes.js';
import { FriendError } from './friends.js';
import { oneSentence } from '../drive.js';
import { readToneExtension } from '../tone.js';
import { isLevel } from '../quality-levels.js';
import { TALK_LEVELS, applyTalk, createTalkTracker, effectiveTalk, hourKeyOf, speakReasons, talkAck, talkFromText } from '../talk.js';
import { appVersion } from '../version.js';
import { chatWhen } from '../chat-mode.js';
import { config } from '../config.js';
import { KIND_LABEL, NOTE_KINDS, buildNote, mergeInferredNotes, patchNote, pickMentionable, validateMemoryRef } from '../notebook.js';
import { SAFE_PODCAST_ID, podcastScheduleNote } from '../podcasts.js';
import { mountDramaRoutes } from '../dramas.js';
import { createPodcastStats, PODCAST_BEACON_EVENTS } from './podcast-stats.js';

const COOKIE = 'dj_dev';
// 申请凭据：申请时 hub 发的一次性凭据，只放在申请人这个浏览器的 httpOnly cookie 里；批准后换成设备
const CLAIM_COOKIE = 'dj_claim';
const CLAIM_MAX_AGE = 60 * 24 * 3600;
const BEIJING = 8 * 3600_000;
// 账号面板里的设置、有声剧进度与当日借用点歌计数：清空电台记忆时留着（停用/删除成员时随目录整块删）
const SETTING_KEYS = ['quality', 'adult', 'talk', 'borrow', 'dramaProgress'];

// 音质：网页每次请求带上这台设备在音质菜单里选的档（已含卡顿自动降档，见 web/public.js），谁都能选高档（没绑定的用运营者配置的默认音源，
// 2026-11-24 协调方定：放开）。没带就是默认：绑了网易云的会员要无损（只到 CD 级，见 ncm-public.js 的 songUrl），以前在账号面板选过
// 「流畅」的和其余的人 320k。没有这档网易云自己降。旧网页带 smooth:true / q=exhigh，照旧当 320k。
export function qualityFor(memory, cookie, asked = '') {
  if (asked === true) return 'exhigh';
  if (isLevel(asked)) return asked;
  return cookie && memory?.account?.vip && memory?.quality !== 'smooth' ? 'lossless' : 'exhigh';
}
// 请求里要的档：新网页带 quality，旧网页带 smooth
export function askedLevel(source = {}) {
  if (isLevel(source.quality)) return source.quality;
  if (isLevel(source.q)) return source.q;
  return source.smooth === true || source.smooth === '1' ? 'exhigh' : '';
}

// 浏览器直接去音乐 CDN 取（国内 CDN 首字节几十毫秒；经家里盒子和 Cloudflare 隧道要绕美国，1–2 秒、带宽忽高忽低）。
// 只给 https 直链（不带 cookie）；直链失效或放不了，网页再退回同源 /media 代理
export function directUrl(url) {
  const text = toHttps(url);
  return /^https:\/\/[\w.-]+(:\d+)?\//.test(text) && text.length < 2000 ? text : '';
}

// 封面只认网易云图床的 https 地址
export function safeCover(url) {
  const text = String(url || '');
  return /^https:\/\/p\d+\.music\.126\.net\/[\w\-./=]+$/.test(text) && text.length < 300 ? text : '';
}

// 歌 id：网易云是纯数字；网易云没有、从备用音源来的是「2–4 个小写字母 + 数字」
export const SONG_ID = /^(\d{1,15}|[a-z]{2,4}\d{1,20})$/;
export function parseSongId(value) {
  const text = String(value ?? '');
  if (!SONG_ID.test(text)) return 0;
  return /^\d+$/.test(text) ? Number(text) : text;
}

export function songView(song) {
  return {
    id: song.id, title: song.title, artist: song.artist, url: `/media/${song.id}`, duration: song.duration || 0,
    level: song.level || '', bitrate: song.bitrate || 0, gain: song.gain ?? null, cover: song.cover || '',
    ...(song.quality ? { quality: song.quality } : {}),
    ...(directUrl(song.url) ? { direct: directUrl(song.url) } : {}),
  };
}
const COOKIE_MAX_AGE = 400 * 24 * 3600; // 浏览器允许的上限
const HEARTBEAT_TTL = 70_000;

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function deviceLabel(ua) {
  const s = String(ua || '');
  const os = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android'
    : /Mac OS X/.test(s) ? 'Mac' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : '设备';
  const browser = /MicroMessenger/.test(s) ? '微信' : /Edg\//.test(s) ? 'Edge' : /Chrome\//.test(s) ? 'Chrome'
    : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : '';
  return [os, browser].filter(Boolean).join(' · ');
}

// cloudflared 在本机转发，所以只有对端是本机时才信 CF-Connecting-IP
export function clientIp(req) {
  const peer = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  const local = peer === '127.0.0.1' || peer === '::1';
  return (local && String(req.headers['cf-connecting-ip'] || '').trim()) || peer || '-';
}

export function createFailLimiter({ max = 10, windowMs = 10 * 60_000, now = () => Date.now() } = {}) {
  const hits = new Map();
  return {
    blocked(ip) {
      const list = (hits.get(ip) || []).filter((t) => now() - t < windowMs);
      hits.set(ip, list);
      return list.length >= max;
    },
    fail(ip) {
      const list = (hits.get(ip) || []).filter((t) => now() - t < windowMs);
      list.push(now());
      hits.set(ip, list);
      if (hits.size > 5000) hits.delete(hits.keys().next().value);
    },
  };
}

const REASONS = {
  link_used: '这个邀请链接已经用过了。换台设备的话，在已登录的设备上点「添加设备」拿配对码。',
  claim_expired: '批准后 30 天内没来，自动进入已失效。找站长要一个邀请链接。',
  link_expired: '邀请链接过期了，找发链接的人要一个新的。',
  invalid: '链接或配对码不对。',
  device_limit: '设备数已满，先在已登录的设备上退出一台。',
  disabled: '这个账号已停用。',
  expired: '这个账号已到期，找发链接的人续期。',
  quota: '今天的次数用完了，明天再来。',
  rate_limit: '今天申请次数太多了，明天再试。',
  hub_unreachable: '后台暂时连不上，稍后再试。',
};

function sendError(res, error) {
  if (error instanceof HubError) {
    const status = error.status >= 400 && error.status < 600 ? error.status : 500;
    return res.status(status).json({ error: error.reason, message: REASONS[error.reason] || '请求没成功' });
  }
  if (error instanceof BrainBusyError || error instanceof NcmBusyError || error?.code === 'PODCAST_BUSY') {
    return res.status(503).json({ error: 'busy', message: error.message });
  }
  return res.status(500).json({ error: 'server_error', message: '出了点问题，稍后再试' });
}

export function createPublicApp({
  hub,
  ncm,
  brain,
  members,
  webRoot,
  cookieSecure = true,
  applyOrigins = [],
  turnstileSecret = '',
  turnstileSiteKey = '',
  maxListeners = 8,
  borrowDailyLimit = 8, // 未绑定网易云的成员每天借用运营者默认音源搜歌/点歌上限（0 = 不限；自动续播不限）
  freeChartId = '3778678',
  ttsUrl = '',
  ttsWake = false, // 5090 整卡空闲且距上次冷启 >30 分钟时异步发不抢占预热（server/public/index.js 默认 1 开）
  voicePack = null, // 离线预合成通用 Vera 短句包（server/voice-pack.js）；5090 休眠时零延迟兜底
  toneExtension = readToneExtension, // 本容器数据目录里的本地语气扩展（没有文件就没有这个开关）；测试可以换掉
  voiceOptions = {},
  friends = null, // 好友互荐的存储（friends.js）；不给就不开这个功能
  friendWords = () => [], // 附言 / 昵称的本地敏感词表（数据目录里，不进仓库）
  plaza = true, // 广场（PUBLIC_PLAZA=0 关）；要先开好友
  podcasts = null, // 每周听讲只读源（本地 store 或 8099 远端只读客户端）；不给就不开听讲（404）
  dramas = null, // 有声剧源（二期按成员授权开启；默认关闭，接口一律回 404 不存在）
  podcastStats = null, // 听讲匿名里程碑聚合统计（podcasts-stats.json，不落个人明细、不扣额度）
  ownerName = '站长',
  fetchFn = fetch,
  log = () => {},
  now = () => Date.now(),
}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  const failLimiter = createFailLimiter({ now });
  const applyLimiter = createFailLimiter({ max: 10, windowMs: 3600_000, now });
  const beaconLimiter = createFailLimiter({ max: 30, windowMs: 10 * 60_000, now });
  const listeners = new Map(); // memberId -> { deviceId, at }
  const qrKeys = new Map(); // memberId -> { key, at }
  const media = createMediaProxy({ ncm, members, qualityFor, fetchFn, now, log });
  const mixer = createMixer({ ncm, brain, members, qualityFor, log, now });
  const voice = createVoice({ ttsUrl, wake: ttsWake, voicePack, fetchFn, now, log, ...voiceOptions });
  const podStats = podcastStats || (podcasts ? createPodcastStats({ now }) : null);
  const recommendFriend = friends ? createRecommender({ friends, words: friendWords, brain, log }) : null;
  const talkers = new Map(); // memberId -> 上一次开口的记录（只在内存里，每位朋友各一份）
  const talkerOf = (id) => {
    if (!talkers.has(id)) {
      if (talkers.size > 500) talkers.delete(talkers.keys().next().value);
      talkers.set(id, createTalkTracker());
    }
    return talkers.get(id);
  };
  // 这位朋友自己打开了本地语气扩展才有；驾驶模式永远不用
  const adultExtension = (mem, drive = false) => (!drive && mem?.adult === true ? toneExtension() : null);

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Strict-Transport-Security': 'max-age=15552000',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; img-src 'self' data: https://*.music.126.net; media-src 'self' blob: https:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    });
    next();
  });
  app.use(createCompressionMiddleware());
  app.use(express.json({ limit: '16kb' }));

  const setDeviceCookie = (res, token) => {
    res.append('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax${cookieSecure ? '; Secure' : ''}`);
  };
  const clearDeviceCookie = (res) => {
    res.append('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${cookieSecure ? '; Secure' : ''}`);
  };
  const setClaimCookie = (res, claim) => {
    res.append('Set-Cookie', `${CLAIM_COOKIE}=${encodeURIComponent(claim)}; Path=/api; Max-Age=${CLAIM_MAX_AGE}; HttpOnly; SameSite=Strict${cookieSecure ? '; Secure' : ''}`);
  };
  const clearLegacyClaimCookie = (res) => {
    res.append('Set-Cookie', `${CLAIM_COOKIE}=; Path=/api/claim; Max-Age=0; HttpOnly; SameSite=Strict${cookieSecure ? '; Secure' : ''}`);
  };
  const clearClaimCookie = (res) => {
    res.append('Set-Cookie', `${CLAIM_COOKIE}=; Path=/api; Max-Age=0; HttpOnly; SameSite=Strict${cookieSecure ? '; Secure' : ''}`);
    clearLegacyClaimCookie(res);
  };

  // ---- 申请（也可以从 PUBLIC_APPLY_ORIGINS 里的站点跨域提交）----
  const corsApply = (req, res) => {
    const origin = String(req.headers.origin || '');
    if (applyOrigins.includes(origin)) {
      res.set({ 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' });
    }
  };
  app.options('/api/apply', (req, res) => { corsApply(req, res); res.sendStatus(204); });
  app.get('/api/apply/config', (req, res) => { corsApply(req, res); res.json({ turnstileSiteKey }); });
  app.post('/api/apply', async (req, res) => {
    corsApply(req, res);
    const ip = clientIp(req);
    if (applyLimiter.blocked(ip)) return res.status(429).json({ error: 'rate_limit', message: REASONS.rate_limit });
    applyLimiter.fail(ip);
    const { name, note, wechat, turnstileToken } = req.body || {};
    if (!String(name || '').trim() || !String(note || '').trim()) {
      return res.status(400).json({ error: 'invalid', message: '称呼和说明都要填' });
    }
    if (turnstileSecret) {
      const form = new URLSearchParams({ secret: turnstileSecret, response: String(turnstileToken || ''), remoteip: ip });
      const ok = await fetchFn('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form })
        .then((r) => r.json()).then((d) => d?.success === true).catch(() => false);
      if (!ok) return res.status(400).json({ error: 'captcha', message: '人机校验没通过，刷新再试' });
    }
    try {
      const out = await hub.apply({ name, note, wechat, ip });
      log('apply', out.id);
      // 别的站点上的表单跨域提交存不进本站 cookie：那边照旧等邀请链接
      const crossSite = applyOrigins.includes(String(req.headers.origin || ''));
      if (out.claim && !crossSite) setClaimCookie(res, out.claim);
      res.json({ ok: true, pending: Boolean(out.claim) && !crossSite });
    } catch (error) { sendError(res, error); }
  });

  async function redeemClaimToken(req, res, claim, { fromLegacyPath = false } = {}) {
    const ip = clientIp(req);
    if (failLimiter.blocked(ip)) return { httpStatus: 429, body: { error: 'rate_limit', message: '试错太多次了，10 分钟后再来' } };
    try {
      const out = await hub.redeemClaim(claim, deviceLabel(req.headers['user-agent']));
      if (out.status !== 'approved') {
        // 待审期间续期 cookie（避免第 31 天后才批准时浏览器 60 天 cookie 先于 hub 30 天窗口失效）；
        // 若经旧路径 /api/claim 带着老 cookie 进来，顺手迁到 Path=/api 并清掉旧路径 cookie
        if (out.status === 'pending') {
          if (fromLegacyPath) clearLegacyClaimCookie(res);
          setClaimCookie(res, claim);
        }
        return { httpStatus: 200, body: { status: out.status } };
      }
      setDeviceCookie(res, out.device_token);
      clearClaimCookie(res);
      log('claim', out.member.id);
      return { httpStatus: 200, body: { status: 'entered', name: out.member.name }, deviceToken: out.device_token, member: out.member };
    } catch (error) {
      if (error instanceof HubError && ['invalid', 'claim_used', 'claim_expired'].includes(error.reason)) {
        // 凭据用过（另一个标签页已经进了）/ 过期 / 无效：只清凭据，设备 cookie 不动
        clearClaimCookie(res);
        if (error.reason === 'invalid') failLimiter.fail(ip);
        return { httpStatus: 200, body: { status: error.reason === 'claim_expired' ? 'expired' : 'none', message: error.reason === 'claim_expired' ? REASONS.claim_expired : '' } };
      }
      // 停用 / 到期 / 设备满这类：凭据原样留着不动（站长处理好再刷新还能进），把原因说出来
      if (error instanceof HubError && error.status === 403) {
        return { httpStatus: 200, body: { status: 'blocked', message: REASONS[error.reason] || '暂时进不去' } };
      }
      throw error;
    }
  }

  // 申请人回来看：没凭据 none；还在等 pending；没通过 rejected；批准了就把这台绑成设备、凭据作废（entered）
  app.post('/api/claim', async (req, res) => {
    const claim = parseCookies(req.headers.cookie)[CLAIM_COOKIE];
    if (!claim) return res.json({ status: 'none' });
    try {
      const out = await redeemClaimToken(req, res, claim, { fromLegacyPath: true });
      return res.status(out.httpStatus).json(out.body);
    } catch (error) { sendError(res, error); }
  });

  // ---- 进门：邀请链接 / 配对码 ----
  app.post('/api/join', async (req, res) => {
    const ip = clientIp(req);
    if (failLimiter.blocked(ip)) return res.status(429).json({ error: 'rate_limit', message: '试错太多次了，10 分钟后再来' });
    try {
      const out = await hub.redeemLink(String(req.body?.token || ''), deviceLabel(req.headers['user-agent']));
      setDeviceCookie(res, out.device_token);
      log('join', out.member.id);
      res.json({ ok: true, name: out.member.name });
    } catch (error) {
      if (error instanceof HubError && error.status === 403) failLimiter.fail(ip);
      sendError(res, error);
    }
  });

  app.post('/api/pair/redeem', async (req, res) => {
    const ip = clientIp(req);
    if (failLimiter.blocked(ip)) return res.status(429).json({ error: 'rate_limit', message: '试错太多次了，10 分钟后再来' });
    try {
      const out = await hub.pairRedeem(String(req.body?.code || ''), deviceLabel(req.headers['user-agent']));
      setDeviceCookie(res, out.device_token);
      log('pair', out.member.id);
      res.json({ ok: true, name: out.member.name });
    } catch (error) {
      if (error instanceof HubError && error.status === 403) failLimiter.fail(ip);
      sendError(res, error);
    }
  });

  // ---- 以下都要已绑定的设备 ----
  async function auth(req, res, next) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return res.status(401).json({ error: 'no_device', message: '这台设备还没加入' });
    try {
      const out = await hub.verify(token);
      req.device = { token, id: out.device_id };
      req.member = out.member;
      next();
    } catch (error) {
      if (error instanceof HubError && error.status === 403) {
        clearDeviceCookie(res);
        return res.status(401).json({ error: error.reason, message: REASONS[error.reason] || '这台设备已失效' });
      }
      sendError(res, error);
    }
  }

  // 「只听剧」属拒绝型标记，必须默认拒绝（fail-closed）：无论有声剧模块是否挂载，只要 drama_only 为真值（true / 1 / "true" 等）就绝不能触碰电台、听讲与默认音源；
  // 放行型标记 hasDramaAccess 严格只认布尔 m.drama === true（hub 侧设 drama_only=true 时已强制落库 drama=true），缺失或非布尔一律拒访
  const isDramaOnly = (m) => Boolean(m?.drama_only);
  const hasDramaAccess = (m) => Boolean(dramas && m && typeof m === 'object' && m.drama === true);
  const dramaScopeOf = (id) => crypto.createHash('sha256').update(`drama-scope:${String(id || '')}`).digest('hex').slice(0, 12);

  // 只听剧成员绝不触碰电台、听讲与网易云（统一回 404 不存在）
  function authRadio(req, res, next) {
    auth(req, res, () => {
      if (isDramaOnly(req.member)) {
        return res.status(404).json({ error: 'not_found', message: '不存在' });
      }
      return next();
    });
  }

  const beijingDay = (at = now()) => new Date(at + BEIJING).toISOString().slice(0, 10);
  const borrowUsage = (mem, at = now()) => (mem?.borrow?.day === beijingDay(at) ? Math.max(0, Number(mem.borrow.used) || 0) : 0);
  const borrowView = (memberId, mem, at = now()) => {
    const bound = members.bound(memberId);
    const limit = !bound && ncm.borrowsOwner ? Math.max(0, Number(borrowDailyLimit) || 0) : 0;
    const used = bound ? 0 : borrowUsage(mem, at);
    return {
      borrowLimit: limit,
      borrowUsed: used,
      borrowRemaining: limit > 0 ? Math.max(0, limit - used) : null,
    };
  };
  // 进大脑前同步原子预占借用额度（单线程事件循环内无 await，防并发绕过）；最后没用到借用搜歌（纯聊天或失败）立即退回
  const reserveBorrow = (memberId, cap, at = now()) => {
    if (cap <= 0) return { reserved: false, exhausted: false, day: '' };
    const day = beijingDay(at);
    const mem = members.memory(memberId);
    const used = borrowUsage(mem, at);
    if (used >= cap) return { reserved: false, exhausted: true, day };
    members.saveMemory(memberId, { ...mem, borrow: { day, used: used + 1 } });
    return { reserved: true, exhausted: false, day };
  };
  const releaseBorrow = (memberId, slot) => {
    if (!slot?.reserved) return;
    slot.reserved = false;
    const mem = members.memory(memberId);
    if (mem?.borrow?.day === slot.day && Number(mem.borrow.used) > 0) {
      members.saveMemory(memberId, { ...mem, borrow: { day: slot.day, used: Number(mem.borrow.used) - 1 } });
    }
  };

  const memberView = (m) => {
    const mem = members.memory(m.id);
    const extension = toneExtension();
    const dramaOnly = isDramaOnly(m);
    const drama = hasDramaAccess(m);
    const borrow = dramaOnly ? { borrowLimit: 0, borrowUsed: 0, borrowRemaining: null } : borrowView(m.id, mem);
    return {
      name: m.name,
      remaining: dramaOnly ? 0 : m.remaining,
      dailyTotal: dramaOnly ? 0 : m.daily_total,
      devices: m.devices,
      maxDevices: m.max_devices,
      expires: m.expires,
      bound: dramaOnly ? false : members.bound(m.id),
      // 没绑定也能点歌（用运营者配置的默认音源，见 ncm-public.js 的 owner）；只听剧成员绝不借用运营者默认音源
      canAsk: dramaOnly ? false : (members.bound(m.id) || Boolean(ncm.borrowsOwner)),
      ...borrow,
      playedCount: dramaOnly ? 0 : Math.max((mem.history || []).length, (mem.recent || []).length),
      hasChatted: dramaOnly ? false : (mem.turns || []).some((t) => t?.role === 'user'),
      nickname: dramaOnly ? '' : (mem.account?.nickname || ''),
      vip: dramaOnly ? false : Boolean(mem.account?.vip),
      // 以前账号面板选过「流畅」的，音质菜单默认 320k；现在音质记在各台设备上（见 web/public.js）
      quality: mem.quality === 'smooth' ? 'smooth' : 'lossless',
      prefs: dramaOnly ? [] : mem.prefs,
      notesCount: dramaOnly ? 0 : (mem.notes || []).filter((note) => note?.status !== 'muted').length,
      adult: dramaOnly ? false : (Boolean(extension) && mem.adult === true),
      adultLabel: dramaOnly ? null : (extension?.label || null),
      talk: effectiveTalk(mem.talk, now()),
      ...(drama ? { drama: true, dramaOnly, dramaScope: dramaScopeOf(m.id) } : (dramaOnly ? { dramaOnly: true } : {})),
    };
  };

  // ── 笔记本：每人一份结构化长期记忆（人 / 习惯 / 歌 / 事），存在各自 memory.json 的 notes 里 ──
  // 每人都只看自己的；删 = 从自己的 notes 里真删。
  // 只升不降：算出来的档和记住的比，取高的那个（算法在 brain.js 的 relationStage，两处共用）。
  // 档位名不出这个函数：接口和界面都不该看见「熟客 / 老友」这种标签。
  const relationFor = (mem) => ({ stage: relationStage(mem) });

  app.get('/api/notebook', authRadio, (req, res) => {
    const mem = members.memory(req.member.id);
    const notes = Array.isArray(mem.notes) ? mem.notes : [];
    // 关系一个字都不下发：界面不该看见档位名，更不该看见数字
    res.json({
      ok: true,
      migrated: true,
      kinds: NOTE_KINDS.map((key) => ({ key, label: KIND_LABEL[key] })),
      notes,
    });
  });

  app.post('/api/notebook', authRadio, (req, res) => {
    const note = buildNote({
      text: req.body?.text,
      quote: req.body?.quote,
      kind: req.body?.kind,
      songs: req.body?.songs,
      source: 'manual',
    });
    if (!note) return res.status(400).json({ error: 'bad_note', message: '内容太短' });
    const mem = members.memory(req.member.id);
    members.saveMemory(req.member.id, { ...mem, notes: [...(mem.notes || []), note] });
    res.json({ ok: true, note });
  });

  app.patch('/api/notebook/:id', authRadio, (req, res) => {
    const mem = members.memory(req.member.id);
    const notes = Array.isArray(mem.notes) ? mem.notes : [];
    const index = notes.findIndex((note) => note?.id === String(req.params.id));
    if (index < 0) return res.status(404).json({ error: 'not_found', message: '没找到这条' });
    const updated = patchNote(notes[index], req.body || {});
    if (!updated) return res.status(400).json({ error: 'bad_note', message: '内容太短' });
    const next = [...notes];
    next[index] = updated;
    members.saveMemory(req.member.id, { ...mem, notes: next });
    res.json({ ok: true, note: updated });
  });

  app.delete('/api/notebook/:id', authRadio, (req, res) => {
    const mem = members.memory(req.member.id);
    const notes = Array.isArray(mem.notes) ? mem.notes : [];
    const next = notes.filter((note) => note?.id !== String(req.params.id));
    if (next.length === notes.length) return res.status(404).json({ error: 'not_found', message: '没找到这条' });
    members.saveMemory(req.member.id, { ...mem, notes: next });
    res.json({ ok: true });
  });

  const modePayload = () => ({
    mode: 'public',
    features: {
      quota: true,
      history: true,
      account: true,
      drive: true,
      notebook: true,
      ...(podcasts ? { podcasts: true } : {}),
      ...(friends ? { friends: true } : {}),
      ...(friends && plaza ? { plaza: true } : {}),
      ...(config.chat.enabled ? { chatMode: true } : {}),
    },
    chat: { bed: config.chat.bed, idleMs: config.chat.idleMs },
    version: appVersion(),
  });

  // 网页（web/，和个人版同一份）先问这个：公用版只露出配额、最近听过、账号这几样，播放引擎用 public.js
  app.get('/api/mode', (_req, res) => res.json(modePayload()));

  // 公用版首屏合并接口：一次返回 mode + 登录态（me）+ 申请凭据状态（claim），避免 3 次串行跨洋 RTT；
  // 普通打开直接复用 hub.verify 5 秒缓存，不再强行 forget。
  app.get('/api/boot', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const base = modePayload();
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[COOKIE];
    if (token) {
      try {
        const out = await hub.verify(token);
        return res.json({ ...base, auth: 'ok', me: memberView(out.member) });
      } catch (error) {
        if (error instanceof HubError && error.status === 403) {
          clearDeviceCookie(res);
          if (['disabled', 'expired'].includes(error.reason)) {
            return res.json({ ...base, auth: 'error', error: error.reason, message: REASONS[error.reason] || '这台设备已失效' });
          }
        } else if (error instanceof HubError) {
          return res.json({ ...base, auth: 'error', error: error.reason, message: REASONS[error.reason] || '后台暂时连不上，稍后再试' });
        } else {
          return res.json({ ...base, auth: 'error', error: 'server_error', message: '出了点问题，稍后再试' });
        }
      }
    }
    if (req.query.skipClaim === '1') {
      return res.json({ ...base, auth: 'none', claim: { status: 'skipped' } });
    }
    const claim = cookies[CLAIM_COOKIE];
    if (!claim) return res.json({ ...base, auth: 'none', claim: { status: 'none' } });
    try {
      const out = await redeemClaimToken(req, res, claim);
      if (out.httpStatus === 429) {
        return res.json({ ...base, auth: 'none', claim: { status: 'blocked', message: out.body.message } });
      }
      if (out.body.status === 'entered' && out.deviceToken) {
        let verified = out.member;
        try { verified = (await hub.verify(out.deviceToken)).member; } catch { /* 沿用 redeem 返回的 member */ }
        return res.json({ ...base, auth: 'ok', me: memberView(verified), claimed: true });
      }
      return res.json({ ...base, auth: 'none', claim: out.body });
    } catch {
      return res.json({ ...base, auth: 'none', claim: { status: 'none' } });
    }
  });
  if (friends) mountFriendRoutes(app, { auth: authRadio, friends, recommend: recommendFriend, members, failLimiter, clientIp, words: friendWords, ownerName, plaza });
  if (friends) mountSharedPlay();

  // ---- 有声剧（按 hub 成员开关授权；凭据缺失、hub 不通、开关缺失或未开一律回 404 不存在，不泄露剧名）----
  if (dramas) {
    mountDramaRoutes(app, {
      store: dramas,
      mode: 'public',
      maxStreams: 4,
      getClientIp: clientIp,
      authorize: async (req) => {
        const token = parseCookies(req.headers.cookie)[COOKIE];
        if (!token) return null;
        try {
          const out = await hub.verify(token, { fresh: true });
          const m = out?.member;
          if (!m || typeof m.id !== 'string' || !m.id || !hasDramaAccess(m)) return null;
          return { id: m.id, name: m.name || '', member: m };
        } catch {
          return null;
        }
      },
      getProgressAdapter: (req) => {
        const mid = req.dramaActor?.id;
        if (!mid) return null;
        return {
          read: () => {
            try {
              const mem = members.memory(mid);
              return mem.dramaProgress && typeof mem.dramaProgress === 'object' ? mem.dramaProgress : {};
            } catch {
              return {};
            }
          },
          write: (all) => {
            const mem = members.memory(mid);
            members.saveMemory(mid, { ...mem, dramaProgress: all });
          },
        };
      },
      log: (line) => log('drama', line),
    });
    app.use('/api/dramas', (_req, res) => {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      res.status(404).json({ ok: false, error: 'not_found', message: '不存在' });
    });
  } else {
    app.use('/api/dramas', (_req, res) => {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      res.status(404).json({ ok: false, error: 'not_found', message: '不存在' });
    });
  }

  // ---- 每周听讲（公用版只读收听：列表、详情、章节、名词卡、论文与音频流；复用现有限流，不开试音/生成/管理/写进度）----
  if (podcasts) {
    app.get('/api/podcasts', authRadio, async (_req, res) => {
      try {
        res.setHeader('Cache-Control', 'no-store');
        if (typeof podcasts.openAudio === 'function') {
          const { episodes, upcoming, scheduleNote } = await podcasts.listPublic();
          return res.json({ ok: true, episodes, upcoming, scheduleNote: scheduleNote || podcastScheduleNote() });
        }
        const episodes = podcasts.listPublic();
        const upcoming = typeof podcasts.upcomingPublic === 'function' ? podcasts.upcomingPublic(2) : [];
        return res.json({ ok: true, episodes, upcoming, scheduleNote: podcastScheduleNote() });
      } catch (error) { sendError(res, error); }
    });

    app.get('/api/podcasts/:id', authRadio, async (req, res) => {
      const id = String(req.params.id || '');
      if (!SAFE_PODCAST_ID.test(id)) return res.status(404).json({ error: 'not_found', message: '没找到这一期听讲' });
      try {
        const episode = await podcasts.getPublic(id);
        if (!episode) return res.status(404).json({ error: 'not_found', message: '没找到这一期听讲' });
        res.setHeader('Cache-Control', 'no-store');
        return res.json({ ok: true, episode });
      } catch (error) { sendError(res, error); }
    });

    app.get('/api/podcasts/:id/audio', authRadio, async (req, res) => {
      const id = String(req.params.id || '');
      if (!SAFE_PODCAST_ID.test(id)) return res.status(404).end();
      if (typeof podcasts.openAudio === 'function') {
        return media.streamUpstream(req, res, (opts) => podcasts.openAudio(id, opts));
      }
      const file = typeof podcasts.audioPathPublic === 'function' ? podcasts.audioPathPublic(id) : null;
      if (!file) return res.status(404).end();
      return media.streamLocalFile(req, res, file);
    });

    // 听讲匿名事件打点：只收 play_start / 50% / 90% 三个里程碑，校验期数确实存在且已公开，按人限频防恶意刷写磁盘；不落个人明细、不扣每日额度；只听剧成员不触碰
    app.post('/api/podcasts/:id/beacon', authRadio, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const id = String(req.params.id || '');
      const event = String(req.body?.event || '');
      if (!SAFE_PODCAST_ID.test(id) || !PODCAST_BEACON_EVENTS.includes(event)) {
        return res.status(400).json({ error: 'invalid', message: '无效的打点参数' });
      }
      if (beaconLimiter.blocked(req.member.id)) {
        return res.status(429).json({ error: 'rate_limit', message: '打点过于频繁，稍后再试' });
      }
      beaconLimiter.fail(req.member.id);
      try {
        const episode = await podcasts.getPublic(id);
        if (!episode) return res.status(404).json({ error: 'not_found', message: '没找到这一期听讲' });
      } catch (error) {
        return sendError(res, error);
      }
      const out = podStats ? podStats.record(id, req.member.id, event) : { ok: false };
      if (!out.ok) return res.status(400).json({ error: 'invalid', message: '无效的打点参数' });
      return res.json({ ok: true });
    });
  }

  // 普通打开复用 hub 5 秒核验缓存；只有账号面板带 fresh=1 时才强行丢弃缓存核最新设备数
  app.get('/api/me', (req, res, next) => {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token && req.query.fresh === '1') hub.forget(token);
    next();
  }, auth, (req, res) => res.json(memberView(req.member)));

  app.post('/api/logout', auth, async (req, res) => {
    try { await hub.logout(req.device.token); } catch { /* 本机照样退出 */ }
    clearDeviceCookie(res);
    res.json({ ok: true });
  });

  app.post('/api/pair/create', auth, async (req, res) => {
    try {
      const out = await hub.pairCreate(req.device.token);
      res.json({ code: out.code, expires: out.expires });
    } catch (error) { sendError(res, error); }
  });

  // 同时一处在播：换设备时新设备可以接过来，旧设备下次心跳收到 409 就停
  app.post('/api/play/heartbeat', authRadio, (req, res) => {
    const mid = req.member.id;
    const t = now();
    for (const [id, v] of listeners) if (t - v.at > HEARTBEAT_TTL) listeners.delete(id);
    const cur = listeners.get(mid);
    if (cur && cur.deviceId !== req.device.id && !req.body?.takeover) {
      return res.status(409).json({ error: 'other_device', message: '你的另一台设备正在放，要在这台接着放吗？' });
    }
    if (!cur && listeners.size >= maxListeners) {
      return res.status(503).json({ error: 'busy', message: '电台这会儿人满了，过一会儿再来' });
    }
    listeners.set(mid, { deviceId: req.device.id, at: t });
    res.json({ ok: true });
  });

  app.post('/api/play/stop', authRadio, (req, res) => {
    if (listeners.get(req.member.id)?.deviceId === req.device.id) listeners.delete(req.member.id);
    res.json({ ok: true });
  });

  const hearted = (mem, id) => (mem.hearts || []).includes(id) || (mem.taste?.likeIds || []).includes(id);
  const withLiked = (mem, songs) => songs.map((song) => ({ ...song, liked: hearted(mem, song.id) }));

  async function pickSongs(candidates, { cookie, memberId, bound, level, allowVersion = false, prefetched = null }) {
    const songs = [];
    let trials = 0;
    for (const cand of candidates) {
      if (songs.length >= 2) break;
      const key = `${cand.title}|${cand.artist}`;
      let song;
      try {
        const hit = prefetched?.get(key);
        if (hit) {
          const out = await hit;
          if (out?.__err) throw out.__err;
          song = out;
        } else {
          song = await ncm.resolve(cand, { cookie, memberId, level, allowTrial: false, allowVersion });
        }
      } catch (error) {
        // 限速 / 限流时已经找到的先放，一首都没有才报忙
        if (error instanceof NcmBusyError && songs.length) break;
        throw error;
      }
      if (song.playable && !songs.some((s) => s.id === song.id)) {
        media.remember(memberId, level, song);
        songs.push(songView(song));
      } else if (song.reason === 'trial') trials += 1;
    }
    let notice = '';
    if (!songs.length) {
      if (trials) notice = bound ? '这几首要黑胶会员才能听完整版，换个说法试试？' : '这几首没登录只能听 30 秒试听，已跳过。扫码登录网易云就能放完整版（会员歌要会员）。';
      else notice = '网易云上没找到能放的版本（可能没有版权），换一首试试。';
    }
    return { songs, notice };
  }

  async function fallbackCandidates(text, memory) {
    const recent = new Set((memory.recent || []).map((s) => `${s.title}|${s.artist}`));
    return (await ncm.search(text.slice(0, 40), { limit: 10, cookie: memory.cookie, memberId: memory.memberId }))
      .filter((h) => !recent.has(`${h.title}|${h.artist}`)).slice(0, 4).map((h) => ({ title: h.title, artist: h.artist }));
  }

  // 自动续播不搜歌：绑定的人按「红心 4 : 推荐 4 : 新歌 2」混着来（见 mix.js），没绑定的从榜单里的免费歌挑（都是已知 id，只问直链）
  async function autoSongs(m, memory, cookie, asked) {
    const level = qualityFor(memory, cookie, asked);
    const playById = (song, options) => ncm.playById(song, options);
    let picked;
    if (cookie) {
      // 红心抽样一天换一次（也补上封面）
      const stale = !memory.taste?.likes?.length || !(now() - (memory.taste.at || 0) < 24 * 3600_000);
      if (stale && memory.account?.uid) {
        const taste = await ncm.taste(cookie, memory.account.uid, { memberId: m.id }).catch(() => null);
        if (taste) memory.taste = { ...taste, at: now() };
      }
      picked = await mixer.pick(m, memory, cookie, { level, playById });
    } else {
      const pool = await ncm.freeChart(freeChartId, { memberId: m.id });
      const recent = new Set((memory.recent || []).map(songKey));
      let fresh = pool.filter((s) => !recent.has(songKey(s)));
      if (!fresh.length) fresh = pool;
      picked = [];
      for (const cand of shuffle(fresh).slice(0, 4)) {
        if (picked.length >= 2) break;
        let song;
        try {
          song = await playById(cand, { cookie, memberId: m.id, level });
        } catch (error) {
          if (error instanceof NcmBusyError && picked.length) break;
          throw error;
        }
        if (song.playable) picked.push(song);
      }
    }
    for (const song of picked) media.remember(m.id, level, song);
    const songs = picked.map(songView);
    let notice = '';
    if (!songs.length) {
      notice = cookie ? '红心和推荐里这几首暂时放不了，说说想听什么？'
        : ncm.borrowsOwner ? '榜单里这几首暂时放不了，说说想听什么？' : '这会儿没有能放的免费歌，扫码绑定网易云后能放更多。';
    }
    return { songs, notice };
  }

  // 推荐来的歌（好友 / 广场）按这位朋友自己的登录态 / 档位取。放不了回 null（好友推荐标出来不再给）；
  // 网易云忙抛错，好友推荐当这次没给，过半小时再给。
  async function sharedSong(m, picked, asked) {
    const cookie = members.getCookie(m.id);
    const level = qualityFor(members.memory(m.id), cookie, asked);
    const song = await ncm.playById({ id: picked.id, title: picked.title, artist: picked.artist, duration: picked.duration, cover: picked.cover },
      { cookie, memberId: m.id, level });
    if (!song?.playable) return null;
    media.remember(m.id, level, song);
    return { ...songView({ cover: picked.cover, ...song }), asked: level };
  }
  // 好友推荐：rec 是 friends.next / take 给的那条。rec 带给前端显示「来自 XX」、红心回给推荐人
  async function friendSong(m, rec, asked) {
    try {
      const song = await sharedSong(m, rec.song, asked);
      if (!song) { friends.unplayable(m.id, rec.id); return null; }
      return { ...song, rec: { id: rec.id, from: rec.from.name, note: rec.note } };
    } catch (error) {
      log('friend-rec-skip', m.id, error.code || error.name);
      throw error;
    }
  }

  const beijingHour = () => new Date(now() + 8 * 3600_000).getUTCHours();

  // 自动接着放的报幕：先给每首一句模板（马上能念、也是大脑写不出来时的退路），再让大脑在后台换成像样的。
  // 没人在等的才让大脑写：网页说 ahead（正在放着一首，这批是提前要的）时整批都写；否则第一首（用户在等）只用模板，
  // 后面的写。大脑只在空闲时写、不扣朋友的次数（见 brain.askIdle）；驾驶模式只给第一首报一句模板。
  // 口播频率（server/talk.js）：安静 / 几乎不说时，这首不报幕——没有 say 也没有 voice，网页直接放歌。
  // P0-4：5090 未就绪时不发无效 /tts、不让前端白等 4 秒；直接挂预合成通用 Vera 短句（静态强缓存，0 等待），
  // 并按 PUBLIC_TTS_WAKE 开关异步触发低优先级不抢占预热。
  async function introduce(m, songs, { ahead = false, drive = false } = {}) {
    const at = now();
    const tone = publicTone({ at, drive });
    const level = effectiveTalk(members.memory(m.id).talk, at);
    const talker = talkerOf(m.id);
    const stamp = { at, tier: publicTone({ at }).key, hourKey: hourKeyOf(at, BEIJING) };
    const liveReady = await voice.checkLiveReady();
    if (!liveReady) voice.triggerWake();
    songs.forEach((song, i) => {
      // 好友推荐插队的歌：模板报幕带上是谁推荐的和附言（附言原样接在后面念，不进大脑）；口播频率再低也报（talk.js 的 recommended）
      const rec = song.rec ? recIntro({ from: song.rec.from, song, note: song.rec.note }) : null;
      const fallback = rec ? rec.speak : introLine(song);
      if (drive && i > 0) return;
      const why = speakReasons(level, { ...talker.context(stamp), recommended: Boolean(rec) });
      if (!why.length) { talker.markPlayed(at); return; }
      talker.markSpoken(stamp);
      song.say = rec ? rec.say : fallback;
      if (!liveReady) {
        const kind = rec ? 'friend' : (i === 0 && !ahead ? 'welcome' : 'next');
        const clip = voice.pickFallback(kind, { memberId: m.id, at });
        if (clip) {
          song.voice = clip.url;
          if (!rec) song.say = clip.text;
        } else {
          song.voice = '';
        }
        return;
      }
      if (rec || drive || (i === 0 && !ahead)) {
        song.voice = voice.request(m.id, drive ? oneSentence(fallback) : fallback, { tone });
        return;
      }
      const produce = async () => {
        if (typeof brain.askIdle !== 'function') return '';
        try {
          const memory = members.memory(m.id);
          const out = await brain.askIdle({ memory, bound: true, hour: beijingHour(), tone, intro: song, name: m.name, extension: adultExtension(memory, drive) }, { waitMs: 30_000 });
          return out?.sayTagged || '';
        } catch (error) {
          log('intro-skip', m.id, error.code || error.name);
          return '';
        }
      };
      song.voice = voice.requestIntro(m.id, { produce, fallback, tone });
    });
  }

  // 插队来听（好友推荐、广场）：歌都按这位朋友自己的登录态 / 档位取，网页拿到 { song } 排到下一首或马上插队
  function mountSharedPlay() {
    const send = (res, promise) => promise.then((out) => res.json(out)).catch((error) => {
      if (error instanceof FriendError) return res.status(error.status).json({ error: error.code, message: error.message });
      return res.status(503).json({ error: 'busy', message: '这会儿取不到这首，稍后再试' });
    });
    // 网页每分钟问一次：有该自动插队的好友推荐就给（带报幕），网页排到下一首
    app.post('/api/friends/incoming', authRadio, (req, res) => send(res, (async () => {
      const m = req.member;
      const rec = friends.next(m.id);
      if (!rec) return { song: null };
      const song = await friendSong(m, rec, askedLevel(req.body || {}));
      if (song) await introduce(m, [song], { drive: req.body?.drive === true });
      return { song };
    })()));
    // 列表里点「听」：马上插队，不报幕
    app.post('/api/friends/take', authRadio, (req, res) => send(res, (async () => {
      const rec = friends.take(req.member.id, String(req.body?.rec || ''));
      const song = await friendSong(req.member, rec, askedLevel(req.body || {}));
      if (!song) throw new FriendError('unplayable', '这首在你这边放不了', 410);
      return { song };
    })()));
    if (!plaza) return;
    app.post('/api/plaza/take', authRadio, (req, res) => send(res, (async () => {
      const post = friends.takePlaza(req.member.id, String(req.body?.id || ''));
      const song = await sharedSong(req.member, post.song, askedLevel(req.body || {}));
      if (!song) throw new FriendError('unplayable', '这首在你这边放不了', 410);
      return { song: { ...song, plaza: { id: post.id, from: post.from.name } } };
    })()));
    // 广场提示那句：整个容器只合成一次；老板那边语音不闲就 204，网页只弹字
    app.get('/api/plaza/ask', authRadio, async (_req, res) => {
      const audio = await voice.fixed(PLAZA_ASK).catch(() => null);
      if (!audio) return res.status(204).end();
      res.set({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, max-age=86400' }).send(audio);
    });
  }

  // 没说「这首」、名字也对不上好友的（「推荐给我几首……」），返回 null 照常交给大脑
  function recommendByText(m, { name, note, explicit }) {
    const reply = (say) => ({ say, songs: [], notice: '', intent: 'chat', remaining: null });
    friends.seen(m.id, m.name);
    const { hits } = matchFriend(friends.friends(m.id), name);
    if (!explicit && !hits.length) return null;
    const song = (members.memory(m.id).history || [])[0];
    if (!song) return reply('先放一首，再说推荐给谁。');
    if (!hits.length) return reply(`好友里没找到「${name}」。先在「好友」里加上 ta。`);
    if (hits.length > 1) return reply(`好友里有好几个像「${name}」的：${hits.map((f) => f.name).join('、')}。说全名？`);
    try {
      const rec = recommendFriend(m.id, hits[0].id, song, note);
      return { ...reply(`好，《${song.title}》推荐给${hits[0].name}了${rec.noteState === 'pending' ? '，附言检查过了才给 ta 看' : ''}。`), friendRec: rec };
    } catch (error) {
      return reply(error.message || '没推荐成功');
    }
  }

  app.post('/api/chat', authRadio, async (req, res) => {
    const m = req.member;
    const text = String(req.body?.text || '').trim().slice(0, 200);
    const auto = !text;
    const drive = req.body?.drive === true; // 驾驶模式：DJ 只说一句
    const asked = askedLevel(req.body || {}); // 这台设备选的音质（含卡顿自动降档）
    const chatMode = !auto && req.body?.chatMode === true && config.chat.enabled; // 聊天模式（账号面板里的开关，默认开）
    const cookie = members.getCookie(m.id);
    // 「少说点」「今天别打扰我」这类话：记下口播频率，回一句确认；不打大脑、不扣次数、不记进对话
    const talkChange = auto ? null : talkFromText(text);
    if (talkChange) {
      const mem = members.memory(m.id);
      members.saveMemory(m.id, { ...mem, talk: applyTalk(mem.talk, talkChange, { now: now(), tzOffsetMs: BEIJING }) });
      return res.json({ say: talkAck(talkChange), songs: [], notice: '', intent: 'chat', remaining: null, talk: talkChange.level });
    }
    // 「把这首推荐给小王，说……」：不打大脑、不扣次数、不记进对话
    const recText = auto || !friends ? null : parseRecText(text);
    const recReply = recText ? recommendByText(m, recText) : null;
    if (recReply) return res.json(recReply);
    // 盒子出口匿名搜索一律 405，会连累主实例：没有默认音源（没配 NCM_SHARED_URL）时，没绑定的不开放点歌，也不扣次数
    if (!auto && !cookie && !ncm.borrowsOwner) {
      return res.json({ say: '', songs: [], notice: '绑定网易云后才能点歌（右上角菜单里扫码）。不绑定也能按播放，听榜单里的免费歌。', intent: 'chat', remaining: null, needBind: true });
    }
    // 未绑定网易云的成员借用运营者默认音源搜歌/点歌设每日上限（默认 8 次，纯聊天与自动续播不限）：
    // 进大脑前同步预占 1 次防并发绕过；若最后只是纯聊天或失败，立刻退回；若已满 8 次仍照常放行进大脑，只拦借用点歌、不挡纯聊天。
    const borrowCap = !auto && !cookie && ncm.borrowsOwner ? Math.max(0, Number(borrowDailyLimit) || 0) : 0;
    if (!auto && brain.gate.full) return res.status(503).json({ error: 'busy', message: '排队的人有点多，稍后再试' });
    const borrowSlot = reserveBorrow(m.id, borrowCap);
    let borrowCommitted = false;
    try {
      const quota = borrowSlot.exhausted ? null : await hub.consume(m.id, auto ? 'song' : 'chat');
      const memory = members.memory(m.id);
      if (auto) {
        const picked = await autoSongs(m, memory, cookie, asked);
        // 选歌要好几秒，期间「开始放」可能记了最近听过：只合并这里改过的字段，别拿旧快照整份覆盖
        const { taste, deck, rec, simi, fresh, freshTried } = memory;
        members.saveMemory(m.id, { ...members.memory(m.id), taste, deck, rec, simi, fresh, freshTried });
        await introduce(m, picked.songs, { ahead: req.body?.ahead === true, drive });
        return res.json({ say: '', songs: withLiked(memory, picked.songs), notice: picked.notice, intent: 'recommend', remaining: quota.remaining, degraded: false });
      }
      const tone = publicTone({ at: now(), drive });
      const liveVoiceReady = await voice.checkLiveReady();
      if (!liveVoiceReady) voice.triggerWake();
      const level = qualityFor(memory, cookie, asked);
      const allowVersion = askedForVersion(text || '');
      const wantsSse = /\btext\/event-stream\b/i.test(String(req.headers.accept || ''));
      let sseOpen = false;
      const openSse = () => {
        if (sseOpen || res.headersSent) return;
        sseOpen = true;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();
      };
      const sendSse = (event, data) => {
        openSse();
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const finishChat = (payload) => {
        if (wantsSse) {
          sendSse('done', payload);
          return res.end();
        }
        return res.json(payload);
      };
      const sendBorrowExhausted = () => {
        const usedNow = borrowUsage(members.memory(m.id));
        return finishChat({
          say: '',
          songs: [],
          notice: `今天借用点歌次数（${borrowCap} 次）已用完，扫码绑定你自己的网易云即可解锁红心、每日推荐与每日 ${m.daily_total} 次完整点歌；不绑定也可继续自动续播免费歌或随时聊天。`,
          intent: 'chat',
          remaining: null,
          needBind: true,
          borrowExhausted: true,
          borrowLimit: borrowCap,
          borrowUsed: usedNow,
          borrowRemaining: 0,
        });
      };
      // 笔记本：只有挂着歌、没标「别再提」、不敏感的往事才进来；挑不到就一条也不给。
      const notes = pickMentionable(memory.notes, { recentSongs: memory.recent, limit: 5 });
      const relation = relationFor(memory);
      // 流式边吐边做两件事：say 闭合立刻先出字 + 触发语音；play[] 第一批候选闭合立刻并发查网易云直链，省掉串行等待
      // 若当日借用额度已满：抑制提前出字与 onPlay 预查，等大脑判定 intent 后若是纯聊天或播放控制（非 recommend）再照常回话、若是点歌推荐则只给绑定提示
      const prefetched = new Map();
      let earlyVoiceId = '';
      let earlySay = '';
      let reply;
      let degraded = false;
      try {
        reply = await brain.ask(
          { text, auto, memory, bound: true, drive, hour: beijingHour(), tone, name: m.name,
            extension: adultExtension(memory, drive), notes, relation, chatMode },
          borrowSlot.exhausted
            ? {}
            : {
              onSay: ({ say: rawSay, sayTagged }) => {
                const draft = drive ? oneSentence(rawSay) : rawSay;
                if (!draft) return;
                earlySay = draft;
                earlyVoiceId = liveVoiceReady ? voice.request(m.id, drive ? draft : (sayTagged || draft), { tone }) : '';
                if (wantsSse) sendSse('say', { say: draft, voice: earlyVoiceId });
              },
              onPlay: (cand) => {
                const key = `${cand.title}|${cand.artist}`;
                if (prefetched.size >= 3 || prefetched.has(key)) return;
                prefetched.set(
                  key,
                  ncm.resolve(cand, { cookie, memberId: m.id, level, allowTrial: false, allowVersion })
                    .catch((err) => ({ __err: err })),
                );
              },
            },
        );
      } catch (error) {
        if (error?.queueFull) throw error;
        if (borrowSlot.exhausted) return sendBorrowExhausted();
        degraded = true;
        log('brain-degraded', m.id, error.code || error.name);
        reply = { say: '', intent: 'recommend', play: await fallbackCandidates(text, { ...memory, cookie, memberId: m.id }), memoryCandidates: [] };
      }
      // 借用额度已满：只拦截点歌推荐（recommend），不拦纯聊天或播放控制（chat / control），且拦截时不扣 hub 每日额度、不查网易云
      if (borrowSlot.exhausted && reply.intent === 'recommend') return sendBorrowExhausted();
      const effectiveQuota = quota ?? await hub.consume(m.id, 'chat');
      let picked = { songs: [], notice: '' };
      if (reply.intent === 'recommend') picked = await pickSongs(reply.play, { cookie, memberId: m.id, bound: true, level, allowVersion, prefetched });
      const didBorrowSearch = Boolean(
        borrowSlot.reserved
        && (prefetched.size > 0 || degraded || (reply.intent === 'recommend' && Array.isArray(reply.play) && reply.play.length > 0)),
      );
      if (didBorrowSearch) borrowCommitted = true;
      else releaseBorrow(m.id, borrowSlot);
      // 推荐了但一首都放不了，就别让 DJ 说「来了」，只给提示
      const nothing = reply.intent === 'recommend' && !picked.songs.length;
      const fullSay = nothing ? '' : (degraded ? 'DJ 这会儿有点忙，先按你说的直接找了两首。' : reply.say);
      const say = drive ? oneSentence(fullSay) : fullSay;
      const turns = [...(memory.turns || []), { role: 'user', text }];
      if (say) turns.push({ role: 'dj', text: say });
      // 新学到的事直接写进笔记本（source: inferred）——迁移后 prefs 不再是记忆来源，
      // 再往 prefs 里塞，笔记本里删掉的那条就会从 prefs 漏回提示词。
      const learned = mergeInferredNotes(memory.notes, reply.memoryCandidates || []);
      // 口播提了哪件旧事：必须是这次给过她的候选，而且那条挂的歌真的在放
      const memoryRef = validateMemoryRef({ refId: reply.memoryRef, candidates: notes, playedSongs: picked.songs });
      const latestMem = members.memory(m.id);
      const savedMem = members.saveMemory(m.id, {
        ...latestMem,
        turns,
        notes: learned,
        relation: { stage: relation.stage },
      });
      // 念的是带演出标记的原稿；驾驶模式一句、不带标记（流式阶段已触发且文字一致就直接复用）。
      // 5090 未就绪时不再发无效 /tts：点歌返回曲目时用预合成通用短句零延迟兜底，纯聊天不硬塞点歌提示。
      let voiceId = '';
      if (say && !degraded) {
        if (liveVoiceReady) {
          voiceId = earlyVoiceId && earlySay === say ? earlyVoiceId : voice.request(m.id, drive ? say : (reply.sayTagged || say), { tone });
        } else if (picked.songs.length) {
          const clip = voice.pickFallback('request', { memberId: m.id, at: now() });
          voiceId = clip ? clip.url : '';
        }
      }
      if (say) talkerOf(m.id).markSpoken({ at: now(), tier: publicTone({ at: now() }).key, hourKey: hourKeyOf(now(), BEIJING) });
      // 聊天模式里她自己推的歌（听众没开口要歌）：网页排在当前这首后面，回话现在就念
      const when = picked.songs.length ? chatWhen({ chatMode, intent: reply.intent, userInput: text }) : null;
      const borrowInfo = !cookie && ncm.borrowsOwner ? borrowView(m.id, savedMem) : {};
      const payload = { say, voice: voiceId, songs: withLiked(memory, picked.songs), notice: picked.notice, intent: reply.intent, remaining: effectiveQuota.remaining, degraded,
        ...borrowInfo, ...(memoryRef ? { memoryRef } : {}), ...(when ? { when } : {}) };
      return finishChat(payload);
    } catch (error) {
      if (res.headersSent) {
        const status = error instanceof HubError && error.status >= 400 && error.status < 600
          ? error.status
          : (error instanceof BrainBusyError || error instanceof NcmBusyError ? 503 : 500);
        const code = error instanceof HubError ? error.reason : (status === 503 ? 'busy' : 'server_error');
        const message = error instanceof HubError ? (REASONS[error.reason] || '请求没成功') : (status === 503 ? error.message : '出了点问题，稍后再试');
        res.write(`event: error\ndata: ${JSON.stringify({ status, error: code, message })}\n\n`);
        return res.end();
      }
      sendError(res, error);
    } finally {
      if (borrowSlot.reserved && !borrowCommitted) releaseBorrow(m.id, borrowSlot);
    }
  });

  app.post('/api/play/started', authRadio, (req, res) => {
    const title = String(req.body?.title || '').slice(0, 80);
    const artist = String(req.body?.artist || '').slice(0, 80);
    const id = parseSongId(req.body?.id);
    const cover = safeCover(req.body?.cover);
    if (title) {
      const mem = members.memory(req.member.id);
      // 最近听过：同一首放到最前，最多 100 首（members.js 截）
      const history = id ? [{ id, title, artist, cover, at: now() }, ...(mem.history || []).filter((s) => s.id !== id)] : mem.history;
      members.saveMemory(req.member.id, { ...mem, recent: [...(mem.recent || []), { id, title, artist }], history });
    }
    if (friends && req.body?.rec) {
      try { friends.played(req.member.id, String(req.body.rec)); } catch { /* 推荐已经删了 / 不是 ta 的 */ }
    }
    res.json({ ok: true });
  });

  // 红心：绑定了就同步到 TA 网易云「我喜欢的音乐」，没绑定只记在这里

  app.get('/api/history', authRadio, (req, res) => {
    const mem = members.memory(req.member.id);
    res.json({ songs: (mem.history || []).map((s) => ({ ...s, liked: hearted(mem, s.id) })) });
  });

  app.post('/api/fav', authRadio, async (req, res) => {
    const id = parseSongId(req.body?.id);
    if (!id) return res.status(400).json({ error: 'invalid' });
    const on = req.body?.on !== false;
    const mid = req.member.id;
    const cookie = members.getCookie(mid);
    try {
      // 备用音源的歌在网易云里没有，红心只记在这里
      const synced = Boolean(cookie) && typeof id === 'number';
      if (synced && !(await ncm.like(cookie, id, on, { memberId: mid }))) {
        return res.status(502).json({ error: 'ncm', message: '网易云没收下，稍后再试' });
      }
      const mem = members.memory(mid);
      const hearts = (mem.hearts || []).filter((x) => x !== id);
      if (on) hearts.unshift(id);
      let taste = mem.taste;
      if (taste) {
        const likeIds = (taste.likeIds || []).filter((x) => x !== id);
        if (on) likeIds.unshift(id);
        const song = { id, title: String(req.body?.title || '').slice(0, 80), artist: String(req.body?.artist || '').slice(0, 80), cover: safeCover(req.body?.cover) };
        const likes = (taste.likes || []).filter((s) => s.id !== id);
        if (on && song.title) likes.unshift(song);
        taste = { ...taste, likeIds, likes };
      }
      members.saveMemory(mid, { ...mem, hearts: hearts.slice(0, 500), taste });
      // 红心也算「好听」：是好友推荐来的就告诉推荐人
      if (on && friends) { try { friends.likeSong(mid, id); } catch { /* 不是推荐来的 */ } }
      res.json({ ok: true, liked: on, synced });
    } catch (error) { sendError(res, error); }
  });

  // 从「最近听过」点回去放；直链过期重取（fresh=1）；换音质 / 卡顿降档按 q 要；proxy=1 是退到 /media 时那一档（封到 CD）
  app.get('/api/song/:id', authRadio, async (req, res) => {
    const id = String(req.params.id);
    if (!SONG_ID.test(id)) return res.status(400).json({ error: 'invalid' });
    try {
      const info = await media.meta(req.member.id, parseSongId(id), { asked: askedLevel(req.query), proxied: req.query.proxy === '1', fresh: req.query.fresh === '1' });
      if (!info) return res.status(404).json({ error: 'gone', message: '这首现在放不了了' });
      const { url: cdn, ...rest } = info;
      res.json({ id: parseSongId(id), url: `/media/${id}`, ...rest, ...(directUrl(cdn) ? { direct: directUrl(cdn) } : {}) });
    } catch (error) { sendError(res, error); }
  });

  // 音质菜单：这首能要哪几档（拿不准回 null，网页就不标灰）
  app.get('/api/song/:id/levels', authRadio, async (req, res) => {
    const id = String(req.params.id);
    if (!SONG_ID.test(id)) return res.status(400).json({ error: 'invalid' });
    try {
      res.json({ levels: await ncm.levels(parseSongId(id), { cookie: members.getCookie(req.member.id), memberId: req.member.id }) });
    } catch (error) { sendError(res, error); }
  });

  // 口播（见 voice.js）：念好了给 mp3，不念（老板那边不闲 / 失败 / 过期）回 204，网页直接放歌
  app.get('/api/voice/:id', authRadio, async (req, res) => {
    const line = await voice.get(req.member.id, req.params.id);
    if (!line) return res.status(204).end();
    // 后台报幕的字是现写的，随语音（或没语音时单独）交给网页显示
    if (line.say) res.set('X-Say', encodeURIComponent(line.say));
    if (!line.audio) return res.status(204).end();
    res.set({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, no-store' }).send(line.audio);
  });

  // 音频一律经同源代理（见 media.js）
  app.get('/media/:id', authRadio, (req, res) => media.handle(req, res));

  app.get('/api/lyric', authRadio, async (req, res) => {
    const id = String(req.query.id || '');
    if (!SONG_ID.test(id)) return res.status(400).json({ error: 'invalid' });
    try {
      if (req.query.full === '1' && ncm.lyricFull) return res.json(await ncm.lyricFull(id, { memberId: req.member.id }));
      res.json({ lrc: await ncm.lyric(id, { memberId: req.member.id }) });
    } catch (error) { sendError(res, error); }
  });

  // ---- 网易云扫码绑定 ----
  app.post('/api/ncm/qr', authRadio, async (req, res) => {
    try {
      const out = await ncm.qrStart({ memberId: req.member.id });
      qrKeys.set(req.member.id, { key: out.key, at: now() });
      res.json({ img: out.img });
    } catch (error) { sendError(res, error); }
  });

  app.get('/api/ncm/qr/status', authRadio, async (req, res) => {
    const mid = req.member.id;
    const pending = qrKeys.get(mid);
    if (!pending || now() - pending.at > 5 * 60_000) return res.json({ code: 800, message: '二维码过期了' });
    try {
      const out = await ncm.qrCheck(pending.key, { memberId: mid });
      if (out.code !== 803) return res.json({ code: out.code, message: out.message });
      qrKeys.delete(mid);
      members.setCookie(mid, out.cookie);
      const account = await ncm.account(out.cookie, { memberId: mid }).catch(() => null);
      const taste = account ? await ncm.taste(out.cookie, account.uid, { memberId: mid }).catch(() => null) : null;
      const mem = members.memory(mid);
      members.saveMemory(mid, { ...mem, account, taste });
      hub.report({ [mid]: { bound: true } }).catch(() => {});
      log('ncm-bound', mid);
      res.json({ code: 803, nickname: account?.nickname || '', vip: Boolean(account?.vip), likes: taste?.likeCount || 0 });
    } catch (error) { sendError(res, error); }
  });

  app.post('/api/ncm/unbind', authRadio, (req, res) => {
    members.unbind(req.member.id);
    hub.report({ [req.member.id]: { bound: false } }).catch(() => {});
    log('ncm-unbound', req.member.id);
    res.json({ ok: true });
  });

  app.post('/api/memory/clear', authRadio, (req, res) => {
    const kept = Object.fromEntries(SETTING_KEYS.map((key) => [key, members.memory(req.member.id)[key]]).filter(([, value]) => value));
    members.clearMemory(req.member.id);
    if (Object.keys(kept).length) members.saveMemory(req.member.id, { ...members.memory(req.member.id), ...kept }); // 音质、本地语气扩展、口播频率是设置，不算记忆
    res.json({ ok: true });
  });

  // 账号面板：本地语气扩展开关（默认关；本容器数据目录里有 tone-extension.md 才有这个开关）和口播频率。都记在这个人自己的记忆里
  app.post('/api/adult', authRadio, (req, res) => {
    if (!toneExtension()) return res.status(404).json({ error: 'unavailable' });
    const adult = req.body?.on === true;
    members.saveMemory(req.member.id, { ...members.memory(req.member.id), adult });
    res.json({ ok: true, adult });
  });

  app.post('/api/talk', authRadio, (req, res) => {
    const level = String(req.body?.level || '');
    if (!TALK_LEVELS.includes(level)) return res.status(400).json({ error: 'invalid' });
    const mem = members.memory(req.member.id);
    members.saveMemory(req.member.id, { ...mem, talk: applyTalk(mem.talk, { level, today: false }) });
    res.json({ ok: true, talk: level });
  });

  // ---- 页面 ----
  // 静态资源版本完全由内容哈希自动生成并随磁盘变化实时刷新（createWebAssets，支持只同步 web/ 不重启）：
  // HTML 走 no-cache + 弱 ETag 协商 304；带匹配内容哈希 ?v= 的 JS/CSS/图片走强缓存 immutable；旧/错 ?v= 自动回落 no-cache。
  const webAssets = createWebAssets(webRoot);
  const PUBLIC_PRELOADS = () => [
    '<meta name="claudio-boot" content="/api/boot" />',
    `<link rel="modulepreload" href="${webAssets.urlOf('/boot.js')}" />`,
    `<link rel="modulepreload" href="${webAssets.urlOf('/public.js')}" />`,
    `<link rel="modulepreload" href="${webAssets.urlOf('/lyrics.js')}" />`,
    `<link rel="modulepreload" href="${webAssets.urlOf('/ui.js')}" />`,
    `<link rel="modulepreload" href="${webAssets.urlOf('/window-mode.js')}" />`,
    `<link rel="modulepreload" href="${webAssets.urlOf('/scrubber.js')}" />`,
    `<link rel="modulepreload" href="${webAssets.urlOf('/quality-menu.js')}" />`,
  ].join('\n    ');
  app.get(['/', '/index.html', '/join', '/pair'], webAssets.sendHtml('index.html', { extraHead: PUBLIC_PRELOADS }));
  app.get(['/apply', '/apply.html'], webAssets.sendHtml('apply.html'));
  app.get(['/notebook', '/notebook.html'], webAssets.sendHtml('notebook.html'));
  app.use(webAssets.serveVersionedJs);
  app.use(express.static(webRoot, {
    index: false,
    maxAge: '4h',
    setHeaders: (res, p) => applyStaticCacheHeaders(res, p, res.req, { expectedVersion: webAssets.versionOfFile(p) }),
  }));
  app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((req, res) => res.status(404).send('not found'));

  return { app, listeners, recommendFriend };
}

// 定时跟 hub 对一次：停用 / 到期 / 删除的人，本地数据整块删；顺手报一下谁绑了网易云
export async function syncWithHub({ hub, members, friends = null, log = () => {} }) {
  const { members: states } = await hub.states();
  const removed = members.sweep(states);
  for (const id of removed) log('purged', id);
  // 好友圈单独对一遍：只用过好友、没留下别的数据的人也要清（老板不在 hub 里，不算）
  if (friends) {
    const active = new Set(states.filter((s) => s.status === 'active').map((s) => s.id));
    for (const id of friends.ids()) if (!active.has(id) && friends.purge(id)) log('friends-purged', id);
  }
  const items = Object.fromEntries(members.ids().map((id) => [id, { bound: members.bound(id) }]));
  if (Object.keys(items).length) await hub.report(items);
  return removed;
}

export function randomVaultKey() {
  return crypto.randomBytes(32).toString('hex');
}
