// 每周听讲的 Gemini API 客户端（只喂公开资料；key 绝不打印、不进日志、不进 URL）。
// 安全与记账规矩：
//   - 必须显式通过 GEMINI_API_KEY_FILE 指定听讲专用 key 文件，不静默回退到生图 key、环境变量或系统钥匙串。
//   - 所有付费模型调用在拿到 HTTP 200 响应后立即入账（在 JSON.parse 之前），坏 JSON / 校验失败同样入账。
//   - Deep Research 发起前原子占名额并预扣保守费用；结束后按真实用量结算，字段缺失/失败/超时按保守估价入账而不记 0。
// 格式无关的事实严谨基础设施：
//   - 代码引文核对（verifyQuoteInSourceText / verifyDigestFacts）：逐条在对应来源正文/摘要里比对原文引文 quote，
//     丢弃未匹配原文与 metadata_only 挂载条目，按管线真实 sourceRecords 回填 readScope 与 sources，单独标档 secondary。
//   - 写稿后低温度事实复核（factCheckScript / runFactCheckGate）：温度 0.1 比对核实底稿/原文与成稿，
//     发现事实错误重写一次，仍有错误则中止并抛出 PODCAST_FACTCHECK_FAILED。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONSERVATIVE_DR_FAILED_USD,
  CONSERVATIVE_DR_NO_USAGE_FLOOR_USD,
  CONSERVATIVE_DR_PRECHARGE_USD,
  estimateCost,
} from './podcast-budget.js';
import { isValidHttpUrl, V3_GLOSSARY_MAX, V3_GLOSSARY_MIN } from './podcasts.js';
import { validateProsodyText } from './podcast-prosody.js';
import {
  downgradeSoftLintErrors,
  formatLintFeedback,
  formatTargetedLintFeedback,
  isOnlySoftLintErrors,
  lintScript,
} from './podcast-lint.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_RESEARCH_AGENT = 'deep-research-preview-04-2026';
export const DEFAULT_SCRIPT_MODEL = 'gemini-4-neon';
export const DEFAULT_FACTCHECK_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_TTS_MODEL = 'gemini-3.8-flash-tts';

export const DEFAULT_LISTENER_BLOCK = '听众是一位不写代码的专业人士，下面用「你」称呼。除此之外对他一无所知，不要写任何关于他个人的话。';

export const ALLOWED_V3_TURN_KINDS = new Set([
  'intro', 'hook', 'profile', 'recap', 'question', 'guess', 'metaphor',
  'chapter_wrap', 'midrecap', 'limits', 'scope', 'inference', 'takeaway', 'road', 'next',
]);

export const FORM_SKELETONS = {
  biography: [
    '[biography 人物传记]',
    '讲一个人想弄明白一件事的经过：他想弄明白什么 → 在哪儿撞了墙 → 怎么换的思路 → 结果是什么、为什么成了今天的常识。',
    '人物的分量靠他自己的话撑：原文声念他写下或说过的原话。你不替他想，不替他感受。机制要在「他换思路」那一步讲透。',
  ].join('\n'),
  case: [
    '[case 案件推理]',
    '像办案一样讲：一个反常的现象 → 至少两种讲得通的解释 → 每种解释如果成立，应该能看到什么证据 → 哪一条证据把它们分开了 → 结论，以及这条证据证明不了什么。',
    '把两种解释都讲得有道理，不要一开始就偏向正确的那个。原文声念研究者的原话或报告的原句，相当于把证据念给他听。',
  ].join('\n'),
  question: [
    '[question 一个问题追到底]',
    '从头到尾只追一个问题：问题 → 一般人的答案 → 它为什么不对 → 真正的机制 → 回到问题，现在怎么答。',
    '没有人物也没关系，不要造。悬念来自问题本身：每答一层，露出下一层。原文声一期用两三次就够，挑最值得原样听的句子。',
  ].join('\n'),
  object: [
    '[object 跟着一样东西走]',
    '挑底稿里那一件具体的东西（一份报告里的一张账、一份公开数据、一个公开的模型），从头跟到尾：它是什么 → 它经历了什么 → 每一步露出什么机制 → 它的结局。',
    '每当讲得抽象了，就回到这样东西上。原文声念这件东西本身的文字。数字一次只给一个，给完停一下，说它意味着什么。',
  ].join('\n'),
};

export const V3_DOMAIN_RULES = {
  心理: '8. 第三段必须讲这项研究的边界：样本、方法，以及有没有复现的争议。底稿没有复现信息，就老实说「这项研究后来有没有被重复出来，今天的材料里没有」。',
  金融: '8. 只讲原理、风险机制和实证规律。不给任何投资建议，不提具体该买卖什么、什么时候买卖。',
  管理: '8. 研究来自别的行业（医院、工厂、学校）时，不要直接说成「在听众所在的行业也是这样」。要用，标成推论。',
  AI: '8. 不说任何一家公司的模型现在能做到什么、不能做到什么，除非底稿里有。论文的年份要说出来，提醒他这是哪一年的结论。',
};

export function redactKey(text, apiKey) {
  const s = String(text || '');
  if (!apiKey) return s;
  return s.split(apiKey).join('[REDACTED]');
}

// 只读显式配置的 GEMINI_API_KEY_FILE（不静默回退到生图 key、环境变量或系统钥匙串）。
export function readGeminiApiKey({
  keyFile = process.env.GEMINI_API_KEY_FILE || '',
} = {}) {
  const rawPath = String(keyFile || '').trim();
  if (!rawPath) {
    throw new Error('缺少听讲专用 Gemini API key：请显式配置 GEMINI_API_KEY_FILE（指向独立 key 文件，不静默回退到其他密钥）');
  }
  const expanded = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : path.resolve(rawPath);
  if (!fs.existsSync(expanded)) {
    throw new Error(`听讲专用 Gemini API key 文件不存在：${expanded}`);
  }
  const key = fs.readFileSync(expanded, 'utf8').trim();
  if (!key) {
    throw new Error(`听讲专用 Gemini API key 文件为空：${expanded}`);
  }
  return key;
}

// Deep Research 只在题目需要背景梳理时作补充，严格限定只引用学术论文、教科书和权威综述。
export function buildAcademicSupplementPrompt({ domain, title, query, seminalHint }) {
  return [
    `请用中文针对【${domain}】领域的经典知识题目「${title}」（检索词：${query}${seminalHint ? `；经典线索：${seminalHint}` : ''}）做一次严谨的学术背景梳理。`,
    '',
    '严格约束：',
    '- 只引用经过同行评审的学术论文、权威大学教科书、系统性综述（Systematic Review / Meta-Analysis）或知名研究机构公开工作论文（arXiv / NBER / SSRN）。',
    '- 严禁引用自媒体文章、营销博客、论坛帖或未经验证的新闻八卦。',
    '- 每篇引用必须给清：英文/中文标题、主要作者、发表年份、公开链接（DOI / arXiv / 出版页）；拿不准的不要编造。',
    '',
    '请重点梳理：',
    '1. 这个问题在学界是怎么被提出来的，有哪些奠基性论文或经典理论？',
    '2. 代表性实验设计、核心数据证据和近年权威综述的结论是什么？',
    '3. 证据边界与争议：方法局限、适用条件、是否存在复现失败或效应量缩水争议（尤其是心理学、管理学实证）？',
    '4. 核心专业概念的中英文对照与大白话释义。',
  ].join('\n');
}

export function extractInteractionText(interaction) {
  if (!interaction || typeof interaction !== 'object') return '';
  const collect = (list) => {
    const texts = [];
    for (const item of list || []) {
      if (typeof item === 'string' && item.trim()) { texts.push(item.trim()); continue; }
      if (typeof item?.text === 'string' && item.text.trim()) texts.push(item.text.trim());
      if (Array.isArray(item?.content)) {
        for (const part of item.content) {
          if (typeof part?.text === 'string' && part.text.trim()) texts.push(part.text.trim());
        }
      } else if (typeof item?.content === 'string' && item.content.trim()) {
        texts.push(item.content.trim());
      }
      if (Array.isArray(item?.parts)) {
        for (const part of item.parts) {
          if (typeof part?.text === 'string' && part.text.trim()) texts.push(part.text.trim());
        }
      }
    }
    return texts;
  };
  const fromOutputs = collect(interaction.outputs);
  if (fromOutputs.length) return fromOutputs[fromOutputs.length - 1];
  const fromSteps = collect(interaction.steps);
  if (fromSteps.length) return fromSteps[fromSteps.length - 1];
  return '';
}

function readOneUsage(u = {}) {
  return {
    inputTokens: Number(u.total_input_tokens ?? u.prompt_tokens ?? u.promptTokenCount ?? u.input_tokens ?? 0) || 0,
    cachedTokens: Number(u.cached_tokens ?? u.cachedContentTokenCount ?? u.total_cached_tokens ?? 0) || 0,
    outputTokens: Number(u.total_output_tokens ?? u.candidates_tokens ?? u.candidatesTokenCount ?? u.output_tokens ?? 0) || 0,
    thoughtsTokenCount: Number(u.thought_tokens ?? u.thoughtsTokenCount ?? u.total_thought_tokens ?? 0) || 0,
    totalTokens: Number(u.total_tokens ?? u.totalTokenCount ?? 0) || 0,
  };
}

export function extractInteractionUsage(interaction) {
  const top = readOneUsage(interaction?.usage || interaction?.usageMetadata || {});
  if (top.inputTokens > 0 || top.outputTokens > 0 || top.thoughtsTokenCount > 0 || top.totalTokens > 0) {
    return top;
  }
  const sum = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, thoughtsTokenCount: 0, totalTokens: 0 };
  for (const list of [interaction?.steps, interaction?.outputs]) {
    for (const item of list || []) {
      const sub = readOneUsage(item?.usage || item?.usageMetadata || {});
      sum.inputTokens += sub.inputTokens;
      sum.cachedTokens += sub.cachedTokens;
      sum.outputTokens += sub.outputTokens;
      sum.thoughtsTokenCount += sub.thoughtsTokenCount;
      sum.totalTokens += sub.totalTokens;
    }
  }
  return sum;
}

