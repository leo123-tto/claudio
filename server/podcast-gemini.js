// 每周听讲的 Gemini API 客户端（只喂公开资料；key 绝不打印、不进日志、不进 URL）。
// 安全与记账规矩：
//   - 必须显式通过 GEMINI_API_KEY_FILE 指定听讲专用 key 文件，不静默回退到生图 key、环境变量或系统钥匙串。
//   - 所有付费模型调用在拿到 HTTP 200 响应后立即入账（在 JSON.parse 之前），坏 JSON / 校验失败同样入账。
//   - Deep Research 发起前原子占名额并预扣保守费用；结束后按真实用量结算，字段缺失/失败/超时按保守估价入账而不记 0。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONSERVATIVE_DR_FAILED_USD,
  CONSERVATIVE_DR_NO_USAGE_FLOOR_USD,
  CONSERVATIVE_DR_PRECHARGE_USD,
  estimateCost,
} from './podcast-budget.js';
import { isValidHttpUrl } from './podcasts.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_RESEARCH_AGENT = 'deep-research-preview-04-2026';
export const DEFAULT_SCRIPT_MODEL = 'gemini-4-neon';
export const DEFAULT_TTS_MODEL = 'gemini-3.8-flash-tts';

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
  // 顶层没有用量时，累加 steps / outputs 里的嵌套用量字段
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
        // 发起请求本身就被服务端拒绝（未创建任务），结算为 $0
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
          // 若服务端未返回真实用量字段，按保守下限入账，避免把一次真实 Deep Research 记成几美分或 0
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
      // 等待超时：服务端任务可能仍在计费，保留预扣保守费用不归零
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

function clipChinese(text, maxChars) {
  const chars = [...String(text || '').trim().replace(/\s+/g, ' ')];
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export function normalizeScriptPayload(raw, { kind = 'knowledge', singleHost = false } = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('写稿模型返回的不是合法 JSON 对象');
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
      turns.push({ speaker, text });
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
  const finalGlossary = glossary.slice(0, 20);
  if (kind === 'knowledge' && finalGlossary.length < 10) {
    throw new Error(`听讲名词卡数量不足（需 10–20 个，实际 ${finalGlossary.length} 个）`);
  }

  const sources = [];
  const seenUrl = new Set();
  for (const src of Array.isArray(raw.sources) ? raw.sources : []) {
    const url = String(src?.url || '').trim();
    const srcTitle = String(src?.title || '').trim();
    if (!srcTitle || !isValidHttpUrl(url) || seenUrl.has(url)) continue;
    seenUrl.add(url);
    const authors = String(src?.authors || '').trim();
    const year = Number(src?.year) || 0;
    const readScope = src?.readScope === 'fulltext' || src?.readScope === 'abstract_only' ? src.readScope : '';
    sources.push({
      title: srcTitle,
      ...(authors ? { authors } : {}),
      ...(year > 1900 ? { year } : {}),
      url,
      ...(readScope ? { readScope } : {}),
    });
  }

  return {
    title,
    summary,
    chapters,
    glossary: finalGlossary,
    sources,
  };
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
  kind = 'knowledge',
  domain = '',
  topicTitle = '',
  whyUseful = '',
  practiceFocus = '',
  singleHost = false,
  model = process.env.PODCAST_SCRIPT_MODEL || DEFAULT_SCRIPT_MODEL,
  titleHint = '',
  episodeId = '-',
  budget,
  fetchFn = fetch,
} = {}) {
  budget?.assertMonthlyBudget();
  const prompt = buildScriptPrompt({ sourceText, kind, domain, topicTitle, whyUseful, practiceFocus, singleHost, titleHint });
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
        temperature: 0.7,
        maxOutputTokens: 32768,
      },
    }),
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`写稿模型 ${model} 请求失败 (${res.status}): ${redactKey(rawText.slice(0, 400), apiKey)}`);
  }
  const data = JSON.parse(rawText);
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const jsonText = parts.map((p) => p.text || '').join('').trim();
  const usage = data?.usageMetadata || {};
  // 拿到响应后、解析台词 JSON 之前立刻按真实用量入账（坏 JSON / 校验失败也记账，绝不漏算花费）
  const cost = estimateCost(model, usage, {
    fallbackInputChars: prompt.length,
    fallbackOutputChars: jsonText.length,
  });
  budget?.addSpend(cost.usd);

  if (!jsonText) {
    budget?.appendCostLog({
      episodeId,
      kind,
      status: 'failed_empty',
      title: topicTitle || titleHint,
      breakdown: { scriptUsd: cost.usd },
      totalUsd: cost.usd,
    });
    throw new Error(`写稿模型 ${model} 返回空内容（花费 $${cost.usd.toFixed(4)} 已入账）`);
  }

  let parsed;
  try {
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      const cleaned = jsonText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
      parsed = JSON.parse(cleaned);
    }
    const script = normalizeScriptPayload(parsed, { kind, singleHost });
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

export async function synthesizeGeminiMultiSpeaker({
  apiKey,
  turns,
  voices = { A: 'Kore', B: 'Puck' },
  model = process.env.PODCAST_TTS_FALLBACK_MODEL || DEFAULT_TTS_MODEL,
  budget,
  fetchFn = fetch,
} = {}) {
  budget?.assertMonthlyBudget();
  const validTurns = (turns || []).filter((t) => String(t?.text || '').trim());
  if (!validTurns.length) throw new Error('Gemini TTS: 空台词');

  const uniqueSpeakers = [...new Set(validTurns.map((t) => (t.speaker === 'B' ? 'B' : 'A')))];
  const single = uniqueSpeakers.length === 1;

  const parts = validTurns.map((t) => {
    const speaker = t.speaker === 'B' ? 'B' : 'A';
    return single
      ? { text: t.text.trim() }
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
    throw new Error(`Gemini TTS (${model}) 失败 (${res.status}): ${redactKey(rawText.slice(0, 400), apiKey)}`);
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
