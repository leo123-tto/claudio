// 「每周听讲」克制声音设计与自动混音引擎（纯 Node + ffmpeg，无 Python 依赖）。
// 全部混音参数严格对齐 docs/音频混音参数表.md（基于公开规范与商业参考实测调优）：
// - 人声干轨：75 Hz 高通 + 轻度去闷提亮 EQ（250 Hz -1.5 dB / 3200 Hz +1.8 dB）+ -16.0 LUFS 居中锚点 + 1.8 s 片头先行偏移（停顿处保持真安静，不垫空气底噪）；
// - 音乐轨：60 Hz 高通 + 12 kHz 低通 + 人声口袋 EQ（1500 Hz -3.5 dB、3000 Hz -2.0 dB）+ 温润铺底 -17.5 dB（律动型 -19.0 dB，淡出 3.0 s）+ 浅缓侧链闪避（threshold=0.055 / ratio=1.7 / attack=35 ms / release=1000 ms）；
// - 音效严格克制（全期最多 4 处、间隔 ≥ 60 s、句前停顿 -0.18 s 对齐、动作音效 -13 ~ -15 dB、绝不压 B 轮原文声或章间转场）；
// - 终混双遍 EBU R128 响度母带（-16.0 LUFS / True Peak ≤ -1.5 dBTP）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

export const DEFAULT_SOUND_LIB_NAME = '声音素材库';

export const DEFAULT_MIX_PARAMS = {
  targetLufs: -16.0,
  truePeakDb: -1.5,
  lra: 11,
  sampleRate: 44100,
  outputBitrateKbps: 96,
  voiceHighpassHz: 75,
  // 人声轻度去闷提亮 EQ（治克隆干声中低频偏厚、2.5–5 kHz 存在感偏暗，不加空气底噪）
  voiceDeMudHz: 250,
  voiceDeMudQ: 1.0,
  voiceDeMudDb: -1.5,
  voicePresenceHz: 3200,
  voicePresenceQ: 1.2,
  voicePresenceDb: 1.8,
  musicHighpassHz: 60,
  musicLowpassHz: 12000,
  musicPocketEq1Hz: 1500,
  musicPocketEq1Db: -3.5,
  musicPocketEq2Hz: 3000,
  musicPocketEq2Db: -2.0,
  // 片头短乐：导语前先行 1.8 s（独奏约 -14.0 dB），主讲开口后柔和退让，10.5 s 处淡出
  introLeadSec: 1.8,
  introDurationSec: 10.5,
  introFadeInSec: 0.4,
  introFadeOutSec: 2.5,
  introGainDb: -14.0,
  // 章节转场短乐：章间留白处轻抬（约 -15.5 dB），新章开口后柔和退让并 1.35 s 淡出
  transitionLeadSec: 0.5,
  transitionDurationSec: 3.4,
  transitionFadeInSec: 0.35,
  transitionFadeOutSec: 1.35,
  transitionGainDb: -15.5,
  // 故事铺底轻音乐：温润型基准 -17.5 dB（律动型 -19.0 dB），浅缓侧链说话时仅柔压约 3–4 dB，稳托零抽吸
  bedGainDb: -17.5,
  bedFadeInSec: 1.8,
  bedFadeOutSec: 3.0,
  // 片尾余韵：最后一章 takeaway/road 轻柔垫入，最后一句结束后轻抬至 -14.5 dB 延续 3.8 s 并淡出
  outroTailSec: 3.8,
  outroFadeInSec: 2.0,
  outroFadeOutSec: 2.2,
  outroGainDb: -14.5,
  // 浅缓侧链自动闪避参数（ffmpeg sidechaincompress：稳托不抽吸）
  duckThreshold: 0.055,
  duckRatio: 1.7,
  duckAttackMs: 35,
  duckReleaseMs: 1000,
  // 点到为止的音效层级（对齐句前停顿 -0.18 s，动作音效 -13 ~ -15 dB，每期 ≤ 4 处）
  sfxActionGainDb: -13.5,
  sfxAmbienceGainDb: -22.0,
  sfxLeadSec: 0.18,
  sfxActionMaxDurSec: 2.0,
  sfxAmbienceDurSec: 4.8,
  sfxMinSpacingSec: 60,
  sfxMaxCount: 4,
};