export async function runDeepResearch({
  apiKey,
  prompt,
  agent = process.env.PODCAST_RESEARCH_AGENT || DEFAULT_RESEARCH_AGENT,
  budget,
  fetchFn = fetch,
  pollMs = 15_000,
  maxWaitMs = 25 * 60_000,
  maxRetries = 1,
  onProgress = () => {},
} = {}) {
  const attemptsAllowed = Math.max(1, 1 + Math.min(1, Number(maxRetries) || 0));
  let lastError = null;
  let totalUsd = 0;

  for (let attempt = 1; attempt <= attemptsAllowed; attempt += 1) {
    const reservation = budget ? budget.reserveResearchAttempt({ estimatedUsd: CONSERVATIVE_DR_PRECHARGE_USD }) : null;
    let interactionId = '';
    try {
      onProgress(`Deep Research 补充调研第 ${attempt} 次发起（${agent}）…`);
      const createRes = await fetchFn(`${GEMINI_BASE}/interactions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          agent,
          input: prompt,
          background: true,
        }),
      });
      const createText = await createRes.text();
      if (!createRes.ok) {
        budget?.settleResearchAttempt({ ...reservation, status: 'rejected', usd: 0 });
        throw new Error(`Deep Research 发起失败 (${createRes.status}): ${redactKey(createText.slice(0, 400), apiKey)}`);
      }
      const created = JSON.parse(createText);
      interactionId = created.id || created.name?.split('/').pop() || '';
      if (!interactionId) {
        budget?.settleResearchAttempt({ ...reservation, status: 'failed', usd: CONSERVATIVE_DR_FAILED_USD });
        throw new Error('Deep Research 未返回 interaction id');
      }
      budget?.settleResearchAttempt({
        ...reservation,
        interactionId,
        status: 'in_progress',
        usd: CONSERVATIVE_DR_PRECHARGE_USD,
      });
      onProgress(`Deep Research 任务已创建：${interactionId}，轮询中…`);

      const deadline = Date.now() + maxWaitMs;
      let current = created;
      while (Date.now() < deadline) {
        const status = String(current.status || '').toLowerCase();
        if (status === 'completed' || status === 'complete' || status === 'succeeded') {
          const report = extractInteractionText(current);
          const usage = extractInteractionUsage(current);
          const parsedCost = estimateCost(agent, usage, {
            fallbackInputChars: prompt.length,
            fallbackOutputChars: report.length,
          });
          const hasRealTokens = usage.inputTokens > 0 || usage.outputTokens > 0 || usage.thoughtsTokenCount > 0 || usage.totalTokens > 0;
          const settledUsd = hasRealTokens
            ? parsedCost.usd
            : Math.max(parsedCost.usd, CONSERVATIVE_DR_NO_USAGE_FLOOR_USD);
          totalUsd = Math.round((totalUsd + settledUsd) * 10000) / 10000;
          budget?.settleResearchAttempt({ ...reservation, interactionId, status: report ? 'completed' : 'empty', usd: settledUsd });
          if (!report) throw new Error('Deep Research 完成但正文为空');
          return { report, interactionId, usage, cost: { ...parsedCost, usd: totalUsd, realUsage: hasRealTokens }, agent };
        }
        if (status === 'failed' || status === 'cancelled' || status === 'error') {
          const usage = extractInteractionUsage(current);
          const parsedCost = estimateCost(agent, usage);
          const failedUsd = parsedCost.usd > 0 ? parsedCost.usd : CONSERVATIVE_DR_FAILED_USD;
          totalUsd = Math.round((totalUsd + failedUsd) * 10000) / 10000;
          budget?.settleResearchAttempt({ ...reservation, interactionId, status: 'failed', usd: failedUsd });
          const reason = current.error?.message || JSON.stringify(current.error || status);
          throw new Error(`Deep Research 任务失败：${redactKey(reason, apiKey)}`);
        }
        await new Promise((r) => setTimeout(r, pollMs));
        const pollRes = await fetchFn(`${GEMINI_BASE}/interactions/${encodeURIComponent(interactionId)}`, {
          method: 'GET',
          headers: { 'x-goog-api-key': apiKey },
        });
        const pollText = await pollRes.text();
        if (!pollRes.ok) {
          throw new Error(`Deep Research 轮询失败 (${pollRes.status}): ${redactKey(pollText.slice(0, 300), apiKey)}`);
        }
        current = JSON.parse(pollText);
        onProgress(`Deep Research 状态：${current.status || 'unknown'}`);
      }
      totalUsd = Math.round((totalUsd + CONSERVATIVE_DR_PRECHARGE_USD) * 10000) / 10000;
      budget?.settleResearchAttempt({ ...reservation, interactionId, status: 'timeout', usd: CONSERVATIVE_DR_PRECHARGE_USD });
      throw new Error(`Deep Research 等待超时（超过 ${Math.round(maxWaitMs / 60_000)} 分钟），已按保守估价 $${CONSERVATIVE_DR_PRECHARGE_USD} 入账`);
    } catch (error) {
      lastError = error;
      if (interactionId && !/等待超时|任务失败|正文为空/.test(error?.message || '')) {
        totalUsd = Math.round((totalUsd + CONSERVATIVE_DR_FAILED_USD) * 10000) / 10000;
        budget?.settleResearchAttempt({ ...reservation, interactionId, status: 'error', usd: CONSERVATIVE_DR_FAILED_USD });
      }
      if (error?.code === 'PODCAST_RESEARCH_WEEKLY_CAP' || error?.code === 'PODCAST_MONTHLY_CAP') throw error;
      onProgress(`Deep Research 第 ${attempt} 次失败：${redactKey(error.message, apiKey)}`);
    }
  }
  throw lastError || new Error('Deep Research 失败');
}

function parseJsonResponse(jsonText) {
  try {
    return JSON.parse(jsonText);
  } catch {
    const cleaned = String(jsonText || '').replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    return JSON.parse(cleaned);
  }
}

// 只拼接非思考正文（跳过 thought=true 片段），避免思考模型返回的思维链污染 JSON 解析。
export function extractCandidateText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts
    .filter((p) => p && p.thought !== true && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
}

function formatEmptyDiag(data) {
  const finish = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || 'UNKNOWN';
  const u = data?.usageMetadata || {};
  const parts = [`finishReason=${finish}`];
  if (u.promptTokenCount != null) parts.push(`prompt=${u.promptTokenCount}`);
  if (u.thoughtsTokenCount != null) parts.push(`thoughts=${u.thoughtsTokenCount}`);
  if (u.candidatesTokenCount != null) parts.push(`out=${u.candidatesTokenCount}`);
  return parts.join(', ');
}

// ===========================
// 格式无关的原文引文代码核对（quote-check）
// ===========================

function normalizeQuoteForMatch(text) {
  return String(text || '')
    .replace(/\ufb01/g, 'fi')
    .replace(/\ufb02/g, 'fl')
    .replace(/([a-zA-Z])-\s*\n\s*([a-zA-Z])/g, '$1$2')
    .replace(/[“”„‟]/g, '"')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[—–−]/g, '-')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function verifyQuoteInSourceText(quote, sourceText) {
  const normQuote = normalizeQuoteForMatch(quote);
  const compact = normQuote.replace(/\s+/g, '');
  const cjkCount = (compact.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjkCount >= 8 ? compact.length < 8 : compact.length < 15) {
    return { ok: false, reason: 'quote_too_short' };
  }
  const normSource = normalizeQuoteForMatch(sourceText);
  if (!normSource) return { ok: false, reason: 'empty_source_text' };
  if (normSource.includes(normQuote)) {
    return { ok: true, reason: 'exact_normalized' };
  }
  const compactSource = normSource.replace(/\s+/g, '');
  if (cjkCount >= 8 && compactSource.includes(compact)) {
    return { ok: true, reason: 'cjk_compact' };
  }
  return { ok: false, reason: 'quote_not_found' };
}

function countCjkChars(text) {
  const m = String(text || '').match(/[\u4e00-\u9fff]/g);
  return m ? m.length : 0;
}

function countQuoteWords(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

function verifyQuoteAgainstSource(quote, sourceIndex, byIndex, { forbidSecondary = false } = {}) {
  const src = byIndex.get(sourceIndex);
  if (!src) return { ok: false, reason: 'invalid_source_index', src: null };
  if (src.readScope === 'metadata_only') return { ok: false, reason: 'metadata_only_no_facts', src };
  if (forbidSecondary && (src.sourceType === 'secondary' || src.readScope === 'secondary')) {
    return { ok: false, reason: 'secondary_source_forbidden', src };
  }
  if (!quote) return { ok: false, reason: 'missing_quote', src };
  const targetText = src.readScope === 'abstract_only'
    ? String(src.abstract || '')
    : String(src.searchableText || src.fullText || src.abstract || '');
  const match = verifyQuoteInSourceText(quote, targetText);
  if (!match.ok) {
    return {
      ok: false,
      reason: src.readScope === 'abstract_only' ? 'quote_not_in_abstract' : match.reason,
      src,
    };
  }
  return { ok: true, reason: match.reason, src };
}

// 消化步骤（温度 0.2）：读原文，产出严格 JSON 底稿 brief。模板不含任何个人信息。
export function buildDigestPrompt({
  domain = '',
  topicTitle = '',
  mechanism = '',
  form = 'question',
  sourceText = '',
} = {}) {
  return [
    '你是一位严谨的研究助理。下面是为一期中文音频节目取到的全部材料。你的任务是把材料消化成一份「底稿」，供另一位撰稿人写口播稿。撰稿人看不到原文，只看得到你的底稿，所以底稿里没有的东西，节目里就不会有；底稿里错的东西，节目里就会错。',
    '',
    `方向：${domain}`,
    `题目：${topicTitle}`,
    `这一期只讲透一个机制：${mechanism}`,
    `计划的讲法：${form}（biography=人物传记，case=案件推理，question=一个问题追到底，object=跟着一样东西走）`,
    '',
    '【铁律】',
    '1. 每一条事实必须附一句原文引文 quote：从材料里逐字复制，一个字符都不改，不翻译，不省略，不拼接。程序会拿它去原文里搜，搜不到这条事实就作废。',
    '2. quote 取一句完整的话或其中连续的一段，8 到 60 个英文单词（中文材料 15 到 120 字）。不要跨段落、不要跨页、不要包含图注和页眉。数字、年份、专有名词必须落在 quote 里面。',
    '3. 一条事实只说 quote 能撑住的内容。原文是「强烈表明」，fact 就不能写「证明」；原文是「基本被放弃」，就不能写「彻底抛弃」。',
    '4. 标注「仅摘要」的来源，quote 只能取自摘要。标注「仅题录」的来源不许挂任何事实。标注「二级调研梳理」的来源，事实要单独放进 secondaryNotes，不放进 facts。',
    '5. 材料里没有的，一律不写。不用你自己的知识补年份、人名、数字、背景。你知道但材料里没有的重要信息，写进 gaps，说明缺什么。',
    '6. 不给真实的人补心情、动作、对白、动机。当事人自己写下或说过的话，放进 quotes，并写明是谁、在哪份材料里说的。',
    '',
    '【你要找的东西】',
    'A. 这一期要追的那一个问题（question）：用一句大白话问出来，听的人不需要任何背景就能听懂。',
    'B. 直觉的答案（naiveAnswer）：一般人会怎么答。它为什么不对，要有材料支撑。',
    'C. 故事线（spine）：5 到 8 步，按讲的顺序排。每一步一句话，并列出它用到的事实编号。',
    '   - 人物传记：一个人想弄明白什么 → 在哪儿撞墙 → 怎么换的思路 → 结果。',
    '   - 案件推理：反常的现象 → 可能的几种解释 → 每种解释需要什么证据 → 哪条证据把它们分开 → 结论。',
    '   - 一个问题追到底：问题 → 直觉的答案 → 为什么不对 → 机制 → 回到问题。',
    '   - 跟着一样东西走：这样东西是什么 → 它一步步经历了什么 → 每一步露出的机制 → 它的结局。',
    '   如果材料撑不起计划的讲法（比如没有当事人自述），把 formFallback 设为 "question" 并在 formReason 里说明缺什么。不要硬凑。',
    'D. 材料自己用过的比方和例子（sourceMetaphors）：逐条附 quote。撰稿人只有对这些才能说「论文把它比作」。',
    'E. 值得原样念出来的原话（quotes）：2 到 6 条。挑的标准：听的人会想知道「原话到底怎么说的」。每条给出原文 quote 和忠实的中文翻译 zh（不超过 70 个汉字，为听而译，但不改意思、不加词、不合并两句）。',
    'F. 边界（limits）：这个结论管不到哪儿、样本和方法的局限、作者自己的保留措辞、有没有复现争议。每条附 quote。心理学题目必须写这一项；材料里没提复现情况，就在 gaps 里写「材料未涉及复现情况」。',
    'G. 可以给出的推论（inferences）：从机制顺着推到听众工作里的 1 到 3 条。它们不是材料的结论，单独放，不附 quote，每条写明是从哪几条事实推出来的。金融题目不得包含任何投资建议。',
    'H. 术语（terms）：这一期真正绕不开的 2 到 4 个核心概念（优先只留 2 到 3 个，宁少勿多；回归模型、中介作用、信度、组内相关系数这类统计方法词不要放进 terms）。给出中文、英文原名、一句大白话解释。解释里的内容也必须在 facts 里有依据。',
    'I. 四样留给下一期的东西（carry）：oneLine（带走的一句话，40 字内）、recapQuestion（两周后回问用的问题）、recapAnswer（一两句的答案）、roadQuestion（留给听的人路上想的问题，要能用他自己的经历回答，没有标准答案）。',
    '',
    '【输出：严格的 JSON，不要任何额外文字】',
    '{',
    '  "question": "",',
    '  "naiveAnswer": "",',
    '  "form": "biography|case|question|object",',
    '  "formFallback": "",',
    '  "formReason": "",',
    '  "spine": [{"step": "", "factIds": ["f1"]}],',
    '  "facts": [{"id": "f1", "fact": "中文，一句话", "quote": "原文逐字", "sourceIndex": 1}],',
    '  "quotes": [{"id": "q1", "who": "谁说的或哪篇论文写的", "quote": "原文逐字", "zh": "中文翻译", "sourceIndex": 1}],',
    '  "sourceMetaphors": [{"what": "", "quote": "", "sourceIndex": 1}],',
    '  "limits": [{"limit": "", "quote": "", "sourceIndex": 1}],',
    '  "inferences": [{"text": "", "fromFactIds": ["f1"]}],',
    '  "secondaryNotes": [{"note": "", "sourceIndex": 3}],',
    '  "terms": [{"term": "", "en": "", "definition": "", "factIds": ["f1"]}],',
    '  "carry": {"oneLine": "", "recapQuestion": "", "recapAnswer": "", "roadQuestion": ""},',
    '  "gaps": [""]',
    '}',
    'facts 一般 25 到 60 条。宁可多给带 quote 的事实，让撰稿人有得挑。',
    '',
    '=== 材料 ===',
    String(sourceText || '').slice(0, 180_000),
  ].join('\n');
}

export async function generateDigest({
  apiKey,
  domain = '',
  topicTitle = '',
  mechanism = '',
  form = 'question',
  sourceText = '',
  model = process.env.PODCAST_SCRIPT_MODEL || DEFAULT_SCRIPT_MODEL,
  episodeId = '-',
  budget,
  fetchFn = fetch,
} = {}) {
  budget?.assertMonthlyBudget();
  const prompt = buildDigestPrompt({ domain, topicTitle, mechanism, form, sourceText });
  const res = await fetchFn(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2,
        maxOutputTokens: 65536,
      },
    }),
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`消化模型 ${model} 请求失败 (${res.status}): ${redactKey(rawText.slice(0, 400), apiKey)}`);
  }
  const data = JSON.parse(rawText);
  const jsonText = extractCandidateText(data);
  const usage = data?.usageMetadata || {};
  const cost = estimateCost(model, usage, {
    fallbackInputChars: prompt.length,
    fallbackOutputChars: jsonText.length,
  });
  budget?.addSpend(cost.usd);

  if (!jsonText) {
    const diag = formatEmptyDiag(data);
    budget?.appendCostLog({
      episodeId,
      kind: 'digest',
      status: 'failed_digest_empty',
      title: topicTitle,
      breakdown: { scriptUsd: cost.usd },
      totalUsd: cost.usd,
    });
    throw Object.assign(
      new Error(`消化模型 ${model} 返回空内容（${diag}；花费 $${cost.usd.toFixed(4)} 已入账）`),
      { cost },
    );
  }
  try {
    const rawBrief = parseJsonResponse(jsonText);
    return { rawBrief, usage, cost, model };
  } catch (error) {
    budget?.appendCostLog({
      episodeId,
      kind: 'digest',
      status: 'failed_digest_parse',
      title: topicTitle,
      breakdown: { scriptUsd: cost.usd },
      totalUsd: cost.usd,
    });
    throw Object.assign(
      new Error(`消化底稿 JSON 解析失败（花费 $${cost.usd.toFixed(4)} 已入账）：${redactKey(error.message, apiKey)}`),
      { cost },
    );
  }
}

// 逐条核对底稿 facts / quotes / sourceMetaphors / limits 里的原文 quote，并按管线真实 sourceRecords 回填 readScope 与 sources：
// - 标为 metadata_only 的来源严禁挂载任何条目；
// - 标为 abstract_only 的来源引文必须命中其摘要；
// - quotes 额外检查：来源不得为 secondary；英文 ≤ 60 词或中文 ≤ 120 字；zh ≤ 70 汉字；
// - 保留 verifiedFacts 兼容旧字段名。
export function verifyDigestFacts(rawBrief, sourceRecords = [], { onProgress = () => {} } = {}) {
  if (!rawBrief || typeof rawBrief !== 'object') {
    throw new Error('底稿不是合法 JSON 对象');
  }
  const records = Array.isArray(sourceRecords) ? sourceRecords : [];
  const byIndex = new Map(records.map((r, i) => [Number(r.index) || (i + 1), r]));

  const facts = [];
  const droppedFacts = [];
  const rawFacts = Array.isArray(rawBrief.facts)
    ? rawBrief.facts
    : (Array.isArray(rawBrief.verifiedFacts) ? rawBrief.verifiedFacts : []);

  for (const item of rawFacts) {
    const fact = String(item?.fact || '').replace(/\s+/g, ' ').trim();
    const quote = String(item?.quote || '').replace(/\s+/g, ' ').trim();
    const sourceIndex = Number(item?.sourceIndex) || 0;
    if (!fact && !quote && !item?.id) continue;

    const check = verifyQuoteAgainstSource(quote, sourceIndex, byIndex);
    if (!check.ok) {
      droppedFacts.push({ id: item?.id || '', fact, sourceIndex, quote, reason: check.reason });
      continue;
    }
    const src = check.src;
    facts.push({
      ...item,
      ...(fact ? { fact } : {}),
      quote,
      sourceIndex,
      sourceTitle: src.title,
      sourceType: src.sourceType || 'paper',
      readScope: src.readScope,
    });
  }

  const quotes = [];
  const droppedQuotes = [];
  for (const item of Array.isArray(rawBrief.quotes) ? rawBrief.quotes : []) {
    const quote = String(item?.quote || '').replace(/\s+/g, ' ').trim();
    const zh = String(item?.zh || '').replace(/\s+/g, ' ').trim();
    const sourceIndex = Number(item?.sourceIndex) || 0;
    if (!quote && !zh && !item?.id) continue;

    const check = verifyQuoteAgainstSource(quote, sourceIndex, byIndex, { forbidSecondary: true });
    if (!check.ok) {
      droppedQuotes.push({ id: item?.id || '', sourceIndex, quote, zh, reason: check.reason });
      continue;
    }
    const qCjk = countCjkChars(quote);
    const quoteTooLong = qCjk >= 8 ? qCjk > 120 : countQuoteWords(quote) > 60;
    if (quoteTooLong) {
      droppedQuotes.push({ id: item?.id || '', sourceIndex, quote, zh, reason: 'quote_too_long' });
      continue;
    }
    const zhCjk = countCjkChars(zh);
    if (!zh || zhCjk > 70) {
      droppedQuotes.push({ id: item?.id || '', sourceIndex, quote, zh, reason: zh ? 'zh_too_long' : 'missing_zh' });
      continue;
    }
    const src = check.src;
    quotes.push({
      ...item,
      quote,
      zh,
      sourceIndex,
      sourceTitle: src.title,
      readScope: src.readScope,
    });
  }

  const sourceMetaphors = [];
  const droppedMetaphors = [];
  for (const item of Array.isArray(rawBrief.sourceMetaphors) ? rawBrief.sourceMetaphors : []) {
    const quote = String(item?.quote || '').replace(/\s+/g, ' ').trim();
    const sourceIndex = Number(item?.sourceIndex) || 0;
    if (!quote && !item?.what) continue;
    const check = verifyQuoteAgainstSource(quote, sourceIndex, byIndex);
    if (!check.ok) {
      droppedMetaphors.push({ what: item?.what || '', sourceIndex, quote, reason: check.reason });
      continue;
    }
    sourceMetaphors.push({
      ...item,
      quote,
      sourceIndex,
      readScope: check.src.readScope,
    });
  }

  const limits = [];
  const droppedLimits = [];
  for (const item of Array.isArray(rawBrief.limits) ? rawBrief.limits : []) {
    const quote = String(item?.quote || '').replace(/\s+/g, ' ').trim();
    const sourceIndex = Number(item?.sourceIndex) || 0;
    if (!quote && !item?.limit) continue;
    const check = verifyQuoteAgainstSource(quote, sourceIndex, byIndex);
    if (!check.ok) {
      droppedLimits.push({ limit: item?.limit || '', sourceIndex, quote, reason: check.reason });
      continue;
    }
    limits.push({
      ...item,
      quote,
      sourceIndex,
      readScope: check.src.readScope,
    });
  }

  // 清理 spine / terms / inferences 中已被丢弃的事实编号
  const validFactIds = new Set(facts.map((f) => f.id).filter(Boolean));
  const spine = Array.isArray(rawBrief.spine)
    ? rawBrief.spine.map((step) => ({
      ...step,
      factIds: Array.isArray(step?.factIds)
        ? step.factIds.filter((id) => validFactIds.has(id))
        : [],
    }))
    : rawBrief.spine;

  const terms = Array.isArray(rawBrief.terms)
    ? rawBrief.terms
      .map((t) => {
        if (!Array.isArray(t?.factIds) || t.factIds.length === 0) return t;
        const kept = t.factIds.filter((id) => validFactIds.has(id));
        return kept.length ? { ...t, factIds: kept } : null;
      })
      .filter(Boolean)
    : rawBrief.terms;

  const inferences = Array.isArray(rawBrief.inferences)
    ? rawBrief.inferences.map((inf) => (Array.isArray(inf?.fromFactIds)
      ? { ...inf, fromFactIds: inf.fromFactIds.filter((id) => validFactIds.has(id)) }
      : inf))
    : rawBrief.inferences;

  // 文献清单严格由管线回填（不含二级调研，忽略模型伪造的 sources）
  const sources = [];
  const seenUrl = new Set();
  for (const src of records) {
    if (src.sourceType === 'secondary') continue;
    const url = String(src.url || '').trim();
    if (!src.title || !isValidHttpUrl(url) || seenUrl.has(url)) continue;
    seenUrl.add(url);
    sources.push({
      title: src.title,
      ...(src.authors ? { authors: src.authors } : {}),
      ...(src.year > 1900 ? { year: src.year } : {}),
      url,
      readScope: src.readScope,
      ...(src.kind ? { kind: src.kind } : {}),
    });
  }

  const formFallback = String(rawBrief.formFallback || '').trim();
  const effectiveForm = formFallback || String(rawBrief.form || 'question').trim() || 'question';
  if (formFallback && formFallback !== rawBrief.form) {
    onProgress(`底稿讲法已按材料降级：${rawBrief.form || '未填'} -> ${formFallback}（${rawBrief.formReason || '材料不足'}）`);
  }

  return {
    brief: {
      ...rawBrief,
      form: effectiveForm,
      facts,
      verifiedFacts: facts,
      quotes,
      sourceMetaphors,
      limits,
      ...(spine !== undefined ? { spine } : {}),
      ...(terms !== undefined ? { terms } : {}),
      ...(inferences !== undefined ? { inferences } : {}),
      sources,
    },
    droppedFacts,
    droppedQuotes,
    droppedMetaphors,
    droppedLimits,
  };
}

export function assertBriefUsable(brief, { quoteMode = 'voice' } = {}) {
  const facts = Array.isArray(brief?.facts)
    ? brief.facts
    : (Array.isArray(brief?.verifiedFacts) ? brief.verifiedFacts : []);
  const quotes = Array.isArray(brief?.quotes) ? brief.quotes : [];
  const reasons = [];
  if (facts.length < 15) {
    reasons.push(`核对通过的事实只有 ${facts.length} 条（至少需要 15 条）`);
  }
  if (quoteMode === 'voice' && quotes.length < 2) {
    reasons.push(`核对通过的引文只有 ${quotes.length} 条（voice 模式至少需要 2 条）`);
  }
  if (Array.isArray(brief?.spine)) {
    const emptyStepIdx = brief.spine.findIndex((s) => !Array.isArray(s?.factIds) || s.factIds.length === 0);
    if (emptyStepIdx >= 0) {
      reasons.push(`故事线第 ${emptyStepIdx + 1} 步（${brief.spine[emptyStepIdx]?.step || ''}）的支撑事实已全部丢空`);
    }
  }
  if (reasons.length) {
    throw Object.assign(
      new Error(`底稿支撑不足，已中止写稿：${reasons.join('；')}`),
      { code: 'PODCAST_BRIEF_TOO_THIN', reasons },
    );
  }
  return true;
}

// ===========================
// 格式无关的写后低温度事实复核（fact-check pass）
// ===========================

export function buildFactCheckPrompt({
  brief = null,
  sourceText = '',
  script,
  listenerBlock = '',
} = {}) {
  const selfDeclaredKinds = new Set(['intro', 'hook', 'inference', 'metaphor', 'guess', 'chapter_wrap', 'road']);
  const scriptLines = [];
  for (const [ci, ch] of (script?.chapters || []).entries()) {
    scriptLines.push(`【第 ${ci + 1} 章：${ch.title}】`);
    for (const [ti, t] of (ch.turns || []).entries()) {
      const tag = selfDeclaredKinds.has(t.kind)
        ? ` [kind=${t.kind}]`
        : (t.quoteId ? ` [quoteId=${t.quoteId}]` : '');
      scriptLines.push(`  [${ci + 1}.${ti + 1}] ${t.speaker}${tag}: ${t.text}`);
    }
  }
  const referenceSection = brief
    ? `=== 核实底稿 JSON ===\n${JSON.stringify(brief, null, 2)}`
    : `=== 公开论文与材料正文 ===\n${String(sourceText || '').slice(0, 120_000)}`;

  const listenerText = String(listenerBlock || '').trim() || (brief ? DEFAULT_LISTENER_BLOCK : '');

  return [
    '你是一位严谨的学术音频事实核查编辑。请逐句比对下方的参考材料与「待检口播成稿」，列出成稿中超出参考材料范围的事实、数字、人物情绪与归因错误。',
    '',
    '【必须标为 severity="error" 的 8 类问题】',
    '1. unsupported_fact：成稿里出现了参考材料中没有的具体事实、年份、数字、百分比、实验结论或场景细节。',
    '2. causal_or_scope_error：擅自扩大主语、篡改时间线或把两件独立结论错拼成因果。',
    '3. invented_emotion_or_drama：给真实人物或学术群体编造情绪、动作、对话，或夸大原文程度。',
    '4. false_attribution：把写稿人自己加的比方说成「论文打了个比方 / 论文举了个例子」；把二级调研（secondary）说成「论文里写了」；把仅题录（metadata_only）论文说成读过内容。',
    '5. unmarked_inference：把材料未直接讨论的现实工作推论混充成论文原结论，未在口播中明确切开说明属于推论而非论文结论。',
    '6. quote_altered：speaker 为 B 的轮次（或带 quoteId 的 A 轮），中文与底稿 quotes 里对应的 zh 不一致，或者 zh 本身相对英文原句添了词、漏了限定、改了程度。',
    '7. listener_invention：对听众说的话里，出现了下面【听众画像】没有写明的个人情况，或者把他没做的事说成在做、已做。',
    '8. hook_unanswered：某一段结尾提出的问题，在后文没有被回答。',
    '',
    '注意：标了 [kind=intro] 的开头导语，以及第一章 [kind=hook] 中明确用「假如 / 想象一下」引出的听众日常假设场景，属于开场定坐标与情境代入，不按论文外无出处事实报错（但仍必须严守【听众画像】，不得编造真实人物、案件、数字或替听众宣布现状）；标了 [kind=inference]、[kind=metaphor]、[kind=guess]、[kind=chapter_wrap]、[kind=road] 的轮次，如果是对底稿事实的合理推演、比方或章节收口，复核时不按「无出处事实」报错；但如果借 inference 塞进底稿外未核实的外部事实、所谓「通行的说法」，或自称「没核对出处 / 未核实 / 没查证」，仍必须标为 severity="error"（unsupported_fact）。',
    ...(listenerText ? ['', '【听众画像】', listenerText] : []),
    '',
    '【严格输出以下 JSON（不要额外文字）】',
    '{',
    '  "passed": true 或 false（存在任何 severity="error" 时必须为 false）,',
    '  "issues": [',
    '    {',
    '      "severity": "error 或 warning",',
    '      "type": "unsupported_fact | causal_or_scope_error | invented_emotion_or_drama | false_attribution | unmarked_inference | quote_altered | listener_invention | hook_unanswered",',
    '      "excerpt": "成稿中的原句片段",',
    '      "reason": "指出参考材料原文怎么说的、成稿多编或错归了什么",',
    '      "fix": "给出严谨改法"',
    '    }',
    '  ]',
    '}',
    '',
    referenceSection,
    '',
    '=== 待检口播成稿 ===',
    `标题：${script?.title || ''}`,
    `提要：${script?.summary || ''}`,
    scriptLines.join('\n'),
  ].join('\n');
}

export async function factCheckScript({
  apiKey,
  brief = null,
  sourceText = '',
  script,
  listenerBlock = '',
  model = process.env.PODCAST_FACTCHECK_MODEL || DEFAULT_FACTCHECK_MODEL,
  episodeId = '-',
  budget,
  fetchFn = fetch,
} = {}) {
  budget?.assertMonthlyBudget();
  const prompt = buildFactCheckPrompt({ brief, sourceText, script, listenerBlock });
  const res = await fetchFn(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1,
        maxOutputTokens: 32768,
      },
    }),
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`事实复核模型 ${model} 请求失败 (${res.status}): ${redactKey(rawText.slice(0, 400), apiKey)}`);
  }
  const data = JSON.parse(rawText);
  const jsonText = extractCandidateText(data);
  const usage = data?.usageMetadata || {};
  // 拿到响应后、JSON.parse 之前立刻入账
  const cost = estimateCost(model, usage, {
    fallbackInputChars: prompt.length,
    fallbackOutputChars: jsonText.length,
  });
  budget?.addSpend(cost.usd);

  if (!jsonText) {
    const diag = formatEmptyDiag(data);
    budget?.appendCostLog({
      episodeId,
      kind: 'factcheck',
      status: 'failed_factcheck_parse',
      title: script?.title || '',
      breakdown: { scriptUsd: cost.usd },
      totalUsd: cost.usd,
    });
    throw new Error(`事实复核模型 ${model} 返回空内容（${diag}；花费 $${cost.usd.toFixed(4)} 已入账）`);
  }

  let parsed;
  try {
    parsed = parseJsonResponse(jsonText);
  } catch (error) {
    budget?.appendCostLog({
      episodeId,
      kind: 'factcheck',
      status: 'failed_factcheck_parse',
      title: script?.title || '',
      breakdown: { scriptUsd: cost.usd },
      totalUsd: cost.usd,
    });
    throw Object.assign(
      new Error(`事实复核 JSON 解析失败（花费 $${cost.usd.toFixed(4)} 已入账）：${redactKey(error.message, apiKey)}`),
      { cost },
    );
  }

  const rawIssues = Array.isArray(parsed?.issues) ? parsed.issues : [];
  const issues = rawIssues
    .filter((i) => i && typeof i === 'object' && String(i.reason || '').trim())
    .map((i) => ({
      severity: String(i.severity || 'error').toLowerCase() === 'warning' ? 'warning' : 'error',
      type: String(i.type || 'unsupported_fact').trim(),
      excerpt: String(i.excerpt || '').trim(),
      reason: String(i.reason || '').trim(),
      fix: String(i.fix || '').trim(),
    }));
  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  const passed = errors.length === 0 && parsed?.passed !== false;

  return { passed, issues, errors, warnings, usage, cost, model };
}

export function formatFactCheckFeedback(factCheck) {
  if (!factCheck?.errors?.length) return '';
  const lines = ['【上次事实复核未通过，本次必须逐条修正以下问题】'];
  for (const iss of factCheck.errors) {
    lines.push(`- [${iss.type}] 原句「${iss.excerpt}」：${iss.reason}${iss.fix ? ` → 改法：${iss.fix}` : ''}`);
  }
  return lines.join('\n');
}

// 写后事实复核闸门：写稿 → 低温度事实复核 → 有 error 时重写一次再复核 → 仍不过则中止并抛 PODCAST_FACTCHECK_FAILED。
export async function runFactCheckGate({
  apiKey,
  brief = null,
  sourceText = '',
  writeFn,
  model = process.env.PODCAST_FACTCHECK_MODEL || DEFAULT_FACTCHECK_MODEL,
  episodeId = '-',
  maxRewrites = 1,
  budget,
  fetchFn = fetch,
  onProgress = () => {},
} = {}) {
  let scriptUsd = 0;
  let factCheckUsd = 0;
  let attempts = 0;

  let writeRes = await writeFn({ feedback: '' });
  attempts += 1;
  scriptUsd = Math.round((scriptUsd + (Number(writeRes?.cost?.usd) || 0)) * 10000) / 10000;
  let script = writeRes.script;

  let factCheck = await factCheckScript({
    apiKey,
    brief,
    sourceText,
    script,
    model,
    episodeId,
    budget,
    fetchFn,
  });
  factCheckUsd = Math.round((factCheckUsd + factCheck.cost.usd) * 10000) / 10000;

  for (let retry = 0; !factCheck.passed && retry < maxRewrites; retry += 1) {
    onProgress(`事实复核发现 ${factCheck.errors.length} 处问题，按复核意见重写（第 ${retry + 1}/${maxRewrites} 次）…`);
    writeRes = await writeFn({ feedback: formatFactCheckFeedback(factCheck) });
    attempts += 1;
    scriptUsd = Math.round((scriptUsd + (Number(writeRes?.cost?.usd) || 0)) * 10000) / 10000;
    script = writeRes.script;

    factCheck = await factCheckScript({
      apiKey,
      brief,
      sourceText,
      script,
      model,
      episodeId,
      budget,
      fetchFn,
    });
    factCheckUsd = Math.round((factCheckUsd + factCheck.cost.usd) * 10000) / 10000;
  }

  if (!factCheck.passed) {
    const summary = factCheck.errors.slice(0, 3).map((e) => `${e.type}:${e.reason}`).join('；');
    throw Object.assign(
      new Error(`重写后事实复核仍未通过（${factCheck.errors.length} 处错误），已中止：${summary}`),
      {
        code: 'PODCAST_FACTCHECK_FAILED',
        factCheck,
        cost: { scriptUsd, factCheckUsd, totalUsd: Math.round((scriptUsd + factCheckUsd) * 10000) / 10000 },
      },
    );
  }

  return {
    script,
    factCheck,
    attempts,
    cost: {
      scriptUsd,
      factCheckUsd,
      totalUsd: Math.round((scriptUsd + factCheckUsd) * 10000) / 10000,
    },
  };
}

// v3 质量闸门：首稿 → 纯代码文稿检查 → 低温度事实复核；全流程重写/定向修改最多 maxRewrites=2 次（写稿调用总计最多 3 次）。
// - 仅命中 L8「主讲自己的比方数量超限」这类软约束时，先按位置清单做局部定向删减（传上一稿，不整篇重写）；仍不过则降为告警放行。
// - 事实、引文（L4）、来源/归属（L8 论文说没挂事实、事实不在底稿、比方未标 kind=metaphor）、禁词、结构等硬检查及低温度事实复核绝不放宽，用尽修改次数仍不过即抛 PODCAST_QUALITY_FAILED。
// 所有模型调用均由各自客户端入账。
export async function runQualityGate({
  apiKey,
  brief,
  writeFn,
  lintOpts = {},
  listenerBlock = '',
  model = process.env.PODCAST_FACTCHECK_MODEL || DEFAULT_FACTCHECK_MODEL,
  episodeId = '-',
  maxRewrites = 2,
  budget,
  fetchFn = fetch,
  onProgress = () => {},
} = {}) {
  const rewriteLimit = Math.max(0, Math.floor(Number(maxRewrites) || 0));
  let scriptUsd = 0;
  let factCheckUsd = 0;
  let attempts = 0;
  let rewritesUsed = 0;
  let softTargetedTried = false;

  const makeCost = () => ({
    scriptUsd,
    factCheckUsd,
    totalUsd: Math.round((scriptUsd + factCheckUsd) * 10000) / 10000,
  });

  const invokeWrite = async ({ feedback = '', previousScript = null, mode = 'draft' } = {}) => {
    const res = await writeFn({ feedback, previousScript, mode });
    attempts += 1;
    scriptUsd = Math.round((scriptUsd + (Number(res?.cost?.usd) || 0)) * 10000) / 10000;
    return res.script;
  };

  const resolveLint = async (currentScript, failStage, factCheckContext = null) => {
    let cur = currentScript;
    let lint = lintScript(cur, brief, lintOpts);
    while (!lint.ok) {
      if (isOnlySoftLintErrors(lint)) {
        if (!softTargetedTried && rewritesUsed < rewriteLimit) {
          rewritesUsed += 1;
          softTargetedTried = true;
          onProgress(`文稿检查仅命中 L8 比方数量超限（${lint.errors[0]}），按清单定向删减多余比方（第 ${rewritesUsed}/${rewriteLimit} 次修改）…`);
          cur = await invokeWrite({
            feedback: formatTargetedLintFeedback(lint),
            previousScript: cur,
            mode: 'targeted',
          });
          lint = lintScript(cur, brief, lintOpts);
          continue;
        }
        const downgraded = downgradeSoftLintErrors(lint);
        onProgress(`文稿检查 L8 比方数量仍超限（${(downgraded.downgradedErrors || []).join('；')}），已降为告警放行（事实、引文、来源检查保持严格）`);
        lint = downgraded;
        break;
      }

      if (rewritesUsed >= rewriteLimit) {
        const label = failStage === 'lint_after_factcheck'
          ? '事实复核重写后文稿检查未通过'
          : '重写后文稿检查仍未通过';
        throw Object.assign(
          new Error(`${label}（${lint.errors.length} 处错误），已中止：${lint.errors.slice(0, 3).join('；')}`),
          {
            code: 'PODCAST_QUALITY_FAILED',
            stage: failStage,
            lint,
            ...(factCheckContext ? { factCheck: factCheckContext } : {}),
            attempts,
            rewritesUsed,
            cost: makeCost(),
          },
        );
      }

      rewritesUsed += 1;
      onProgress(`文稿检查发现 ${lint.errors.length} 处错误，按清单重写（第 ${rewritesUsed}/${rewriteLimit} 次修改）…`);
      cur = await invokeWrite({
        feedback: formatLintFeedback(lint),
        previousScript: cur,
        mode: 'rewrite',
      });
      lint = lintScript(cur, brief, lintOpts);
    }
    return { script: cur, lint };
  };

  // 1. 首稿 + 纯代码文稿检查（含 L8 比方超限定向修改与告警降级）
  let script = await invokeWrite({ feedback: '', previousScript: null, mode: 'draft' });
  let lint;
  ({ script, lint } = await resolveLint(script, 'lint'));

  // 2. 低温度事实复核（绝不放宽；有错且有剩余修改次数则重写并重跑文稿检查与复核）
  let factCheck = await factCheckScript({
    apiKey,
    brief,
    script,
    listenerBlock,
    model,
    episodeId,
    budget,
    fetchFn,
  });
  factCheckUsd = Math.round((factCheckUsd + factCheck.cost.usd) * 10000) / 10000;

  while (!factCheck.passed) {
    if (rewritesUsed >= rewriteLimit) {
      const summary = factCheck.errors.slice(0, 3).map((e) => `${e.type}:${e.reason}`).join('；');
      throw Object.assign(
        new Error(`重写后事实复核仍未通过（${factCheck.errors.length} 处错误），已中止：${summary}`),
        { code: 'PODCAST_QUALITY_FAILED', stage: 'factcheck', lint, factCheck, attempts, rewritesUsed, cost: makeCost() },
      );
    }

    rewritesUsed += 1;
    onProgress(`事实复核发现 ${factCheck.errors.length} 处问题，按复核意见重写（第 ${rewritesUsed}/${rewriteLimit} 次修改）…`);
    script = await invokeWrite({
      feedback: formatFactCheckFeedback(factCheck),
      previousScript: script,
      mode: 'factcheck',
    });

    ({ script, lint } = await resolveLint(script, 'lint_after_factcheck', factCheck));

    factCheck = await factCheckScript({
      apiKey,
      brief,
      script,
      listenerBlock,
      model,
      episodeId,
      budget,
      fetchFn,
    });
    factCheckUsd = Math.round((factCheckUsd + factCheck.cost.usd) * 10000) / 10000;
  }

  return {
    script,
    lint,
    factCheck,
    attempts,
    rewritesUsed,
    cost: makeCost(),
  };
}

// ===========================
// 现有写稿与 Gemini TTS（保持原有提示词与节目形态不变）
// ===========================

function clipChinese(text, maxChars) {
  const chars = [...String(text || '').trim().replace(/\s+/g, ' ')];
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export function normalizeScriptPayload(raw, {
  kind = 'knowledge',
  singleHost = false,
  injectedSources = null,
  formatVersion = 0,
} = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('写稿模型返回的不是合法 JSON 对象');
  const isV3 = Number(formatVersion) >= 3;
  const title = clipChinese(raw.title || '每周听讲', 80);
  const summary = clipChinese(raw.summary || '', 150);
  if (!summary) throw new Error('写稿缺少 summary');

  const rawChapters = Array.isArray(raw.chapters) ? raw.chapters : [];
  const chapters = [];
  for (const ch of rawChapters) {
    const chTitle = String(ch?.title || '').trim();
    const turns = [];
    for (const turn of Array.isArray(ch?.turns) ? ch.turns : []) {
      const text = String(turn?.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const speaker = singleHost ? 'A' : (String(turn?.speaker || 'A').toUpperCase() === 'B' ? 'B' : 'A');
      if (!isV3) {
        turns.push({ speaker, text });
        continue;
      }
      const item = { speaker, text };
      const rawKind = String(turn?.kind || '').trim();
      if (ALLOWED_V3_TURN_KINDS.has(rawKind)) item.kind = rawKind;
      if (Array.isArray(turn?.factIds)) {
        const factIds = turn.factIds.map((id) => String(id || '').trim()).filter(Boolean);
        if (factIds.length) item.factIds = factIds;
      }
      const quoteId = String(turn?.quoteId || '').trim();
      if (quoteId) item.quoteId = quoteId;
      const pause = String(turn?.pause || '').trim();
      if (pause === 'beat' || pause === 'long') item.pause = pause;
      const ttsText = String(turn?.ttsText || '').replace(/\s+/g, ' ').trim();
      if (ttsText && ttsText !== text && validateProsodyText(text, ttsText).ok) {
        item.ttsText = ttsText;
      }
      turns.push(item);
    }
    if (!chTitle || turns.length === 0) continue;
    chapters.push({
      title: chTitle,
      approxStartSec: Math.max(0, Math.round(Number(ch.approxStartSec) || 0)),
      summary: String(ch.summary || '').trim(),
      turns,
    });
  }
  if (chapters.length === 0) throw new Error('写稿缺少有效章节与台词');

  const glossary = [];
  const seenTerm = new Set();
  for (const item of Array.isArray(raw.glossary) ? raw.glossary : []) {
    const term = String(item?.term || '').trim();
    const en = String(item?.en || item?.english || '').trim();
    const definition = String(item?.definition || '').trim();
    if (!term || !definition || seenTerm.has(term)) continue;
    seenTerm.add(term);
    glossary.push({ term, ...(en ? { en } : {}), definition });
  }

  const warnings = [];
  let finalGlossary;
  if (isV3) {
    finalGlossary = glossary.slice(0, V3_GLOSSARY_MAX);
    if (finalGlossary.length < V3_GLOSSARY_MIN) {
      warnings.push(`听讲 v3 名词卡少于 ${V3_GLOSSARY_MIN} 张（实际 ${finalGlossary.length} 张）`);
    }
  } else {
    finalGlossary = glossary.slice(0, 20);
    if (kind === 'knowledge' && finalGlossary.length < 10) {
      throw new Error(`听讲名词卡数量不足（需 10–20 个，实际 ${finalGlossary.length} 个）`);
    }
  }

  const sources = [];
  const seenUrl = new Set();
  const sourceInput = Array.isArray(injectedSources)
    ? injectedSources
    : (isV3 ? [] : (Array.isArray(raw.sources) ? raw.sources : []));
  for (const src of sourceInput) {
    const url = String(src?.url || '').trim();
    const srcTitle = String(src?.title || '').trim();
    if (!srcTitle || !isValidHttpUrl(url) || seenUrl.has(url)) continue;
    seenUrl.add(url);
    const authors = String(src?.authors || '').trim();
    const year = Number(src?.year) || 0;
    const journal = String(src?.journal || '').trim();
    const volume = String(src?.volume || '').trim();
    const issue = String(src?.issue || '').trim();
    const pages = String(src?.pages || '').trim();
    const citation = String(src?.citation || '').trim();
    const doi = String(src?.doi || '').trim();
    const readScope = ['fulltext', 'abstract_only', 'metadata_only'].includes(src?.readScope) ? src.readScope : '';
    const srcKind = src?.kind === 'background' ? 'background' : (src?.kind === 'paper' ? 'paper' : '');
    sources.push({
      title: srcTitle,
      ...(authors ? { authors } : {}),
      ...(year > 1900 ? { year } : {}),
      ...(journal ? { journal } : {}),
      ...(volume ? { volume } : {}),
      ...(issue ? { issue } : {}),
      ...(pages ? { pages } : {}),
      ...(citation ? { citation } : {}),
      ...(doi ? { doi } : {}),
      url,
      ...(readScope ? { readScope } : {}),
      ...(isV3 && srcKind ? { kind: srcKind } : {}),
    });
  }

  if (!isV3) {
    return {
      title,
      summary,
      chapters,
      glossary: finalGlossary,
      sources,
    };
  }

  const rawCarry = raw.carry && typeof raw.carry === 'object' ? raw.carry : {};
  const carry = {
    oneLine: String(rawCarry.oneLine || '').trim(),
    recapQuestion: String(rawCarry.recapQuestion || '').trim(),
    recapAnswer: String(rawCarry.recapAnswer || '').trim(),
    roadQuestion: String(rawCarry.roadQuestion || '').trim(),
  };

  return {
    formatVersion: 3,
    ...(raw.form ? { form: String(raw.form).trim() } : {}),
    title,
    summary,
    chapters,
    glossary: finalGlossary,
    sources,
    carry,
    ...(warnings.length ? { warnings } : {}),
  };
}

function stripScriptForEdit(script) {
  if (!script || typeof script !== 'object') return {};
  const {
    sources: _omitSources,
    warnings: _omitWarnings,
    formatVersion: _omitFmt,
    ...rest
  } = script;
  return rest;
}

// 仅做局部定向修改（例如删减 L8 超限的多余比方），避免整篇重写破坏已通过的事实、引文与结构。
export function buildTargetedScriptEditPrompt({
  script,
  feedback = '',
  quoteMode = 'voice',
} = {}) {
  const effectiveQuoteMode = quoteMode === 'narrator' ? 'narrator' : 'voice';
  return [
    '你是一位中文音频节目审校编辑。下面是一份已经写好、其余硬性检查均已通过的播客台词 JSON。你的任务不是重写整篇，而是严格按修改清单只做局部定向删改，然后输出完整合法的 JSON。',
    '',
    '【铁律】',
    '1. 只修改清单中点名的轮次，其余所有章节和轮次尽量逐字原样保留。',
    `2. 本期 quoteMode=${effectiveQuoteMode}：严禁改动任何 speaker="B" 轮次或带 quoteId 轮次的文字、quoteId 和顺序。`,
    '3. 严禁改动任何未点名轮次的 factIds、kind、pause，严禁改动 glossary、carry、title、summary 和章节数量。',
    '4. 严禁新增任何原文里没有的事实、数字、年份、人名、机构名或额外比方。',
    '5. 改写后的句子仍保持简短口语（单句 ≤ 32 字、单轮 ≤ 130 字）；如果某轮删掉比方后不再是比方，把它的 kind="metaphor" 去掉。',
    '',
    '【输出：严格返回完整 JSON 对象（字段结构与原稿完全一致，不要任何额外文字）】',
    '',
    feedback || '请按最小改动修正清单中的问题。',
    '',
    '=== 待定向修改的当前成稿 JSON ===',
    JSON.stringify(stripScriptForEdit(script), null, 2),
  ].join('\n');
}

// v3 说书式写稿提示词（模板不含任何个人信息；listenerBlock 由调用方从数据目录 podcasts/listener.md 注入）。
export function buildStoryScriptPrompt({
  brief,
  listenerBlock = '',
  form = '',
  domain = '',
  prevCarry = null,
  callbacks = [],
  quoteMode = 'voice',
  feedback = '',
  previousScript = null,
} = {}) {
  const effectiveListener = String(listenerBlock || '').trim() || DEFAULT_LISTENER_BLOCK;
  const effectiveForm = String(form || brief?.form || 'question').trim();
  const skeleton = FORM_SKELETONS[effectiveForm] || FORM_SKELETONS.question;
  const domainRule = V3_DOMAIN_RULES[domain] || '';
  const prevCarryText = prevCarry && (prevCarry.recapQuestion || prevCarry.oneLine)
    ? JSON.stringify(prevCarry, null, 2)
    : '无';
  const callbacksText = Array.isArray(callbacks) && callbacks.length
    ? callbacks.map((c) => (typeof c === 'string' ? c : JSON.stringify(c))).join('；')
    : (typeof callbacks === 'string' && callbacks.trim() ? callbacks.trim() : '无');
  const effectiveQuoteMode = quoteMode === 'narrator' ? 'narrator' : 'voice';

  return [
    '你是一位中文说书人，为一位听众写一期 12 到 15 分钟的音频节目。他在通勤路上听，不能回看，不能停下来查。你的活是把一件真实的事讲到底，让他听得下去，听完带走一个机制。',
    '',
    '你只能用下面「底稿」里的东西。底稿是从原文里逐句核对出来的；底稿里没有的事实、数字、年份、人名、场景，你一个都不能加，哪怕你确信它是对的。',
    '',
    '【听众】',
    effectiveListener,
    '',
    '【两个声音】',
    '- 主讲（speaker "A"）：就是你。全部的叙述、解释、比方、对听众说的话。',
    '- 原文声（speaker "B"）：不是角色，没有名字，不跟你对话。它只做一件事：把底稿 quotes 里的某一条，照 zh 字段原样念出来。',
    '  - 每个 B 轮必须带 quoteId，text 必须与该条的 zh 完全一致，一个字不改。',
    '  - 全期用 2 到 6 条。前一个 A 轮要自然地把它引出来（「他们是这么写的」「她后来的原话是」），后一个 A 轮接着往下讲，不要复述它，不要夸它。',
    '  - B 不能做一章的第一句，两条不能挨着。',
    '  - 如果 quoteMode 是 narrator：不要输出 B 轮。你自己念，念之前说「原话是」，这一轮带 quoteId，text 里引文部分仍与 zh 完全一致。',
    `  本期 quoteMode：${effectiveQuoteMode}`,
    '',
    '【这一期的骨架】',
    skeleton,
    '',
    '【每期都有的七步结构】（对应 4 到 5 个 chapters，章节标题写内容，不写「开场」「第一段」这种词）',
    `1. 开头导语（kind "intro"，必须连续放在第一章最开头，1 到 3 轮，合计约 90 到 140 个汉字 ≈ 30 秒）：`,
    '   - 像聪明朋友直接切入，不问好、不报节目名、不说「大家好」「欢迎收听」「本期节目」「今天我们来聊」。',
    `   - 这 30 秒必须说清三件事：① 今天讲什么（必须明确说出本期属于「AI / 心理 / 管理 / 金融」里的「${domain || '对应方向'}」这一类，并用一句大白话点清主题；如果核心概念的名字听着像另一个学科，顺口一句话点破，别让听众听半天搞不清是在讲哪科）；② 为什么跟你有关（结合【听众】里的工作场景，如带团队、做决策、管项目或落地新工具，一句点透切身关系）；③ 听完这一期能带走什么判断标准或做法。`,
    '   - 导语最后一轮标 pause "beat"，停一下再正式进故事。',
    '2. 熟悉场景开场（kind "hook"，紧接导语之后，1 到 2 轮）：',
    '   - 进论文故事之前，先放一个听众工作里一听就有画面的具体场景（必须用「假如」「想象一下」明确标出假设，不编造真实人物、案件或现状；比如带团队时新人不敢报错、项目出纰漏不敢声张），把听众拉进真实处境，再引出底稿里的反常事实。',
    '3. 核心问题（kind "question"，全期恰好一处，必须在前 550 个汉字以内出现）：',
    '   - 用一句大白话抛出今天只追的那一个问题。',
    '   - 如果底下「上一期」不是「无」：在说出本期问题之前，先用上一期的 recapQuestion 问他一句（kind "recap"，pause "long"），再用一两句给出答案。答案用 recapAnswer 的意思，可以换说法。',
    '4. 第一段（故事往前走，机制露头）：',
    '   - 把论文嚼透，按听众一听就懂的水平讲成有声故事，不要念论文提纲。不要设计「替听众打岔、拦术语」的刻意角色。',
    '5. 第二段（先猜再反转，把机制讲透）：',
    '   - 先说出一般人的直觉答案，让他猜一次（kind "guess"，pause "long"，以问句结束），再用关键证据推翻，讲透底层机制。',
    '6. 第三段（捋顺机制与证据边界）：',
    '   - 先用三四个短句把机制捋一遍（kind "midrecap"）。然后讲结局，和它管不到的地方（kind "limits"，至少一处，内容来自底稿 limits，必须翻译成大白话，不念统计黑话）。',
    '   - 重要：除最后一章外，前面每一章的最后（最后 1 到 2 轮内）必须有一轮 kind "chapter_wrap"（不超过 75 字），用一句大白话收住「这一章说明了什么」，让通勤听众随时知道主线走到哪儿了。',
    '7. 收尾（最后一章）：',
    '   - 结合听众场景给一两处落地推论（kind "inference"，可配 1 处 kind "profile"）；一句带得走的话（kind "takeaway"，用底稿 carry.oneLine 的意思）；一个留给他路上想的问题（kind "road"，以问句结束，用 carry.roadQuestion）。不要预告下一期，那句话由程序接。稿子里不许出现「下一期」「下期」「下回」。',
    '',
    '【怎么写得让人一听就懂、不枯燥、好朗读】',
    '- 控制新概念数量：全期真正起名字的新概念严格控制在 2 到 3 个（glossary 2 到 4 张，优先 2 到 3 张），只从底稿 terms 里挑。无关的旁支概念全部舍弃，绝不往耳朵里硬塞一堆名词。',
    '- 术语首次出现即大白话讲清：每个核心概念第一次出现时，先用生活画面或一两句大白话讲清「它是什么意思、不是什么」，再自然说出它的名字，绝不直接抛术语就往下走。',
    '- 彻底消灭论文统计黑话和数字流水账：严禁直接念「回归模型」「中介作用」「中介效应」「组内相关系数」「趋同度」「信度偏低」「区分度不够」「显著正相关」「混合支持」「子样本」这类学术统计词，必须全部翻成听得懂的大白话；挑最关键的 1 到 2 个数字说清意义，不要连珠炮报回收率和样本细分账。',
    '- 为朗读而写（自然断句与气口）：',
    '  - 说话，不念稿。单句不超过 32 字，平均一句 10 到 17 字；一个 A 轮控制在 40 到 100 字（讲完一个小意思就换轮，少写塞满信息的超长块）。',
    '  - 绝不为了凑短句把一句没说完的话用句号砸断（不要写「假如哪天你带团队。碰上有人报错。」→ 写「假如哪天你带团队，碰上有人报错，你会怎么处理？」）。',
    '  - 绝不在「把」字句或紧贴的主谓之间乱插逗号（不要写「把用药错误，悄悄瞒在心里」→ 写「把用药错误悄悄瞒在心里」）。每个分句约 6 到 15 字，气口自然。',
    '- 一个机制只配一个核心比方，用到底。底稿 sourceMetaphors 里的比方优先用，并且只有这些才能说「论文把它比作」「论文举了个例子」。',
    '- 你自己的比方：全期最多 2 处，这一轮 kind 标 "metaphor"，并在话里说明是你自己的（「我打个比方，这不是论文的话」）。比方优先从他熟的思维方式里找。',
    '- 每一章收住后可留一个小悬念引出下一章，且必须在本期后面真的被回答。',
    '- 每个细节都要替机制干活。只是有趣、和机制无关的细节，删掉。',
    '- 在要他想一下的地方、揭晓之前、一段结束处，给这一轮标 pause "beat"（全期 4 到 12 处）。',
    '- 不引歌词诗句，不抖机灵，不说教，不喊口号。不用「震惊」「颠覆」「革命性」「众所周知」这类词。',
    '',
    '【不能越的线】',
    '1. 每个带数字、年份、人名、机构名，或者说了「论文说」「报告写」的 A 轮，必须在 factIds 里列出它依据的底稿事实编号。程序会查。',
    '2. 程度不超过底稿。底稿说「强烈表明」，你不能说「证明」；底稿的 limits 里作者有保留，你要把保留说出来。',
    '3. 不给任何真实的人写底稿里没有的心情、动作、对白、动机、场景。不写「他当时很沮丧」「她皱了皱眉」「会议室里一片沉默」。',
    '4. 你的推论和你自己的解释：只能用底稿 inferences 里的，或者是对某条事实的直接推演。这一轮 kind 标 "inference"，并且话里必须明说（「下面这句是我的推论，不是论文的结论」或「这是我替你想的，论文里没写」）。凡是底稿之外、没核实过出处的外部事实或所谓「通行的说法」，一律不许写进稿里——禁止用「没核对出处 / 未核实 / 没查证」给自己留免责声明，没核实就直接删掉。',
    '5. 底稿 sources 里有读取范围不是全文的来源、而你提到了它：用一轮（kind "scope"，不超过 90 字，不放在第一章）交代一句实话，例如「这一篇我只读到了摘要」「这几篇只知道有，没读到原文」。不要念标题、作者全名和年份清单。',
    '6. 关于听众：只在 kind 为 "intro"、"hook"（仅限第一章假设场景）或 "profile" 的轮次里结合他的职业场景；kind="profile" 全期最多 2 处，只能在第一章或最后一章。只用【听众】里写明的。他没做的事不说成在做；不出现「你最近」「你正在」「你已经开始」；假设的情境用「假如」「想象一下」「要是哪天」。不提任何客户、案件、家人、城市、机构名称。',
    '7. 不念网址、DOI、英文长标题、Markdown 符号、编号列表。外国人名用通行的中文译名；没有通行译名的，说「一位某国的研究者」。',
    ...(domainRule ? [domainRule] : []),
    '',
    '【跨期】',
    `上一期（同方向）：${prevCarryText}`,
    `可以回扣的别的期数（只许用这里写明的，一句话带过；写「无」就不回扣）：${callbacksText}`,
    '',
    '【输出：严格的 JSON，不要任何额外文字】',
    '{',
    '  "title": "不超过 20 字，是一个问题或一个反常的事实，不是课程名",',
    '  "summary": "不超过 140 字。讲清这期追的问题和带走的那个机制",',
    '  "chapters": [',
    '    {',
    '      "title": "不超过 14 字",',
    '      "summary": "不超过 30 字",',
    '      "turns": [',
    '        {"speaker": "A", "text": "今天这期讲管理，聊一个……", "kind": "intro", "pause": "beat"},',
    '        {"speaker": "A", "text": "假如你在团队里……", "kind": "hook", "factIds": ["f1"], "pause": "beat"},',
    '        {"speaker": "B", "text": "与 quotes[].zh 完全一致", "quoteId": "q1"}',
    '      ]',
    '    }',
    '  ],',
    '  "glossary": [{"term": "", "en": "", "definition": ""}],',
    '  "carry": {"oneLine": "", "recapQuestion": "", "recapAnswer": "", "roadQuestion": ""}',
    '}',
    '- kind 只能是：intro、hook、profile、recap、question、guess、metaphor、chapter_wrap、midrecap、limits、scope、inference、takeaway、road，或者不写。',
    '- pause 只能是 "beat"、"long"，或者不写。',
    '- 全部 turns 的汉字总数在 2,800 到 3,800 之间。',
    '- glossary 2 到 4 条（推荐 2 到 3 条），取自底稿 terms。',
    '- 不要输出 sources、readScope、时间戳。',
    '',
    '=== 底稿 ===',
    JSON.stringify(brief || {}, null, 2),
    ...(previousScript ? [
      '',
      '=== 上一稿（请优先在此基础上只修正下方清单指出的问题，其余已通过检查的轮次、quoteId、factIds、glossary、carry 尽量保持原样，避免引入新错）===',
      JSON.stringify(stripScriptForEdit(previousScript), null, 2),
    ] : []),
    ...(feedback ? ['', feedback] : []),
  ].join('\n');
}

export function buildScriptPrompt({
  sourceText,
  kind = 'knowledge',
  domain = '',
  topicTitle = '',
  whyUseful = '',
  practiceFocus = '',
  singleHost = false,
  titleHint = '',
}) {
  const hostSpec = singleHost
    ? '单人主播（speaker 统一填 "A"，像一位既懂论文方法论又懂实务的好友娓娓道来）。'
    : '两位中文主播对谈：主播 A（薇拉，沉稳敏锐、控节奏、善于把论文抽象概念落到真实工作与团队决策上）与主播 B（明远，好奇心强、爱追问实验细节、帮听众挑刺和拆解底层机制）。两人自然接话、有互动有碰撞，像通勤路上的高质量对谈，绝不念稿腔。';

  const domainRules = [];
  if (domain === '心理') {
    domainRules.push('【心理学专题硬要求】在讲证据扎实度时，必须坦诚讨论这些研究有没有复现失败、样本局限或效应量缩水的争议。');
  }
  if (domain === '金融') {
    domainRules.push('【金融专题硬要求】只讲金融学原理、风险机制与实证规律，绝不给任何具体投资建议、不荐股、不推具体标的或买卖时点。');
  }

  const structureSpec = kind === 'knowledge'
    ? [
      '必须按以下 5 段结构组织章节（对应 5 个章节）：',
      '  第 1 章「这个问题是什么」：从律师、法律人与知识型专业人士日常工作或决策里的通用痛点切入，讲清为什么值得花二十分钟搞懂它。',
      '  第 2 章「核心概念与代表论文」：以奠基论文和权威综述为主轴，用大白话讲透它们提出了什么思想、做了什么实验、发现了什么证据；如果某篇经典论文标了「仅获取到摘要/题录」，必须在对谈里明说「这篇原文受版权限制我们这次没拿到全文，只核对了题录/摘要，核心机制结合权威综述全文展开」，绝不假装读过全文，也绝不把次要文献反客为主当主角。',
      '  第 3 章「证据有多扎实」：讲清实验局限、外部效度、适用边界和学界争议（心理学类必须交代复现情况）。',
      '  第 4 章「怎么用到工作与决策里」：面向广大律师与法律人（兼顾一般专业团队），给出可迁移的通用思维框架与实务落地做法（如合同审查、检索研究、文书辅助、团队协作或工具选型等通用场景）。',
      '  第 5 章「留给你想的一个问题」：用一个有启发性的开放问题收尾，适合通勤路上接着回味。',
    ].join('\n')
    : '请按材料逻辑自然划分为 4–5 个清晰章节，最后留一个启发思考的问题收尾。';

  const publicBoundarySpec = [
    '6. 公开内容边界（硬红线，本节目同时面向公用版听众）：',
    '   - 保持面向「律师 / 法律人」及广泛专业听众的通用行业视角，使用「法律团队」「实务中」「不少律师」等公开泛称。',
    '   - 严禁提及任何具体机构或律所名称，严禁使用「我们律所」「所里」「本所」「律所十年归档」「内部项目」等特定机构内部口吻或内部数据场景。',
    '   - 严禁提及任何具体客户名称、当事人隐私、真实案号或未公开案件细节。',
    '   - 严禁提及任何特定个人的私事、家人信息，或其他软件产品、个人工具的内部情况与私有部署细节。',
  ].join('\n');

  return [
    '你是一位顶尖的中文知识播客总编兼撰稿人。请把下面提供的公开论文与研究材料，改写成一期面向广大律师、法律人与专业人士、有深度、讲大白话、经得起推敲的中文公开音频听讲节目，并输出严格合法的 JSON。',
    '',
    domain ? `领域：${domain}` : '',
    topicTitle ? `本期题目：${topicTitle}` : '',
    whyUseful ? `听众为什么关心：${whyUseful}` : '',
    practiceFocus ? `【第 4 章通用实务落点】${practiceFocus}` : '',
    titleHint ? `标题参考方向：${titleHint}` : '',
    '',
    '【口播稿核心要求】',
    `1. 形式：${hostSpec}`,
    '2. 篇幅：全部 turns 的汉字总数控制在 4500 到 5800 个汉字（按正常语速约 15–20 分钟），不要缩水成简报。',
    `3. 结构：\n${structureSpec}`,
    ...domainRules,
    '4. 纯口语、适合语音合成：',
    '   - 绝不在台词里念网址、URL、DOI、括号链接、Markdown 符号或编号列表（不要写「1.」「*」「#」）。',
    '   - 绝不在口播里硬念长串英文论文标题或复杂作者英文全名；首次提到论文用自然的中文译名加「某某团队某年的论文」来称呼，只保留极简通用缩写（如 AI、RAG、LLM、API、ROI）。',
    '   - 每条 turn 控制在 45–160 个汉字，对话轮次流畅自然，方便分段合成。',
    '5. 绝对诚实：严格依据下方给出的材料，不编造实验数据、数字、论文年份、作者或未给出的结论。',
    publicBoundarySpec,
    '',
    '【结构化 JSON 字段要求（严格遵守）】',
    '- title：本期中文标题，简明抓人，不超过 36 字。',
    '- summary：一段中文提要，严格不超过 145 个字（含标点），讲清本期核心问题、关键论文结论与实用启发。',
    '- chapters：4 到 6 个章节，每章包含：',
    '  - title：章节中文标题（15 字内）',
    '  - approxStartSec：大概起始秒数（第 1 章 0，后面按约 4.5 字/秒估算递增）',
    '  - summary：一句话概括本章核心（30 字内）',
    '  - turns：数组，每项 {"speaker": "A" 或 "B", "text": "口语台词"}',
    '- glossary：12 到 16 个（严格在 10–20 个之间）本期涉及的核心概念名词，每项必须包含：',
    '  - term：中文概念名',
    '  - en：准确的英文原名（如 "Backpropagation"）',
    '  - definition：一两句大白话解释（让没读过论文的人一秒懂）',
    '- sources：从下方材料提取的真实论文/公开文献清单，每项包含：',
    '  - title：论文原标题',
    '  - authors：作者（如 "David E. Rumelhart et al."）',
    '  - year：发表年份（数字，如 1986）',
    '  - url：材料里真实出现过的 http/https 链接（绝不编造）',
    '  - readScope："fulltext" 或 "abstract_only"（必须与下方材料标注完全一致）',
    '',
    '请直接输出 JSON 对象，不要包含任何额外说明文字。',
    '',
    '=== 公开论文与材料正文 ===',
    String(sourceText || '').slice(0, 180_000),
  ].filter(Boolean).join('\n');
}

export async function generateScript({
  apiKey,
  sourceText,
  brief = null,
  listenerBlock = '',
  form = '',
  prevCarry = null,
  callbacks = [],
  quoteMode = 'voice',
  formatVersion = 0,
  kind = 'knowledge',
  domain = '',
  topicTitle = '',
  whyUseful = '',
  practiceFocus = '',
  singleHost = false,
  model = process.env.PODCAST_SCRIPT_MODEL || DEFAULT_SCRIPT_MODEL,
  titleHint = '',
  factCheckFeedback = '',
  previousScript = null,
  editMode = 'draft',
  injectedSources = null,
  episodeId = '-',
  budget,
  fetchFn = fetch,
} = {}) {
  budget?.assertMonthlyBudget();
  const isV3 = Boolean(brief) || Number(formatVersion) >= 3;
  const useTargetedEdit = isV3 && editMode === 'targeted' && Boolean(previousScript);
  const prompt = useTargetedEdit
    ? buildTargetedScriptEditPrompt({
      script: previousScript,
      feedback: factCheckFeedback,
      quoteMode,
    })
    : brief
      ? buildStoryScriptPrompt({
        brief,
        listenerBlock,
        form: form || brief.form || 'question',
        domain,
        prevCarry,
        callbacks,
        quoteMode,
        feedback: factCheckFeedback,
        previousScript,
      })
      : (() => {
        const basePrompt = buildScriptPrompt({ sourceText, kind, domain, topicTitle, whyUseful, practiceFocus, singleHost, titleHint });
        return factCheckFeedback ? `${basePrompt}\n\n${factCheckFeedback}` : basePrompt;
      })();
  const temperature = useTargetedEdit ? 0.2 : (factCheckFeedback ? 0.4 : (isV3 ? 0.65 : 0.7));
  const res = await fetchFn(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature,
        maxOutputTokens: 65536,
      },
    }),
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`写稿模型 ${model} 请求失败 (${res.status}): ${redactKey(rawText.slice(0, 400), apiKey)}`);
  }
  const data = JSON.parse(rawText);
  const jsonText = extractCandidateText(data);
  const usage = data?.usageMetadata || {};
  // 拿到响应后、解析台词 JSON 之前立刻按真实用量入账（坏 JSON / 校验失败也记账，绝不漏算花费）
  const cost = estimateCost(model, usage, {
    fallbackInputChars: prompt.length,
    fallbackOutputChars: jsonText.length,
  });
  budget?.addSpend(cost.usd);

  if (!jsonText) {
    const diag = formatEmptyDiag(data);
    budget?.appendCostLog({
      episodeId,
      kind,
      status: 'failed_empty',
      title: topicTitle || titleHint,
      breakdown: { scriptUsd: cost.usd },
      totalUsd: cost.usd,
    });
    throw new Error(`写稿模型 ${model} 返回空内容（${diag}；花费 $${cost.usd.toFixed(4)} 已入账）`);
  }

  try {
    const parsed = parseJsonResponse(jsonText);
    const script = normalizeScriptPayload(parsed, {
      kind,
      singleHost,
      injectedSources: injectedSources ?? (brief?.sources || null),
      formatVersion: isV3 ? 3 : formatVersion,
    });
    return { script, usage, cost, model };
  } catch (error) {
    budget?.appendCostLog({
      episodeId,
      kind,
      status: 'failed_parse',
      title: topicTitle || titleHint,
      breakdown: { scriptUsd: cost.usd },
      totalUsd: cost.usd,
    });
    throw Object.assign(
      new Error(`写稿 JSON 解析或校验失败（花费 $${cost.usd.toFixed(4)} 已入账）：${redactKey(error.message, apiKey)}`),
      { cost },
    );
  }
}

export function isGeminiQuotaError(error) {
  if (!error || error.code === 'PODCAST_MONTHLY_CAP') return false;
  if (Number(error.status) === 429) return true;
  return /\(429\)|\b429\b|RESOURCE_EXHAUSTED|quota|rate[_ -]?limit/i.test(String(error.message || ''));
}

// 2026-12-10 实测：Gemini 3.8 TTS 接受驼峰 speechMetadata: { style }（单说话人 voiceConfig 亦接受）；
// 但对中文 Orus 会造成吞字（3.8-flash-tts）或逐字顿挫（3.8-flash-lite-tts），故默认可通过 PODCAST_GEMINI_STYLE=0 关闭。
export async function synthesizeGeminiMultiSpeaker({
  apiKey,
  turns,
  voices = { A: 'Kore', B: 'Puck' },
  style = '',
  model = DEFAULT_TTS_MODEL,
  budget,
  fetchFn = fetch,
} = {}) {
  budget?.assertMonthlyBudget();
  const validTurns = (turns || []).filter((t) => String(t?.text || '').trim());
  if (!validTurns.length) throw new Error('Gemini TTS: 空台词');

  const uniqueSpeakers = [...new Set(validTurns.map((t) => (t.speaker === 'B' ? 'B' : 'A')))];
  const single = uniqueSpeakers.length === 1;
  const cleanStyle = process.env.PODCAST_GEMINI_STYLE === '0' ? '' : String(style || '').trim();

  const parts = validTurns.map((t) => {
    const speaker = t.speaker === 'B' ? 'B' : 'A';
    if (single) {
      return cleanStyle
        ? { text: t.text.trim(), speechMetadata: { style: cleanStyle } }
        : { text: t.text.trim() };
    }
    return cleanStyle
      ? { text: t.text.trim(), speechMetadata: { speaker, style: cleanStyle } }
      : { text: t.text.trim(), speechMetadata: { speaker } };
  });

  const speechConfig = single
    ? { voiceConfig: { prebuiltVoiceConfig: { voiceName: voices[uniqueSpeakers[0]] || voices.A || 'Kore' } } }
    : {
      multiSpeakerVoiceConfig: {
        speakerVoiceConfigs: [
          { speaker: 'A', voiceConfig: { prebuiltVoiceConfig: { voiceName: voices.A || 'Kore' } } },
          { speaker: 'B', voiceConfig: { prebuiltVoiceConfig: { voiceName: voices.B || 'Puck' } } },
        ],
      },
    };

  const res = await fetchFn(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig,
      },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw Object.assign(
      new Error(`Gemini TTS (${model}) 失败 (${res.status}): ${redactKey(rawText.slice(0, 400), apiKey)}`),
      { status: res.status },
    );
  }
  const data = JSON.parse(rawText);
  const inline = data?.candidates?.[0]?.content?.parts?.find((p) => p?.inlineData?.data)?.inlineData;
  const usage = { ...(data?.usageMetadata || {}), isAudio: true };
  const inputChars = validTurns.reduce((n, t) => n + t.text.length, 0);
  const cost = estimateCost(model, usage, { fallbackInputChars: inputChars, fallbackOutputChars: inputChars * 6 });
  budget?.addSpend(cost.usd);
  if (!inline?.data) throw new Error(`Gemini TTS (${model}) 未返回音频数据（花费 $${cost.usd.toFixed(4)} 已入账）`);
  const audioBuffer = Buffer.from(inline.data, 'base64');
  const mimeType = String(inline.mimeType || 'audio/wav');
  return { audioBuffer, mimeType, usage, cost, model };
}
