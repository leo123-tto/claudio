// 听讲 v3 纯代码文稿检查（L1–L13）：在付钱跑事实复核与配音之前，用确定性规则拦掉超长句、跑偏引文、禁用套话、缺结构标记与越界个人句。
// 源码不含任何个人词表；听众画像关键词（profileTerms）与额外禁词（podcasts/lint-extra.txt）均从数据目录运行时传入。
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { V3_GLOSSARY_MAX, V3_GLOSSARY_MIN } from './podcasts.js';

const CJK_RE = /[\u4e00-\u9fff]/g;
const SENTENCE_SPLIT_RE = /[。！？!?；;…\n]+/;
const NUM_RE = /\d+|[一二三四五六七八九〇零两]{2,}年|(?:[二三四五六七八九十百千万亿两几]|一[十百千万亿])[一二三四五六七八九十百千万亿两几]*(?:个|张|成|倍|次|层|处|篇|条)|百分之|一半/g;
const CLAIM_RE = /(?:论文|报告|自传|证词)(?:里|中)?(?:说|写|给|把|举|点|管|对|列)/;
const OWN_METAPHOR_RE = /打个比方|好比|就像|像是/g;
const OWN_METAPHOR_TAG_RE = /打个比方|好比/;
const INFERENCE_MARK_RE = /推论|我替你想|不是论文|论文里没写|我的话/;
const STAT_JARGON_RE = /回归模型|中介作用|中介效应|组内相关系数|趋同度|信度偏低|区分度不够|显著正相关|显著负相关|混合支持|子样本/;
const DOMAIN_MENTION_RE = {
  AI: /AI|人工智能/i,
  心理: /心理/,
  管理: /管理/,
  金融: /金融/,
};
const INTRO_TOPIC_RE = /今天|这期|这一期|聊|讲|说的是|围绕|主题|方向|问题/;
const INTRO_VALUE_RE = /带走|弄清|看清|明白|搞懂|学会|用得上|判断|怎么|有关|遇到|面对|工作|团队|决策|复盘|项目|日常|避开|少踩/;