// 场景关键词 → 素材库标签/文件名映射（按优先级排列，避免过度匹配）
const SFX_SCENE_RULES = [
  {
    key: 'typing',
    re: /两根手指打字|盲打|打字机|敲键盘|键盘敲击/,
    matchTags: ['键盘', '打字', '打字机', 'keyboard', 'typewriter'],
    subType: 'action',
    maxDurSec: 2.0,
    gainDb: -13.5,
  },
  {
    key: 'hospital',
    re: /医院|病房|护理团队|护士长|科室/,
    matchTags: ['医院', '病房', '走廊', 'hospital', 'corridor'],
    subType: 'ambience',
    maxDurSec: 4.8,
    gainDb: -21.5,
  },
  {
    key: 'paper',
    re: /案卷|报表|问卷|翻开|卷宗|材料里|纸面|报告/,
    matchTags: ['翻纸', '翻页', '纸张', '案卷', 'paper', 'page'],
    subType: 'action',
    maxDurSec: 1.6,
    gainDb: -13.0,
  },
  {
    key: 'meeting',
    re: /会议室|团队会议|开会|走廊里私下|项目组|办公室/,
    matchTags: ['会议室', '椅子', '办公室', '讨论', 'chair', 'meeting', 'office'],
    subType: 'action',
    maxDurSec: 2.0,
    gainDb: -14.0,
  },
  {
    key: 'pen',
    re: /写下|记下来|笔记|签字|画了个问号|填了问卷/,
    matchTags: ['写字', '钢笔', '铅笔', '笔记', 'pen', 'pencil'],
    subType: 'action',
    maxDurSec: 1.8,
    gainDb: -13.5,
  },
  {
    key: 'gavel',
    re: /法庭|庭审|开庭|受审|判决/,
    matchTags: ['法槌', '法庭', 'gavel', 'court'],
    subType: 'action',
    maxDurSec: 1.6,
    gainDb: -14.5,
  },
  {
    key: 'clock',
    re: /等了一会儿|时间一长|短期|长期|转换期|推迟/,
    matchTags: ['时钟', '钟表', 'clock'],
    subType: 'action',
    maxDurSec: 2.2,
    gainDb: -15.0,
  },
  {
    key: 'door',
    re: /敲门|推开门|关上门|办公室门/,
    matchTags: ['敲门', '木门', 'door'],
    subType: 'action',
    maxDurSec: 1.5,
    gainDb: -13.5,
  },
  {
    key: 'teacup',
    re: /喝茶|茶杯|咖啡|坐下来聊聊/,
    matchTags: ['茶杯', '桌面', 'teacup'],
    subType: 'action',
    maxDurSec: 1.5,
    gainDb: -13.5,
  },
];

// 查找声音素材库目录：显式参数 → PODCAST_SOUND_LIB_DIR → <dataDir>/podcasts/sound-library → ~/Documents/声音素材库。
export function resolveSoundLibraryDir({ soundLibDir = '', dataDir = '' } = {}) {
  const candidates = [
    soundLibDir,
    process.env.PODCAST_SOUND_LIB_DIR || '',
    dataDir ? path.join(dataDir, 'podcasts', 'sound-library') : '',
    path.join(os.homedir(), 'Documents', DEFAULT_SOUND_LIB_NAME),
  ]
    .map((p) => String(p || '').trim())
    .filter(Boolean)
    .map((p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : path.resolve(p)));

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.json'))) {
      return dir;
    }
  }
  return '';
}

export function loadSoundLibrary(libDir) {
  const root = path.resolve(String(libDir || ''));
  const indexPath = path.join(root, 'index.json');
  if (!root || !fs.existsSync(indexPath)) return null;
  const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const list = Array.isArray(raw?.items) ? raw.items : (Array.isArray(raw) ? raw : []);
  const items = [];
  for (const item of list) {
    const rel = String(item?.file || '').trim();
    if (!rel) continue;
    const fullPath = path.resolve(root, rel);
    if (!fullPath.startsWith(root + path.sep) || !fs.existsSync(fullPath)) continue;
    const mood = Array.isArray(item?.tags?.mood) ? item.tags.mood.map(String) : [];
    const scene = Array.isArray(item?.tags?.scene) ? item.tags.scene.map(String) : [];
    items.push({
      file: rel,
      fullPath,
      category: item.category === 'sfx' ? 'sfx' : 'music',
      subType: String(item.subType || '').trim(),
      tags: { mood, scene },
      allTagsLower: [...mood, ...scene, rel, String(item.subType || '')].join(' ').toLowerCase(),
      durationSec: Number(item.durationSec) || 0,
      source: item.source || {},
      prompt: String(item.prompt || ''),
      createdAt: String(item.createdAt || ''),
      loopable: Boolean(item.loopable),
    });
  }
  return {
    dir: root,
    items,
    music: items.filter((x) => x.category === 'music'),
    sfx: items.filter((x) => x.category === 'sfx'),
  };
}

function pickMusic(library, subType, preferKeywords = []) {
  const pool = (library?.music || []).filter((m) => m.subType === subType);
  if (!pool.length) return null;
  for (const kw of preferKeywords) {
    const k = String(kw || '').toLowerCase();
    const hit = pool.find((m) => m.allTagsLower.includes(k));
    if (hit) return hit;
  }
  return pool[0];
}

function pickSfx(library, matchTags = [], subType = '') {
  const pool = library?.sfx || [];
  if (!pool.length) return null;
  const lowerTags = matchTags.map((t) => String(t).toLowerCase());
  const byType = subType ? pool.filter((s) => s.subType === subType) : pool;
  for (const list of [byType, pool]) {
    for (const s of list) {
      if (lowerTags.some((t) => s.allTagsLower.includes(t))) return s;
    }
  }
  return null;
}

