// 每周听讲轻量安全网检查（只盯客户名与具体案号，外加外置词表；仅告警不阻断发布）。
// 检查范围：标题、简介、章节标题与摘要、全部口播台词 turns、名词卡、文献清单（及可选底稿 / 预告）。
// 规则分层：
//   1. 内置规则（仅客户与未公开案件、具体案号，源码不含任何真实客户名或私密信息，可进公开仓）。
//   2. 外置私有词表（数据目录 podcasts/content-blocklist.txt 或 PODCAST_CONTENT_BLOCKLIST_FILE，0600，不进仓库，放具体客户名等）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';

export const DEFAULT_BLOCKLIST_FILENAME = 'content-blocklist.txt';

// 轻量内置规则：只盯客户名/未公开客户案件与具体案号，不拦个人场景或通用律所表述。
export const BUILTIN_CONTENT_RULES = [
  {
    id: 'client-case-private',
    category: '客户与未公开案件',
    pattern: /(?:我们|本所|所里|这家律所)的?客户|委托人(?:公司|方)?名叫|在办案件|未公开案件|客户卷宗|客户机密|内部客户/g,
  },
  {
    id: 'court-case-number',
    category: '具体案号',
    pattern: /[（(]20\d{2}[）)][\u4e00-\u9fa5]{1,4}\d{2,4}(?:民|刑|行|执|破|知|仲)[\u4e00-\u9fa5]{1,3}\d+号/g,
  },
];

export function resolveBlocklistPath({
  dir = config.paths.podcasts,
  blocklistFile = process.env.PODCAST_CONTENT_BLOCKLIST_FILE || '',
} = {}) {
  const raw = String(blocklistFile || '').trim();
  if (raw) {
    return raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : path.resolve(raw);
  }
  return path.join(dir, DEFAULT_BLOCKLIST_FILENAME);
}