export const DEFAULT_LINT_BANS = [
  { name: '开场套话', re: /大家好|欢迎收听|各位听众|本期节目|今天我们来聊|我是你的/ },
  { name: '报幕', re: /接下来我们|下面进入|首先[^。]{0,30}其次|让我们一起/ },
  { name: '捧哏', re: /太准了|说得好|原来如此|没错没错|你说得对/ },
  { name: '夸大', re: /判了?死刑|彻底颠覆|震惊|全都?慌了|众所周知|毫无疑问|革命性/ },
  { name: '预告下期', re: /下一?期|下回|下次节目/ },
  { name: '行话', re: /if-else|写代码的时候|调试一下|跑个脚本/ },
  { name: '符号', re: /https?:\/\/|doi\.org|[#*`]|^\s*\d+[.、]/ },
  { name: '替他宣布现状', re: /你(最近|正在|昨天|上周|这几天|现在正|已经开始)/ },
  { name: '禁区', re: /你的?(客户|当事人|太太|爱人|孩子|家人|父母)|案号/ },
  { name: '未核对出处', re: /没(?:有)?核对(?:过)?(?:出处)?|未(?:经)?核[实对]|没(?:有)?核实|没(?:有)?查证|未(?:经)?查证|没查过出处|出处未核|未核出处/ },
];

export function countCjk(text) {
  const m = String(text || '').match(CJK_RE);
  return m ? m.length : 0;
}

export function splitSentences(text) {
  return String(text || '')
    .split(SENTENCE_SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => countCjk(s) > 0);
}

// 读取数据目录 podcasts/lint-extra.txt（一行一条正则，# 开头为注释；不进仓库）。
export function loadExtraLintBans({ dir = config.paths.podcasts, file = '' } = {}) {
  const target = file || path.join(dir, 'lint-extra.txt');
  let raw = '';
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    try {
      out.push(new RegExp(trimmed));
    } catch { /* 忽略非法正则行 */ }
  }
  return out;
}

function normalizeExtraBans(extraBans) {
  const out = [];
  for (const item of Array.isArray(extraBans) ? extraBans : []) {
    if (item instanceof RegExp) {
      out.push(item);
    } else if (typeof item === 'string' && item.trim()) {
      try {
        out.push(new RegExp(item.trim()));
      } catch { /* ignore */ }
    }
  }
  return out;
}

export function lintScript(script, brief = {}, opts = {}) {
  const {
    quoteMode = 'voice',
    hasPrevCarry = Boolean(opts.prevCarry),
    profileTerms = [],
    extraBans = [],
    domain = String(script?.domain || '').trim(),
    minChars = 2800,
    maxChars = 3800,
    minChapters = 4,
    maxChapters = 6,
    minGlossary = V3_GLOSSARY_MIN,
    maxGlossary = V3_GLOSSARY_MAX,
    minIntroChars = minChars < 1500 ? 35 : 55,
    maxIntroChars = 240,
  } = opts;

  const cleanTerms = (Array.isArray(profileTerms) ? profileTerms : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const compiledExtraBans = normalizeExtraBans(extraBans);

  const briefQuotes = Array.isArray(brief?.quotes) ? brief.quotes : [];
  const briefFacts = Array.isArray(brief?.facts)
    ? brief.facts
    : (Array.isArray(brief?.verifiedFacts) ? brief.verifiedFacts : []);
  const Q = new Map(briefQuotes.filter((x) => x?.id).map((x) => [x.id, x]));
  const F = new Set(briefFacts.map((x) => x?.id).filter(Boolean));

  const limitedScope = typeof opts.limitedScope === 'boolean'
    ? opts.limitedScope
    : (Array.isArray(brief?.sources) && brief.sources.some((s) => s?.readScope && s.readScope !== 'fulltext'));

  const chapters = Array.isArray(script?.chapters) ? script.chapters : [];
  const turns = [];
  for (let ci = 0; ci < chapters.length; ci += 1) {
    const chTurns = Array.isArray(chapters[ci]?.turns) ? chapters[ci].turns : [];
    for (let ti = 0; ti < chTurns.length; ti += 1) {
      turns.push({ ci, ti, turn: chTurns[ti] || {} });
    }
  }

  const A = turns.filter(({ turn }) => turn.speaker === 'A');
  const B = turns.filter(({ turn }) => turn.speaker === 'B');
  const total = turns.reduce((acc, { turn }) => acc + countCjk(turn.text), 0);
  const bchars = B.reduce((acc, { turn }) => acc + countCjk(turn.text), 0);

  const errors = [];
  const warnings = [];

  // L1 总量与章节数
  if (total < minChars || total > maxChars) {
    errors.push(`L1 总汉字 ${total} 不在 ${minChars}–${maxChars}`);
  }
  if (chapters.length < minChapters || chapters.length > maxChapters) {
    errors.push(`L1 章节数 ${chapters.length} 需 ${minChapters}–${maxChapters}`);
  }

  // L2 句长（只查主讲）
  const allS = [];
  for (const { ci, ti, turn } of A) {
    for (const s of splitSentences(turn.text)) {
      allS.push({ ci, ti, s, len: countCjk(s) });
    }
  }
  const long32 = allS.filter((x) => x.len > 32);
  const long25 = allS.filter((x) => x.len > 25);
  const avg = allS.length ? allS.reduce((acc, x) => acc + x.len, 0) / allS.length : 0;
  const maxSentence = allS.length ? Math.max(...allS.map((x) => x.len)) : 0;

  if (long32.length) {
    errors.push(`L2 超过 32 字的句子 ${long32.length} 句：「${long32[0].s.slice(0, 20)}…」（${long32[0].ci + 1}.${long32[0].ti + 1}）`);
  }
  if (long25.length > Math.max(3, allS.length * 0.05)) {
    errors.push(`L2 超过 25 字的句子 ${long25.length} 句，超过上限`);
  }
  if (avg > 18) {
    errors.push(`L2 平均句长 ${avg.toFixed(1)} > 18`);
  }

  // L3 轮次长度
  for (const { ci, ti, turn } of A) {
    const n = countCjk(turn.text);
    if (n > 130) errors.push(`L3 主讲单轮 ${n} 字 > 130（${ci + 1}.${ti + 1}）`);
  }
  for (const { ci, ti, turn } of B) {
    const n = countCjk(turn.text);
    if (n > 70) errors.push(`L3 原文声单轮 ${n} 字 > 70（${ci + 1}.${ti + 1}）`);
  }

  // L4 原文声
  if (quoteMode === 'narrator') {
    if (B.length > 0) {
      errors.push(`L4 quoteMode=narrator 时不得出现 B 轮（当前 ${B.length} 次）`);
    }
    const quoteA = A.filter(({ turn }) => Boolean(turn.quoteId));
    const uniqueIds = new Set(quoteA.map(({ turn }) => turn.quoteId));
    if (uniqueIds.size !== quoteA.length) {
      errors.push('L4 同一条引文念了两次');
    }
    if (quoteA.length < 2 || quoteA.length > 6) {
      errors.push(`L4 带 quoteId 的主讲引文轮 ${quoteA.length} 次，需 2–6 次`);
    }
    for (const { ci, ti, turn } of quoteA) {
      if (!Q.has(turn.quoteId)) {
        errors.push(`L4 引文轮没有绑定已核引文（${ci + 1}.${ti + 1}）`);
      } else if (!String(turn.text || '').includes(Q.get(turn.quoteId).zh)) {
        errors.push(`L4 引文轮未原样包含底稿译文（${ci + 1}.${ti + 1}）`);
      }
    }
  } else {
    for (const { ci, ti, turn } of B) {
      if (!turn.quoteId || !Q.has(turn.quoteId)) {
        errors.push(`L4 原文声没有绑定已核引文（${ci + 1}.${ti + 1}）`);
      } else {
        const q = Q.get(turn.quoteId);
        if (turn.text !== q.zh) {
          errors.push(`L4 原文声的字和底稿译文不一致（${ci + 1}.${ti + 1}）`);
        }
        if (/[？?]/.test(String(turn.text || '')) && !String(q.quote || '').includes('?')) {
          errors.push(`L4 原文声出现原文没有的问句（${ci + 1}.${ti + 1}）`);
        }
      }
    }
    const uniqueB = new Set(B.map(({ turn }) => turn.quoteId));
    if (uniqueB.size !== B.length) {
      errors.push('L4 同一条引文念了两次');
    }
    if (B.length < 2 || B.length > 6) {
      errors.push(`L4 原文声 ${B.length} 次，需 2–6 次`);
    }
    if (total > 0 && bchars / total > 0.12) {
      errors.push(`L4 原文声占比 ${Math.round((bchars / total) * 100)}% > 12%`);
    }
    for (let i = 0; i < turns.length; i += 1) {
      if (turns[i].turn.speaker === 'B' && turns[i].ti === 0) {
        errors.push(`L4 原文声不能做一章的第一句（${turns[i].ci + 1}.1）`);
      }
      if (i > 0 && turns[i].turn.speaker === 'B' && turns[i - 1].turn.speaker === 'B') {
        errors.push(`L4 两段原文声相邻（${turns[i].ci + 1}.${turns[i].ti + 1}）`);
      }
    }
  }

  // L5 禁用内容与学术统计黑话（只查主讲）
  const briefTermNames = new Set(
    (Array.isArray(brief?.terms) ? brief.terms : [])
      .map((t) => String(t?.term || '').trim())
      .filter(Boolean),
  );
  for (const { ci, ti, turn } of A) {
    const text = String(turn.text || '');
    for (const { name, re } of DEFAULT_LINT_BANS) {
      const m = text.match(re);
      if (m) errors.push(`L5 ${name}：${m[0]}（${ci + 1}.${ti + 1}）`);
    }
    const jargonHit = text.match(STAT_JARGON_RE);
    if (jargonHit && !briefTermNames.has(jargonHit[0])) {
      errors.push(`L5 论文统计黑话未翻成大白话：${jargonHit[0]}（${ci + 1}.${ti + 1}）`);
    }
    if (/[A-Za-z]{13,}/.test(text)) {
      errors.push(`L5 过长英文（${ci + 1}.${ti + 1}）`);
    }
    for (const extraRe of compiledExtraBans) {
      const m = text.match(extraRe);
      if (m) errors.push(`L5 扩展禁词：${m[0]}（${ci + 1}.${ti + 1}）`);
    }
  }

  // L6 开头导语（约 30 秒定坐标：分类点题 + 为什么有关 + 带走什么）与故事开场
  const ch0Turns = Array.isArray(chapters[0]?.turns) ? chapters[0].turns : [];
  const first = ch0Turns[0];
  if (!first || first.speaker !== 'A' || first.kind !== 'intro') {
    errors.push('L6 第一章开头必须是主讲的开头导语（kind=intro），先用约 30 秒说清今天讲什么、属于哪类、为什么有关、能带走什么');
  }
  const introTurns = A.filter(({ turn }) => turn.kind === 'intro');
  if (introTurns.some(({ ci }) => ci !== 0)) {
    errors.push('L6 kind=intro 只能出现在第一章最开头');
  }
  let leadingIntroCount = 0;
  for (const t of ch0Turns) {
    if (t?.speaker === 'A' && t?.kind === 'intro') leadingIntroCount += 1;
    else break;
  }
  const ch0IntroTurns = ch0Turns.slice(0, leadingIntroCount);
  if (introTurns.length > leadingIntroCount) {
    errors.push('L6 kind=intro 必须连续放在第一章最开头，不能插到故事中段');
  }
  if (ch0IntroTurns.length > 0) {
    const introText = ch0IntroTurns.map((t) => String(t.text || '')).join('');
    const introCjk = countCjk(introText);
    if (introCjk < minIntroChars || introCjk > maxIntroChars) {
      errors.push(`L6 开头导语 ${introCjk} 字不在 ${minIntroChars}–${maxIntroChars} 字（目标约 30 秒 / 90–140 字）`);
    }
    const domainRe = DOMAIN_MENTION_RE[domain];
    if (domainRe && !domainRe.test(introText)) {
      errors.push(`L6 开头导语未点明本期所属方向（${domain}）`);
    }
    if (!INTRO_TOPIC_RE.test(introText)) {
      errors.push('L6 开头导语未一句话点清今天讲什么');
    }
    if (!INTRO_VALUE_RE.test(introText)) {
      errors.push('L6 开头导语未说明为什么跟听众有关或听完能带走什么');
    }
  }
  const ch0Hooks = ch0Turns.slice(leadingIntroCount).filter((t) => t?.speaker === 'A' && t?.kind === 'hook');
  if (ch0Hooks.length < 1) {
    errors.push('L6 开头导语之后缺少具体场景/反常事实开场（第一章需有 kind=hook）');
  }

  let head = '';
  let headEndIdx = 0;
  for (let i = 0; i < turns.length; i += 1) {
    head += String(turns[i].turn.text || '');
    headEndIdx = i;
    if (countCjk(head) >= 550) break;
  }
  const hasQuestionInHead = /[？?]/.test(head)
    || turns.slice(0, Math.max(headEndIdx + 1, 16)).some(({ turn }) => turn.kind === 'question');
  if (!hasQuestionInHead) {
    errors.push('L6 前 550 字内没有抛出问题');
  }
  const questionCount = A.filter(({ turn }) => turn.kind === 'question').length;
  if (questionCount !== 1) {
    errors.push(`L6 kind=question 必须恰好 1 处（当前 ${questionCount} 处）`);
  }

  // L7 关于听众
  const prof = A.filter(({ turn }) => turn.kind === 'profile');
  if (prof.length > 2) {
    errors.push('L7 kind=profile 超过 2 处');
  }
  if (chapters.length > 0 && prof.some(({ ci }) => ci !== 0 && ci !== chapters.length - 1)) {
    errors.push('L7 kind=profile 只能在第一章或最后一章');
  }
  if (cleanTerms.length > 0) {
    for (const { ci, ti, turn } of A) {
      if (['intro', 'hook', 'profile', 'road', 'metaphor', 'guess'].includes(turn.kind)) continue;
      for (const s of splitSentences(turn.text)) {
        if (s.includes('你') && cleanTerms.some((k) => s.includes(k))) {
          errors.push(`L7 非 profile 轮次出现个人信息句：${s.slice(0, 18)}…（${ci + 1}.${ti + 1}）`);
        }
      }
    }
  }

  // L8 出处与比方
  const seenNums = new Set();
  for (const { turn } of A) {
    if (Array.isArray(turn.factIds) && turn.factIds.length) {
      for (const m of String(turn.text || '').matchAll(NUM_RE)) seenNums.add(m[0]);
    }
  }
  const numExemptKinds = new Set(['intro', 'hook', 'inference', 'limits', 'metaphor', 'guess', 'chapter_wrap', 'takeaway', 'road', 'recap', 'profile', 'question']);
  for (let i = 0; i < turns.length; i += 1) {
    const { ci, ti, turn } = turns[i];
    if (turn.speaker !== 'A') continue;
    const text = String(turn.text || '');
    const hasFacts = Array.isArray(turn.factIds) && turn.factIds.length > 0;
    const nextTurn = turns[i + 1]?.turn || {};
    if (CLAIM_RE.test(text) && !hasFacts && nextTurn.speaker !== 'B') {
      errors.push(`L8 “论文/报告说”没挂事实（${ci + 1}.${ti + 1}）`);
    }
    if (!numExemptKinds.has(turn.kind) && !hasFacts) {
      NUM_RE.lastIndex = 0;
      const hit = NUM_RE.exec(text);
      if (hit && !seenNums.has(hit[0])) {
        warnings.push(`L8 有数字或年份但没挂事实：${hit[0]}（${ci + 1}.${ti + 1}）${text.slice(0, 16)}…`);
      }
    }
    for (const fid of Array.isArray(turn.factIds) ? turn.factIds : []) {
      if (!F.has(fid)) {
        errors.push(`L8 事实 ${fid} 不在底稿里（${ci + 1}.${ti + 1}）`);
      }
    }
  }
  const ownMetaphorHits = [];
  for (const { ci, ti, turn } of A) {
    const text = String(turn.text || '');
    const m = text.match(OWN_METAPHOR_RE);
    if (m && m.length) {
      ownMetaphorHits.push({
        ci,
        ti,
        loc: `${ci + 1}.${ti + 1}`,
        kind: turn.kind || '',
        matches: [...new Set(m)],
        text,
      });
    }
    if (OWN_METAPHOR_TAG_RE.test(text) && turn.kind !== 'metaphor') {
      errors.push(`L8 自己的比方要标 kind=metaphor（${ci + 1}.${ti + 1}）`);
    }
  }
  const softErrors = [];
  if (ownMetaphorHits.length > 2) {
    const locSummary = ownMetaphorHits
      .map((h) => `${h.loc}「${h.matches.join('/')}」`)
      .join('、');
    const msg = `L8 主讲自己的比方 ${ownMetaphorHits.length} 处 > 2（${locSummary}）`;
    errors.push(msg);
    softErrors.push(msg);
  }

  // L9 收尾与回问
  const lastChapterTurns = chapters.length ? (chapters[chapters.length - 1]?.turns || []) : [];
  const lastKinds = lastChapterTurns.map((t) => t?.kind);
  if (!lastKinds.includes('takeaway') || !lastKinds.includes('road')) {
    errors.push('L9 最后一章必须有 takeaway 和 road');
  }
  const roadTurns = lastChapterTurns.filter((t) => t?.kind === 'road');
  if (roadTurns.length && !/[？?]\s*$/.test(String(roadTurns[roadTurns.length - 1].text || ''))) {
    errors.push('L9 road 必须以问句结束');
  }
  if (hasPrevCarry) {
    const firstTwoKinds = chapters.slice(0, 2).flatMap((ch) => (ch?.turns || []).map((t) => t?.kind));
    if (!firstTwoKinds.includes('recap')) {
      errors.push('L9 缺 recap（有上一期 carry 时前两章必须回问）');
    }
  }

  // L10 边界和交代
  const kinds = A.map(({ turn }) => turn.kind);
  if (kinds.filter((k) => k === 'limits').length < 1) {
    errors.push('L10 缺 kind=limits（边界）');
  }
  if (limitedScope && !kinds.includes('scope')) {
    errors.push('L10 有未读全文的来源被提到，但缺 kind=scope 的一句交代');
  }
  for (const { ci, ti, turn } of A) {
    if (turn.kind === 'scope' && (ci === 0 || countCjk(turn.text) > 90)) {
      errors.push(`L10 scope 不能放第一章，且不超过 90 字（${ci + 1}.${ti + 1}）`);
    }
    if (turn.kind === 'inference' && !INFERENCE_MARK_RE.test(String(turn.text || ''))) {
      errors.push(`L10 inference 没有明说是推论（${ci + 1}.${ti + 1}）`);
    }
  }

  // L11 名词卡与新概念数量控制（统一上限 2–5 张，推荐 2–4 个核心概念，且每个词必须在正文里讲到）
  const glossary = Array.isArray(script?.glossary) ? script.glossary : [];
  if (glossary.length < minGlossary || glossary.length > maxGlossary || glossary.some((x) => !String(x?.en || '').trim())) {
    errors.push(`L11 名词卡需 ${minGlossary}–${maxGlossary} 张且都有英文（当前 ${glossary.length} 张）`);
  } else if (glossary.length > 4) {
    warnings.push(`L11 名词卡 ${glossary.length} 张偏多（建议控制在 2–4 个核心概念）`);
  }
  const allSpokenText = turns.map(({ turn }) => String(turn.text || '')).join('\n');
  for (const item of glossary) {
    const term = String(item?.term || '').trim();
    if (term && !allSpokenText.includes(term)) {
      warnings.push(`L11 名词卡「${term}」未在口播正文中出现，确认是否漏讲大白话解释`);
    }
  }

  // L12 停顿
  const beats = A.filter(({ turn }) => turn.pause === 'beat').length;
  const longs = A.filter(({ turn }) => turn.pause === 'long').length;
  if (beats < 4 || beats > 12) {
    errors.push(`L12 beat 停顿 ${beats} 处，需 4–12`);
  }
  if (longs > 2) {
    errors.push(`L12 long 停顿 ${longs} 处，最多 2 处`);
  }

  // L13 跨期 carry
  const carry = script?.carry || {};
  if (['oneLine', 'recapQuestion', 'recapAnswer', 'roadQuestion'].some((k) => !String(carry[k] || '').trim())) {
    errors.push('L13 carry 四项不全');
  }

  // L14 每章结尾一句话收住「这一章说明了什么」（除最后一章外）
  let chapterWraps = 0;
  for (let ci = 0; ci < Math.max(0, chapters.length - 1); ci += 1) {
    const chTurns = Array.isArray(chapters[ci]?.turns) ? chapters[ci].turns : [];
    const tailStart = Math.max(0, chTurns.length - 2);
    const wrapIdx = chTurns.findIndex((t, idx) => idx >= tailStart && t?.speaker === 'A' && t?.kind === 'chapter_wrap');
    if (wrapIdx < 0) {
      errors.push(`L14 第 ${ci + 1} 章结尾缺少一句话小结（最后 2 轮内需有 kind=chapter_wrap 说明这一章讲清了什么）`);
    } else {
      chapterWraps += 1;
      const wrapLen = countCjk(chTurns[wrapIdx].text);
      if (wrapLen > 95) {
        errors.push(`L14 第 ${ci + 1} 章小结过长（${wrapLen} 字 > 95，请用一两句短话收住）`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    softErrors,
    warnings,
    ownMetaphorHits,
    stats: {
      totalCjk: total,
      narratorSentences: allS.length,
      avgSentence: Math.round(avg * 10) / 10,
      over25: long25.length,
      maxSentence,
      quoteTurns: quoteMode === 'narrator' ? A.filter(({ turn }) => Boolean(turn.quoteId)).length : B.length,
      quoteShare: total > 0 ? `${((bchars / total) * 100).toFixed(1)}%` : '0.0%',
      beats,
      longs,
      introCjk: ch0IntroTurns.reduce((n, t) => n + countCjk(t.text), 0),
      chapterWraps,
      glossaryCount: glossary.length,
      ownMetaphors: ownMetaphorHits.length,
      estMinutes: `${(total / 250).toFixed(1)}–${(total / 215).toFixed(1)}`,
    },
  };
}

// 仅当全部错误都属于软约束（当前仅 L8 主讲比方数量略超；事实/引文/来源/归属类永不入列）时返回 true。
export function isOnlySoftLintErrors(result) {
  if (!result || result.ok) return false;
  const errs = Array.isArray(result.errors) ? result.errors : [];
  const soft = Array.isArray(result.softErrors) ? result.softErrors : [];
  if (!errs.length || soft.length !== errs.length) return false;
  const softSet = new Set(soft);
  return errs.every((e) => softSet.has(e));
}

// 仅将 softErrors 降为告警，所有硬错误（事实/引文/来源/归属等）保持原样拦截。
export function downgradeSoftLintErrors(result) {
  const errs = Array.isArray(result?.errors) ? result.errors : [];
  const softSet = new Set(Array.isArray(result?.softErrors) ? result.softErrors : []);
  const remainingErrors = [];
  const downgradedErrors = [];
  for (const e of errs) {
    if (softSet.has(e)) downgradedErrors.push(e);
    else remainingErrors.push(e);
  }
  const warnings = [
    ...(Array.isArray(result?.warnings) ? result.warnings : []),
    ...downgradedErrors.map((e) => `L8 降级告警（定向修改后仍超限，已放行）：${e}`),
  ];
  return {
    ...result,
    ok: remainingErrors.length === 0,
    errors: remainingErrors,
    softErrors: [],
    downgradedErrors,
    warnings,
  };
}

export function formatTargetedLintFeedback(result) {
  if (!result?.errors?.length) return '';
  const hits = Array.isArray(result.ownMetaphorHits) ? result.ownMetaphorHits : [];
  const lines = [
    '【定向修改清单：只删减多余比方，不要重写整篇】',
    `当前文稿其余硬性检查均已通过，仅存在软性数量超限：${result.errors.join('；')}。`,
  ];
  if (hits.length) {
    lines.push('检测到的主讲比方/类比表达清单（章.轮）：');
    for (const h of hits) {
      const kindTag = h.kind ? `，kind=${h.kind}` : '';
      lines.push(`- [${h.loc}]（命中：${h.matches.join('、')}${kindTag}）原句：「${h.text}」`);
    }
  }
  lines.push(
    '修改要求：',
    '1. 最多保留 2 处最核心的比方（优先保留已标 kind="metaphor" 的轮次），其余清单位置里的「打个比方」「好比」「就像」「像是」请删掉或改写成平实直述句，使全篇含上述表达的主讲轮次 ≤ 2 处。',
    '2. 只改上面清单里需要删减的轮次，如果某轮删掉比方后不再是比方，把它的 kind="metaphor" 去掉；其余所有轮次逐字保持原样，不要重写整篇。',
    '3. 严禁修改任何 speaker="B" 原文声轮次、quoteId、factIds、glossary、carry、章节标题与顺序，也不要新增任何底稿里没有的事实、数字、年份或人名。',
  );
  return lines.join('\n');
}

export function formatLintFeedback(result) {
  if (!result?.errors?.length) return '';
  const lines = ['【上一稿没通过，这一稿必须逐条改掉】', '文稿检查：'];
  for (const err of result.errors) lines.push(`- ${err}`);
  const hits = Array.isArray(result.ownMetaphorHits) ? result.ownMetaphorHits : [];
  if (hits.length > 2) {
    lines.push('其中 L8 检出的主讲比方位置（章.轮，最多保留 2 处，其余删掉「打个比方/好比/就像/像是」）：');
    for (const h of hits) {
      lines.push(`- [${h.loc}]（${h.matches.join('、')}）：「${h.text}」`);
    }
  }
  lines.push('其他地方不要动。');
  return lines.join('\n');
}