// 依据章节/轮次时间戳规划克制的音乐与音效时间线（纯逻辑，不调 ffmpeg，便于单测）。
export function planEpisodeSoundDesign({
  chapters = [],
  chapterTimestamps = [],
  turnTimings = [],
  durationSec = 0,
  domain = '',
  form = '',
  library,
  params = {},
} = {}) {
  const cfg = { ...DEFAULT_MIX_PARAMS, ...params };
  if (!library || (!library.music.length && !library.sfx.length) || durationSec <= 10) {
    return null;
  }

  const introAsset = pickMusic(library, 'intro');
  const transitionAsset = pickMusic(library, 'transition');
  const outroAsset = pickMusic(library, 'outro') || introAsset;
  // 第 1 章开场故事优先用温润低频铺底（与明亮片头形成对比、不抢人声），中段查案/拆解章按题材轻度交替思辨铺底
  const primaryBed = pickMusic(library, 'bed', ['warm', '温暖', '故事']);
  const inquiryBed = pickMusic(library, 'bed', ['inquiry', '追问', '查案', 'pulse']);
  const useInquiryMid = (form === 'case' || domain === '管理' || domain === '金融') && inquiryBed;
  const altBed = useInquiryMid ? inquiryBed : primaryBed;

  const introLeadSec = introAsset ? cfg.introLeadSec : 0;
  const shiftedVoiceEnd = durationSec + introLeadSec;
  const musicCues = [];
  const sfxCues = [];

  // 1. 片头短乐（先于导语 1.8 s 进，在导语前段自动闪避并淡出，不拖进故事正文）
  if (introAsset) {
    const ch0Turns = chapters[0]?.turns || [];
    const ch0Times = turnTimings[0] || [];
    let introEndVoice = cfg.introDurationSec;
    const firstNonIntroIdx = ch0Turns.findIndex((t) => t?.kind && t.kind !== 'intro');
    if (firstNonIntroIdx > 0 && Number.isFinite(Number(ch0Times[firstNonIntroIdx]))) {
      const candidate = Number(ch0Times[firstNonIntroIdx]);
      // 最多陪跑导语前 12.5 秒，保持轻盈克制
      introEndVoice = Math.min(12.5, Math.max(7.5, candidate * 0.45));
    }
    const introDur = Math.min(introAsset.durationSec || cfg.introDurationSec, Math.max(6.5, introLeadSec + introEndVoice));
    musicCues.push({
      role: 'intro',
      asset: introAsset,
      startSec: 0,
      durationSec: Math.round(introDur * 100) / 100,
      fadeInSec: cfg.introFadeInSec,
      fadeOutSec: cfg.introFadeOutSec,
      gainDb: cfg.introGainDb,
      loop: false,
    });
  }

  // 2. 章节转场短乐（ci > 0 的每个章界处）
  const transitionWindows = [];
  if (transitionAsset && chapterTimestamps.length > 1) {
    for (let ci = 1; ci < chapterTimestamps.length; ci += 1) {
      const chStart = Number(chapterTimestamps[ci]?.startSec);
      if (!Number.isFinite(chStart) || chStart <= 5) continue;
      const start = Math.max(0, chStart + introLeadSec - cfg.transitionLeadSec);
      const dur = Math.min(transitionAsset.durationSec || cfg.transitionDurationSec, cfg.transitionDurationSec);
      musicCues.push({
        role: `transition_ch${ci + 1}`,
        asset: transitionAsset,
        startSec: Math.round(start * 100) / 100,
        durationSec: Math.round(dur * 100) / 100,
        fadeInSec: cfg.transitionFadeInSec,
        fadeOutSec: cfg.transitionFadeOutSec,
        gainDb: cfg.transitionGainDb,
        loop: false,
      });
      transitionWindows.push([start - 1.5, start + dur + 1.5]);
    }
  }

  // 3. 片尾余韵短乐（最后一章 takeaway / road 轻柔垫入，最后一句结束后轻抬收尾）
  let outroStart = shiftedVoiceEnd;
  let totalDurationSec = shiftedVoiceEnd;
  if (outroAsset) {
    const lastCi = chapters.length - 1;
    const lastTurns = chapters[lastCi]?.turns || [];
    const lastTimes = turnTimings[lastCi] || [];
    const takeawayIdx = lastTurns.findIndex((t) => t?.kind === 'takeaway' || t?.kind === 'road');
    const rawOutroStart = takeawayIdx >= 0 && Number.isFinite(Number(lastTimes[takeawayIdx]))
      ? Number(lastTimes[takeawayIdx]) + introLeadSec
      : Math.max(introLeadSec + 10, shiftedVoiceEnd - 16);
    outroStart = Math.max(introLeadSec + 10, rawOutroStart);
    const outroDur = Math.max(8, (shiftedVoiceEnd - outroStart) + cfg.outroTailSec);
    totalDurationSec = Math.round((shiftedVoiceEnd + cfg.outroTailSec) * 100) / 100;
    musicCues.push({
      role: 'outro',
      asset: outroAsset,
      startSec: Math.round(outroStart * 100) / 100,
      durationSec: Math.round(outroDur * 100) / 100,
      fadeInSec: cfg.outroFadeInSec,
      fadeOutSec: cfg.outroFadeOutSec,
      gainDb: cfg.outroGainDb,
      loop: outroDur > (outroAsset.durationSec || 30),
    });
  }

  // 4. 故事铺底轻音乐（克制覆盖约 35%–45%：第 1 章故事入场段 + 第 2/3 章核心叙事段，绝不压片头/转场/片尾，边界分析段留清净）
  if (primaryBed && chapterTimestamps.length >= 2) {
    const introCueEnd = musicCues.find((c) => c.role === 'intro')?.durationSec || 0;
    const ch0Turns = chapters[0]?.turns || [];
    const ch0Times = turnTimings[0] || [];
    const hookIdx = ch0Turns.findIndex((t) => t?.kind === 'hook');
    const hookStart = hookIdx >= 0 && Number.isFinite(Number(ch0Times[hookIdx]))
      ? Number(ch0Times[hookIdx]) + introLeadSec
      : introCueEnd + 4;
    const ch1End = Number(chapterTimestamps[1]?.startSec || 0) + introLeadSec - 2.2;
    const bed1Start = Math.max(introCueEnd + 2.0, hookStart);
    if (ch1End - bed1Start >= 18) {
      musicCues.push({
        role: 'bed_ch1_story',
        asset: primaryBed,
        startSec: Math.round(bed1Start * 100) / 100,
        durationSec: Math.round((ch1End - bed1Start) * 100) / 100,
        fadeInSec: cfg.bedFadeInSec,
        fadeOutSec: cfg.bedFadeOutSec,
        gainDb: cfg.bedGainDb,
        loop: true,
      });
    }

    // 中段故事推进章（第 2 章全章或前段，避开转场；若总章数 ≥ 4 则也在第 3 章选一段故事高潮）
    const midChapters = chapterTimestamps.length >= 4 ? [1, 2] : [1];
    for (const [idx, ci] of midChapters.entries()) {
      const chStart = Number(chapterTimestamps[ci]?.startSec || 0) + introLeadSec;
      const nextChStart = ci + 1 < chapterTimestamps.length
        ? Number(chapterTimestamps[ci + 1]?.startSec || 0) + introLeadSec
        : outroStart - 2;
      const spanStart = chStart + cfg.transitionDurationSec + 1.0;
      // 最多覆盖本章前 75 秒（若章内有 limits / midrecap 则提前收走，让理性边界段干爽）
      const chTurns = chapters[ci]?.turns || [];
      const chTimes = turnTimings[ci] || [];
      const calmIdx = chTurns.findIndex((t) => t?.kind === 'limits' || t?.kind === 'midrecap' || t?.kind === 'scope');
      const calmStart = calmIdx >= 0 && Number.isFinite(Number(chTimes[calmIdx]))
        ? Number(chTimes[calmIdx]) + introLeadSec - 1.5
        : Infinity;
      const spanEnd = Math.min(nextChStart - 2.2, outroStart - 2.5, calmStart, spanStart + 80);
      if (spanEnd - spanStart >= 22) {
        const chosenBed = idx % 2 === 0 ? (altBed || primaryBed) : primaryBed;
        // 拨弦律动型铺底中频穿透更强，额外退让 1.5 dB 保持克制
        const isPulseBed = chosenBed && /pulse|inquiry/.test(chosenBed.allTagsLower);
        musicCues.push({
          role: `bed_ch${ci + 1}_story`,
          asset: chosenBed,
          startSec: Math.round(spanStart * 100) / 100,
          durationSec: Math.round((spanEnd - spanStart) * 100) / 100,
          fadeInSec: cfg.bedFadeInSec,
          fadeOutSec: cfg.bedFadeOutSec,
          gainDb: isPulseBed ? cfg.bedGainDb - 1.5 : cfg.bedGainDb,
          loop: true,
        });
      }
    }
  }

  // 5. 点到为止的场景音效（最多 4 处、间隔 ≥ 60s、绝不叠在 B 轮原文声或转场短乐上、同素材不重复）
  const usedSfxFiles = new Set();
  let lastSfxSec = -Infinity;
  const nearTransition = (sec) => transitionWindows.some(([a, b]) => sec >= a && sec <= b);
  const forbiddenKinds = new Set(['intro', 'next', 'limits', 'scope', 'takeaway']);

  for (let ci = 0; ci < chapters.length && sfxCues.length < cfg.sfxMaxCount; ci += 1) {
    const chTurns = chapters[ci]?.turns || [];
    const chTimes = turnTimings[ci] || [];
    for (let ti = 0; ti < chTurns.length && sfxCues.length < cfg.sfxMaxCount; ti += 1) {
      const turn = chTurns[ti];
      if (!turn || turn.speaker !== 'A') continue;
      if (turn.kind && forbiddenKinds.has(turn.kind)) continue;
      const rawSec = Number(chTimes[ti]);
      if (!Number.isFinite(rawSec)) continue;
      const sec = rawSec + introLeadSec;
      if (sec < introLeadSec + 18 || sec > outroStart - 10) continue;
      if (sec - lastSfxSec < cfg.sfxMinSpacingSec) continue;
      if (nearTransition(sec)) continue;

      const text = String(turn.text || '');
      for (const rule of SFX_SCENE_RULES) {
        if (!rule.re.test(text)) continue;
        const asset = pickSfx(library, rule.matchTags, rule.subType);
        if (!asset || usedSfxFiles.has(asset.file)) continue;
        const maxDur = rule.subType === 'ambience' ? cfg.sfxAmbienceDurSec : Math.min(cfg.sfxActionMaxDurSec, rule.maxDurSec);
        const dur = Math.min(asset.durationSec || maxDur, maxDur);
        const isAmb = asset.subType === 'ambience' || rule.subType === 'ambience';
        const sfxLead = Math.max(0, Number(cfg.sfxLeadSec) || 0);
        sfxCues.push({
          role: `sfx_${rule.key}`,
          triggerText: text.slice(0, 28),
          asset,
          // 对齐到触发句起播前的停顿处，不盖在首字话头上
          startSec: Math.round(Math.max(introLeadSec + 10, sec - sfxLead) * 100) / 100,
          durationSec: Math.round(dur * 100) / 100,
          fadeInSec: isAmb ? 1.2 : 0.08,
          fadeOutSec: isAmb ? 1.5 : 0.28,
          gainDb: isAmb ? (rule.gainDb ?? cfg.sfxAmbienceGainDb) : (rule.gainDb ?? cfg.sfxActionGainDb),
          isAmbience: isAmb,
        });
        usedSfxFiles.add(asset.file);
        lastSfxSec = sec;
        break;
      }
    }
  }

  return {
    introLeadSec,
    totalDurationSec,
    musicCues,
    sfxCues,
    params: cfg,
  };
}