// 读取外置词表：一行一条，支持 # 注释，支持「分类:关键词」或纯关键词（至少 2 字，按字面不区分大小写匹配）。
export function loadContentBlocklist({
  dir = config.paths.podcasts,
  blocklistFile = process.env.PODCAST_CONTENT_BLOCKLIST_FILE || '',
} = {}) {
  const file = resolveBlocklistPath({ dir, blocklistFile });
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { file, exists: false, mtimeMs: 0, entries: [] };
  }
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(file).mtimeMs || 0; } catch { /* ignore */ }

  const entries = [];
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let category = '自定义敏感词';
    let term = line;
    const sep = line.match(/^([^:：]{1,20})[:：](.+)$/);
    if (sep) {
      category = sep[1].trim() || category;
      term = sep[2].trim();
    }
    if ([...term].length < 2) continue;
    const key = `${category}\0${term.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ category, term, lower: term.toLowerCase() });
  }
  return { file, exists: true, mtimeMs, entries };
}

function makeExcerpt(text, index, length) {
  const start = Math.max(0, index - 12);
  const end = Math.min(text.length, index + length + 12);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

function scanFields(fields, { blocklistEntries = [], extraTerms = [] } = {}) {
  const custom = [
    ...blocklistEntries,
    ...extraTerms
      .map((item) => {
        if (typeof item === 'string') {
          const t = item.trim();
          return [...t].length >= 2 ? { category: '自定义敏感词', term: t, lower: t.toLowerCase() } : null;
        }
        const t = String(item?.term || '').trim();
        return [...t].length >= 2
          ? { category: String(item?.category || '自定义敏感词').trim(), term: t, lower: t.toLowerCase() }
          : null;
      })
      .filter(Boolean),
  ];

  const hits = [];
  const dedupe = new Set();

  for (const { field, text } of fields) {
    const str = String(text || '');
    if (!str.trim()) continue;

    for (const rule of BUILTIN_CONTENT_RULES) {
      rule.pattern.lastIndex = 0;
      let m;
      while ((m = rule.pattern.exec(str)) !== null) {
        if (typeof rule.filter === 'function' && !rule.filter(m)) {
          if (m[0].length === 0) rule.pattern.lastIndex += 1;
          continue;
        }
        const key = `${rule.id}\0${field}\0${m[0].toLowerCase()}`;
        if (!dedupe.has(key)) {
          dedupe.add(key);
          hits.push({
            category: rule.category,
            rule: rule.id,
            field,
            match: m[0],
            excerpt: makeExcerpt(str, m.index, m[0].length),
          });
        }
        if (m[0].length === 0) rule.pattern.lastIndex += 1;
      }
    }

    const lower = str.toLowerCase();
    for (const entry of custom) {
      const idx = lower.indexOf(entry.lower);
      if (idx < 0) continue;
      const key = `blocklist\0${entry.category}\0${field}\0${entry.lower}`;
      if (dedupe.has(key)) continue;
      dedupe.add(key);
      hits.push({
        category: entry.category,
        rule: 'blocklist',
        field,
        match: str.slice(idx, idx + entry.term.length),
        excerpt: makeExcerpt(str, idx, entry.term.length),
      });
    }
  }

  return { hits, customCount: custom.length };
}

export function collectEpisodeTextFields({ episode = null, script = null } = {}) {
  const fields = [];
  const push = (field, text) => {
    if (text && String(text).trim()) fields.push({ field, text: String(text) });
  };

  if (episode) {
    push('title', episode.title);
    push('summary', episode.summary);
    for (const [ci, ch] of (Array.isArray(episode.chapters) ? episode.chapters : []).entries()) {
      push(`chapters[${ci}].title`, ch?.title);
      push(`chapters[${ci}].summary`, ch?.summary);
      for (const [ti, turn] of (Array.isArray(ch?.turns) ? ch.turns : []).entries()) {
        push(`chapters[${ci}].turns[${ti}]`, turn?.text);
      }
    }
    for (const [gi, g] of (Array.isArray(episode.glossary) ? episode.glossary : []).entries()) {
      push(`glossary[${gi}].term`, g?.term);
      push(`glossary[${gi}].en`, g?.en);
      push(`glossary[${gi}].definition`, g?.definition);
    }
    for (const [si, s] of (Array.isArray(episode.sources) ? episode.sources : []).entries()) {
      push(`sources[${si}].title`, s?.title);
      push(`sources[${si}].authors`, s?.authors);
    }
  }

  if (script) {
    if (!episode?.title) push('script.title', script.title);
    if (!episode?.summary) push('script.summary', script.summary);
    for (const [ci, ch] of (Array.isArray(script.chapters) ? script.chapters : []).entries()) {
      push(`script.chapters[${ci}].title`, ch?.title);
      push(`script.chapters[${ci}].summary`, ch?.summary);
      for (const [ti, turn] of (Array.isArray(ch?.turns) ? ch.turns : []).entries()) {
        push(`script.chapters[${ci}].turns[${ti}]`, turn?.text);
      }
    }
    if (!episode?.glossary?.length) {
      for (const [gi, g] of (Array.isArray(script.glossary) ? script.glossary : []).entries()) {
        push(`script.glossary[${gi}].term`, g?.term);
        push(`script.glossary[${gi}].en`, g?.en);
        push(`script.glossary[${gi}].definition`, g?.definition);
      }
    }
  }

  return fields;
}

export function collectBriefTextFields(brief) {
  const fields = [];
  if (!brief || typeof brief !== 'object') return fields;
  const push = (field, text) => {
    if (text && String(text).trim()) fields.push({ field, text: String(text) });
  };
  push('brief.pitch', brief.pitch);
  push('brief.coldOpenHook', brief.coldOpenHook);
  push('brief.readingBoundaries', brief.readingBoundaries);
  push('brief.question', brief.question);
  push('brief.naiveAnswer', brief.naiveAnswer);
  for (const [i, item] of (Array.isArray(brief.storyArc) ? brief.storyArc : []).entries()) {
    push(`brief.storyArc[${i}]`, item);
  }
  for (const [i, item] of (Array.isArray(brief.spine) ? brief.spine : []).entries()) {
    push(`brief.spine[${i}].step`, item?.step);
  }
  const factList = Array.isArray(brief.facts)
    ? brief.facts
    : (Array.isArray(brief.verifiedFacts) ? brief.verifiedFacts : []);
  for (const [i, f] of factList.entries()) {
    push(`brief.facts[${i}].fact`, f?.fact);
    push(`brief.facts[${i}].quote`, f?.quote);
  }
  for (const [i, q] of (Array.isArray(brief.quotes) ? brief.quotes : []).entries()) {
    push(`brief.quotes[${i}].who`, q?.who);
    push(`brief.quotes[${i}].zh`, q?.zh);
    push(`brief.quotes[${i}].quote`, q?.quote);
  }
  for (const [i, m] of (Array.isArray(brief.sourceMetaphors) ? brief.sourceMetaphors : []).entries()) {
    push(`brief.sourceMetaphors[${i}].what`, m?.what);
    push(`brief.sourceMetaphors[${i}].quote`, m?.quote);
  }
  for (const [i, lim] of (Array.isArray(brief.limits) ? brief.limits : []).entries()) {
    push(`brief.limits[${i}].limit`, lim?.limit);
    push(`brief.limits[${i}].quote`, lim?.quote);
  }
  for (const [i, inf] of (Array.isArray(brief.inferences) ? brief.inferences : []).entries()) {
    push(`brief.inferences[${i}].text`, typeof inf === 'string' ? inf : inf?.text);
  }
  for (const [i, t] of (Array.isArray(brief.terms) ? brief.terms : []).entries()) {
    push(`brief.terms[${i}].term`, t?.term);
    push(`brief.terms[${i}].en`, t?.en);
    push(`brief.terms[${i}].definition`, t?.definition);
  }
  if (brief.carry && typeof brief.carry === 'object') {
    push('brief.carry.oneLine', brief.carry.oneLine);
    push('brief.carry.recapQuestion', brief.carry.recapQuestion);
    push('brief.carry.recapAnswer', brief.carry.recapAnswer);
    push('brief.carry.roadQuestion', brief.carry.roadQuestion);
  }
  for (const [i, c] of (Array.isArray(brief.coreConcepts) ? brief.coreConcepts : []).entries()) {
    push(`brief.coreConcepts[${i}].term`, c?.term);
    push(`brief.coreConcepts[${i}].en`, c?.en);
    push(`brief.coreConcepts[${i}].plainIdea`, c?.plainIdea);
    push(`brief.coreConcepts[${i}].analogySeed`, c?.analogySeed);
  }
  for (const [i, inf] of (Array.isArray(brief.practicalInferences) ? brief.practicalInferences : []).entries()) {
    push(`brief.practicalInferences[${i}]`, inf);
  }
  for (const [i, lim] of (Array.isArray(brief.limitationsAndDebates) ? brief.limitationsAndDebates : []).entries()) {
    push(`brief.limitationsAndDebates[${i}]`, lim);
  }
  for (const [i, s] of (Array.isArray(brief.sources) ? brief.sources : []).entries()) {
    push(`brief.sources[${i}].title`, s?.title);
    push(`brief.sources[${i}].authors`, s?.authors);
  }
  return fields;
}

// 脱敏汇总：只输出分类与命中字段位置，不把客户名/案号原文写进元数据或巡检外显日志。
export function summarizeContentHits(hits) {
  if (!Array.isArray(hits) || !hits.length) return '通过';
  const parts = hits.slice(0, 6).map((h) => `${h.category}@${h.field}`);
  const more = hits.length > 6 ? ` 等共 ${hits.length} 处` : `（共 ${hits.length} 处）`;
  return `命中 ${parts.join('、')}${more}`;
}

export function scanPodcastContent({
  episode = null,
  script = null,
  dir = config.paths.podcasts,
  blocklistFile = process.env.PODCAST_CONTENT_BLOCKLIST_FILE || '',
  extraTerms = [],
  blocklistEntries = null,
} = {}) {
  const loaded = Array.isArray(blocklistEntries)
    ? { file: '', exists: true, mtimeMs: 0, entries: blocklistEntries }
    : loadContentBlocklist({ dir, blocklistFile });
  const fields = collectEpisodeTextFields({ episode, script });
  const { hits, customCount } = scanFields(fields, { blocklistEntries: loaded.entries, extraTerms });
  const categories = [...new Set(hits.map((h) => h.category))];
  const checkedAt = new Date().toISOString();
  return {
    passed: hits.length === 0,
    checkedAt,
    builtinRuleCount: BUILTIN_CONTENT_RULES.length,
    blocklistCount: customCount,
    categories,
    hits,
    summary: summarizeContentHits(hits),
  };
}

export function scanBriefContent({
  brief = null,
  dir = config.paths.podcasts,
  blocklistFile = process.env.PODCAST_CONTENT_BLOCKLIST_FILE || '',
  extraTerms = [],
  blocklistEntries = null,
} = {}) {
  const loaded = Array.isArray(blocklistEntries)
    ? { file: '', exists: true, mtimeMs: 0, entries: blocklistEntries }
    : loadContentBlocklist({ dir, blocklistFile });
  const fields = collectBriefTextFields(brief);
  const { hits, customCount } = scanFields(fields, { blocklistEntries: loaded.entries, extraTerms });
  const categories = [...new Set(hits.map((h) => h.category))];
  const checkedAt = new Date().toISOString();
  return {
    passed: hits.length === 0,
    checkedAt,
    builtinRuleCount: BUILTIN_CONTENT_RULES.length,
    blocklistCount: customCount,
    categories,
    hits,
    summary: summarizeContentHits(hits),
  };
}

export function scanUpcomingTopic(topic, {
  dir = config.paths.podcasts,
  blocklistFile = process.env.PODCAST_CONTENT_BLOCKLIST_FILE || '',
  extraTerms = [],
  blocklistEntries = null,
} = {}) {
  const loaded = Array.isArray(blocklistEntries)
    ? { entries: blocklistEntries }
    : loadContentBlocklist({ dir, blocklistFile });
  const fields = [
    { field: 'title', text: topic?.title },
    { field: 'why', text: topic?.why },
  ];
  const { hits } = scanFields(fields, { blocklistEntries: loaded.entries, extraTerms });
  return {
    passed: hits.length === 0,
    hits,
    categories: [...new Set(hits.map((h) => h.category))],
    summary: summarizeContentHits(hits),
  };
}
