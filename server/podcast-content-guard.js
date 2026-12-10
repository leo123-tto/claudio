// 每周听讲上线前内容检查（防止律所内部业务、具体律所名、客户名、个人私事或私有产品漏到公用版）。
// 检查范围：标题、简介、章节标题与摘要、全部口播台词 turns、名词卡、文献清单（及可选下期预告）。
// 规则分层：
//   1. 内置通用规则（源码不含任何真实律所名、客户名、人名或私密信息，可进公开仓）。
//   2. 外置私有词表（数据目录 podcasts/content-blocklist.txt 或 PODCAST_CONTENT_BLOCKLIST_FILE，0600，不进仓库）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';

export const DEFAULT_BLOCKLIST_FILENAME = 'content-blocklist.txt';

const GENERIC_FIRM_MODIFIERS = /(?:一家|两家|多家|各家|某家|某个|任何|任意|大型|中型|小型|精品|头部|知名|传统|综合|涉外|普通|本地|专业|现代|独立|红圈|虚拟|假设|常见|典型|其他|别的|不同|很多|不少|多数|部分|所有|各种|各类|国内|国外|中国|全球|行业|合伙制|这家|那家|这类|这种)$/;

// 通用内置规则（零真实机构/客户/个人名称，避免误伤常规行业泛称）。
export const BUILTIN_CONTENT_RULES = [
  {
    id: 'firm-self-ref',
    category: '律所内部指代',
    pattern: /我们律所|咱们律所|我所在的?律所|所在律所|本律所|本所|所里|我所|贵所/g,
  },
  {
    id: 'firm-internal-data',
    category: '律所内部业务',
    pattern: /律所十年|十年归档|十年文书|十年旧案|十年档案|所内数据|所里的数据|律所内部|律所归档|律所自己的|内部卷宗|内部案卷/g,
  },
  {
    id: 'named-cn-law-firm',
    category: '具体律所名',
    pattern: /([\u4e00-\u9fa5]{2,12})律师事务所/g,
    filter: (match) => !GENERIC_FIRM_MODIFIERS.test(match[1] || ''),
  },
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
  {
    id: 'personal-family',
    category: '个人私事与家人',
    pattern: /(?:我|老板|站长|他)(?:太太|老婆|妻子|爱人|丈夫|老公|孩子|儿子|女儿|父母|爸妈|家人)|(?:老板|站长)(?:个人|私下|自己|家里|公寓|办公室)/g,
  },
  {
    id: 'private-product-infra',
    category: '私有产品与内部部署',
    pattern: /自己做的软件|我开发的软件|业余写代码|我的软件产品|个人电台内部|家里盒子|本地推理盒子|自建盒子|旧盒子|新盒子/g,
  },
  {
    id: 'pii-id-card',
    category: '个人证件号',
    pattern: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
  },
  {
    id: 'pii-mobile',
    category: '个人手机号',
    pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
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

// 脱敏汇总：只输出分类与命中字段位置，不把客户名/律所名原文写进公用元数据或巡检外显日志。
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