function measureLoudnorm(filePath, ffmpegBin, { targetLufs = -16, truePeakDb = -1.5, lra = 11 } = {}) {
  const res = spawnSync(ffmpegBin, [
    '-hide_banner', '-nostats',
    '-i', filePath,
    '-af', `loudnorm=I=${targetLufs}:TP=${truePeakDb}:LRA=${lra}:print_format=json`,
    '-f', 'null', '-',
  ], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  const m = String(res.stderr || '').match(/\{[^{}]*"input_i"[^{}]*\}/s);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

function dbToLinear(db) {
  return Number((10 ** (db / 20)).toFixed(6));
}

function measureVolumeDetect(filePath, ffmpegBin) {
  const res = spawnSync(ffmpegBin, [
    '-hide_banner', '-nostats',
    '-i', filePath,
    '-af', 'volumedetect',
    '-f', 'null', '-',
  ], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  const stderr = String(res.stderr || '');
  const meanM = stderr.match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
  const maxM = stderr.match(/max_volume:\s*(-?[0-9.]+)\s*dB/);
  return {
    meanDb: meanM ? Number(meanM[1]) : null,
    maxDb: maxM ? Number(maxM[1]) : null,
  };
}

// 计算单条素材校准到目标锚点（-16 LUFS）所需的静态补偿 dB，避免单遍 loudnorm 对短片段产生抽吸或瞬态失真。
function measureCueAnchorGainDb(filePath, ffmpegBin, cfg, cache) {
  if (cache && cache.has(filePath)) return cache.get(filePath);
  let anchorDb = 0;
  const ln = measureLoudnorm(filePath, ffmpegBin, cfg);
  const inputI = ln ? Number(ln.input_i) : NaN;
  if (Number.isFinite(inputI) && inputI > -50 && inputI < 0) {
    anchorDb = cfg.targetLufs - inputI;
  } else {
    const vd = measureVolumeDetect(filePath, ffmpegBin);
    if (Number.isFinite(vd.meanDb) && vd.meanDb > -55 && vd.meanDb < 0) {
      anchorDb = (cfg.targetLufs - 2) - vd.meanDb;
    } else if (Number.isFinite(vd.maxDb) && vd.maxDb > -55 && vd.maxDb < 0) {
      anchorDb = -3.0 - vd.maxDb;
    }
  }
  // 限幅保护，避免极安静底噪被无限制拉爆
  anchorDb = Math.max(-18, Math.min(24, Math.round(anchorDb * 100) / 100));
  if (cache) cache.set(filePath, anchorDb);
  return anchorDb;
}

function buildRenderedCueWav(cue, destWav, ffmpegBin, { isMusic = true, cfg = DEFAULT_MIX_PARAMS, loudnessCache = null } = {}) {
  const sr = cfg.sampleRate;
  const dur = Math.max(0.2, Number(cue.durationSec) || 1);
  const fi = Math.min(dur * 0.45, Math.max(0.015, Number(cue.fadeInSec) || 0.05));
  const fo = Math.min(dur * 0.45, Math.max(0.015, Number(cue.fadeOutSec) || 0.05));
  const foStart = Math.max(0, dur - fo);
  const clipDur = Number(cue.asset?.durationSec) || dur;
  const needsLoop = Boolean(cue.loop) && dur > clipDur - 0.1;

  const anchorGainDb = measureCueAnchorGainDb(cue.asset.fullPath, ffmpegBin, cfg, loudnessCache);
  const totalGainDb = Math.max(-45, Math.min(12, anchorGainDb + Number(cue.gainDb || 0)));

  const filters = [];
  if (needsLoop) {
    // 若单段音乐短于需要铺底的时长，用无限循环再截取（首尾加淡入淡出避免生硬切口）
    filters.push('aloop=loop=-1:size=2e9');
  }
  filters.push(`atrim=0:${dur.toFixed(3)}`, 'asetpts=PTS-STARTPTS');
  if (isMusic) {
    filters.push(
      `highpass=f=${cfg.musicHighpassHz}`,
      `lowpass=f=${cfg.musicLowpassHz}`,
      `equalizer=f=${cfg.musicPocketEq1Hz}:t=q:w=1.0:g=${cfg.musicPocketEq1Db}`,
      `equalizer=f=${cfg.musicPocketEq2Hz}:t=q:w=1.0:g=${cfg.musicPocketEq2Db}`,
    );
  } else if (cue.isAmbience) {
    filters.push('highpass=f=80', 'lowpass=f=9000', 'equalizer=f=2400:t=q:w=1.0:g=-2.5');
  } else {
    filters.push('highpass=f=80', 'equalizer=f=2200:t=q:w=1.2:g=-2.0');
  }
  // 静态增益校准 + 相对人声的精确层级，零动态抽吸
  filters.push(`volume=${dbToLinear(totalGainDb)}`);
  filters.push(`afade=t=in:st=0:d=${fi.toFixed(3)}:curve=qsin`);
  filters.push(`afade=t=out:st=${foStart.toFixed(3)}:d=${fo.toFixed(3)}:curve=qsin`);

  execFileSync(ffmpegBin, [
    '-loglevel', 'error', '-y',
    '-i', cue.asset.fullPath,
    '-ar', String(sr), '-ac', '2',
    '-af', filters.join(','),
    '-c:a', 'pcm_s16le',
    destWav,
  ], { stdio: 'pipe' });
}

function sumDelayedCuesToStem(cueFiles, totalDurationSec, destWav, ffmpegBin, sr = 44100) {
  if (!cueFiles.length) return false;
  const args = ['-loglevel', 'error', '-y', '-f', 'lavfi', '-t', totalDurationSec.toFixed(3), '-i', `anullsrc=r=${sr}:cl=stereo`];
  const filterParts = [];
  const mixInputs = ['[0:a]'];

  for (let i = 0; i < cueFiles.length; i += 1) {
    const { file, startSec } = cueFiles[i];
    args.push('-i', file);
    const delayMs = Math.max(0, Math.round(startSec * 1000));
    const tag = `[c${i}]`;
    filterParts.push(`[${i + 1}:a]adelay=${delayMs}|${delayMs},apad=whole_dur=${totalDurationSec.toFixed(3)}${tag}`);
    mixInputs.push(tag);
  }
  filterParts.push(`${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:normalize=0,atrim=0:${totalDurationSec.toFixed(3)}[out]`);

  execFileSync(ffmpegBin, [
    ...args,
    '-filter_complex', filterParts.join(';'),
    '-map', '[out]',
    '-ar', String(sr), '-ac', '2',
    '-c:a', 'pcm_s16le',
    destWav,
  ], { stdio: 'pipe' });
  return true;
}

// 执行完整声音设计混音：干声定锚 + 音乐轨人声口袋 EQ + 侧链自动闪避 + 音效轨 + 双遍 EBU R128 母带输出。
export function renderSoundDesignMix({
  dryVoicePath,
  outputPath,
  plan,
  workDir,
  ffmpegBin,
  format = '',
  onProgress = () => {},
} = {}) {
  const cfg = { ...DEFAULT_MIX_PARAMS, ...(plan?.params || {}) };
  const mixDir = path.join(workDir, 'sound-mix');
  fs.mkdirSync(mixDir, { recursive: true });
  const sr = cfg.sampleRate;
  const totalDur = Number(plan.totalDurationSec);
  const leadMs = Math.max(0, Math.round((Number(plan.introLeadSec) || 0) * 1000));

  // 1. 人声干轨：高通 75 Hz + 轻度去闷提亮 EQ + 归一化至 -16.0 LUFS + 重采样居中立体声 + 按片头前置留白偏移
  //    注意：禁止在 adelay 后直接接 atrim=0:...（atrim 按 PTS 截断会丢弃前置静音导致偏移归零与片尾截断），改用输出端 -t 限长；
  //    停顿处保持真安静，不垫空气底噪。
  const voiceStem = path.join(mixDir, 'voice_stem.wav');
  const voiceFilters = [
    `highpass=f=${cfg.voiceHighpassHz}`,
    cfg.voiceDeMudDb ? `equalizer=f=${cfg.voiceDeMudHz}:t=q:w=${cfg.voiceDeMudQ}:g=${cfg.voiceDeMudDb}` : null,
    cfg.voicePresenceDb ? `equalizer=f=${cfg.voicePresenceHz}:t=q:w=${cfg.voicePresenceQ}:g=${cfg.voicePresenceDb}` : null,
    `loudnorm=I=${cfg.targetLufs}:TP=${cfg.truePeakDb}:LRA=${cfg.lra}`,
    `aresample=${sr}`,
    'aformat=channel_layouts=stereo',
    leadMs > 0 ? `adelay=${leadMs}:all=1` : null,
    `apad=whole_dur=${totalDur.toFixed(3)}`,
  ].filter(Boolean).join(',');

  execFileSync(ffmpegBin, [
    '-loglevel', 'error', '-y',
    '-i', dryVoicePath,
    '-ar', String(sr), '-ac', '2',
    '-af', voiceFilters,
    '-t', totalDur.toFixed(3),
    '-c:a', 'pcm_s16le',
    voiceStem,
  ], { stdio: 'pipe' });

  // 2. 渲染音乐片段并合成音乐母线 + 侧链自动闪避（人声开口立刻压低，停顿平滑回升）
  const loudnessCache = new Map();
  const musicCueFiles = [];
  for (let i = 0; i < (plan.musicCues || []).length; i += 1) {
    const cue = plan.musicCues[i];
    const wav = path.join(mixDir, `mus_${i}_${cue.role}.wav`);
    buildRenderedCueWav(cue, wav, ffmpegBin, { isMusic: true, cfg, loudnessCache });
    musicCueFiles.push({ file: wav, startSec: cue.startSec });
  }
  const musicRawStem = path.join(mixDir, 'music_raw.wav');
  const musicDuckedStem = path.join(mixDir, 'music_ducked.wav');
  const hasMusic = sumDelayedCuesToStem(musicCueFiles, totalDur, musicRawStem, ffmpegBin, sr);
  if (hasMusic) {
    execFileSync(ffmpegBin, [
      '-loglevel', 'error', '-y',
      '-i', musicRawStem,
      '-i', voiceStem,
      '-filter_complex',
      `[0:a][1:a]sidechaincompress=threshold=${cfg.duckThreshold}:ratio=${cfg.duckRatio}:attack=${cfg.duckAttackMs}:release=${cfg.duckReleaseMs}:makeup=1:link=average[ducked]`,
      '-map', '[ducked]',
      '-ar', String(sr), '-ac', '2',
      '-c:a', 'pcm_s16le',
      musicDuckedStem,
    ], { stdio: 'pipe' });
  }

  // 3. 渲染克制音效片段并合成音效母线
  const sfxCueFiles = [];
  for (let i = 0; i < (plan.sfxCues || []).length; i += 1) {
    const cue = plan.sfxCues[i];
    const wav = path.join(mixDir, `sfx_${i}_${cue.role}.wav`);
    buildRenderedCueWav(cue, wav, ffmpegBin, { isMusic: false, cfg, loudnessCache });
    sfxCueFiles.push({ file: wav, startSec: cue.startSec });
  }
  const sfxStem = path.join(mixDir, 'sfx_stem.wav');
  const hasSfx = sumDelayedCuesToStem(sfxCueFiles, totalDur, sfxStem, ffmpegBin, sr);

  // 4. 合成原始母带（不压缩比例直接相加，保留人声 0 dB 锚点）
  const preMasterWav = path.join(mixDir, 'pre_master.wav');
  const mixInputs = [voiceStem];
  if (hasMusic) mixInputs.push(musicDuckedStem);
  if (hasSfx) mixInputs.push(sfxStem);

  const sumArgs = ['-loglevel', 'error', '-y'];
  for (const f of mixInputs) sumArgs.push('-i', f);
  const tags = mixInputs.map((_, i) => `[${i}:a]`).join('');
  execFileSync(ffmpegBin, [
    ...sumArgs,
    '-filter_complex', `${tags}amix=inputs=${mixInputs.length}:duration=first:normalize=0,atrim=0:${totalDur.toFixed(3)}[sum]`,
    '-map', '[sum]',
    '-ar', String(sr), '-ac', '2',
    '-c:a', 'pcm_s16le',
    preMasterWav,
  ], { stdio: 'pipe' });

  // 5. 双遍 EBU R128 响度归一化终混编码（I=-16 LUFS, TP=-1.5 dBTP, LRA=11）
  const targetFormat = String(format || (/\.m4a$/i.test(String(outputPath || '')) ? 'm4a' : 'mp3')).toLowerCase();
  const codecArgs = targetFormat === 'm4a'
    ? ['-c:a', 'aac', '-b:a', `${cfg.outputBitrateKbps}k`, '-movflags', '+faststart']
    : ['-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '1'];

  const measured = measureLoudnorm(preMasterWav, ffmpegBin, cfg);
  const loudnormFilter = measured && Number.isFinite(Number(measured.input_i))
    ? `loudnorm=I=${cfg.targetLufs}:TP=${cfg.truePeakDb}:LRA=${cfg.lra}:measured_I=${measured.input_i}:measured_LRA=${measured.input_lra}:measured_TP=${measured.input_tp}:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:linear=true`
    : `loudnorm=I=${cfg.targetLufs}:TP=${cfg.truePeakDb}:LRA=${cfg.lra}`;

  execFileSync(ffmpegBin, [
    '-loglevel', 'error', '-y',
    '-i', preMasterWav,
    '-ar', String(sr), '-ac', '2',
    '-af', loudnormFilter,
    ...codecArgs,
    outputPath,
  ], { stdio: 'pipe' });

  const finalMeasured = measureLoudnorm(outputPath, ffmpegBin, cfg);
  onProgress(
    `声音设计混音完成：音乐 ${plan.musicCues.length} 段，音效 ${plan.sfxCues.length} 处，`
    + `成片实测 ${finalMeasured?.input_i ?? '-'} LUFS / True Peak ${finalMeasured?.input_tp ?? '-'} dBTP`,
  );

  return {
    outputPath,
    voiceStem,
    musicDuckedStem: hasMusic ? musicDuckedStem : '',
    sfxStem: hasSfx ? sfxStem : '',
    measured: finalMeasured,
    mixSummary: {
      musicCues: plan.musicCues.map((c) => ({
        role: c.role,
        file: c.asset.file,
        startSec: c.startSec,
        durationSec: c.durationSec,
        gainDb: c.gainDb,
      })),
      sfxCues: plan.sfxCues.map((c) => ({
        role: c.role,
        file: c.asset.file,
        startSec: c.startSec,
        durationSec: c.durationSec,
        gainDb: c.gainDb,
      })),
      params: {
        targetLufs: cfg.targetLufs,
        truePeakDb: cfg.truePeakDb,
        lra: cfg.lra,
        introGainDb: cfg.introGainDb,
        transitionGainDb: cfg.transitionGainDb,
        bedGainDb: cfg.bedGainDb,
        bedFadeOutSec: cfg.bedFadeOutSec,
        outroGainDb: cfg.outroGainDb,
        duckThreshold: cfg.duckThreshold,
        duckRatio: cfg.duckRatio,
        duckAttackMs: cfg.duckAttackMs,
        duckReleaseMs: cfg.duckReleaseMs,
        sfxActionGainDb: cfg.sfxActionGainDb,
        sfxAmbienceGainDb: cfg.sfxAmbienceGainDb,
        sfxLeadSec: cfg.sfxLeadSec,
        voiceEq: `${cfg.voiceDeMudHz}Hz ${cfg.voiceDeMudDb}dB / ${cfg.voicePresenceHz}Hz +${cfg.voicePresenceDb}dB`,
        musicPocketEq: `${cfg.musicPocketEq1Hz}Hz ${cfg.musicPocketEq1Db}dB / ${cfg.musicPocketEq2Hz}Hz ${cfg.musicPocketEq2Db}dB`,
      },
      finalLoudness: finalMeasured ? {
        integratedLufs: Number(finalMeasured.input_i),
        truePeakDb: Number(finalMeasured.input_tp),
        lra: Number(finalMeasured.input_lra),
      } : null,
    },
  };
}

// 导出约 1 分钟的「无背景音乐 vs 有背景音乐与音效」对照音频，方便直接 A/B 对比听感。
export function exportBgmCompareClips({
  dryVoicePath,
  mixedPath,
  outDir,
  introLeadSec = 0,
  durationSec = 65,
  ffmpegBin,
  format = 'm4a',
} = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const ext = format === 'mp3' ? 'mp3' : 'm4a';
  const codecArgs = ext === 'm4a'
    ? ['-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart']
    : ['-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '1'];

  const noBgmPath = path.join(outDir, `01_无背景音乐_约1分钟.${ext}`);
  const withBgmPath = path.join(outDir, `02_有背景音乐与音效_约1分钟.${ext}`);

  const dryDur = Math.max(10, Number(durationSec) || 65);
  const mixedDur = dryDur + Math.max(0, Number(introLeadSec) || 0);

  execFileSync(ffmpegBin, [
    '-loglevel', 'error', '-y',
    '-i', dryVoicePath,
    '-t', dryDur.toFixed(2),
    '-ar', '44100', '-ac', '2',
    '-af', `highpass=f=75,loudnorm=I=-16.0:TP=-1.5:LRA=11,afade=t=out:st=${Math.max(0, dryDur - 1.5).toFixed(2)}:d=1.5:curve=qsin`,
    ...codecArgs,
    noBgmPath,
  ], { stdio: 'pipe' });

  execFileSync(ffmpegBin, [
    '-loglevel', 'error', '-y',
    '-i', mixedPath,
    '-t', mixedDur.toFixed(2),
    '-ar', '44100', '-ac', '2',
    '-af', `afade=t=out:st=${Math.max(0, mixedDur - 1.5).toFixed(2)}:d=1.5:curve=qsin`,
    ...codecArgs,
    withBgmPath,
  ], { stdio: 'pipe' });

  return { noBgmPath, withBgmPath };
}
