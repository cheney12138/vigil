/**
 * Prompt 净化（纯函数，零 I/O，零 Node 依赖）。
 *
 * 目标：用户看到的永远是「人话」，而不是派发给 worker 的系统提示词模板。
 *
 * Herdr / 子 agent 的派发提示词长这样：
 * ```
 * You are a focused implementation worker running interactively inside a Herdr terminal.
 *
 * Rules:
 * - ...
 *
 * Task:
 * 你是 AgentPulse v0.5「...」的后端会话列表去重实现者。
 * ```
 * 这段英文模板一旦漏到灵动岛卡片上就是纯噪声，所以这里做三件事：
 *   a) 剥掉英文系统前缀，优先取 `Task:` / `【具体任务】` 之后的正文，再抽出中文角色使命；
 *   b) 把粘贴图片的临时文件路径净化成 `📎 [截图]`；
 *   c) 剥掉编排器（Antigravity / Gemini）塞进来的 `<CONTEXT_SUMMARY>` /
 *      `<ADDITIONAL_METADATA>` 元信息块，只留 `<USER_REQUEST>` 里的用户原话；
 *   d) 收敛空行与多余空白。
 */

import { parseExternalTaskPromptMeta } from './external-task.js';

const MAX_CLEAN_CHARS = 400;
/** 角色标题的显示上限（字）；超过就退化到首句截断。 */
const MAX_ROLE_CHARS = 22;
const FALLBACK_ROLE_TITLE = '并行子任务';

const SCREENSHOT_BADGE = '📎 [截图]';
const SCREENSHOT_ONLY = '📎 发送了截图';
/**
 * 任意「绝对路径 + 图片扩展名」形态，覆盖 Pi 粘贴的剪贴板临时文件
 * （`/var/folders/...`、`/tmp/...`、`/private/tmp/...`）以及第三方输入法落盘的缓存图
 * （如 `/Users/<name>/Library/Caches/WeType/dsclp/1795833996754.png`），也覆盖 `file://` 前缀。
 */
const MARKDOWN_IMAGE_PATTERN = /!\[[^\]\n]{0,160}\]\([^)\s\n]+\)/gu;
const PROMPT_IMAGE_PATTERN =
  /(?:file:\/\/)?\/(?:Users|var|tmp|private)\/[^\s"')]+\.(?:png|jpe?g|webp|gif)/gi;
/** 只剩空白 / 标点 / 符号（含残留 emoji）时，说明整条 prompt 就是一张截图。 */
const SCREENSHOT_ONLY_PATTERN = /^[\s\p{P}\p{S}]*$/u;
const CJK_PATTERN = /[\u3400-\u9fff]/u;

/**
 * 编排器 / CLI 注入的元信息与技能展开块：
 * - Antigravity：`<CONTEXT_SUMMARY>…</CONTEXT_SUMMARY>`、`<ADDITIONAL_METADATA>…</ADDITIONAL_METADATA>`
 * - Pi：`/skill:foo` 展开的 `<skill name="foo" ...>…</skill>`
 * - Claude / Codex：`<system-reminder>…</system-reminder>`、`<skills_instructions>…</skills_instructions>`
 * 整块都是机器上下文，不是用户原话。
 */
const METADATA_BLOCK_PATTERNS: readonly RegExp[] = [
  /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/giu,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/giu,
  /<skill(?:\s[^>]*)?>[\s\S]*?<\/skill>/giu,
  /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>/giu,
  /<skills_instructions(?:\s[^>]*)?>[\s\S]*?<\/skills_instructions>/giu,
  // 未闭合（被上游截断）时剥到文末，避免半截元信息或技能正文漏到卡片标题。
  /<CONTEXT_SUMMARY>[\s\S]*$/giu,
  /<ADDITIONAL_METADATA>[\s\S]*$/giu,
  /<skill(?:\s[^>]*)?>[\s\S]*$/giu,
  /<system-reminder(?:\s[^>]*)?>[\s\S]*$/giu,
  /<skills_instructions(?:\s[^>]*)?>[\s\S]*$/giu,
];
const SKILL_TAG_NAME_PATTERN = /<skill\b[^>]*\bname\s*=\s*["']([^"'\n]{1,64})["'][^>]*>/iu;
/** 只包一层壳的标签：内容有用（用户原话），标签本身没用。 */
const WRAPPER_TAG_PATTERN = /<\/?USER_REQUEST>/giu;

const TASK_MARKERS: readonly RegExp[] = [
  /(?:^|\n)[ \t]*(?:#+[ \t]*)?Task[ \t]*[:：][ \t]*/i,
  /【[ \t]*(?:具体任务|具体实现要求|实现要求|具体实现|任务)[ \t]*】[ \t]*[:：]?/u,
  /(?:^|\n)[ \t]*任务[ \t]*[:：][ \t]*/u,
];

const ROLE_SUFFIX_PATTERN =
  /(?:实现者|实施者|适配者|优化者|修复者|测试者|工程师|负责人|专家|审查者|审阅者|开发者|助手|执行者|代理者)[ \t]*$/u;
const ROLE_SENTENCE_PATTERN =
  /^(?:你是|你将(?:扮演|作为)|你的(?:角色|任务|使命)(?:是|为)?|作为)[ \t]*([^\n。！？!?]{2,120})/u;
/**
 * 另一种真实存在的前缀形式：`你在 /path/xxx 负责 Milestone 1 的 Track A：实现纯领域内核。`
 * 路径本身不是角色描述，真正有价值的是「负责」之后的主语。
 */
const LOCATION_ROLE_PATTERN = /^你在[\s\S]{0,240}?(?:负责|担任|承担)[：:，,]?\s*([^\n]{2,160})/u;
const ROLE_KEYWORD_PATTERN =
  /(?:实现者|实施者|适配者|优化者|修复者|测试者|工程师|负责人|专家|审查者|审阅者|开发者|助手|执行者|代理者)/u;
const PUNCT_EDGE_PATTERN = /^[\s,，、:：;；。.…\-—–|>》*#]+|[\s,，、:：;；。.\-—–|]+$/gu;
const ASCII_WORD_CHAR_PATTERN = /[A-Za-z0-9]/u;
const CLIP_TRAILING_SEPARATOR_PATTERN = /[\s,，、:：;；\-—–|·]+$/u;
/** 编号/项目符号前缀：`1.` `2、` `- ` `• ` `## ` —— 展示时只是噪声。 */
const LIST_PREFIX_PATTERN = /^\s*(?:\d+[.)、]|[-*•·]|#+)\s*/u;
const ASSIGNMENT_PREFIX_PATTERN = /^(?:你是|请你作为|你负责|请负责)\s*(?:[:：,，]\s*)?/u;
const TRAILING_ISOLATED_PUNCT_PATTERN = /[(（\[【「『:：,，、;；\-—–|\s]+$/u;
const BRACKET_PAIRS: Readonly<Record<string, string>> = {
  '(': ')',
  '（': '）',
  '[': ']',
  '【': '】',
  '「': '」',
  '『': '』',
};
const CLOSING_TO_OPENING: Readonly<Record<string, string>> = {
  ')': '(',
  '）': '（',
  ']': '[',
  '】': '【',
  '」': '「',
  '』': '『',
};

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/**
 * 按「字」截断，并在落点处于 ASCII 字母/数字单词内部时回退到词边界再补 `…`
 * （仅当回退后仍保留有意义长度时回退，避免把整行削空）。
 */
export function clipText(text: string, max: number): string {
  const trimmed = text.trim();
  if (max <= 0) {
    return '';
  }
  if (trimmed.length <= max) {
    return trimmed;
  }
  const cutIndex = Math.max(0, max - 1);
  if (cutIndex === 0) {
    return '…';
  }
  const leftChar = trimmed[cutIndex - 1] ?? '';
  const rightChar = trimmed[cutIndex] ?? '';
  if (ASCII_WORD_CHAR_PATTERN.test(leftChar) && ASCII_WORD_CHAR_PATTERN.test(rightChar)) {
    let wordStart = cutIndex - 1;
    while (wordStart > 0 && ASCII_WORD_CHAR_PATTERN.test(trimmed[wordStart - 1] ?? '')) {
      wordStart -= 1;
    }
    const rolledBack = trimmed
      .slice(0, wordStart)
      .replace(CLIP_TRAILING_SEPARATOR_PATTERN, '')
      .trimEnd();
    const minKeep = CJK_PATTERN.test(rolledBack)
      ? 2
      : Math.min(4, Math.max(2, Math.floor(cutIndex / 3)));
    if (rolledBack.length >= minKeep) {
      return `${rolledBack}…`;
    }
  }
  const rawHead = trimmed.slice(0, cutIndex);
  const cleanHead = rawHead.replace(CLIP_TRAILING_SEPARATOR_PATTERN, '').trimEnd();
  return `${cleanHead.length > 0 ? cleanHead : rawHead.trimEnd()}…`;
}

/** 英文按词边界截断，避免出现 `Implement the WaveWor…` 这种断词。 */
function clipWords(text: string, max: number): string {
  const trimmed = text.trim();
  if (max <= 0) {
    return '';
  }
  if (trimmed.length <= max) {
    return trimmed;
  }
  const cutIndex = Math.max(0, max - 1);
  if (cutIndex === 0) {
    return '…';
  }
  const head = trimmed.slice(0, cutIndex);
  const leftChar = trimmed[cutIndex - 1] ?? '';
  const rightChar = trimmed[cutIndex] ?? '';
  if (!/\s/u.test(leftChar) && !/\s/u.test(rightChar)) {
    const lastSpace = head.lastIndexOf(' ');
    if (lastSpace >= 8) {
      const clean = head
        .slice(0, lastSpace)
        .replace(CLIP_TRAILING_SEPARATOR_PATTERN, '')
        .trimEnd();
      if (clean.length >= 6) {
        return `${clean}…`;
      }
    }
  }
  const cleanHead = head.replace(CLIP_TRAILING_SEPARATOR_PATTERN, '').trimEnd();
  return `${cleanHead.length > 0 ? cleanHead : head.trimEnd()}…`;
}

function stripListPrefix(text: string): string {
  let out = text;
  for (let guard = 0; guard < 4 && LIST_PREFIX_PATTERN.test(out); guard += 1) {
    out = out.replace(LIST_PREFIX_PATTERN, '');
  }
  return out.trim();
}

/** 剥掉编排器元信息与技能展开块，保留 `<USER_REQUEST>` 内的用户原话。 */
function stripPromptMetadata(text: string): string {
  const skillNameMatch = SKILL_TAG_NAME_PATTERN.exec(text);
  let out = text;
  for (const pattern of METADATA_BLOCK_PATTERNS) {
    out = out.replace(pattern, '\n');
  }
  const unwrapped = out.replace(WRAPPER_TAG_PATTERN, ' ');
  if (unwrapped.trim().length === 0 && skillNameMatch !== null) {
    const skillName = (skillNameMatch[1] ?? '').trim();
    if (skillName.length > 0) {
      return `使用技能 ${skillName}`;
    }
  }
  return unwrapped;
}

function sanitizePromptImages(text: string): string {
  const replaced = text
    .replace(MARKDOWN_IMAGE_PATTERN, SCREENSHOT_BADGE)
    .replace(PROMPT_IMAGE_PATTERN, SCREENSHOT_BADGE);
  if (replaced.includes(SCREENSHOT_BADGE)) {
    const leftover = replaced.split(SCREENSHOT_BADGE).join('');
    if (SCREENSHOT_ONLY_PATTERN.test(leftover)) {
      return SCREENSHOT_ONLY;
    }
  }
  return replaced;
}

/** 收敛空行、行首尾空白与连续空格，段落之间仍保留一个换行以免信息粘连。 */
function tidyText(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t\u00a0]+/gu, ' ')
    .replace(/[ \t]*\n[ \t]*/gu, '\n')
    .replace(/\n{2,}/gu, '\n')
    .trim();
}

/** 取第一句（中文句末标点 / 换行 / 英文句点后接空白）。 */
function takeFirstSentence(text: string): string {
  const trimmed = text.trim();
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (char === undefined) {
      break;
    }
    if (char === '。' || char === '！' || char === '？' || char === '!' || char === '?' || char === '\n') {
      if (trimmed.slice(0, index).replace(/[\s。！？!?.]+/gu, '').length === 0) {
        continue;
      }
      return trimmed.slice(0, index + 1).trim();
    }
    if (char === '.') {
      const next = trimmed[index + 1];
      if (next === undefined || /\s/u.test(next)) {
        if (trimmed.slice(0, index).replace(/[\s。！？!?.]+/gu, '').length === 0) {
          continue;
        }
        return trimmed.slice(0, index + 1).trim();
      }
    }
  }
  return trimmed;
}

/** 取第一个非空段落，同时丢掉纯 Markdown 标题行（`### 目标` 之类）。 */
function takeLeadParagraph(text: string): string {
  const body = text.replace(/^[\s:：\-–—]+/u, '');
  for (const block of body.split(/\n[ \t]*\n/u)) {
    const cleaned = block.replace(/^[ \t]*#+[ \t]*[^\n]*\n?/u, '').trim();
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return '';
}

function hasChineseRoleSentence(text: string): boolean {
  const match = ROLE_SENTENCE_PATTERN.exec(text.trim());
  return match !== null && ROLE_KEYWORD_PATTERN.test(match[1] ?? '');
}

/** 这段文本是不是「派发用的英文系统提示词」（Herdr / subagent 模板）。 */
function isEnglishSystemPrompt(text: string): boolean {
  const head = text.slice(0, 240);
  if (!/^(?:#+\s*)?(?:You are|You're|Your (?:task|role|job|mission) is|Act as)\b/iu.test(head)) {
    return false;
  }
  return (
    /\b(?:Task|Tasks|Rules|Deliverables|Constraints|Goal)\b\s*[:：]/iu.test(text) ||
    /^#{1,6}[ \t]*(?:Context|References?|Background|Done Condition)\b/imu.test(text) ||
    /\bread_board\s*\{/iu.test(text) ||
    /【[^】]+】/u.test(text) ||
    text.length > 600
  );
}

/** 段落级英文框架（Rules / 编号清单 / 纯英文 You are ...），只在系统提示词里整段丢弃。 */
function looksLikeEnglishFraming(paragraph: string): boolean {
  if (CJK_PATTERN.test(paragraph)) {
    return false;
  }
  return /^(?:#+\s*)?(?:You are|You're|Your |Rules?\b|Tasks?\b|Constraints?\b|Deliverables?\b|Notes?\b|#|\d+[.)]|[-*]\s)/iu.test(
    paragraph,
  );
}

/** 剥离块首的样板 Markdown 标题行（如 `## Context & References`）与内部 Swarm board 指令。 */
function stripLeadingBoilerplateAndDirectives(text: string): string {
  const lines = text.split('\n');
  let start = 0;
  while (start < lines.length) {
    const rawLine = lines[start] ?? '';
    const trimmedLine = rawLine.trim();
    if (trimmedLine.length === 0 || SWARM_BOARD_HEADING_LINE_PATTERN.test(trimmedLine)) {
      start += 1;
      continue;
    }
    const afterDirective = trimmedLine.replace(SWARM_BOARD_DIRECTIVE_LEAD_PATTERN, '').trim();
    if (afterDirective.length !== trimmedLine.length) {
      if (afterDirective.length === 0) {
        start += 1;
        continue;
      }
      lines[start] = afterDirective;
    }
    break;
  }
  return lines.slice(start).join('\n').trim();
}

/** 清理残留的内部 `read_board{...}` 工具调用语法；若整段只有 board 指令则只去掉引导前缀。 */
function stripSwarmBoardSyntax(text: string): string {
  let out = text.replace(SWARM_BOARD_TOOL_SYNTAX_PATTERN, '');
  out = out.replace(SWARM_BOARD_DIRECTIVE_FOR_PREFIX_PATTERN, '');
  out = out.replace(/[ \t]{2,}/gu, ' ').trim();
  return out;
}

function stripEnglishFraming(text: string): string {
  const blocks = text.split(/\n[ \t]*\n/u);
  const kept: string[] = [];
  let started = false;
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!started) {
      if (trimmed.length === 0 || looksLikeEnglishFraming(trimmed)) {
        continue;
      }
      const cleanedLead = stripLeadingBoilerplateAndDirectives(trimmed);
      if (cleanedLead.length === 0 || looksLikeEnglishFraming(cleanedLead)) {
        continue;
      }
      started = true;
      kept.push(cleanedLead);
      continue;
    }
    kept.push(trimmed);
  }
  return kept.join('\n\n').trim();
}

function extractTaskSection(text: string): string | undefined {
  for (const marker of TASK_MARKERS) {
    const match = marker.exec(text);
    if (match === null) {
      continue;
    }
    const body = text.slice(match.index + match[0].length);
    const paragraph = takeLeadParagraph(body);
    if (paragraph.length > 0) {
      return paragraph;
    }
  }
  return undefined;
}

function stripSystemFraming(raw: string): string {
  let body = raw.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').trim();
  if (body.length === 0) {
    return '';
  }
  if (isEnglishSystemPrompt(body)) {
    const taskSection = extractTaskSection(body);
    if (taskSection !== undefined) {
      body = taskSection;
    } else {
      body = stripEnglishFraming(body);
    }
  }
  const strippedLeadBoilerplate = stripLeadingBoilerplateAndDirectives(body);
  if (strippedLeadBoilerplate.length > 0) {
    body = strippedLeadBoilerplate;
  } else if (/\bread_board\s*\{/iu.test(body) || SWARM_BOARD_HEADING_LINE_PATTERN.test(body.split('\n')[0]?.trim() ?? '')) {
    const lines = body.split('\n').filter((line) => !SWARM_BOARD_HEADING_LINE_PATTERN.test(line.trim()));
    body = stripSwarmBoardSyntax(lines.join('\n'));
  }
  body = body.replace(SWARM_BOARD_TOOL_SYNTAX_PATTERN, '').replace(/[ \t]{2,}/gu, ' ').trim();
  for (const marker of TASK_MARKERS) {
    const match = marker.exec(body);
    if (match !== null && match.index <= 4) {
      body = body.slice(match.index + match[0].length);
      break;
    }
  }
  // 剥离派发子代理常见的路径定位套话前缀（如「你在 `/Users/xxx/repo` 执行 ...」），让任务主体直接浮现。
  const workspaceLeadPattern =
    /^(?:请)?(?:你)?(?:在|于)\s*[`「“"']?\/[^\s`」”"']+[`」”"']?\s*(?:仓库|目录|项目|工作区|代码库)?(?:中|里|下)?(?:执行|负责|处理|完成|修改|排查|修复)?\s*/u;
  const strippedLead = body.replace(workspaceLeadPattern, '').trim();
  if (strippedLead.length >= 6) {
    body = strippedLead;
  }
  return body.trim();
}

/**
 * 把「你是 AgentPulse v0.5「xxx」的后端会话列表去重实现者」压成「后端会话列表去重」。
 * 纯确定性字符串手术：去产品名 / 版本号 / 引号任务名 / 角色后缀 / 的-填充词。
 */
function polishRoleCore(captured: string): string {
  let core = captured.trim();
  core = core.replace(/AgentPulse|Vigil/giu, ' ');
  core = core.replace(/\bv?\d+(?:\.\d+)+(?:[-.\w]*)?/giu, ' ');
  core = core.replace(/「[^」]*」/gu, ' ');
  core = core.replace(/[(（][^)）]*[)）]/gu, ' ');
  core = core.replace(ROLE_SUFFIX_PATTERN, '');
  core = core.replace(/^[的之]\s*/u, '');
  core = core.replace(/原生/gu, '');
  core = core.replace(/的/gu, '');
  core = core.replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/gu, '');
  core = core.replace(/\s{2,}/gu, ' ').replace(PUNCT_EDGE_PATTERN, '');
  return core.trim();
}

/** 从任意文本里抽中文角色使命（只认带角色关键词的「你是 ...」句）。 */
function extractChineseRoleCore(text: string): string | undefined {
  const trimmed = text.trim();
  if (!hasChineseRoleSentence(trimmed)) {
    return undefined;
  }
  const match = ROLE_SENTENCE_PATTERN.exec(trimmed);
  if (match === null) {
    return undefined;
  }
  const core = polishRoleCore(match[1] ?? '');
  return core.length < 2 ? undefined : core;
}

/** 从 `你在 <path> 负责 <任务>` 里抽出真正的主语（冒号后的实现目标优先）。 */
function extractLocationRoleCore(text: string): string | undefined {
  const match = LOCATION_ROLE_PATTERN.exec(text.trim());
  if (match === null) {
    return undefined;
  }
  let rest = takeFirstSentence(match[1] ?? '').trim();
  const colonIndex = rest.search(/[：:]/u);
  if (colonIndex >= 0) {
    rest = rest.slice(colonIndex + 1).trim();
  }
  if (rest.length === 0) {
    return undefined;
  }
  const core = polishRoleCore(rest);
  return core.length < 2 ? undefined : core;
}

const ENGLISH_SYSTEM_LEAD_PATTERN =
  /^(?:#+\s*)?(?:You are|You're|Your (?:task|role|job|mission) is|Act as)\b/iu;
const BOILERPLATE_HEADING_PATTERN =
  /^(?:rules?|constraints?|redlines?|strict file ownership(?:\s*(?:&|and)\s*redlines)?|architecture redlines?|deliverables?|notes?|verification(?:\s+before\s+reporting)?|efficiency tips|done condition|tests?|files?|context(?:\s*(?:&|and|\/)\s*(?:references?|background|problem|scope))?|references?|background|instructions?|output|typescript standards|hexagonal architecture redline)\b/iu;
const SWARM_BOARD_HEADING_LINE_PATTERN =
  /^#{1,6}[ \t]*(?:context(?:\s*(?:&|and|\/)\s*(?:references?|background|problem|scope))?|references?|background|notes?|overview|strict file ownership(?:\s*(?:&|and)\s*redlines)?|architecture redlines?|redlines?|verification(?:\s+before\s+reporting)?|efficiency tips|done condition)\s*[:：]?\s*$/iu;
const SWARM_BOARD_TOOL_SYNTAX_PATTERN =
  /\s*(?:[(（][ \t]*`?read_board\s*\{[^}\n]*\}`?[ \t]*[)）]|`?read_board\s*\{[^}\n]*\}`?)/giu;
const SWARM_BOARD_DIRECTIVE_LEAD_PATTERN =
  /^(?:(?:please|first)[ \t]+)?(?:read|check|see|review)[ \t]+(?:the[ \t]+)?board[ \t]+messages?[ \t]*#\d+(?:\s*(?:,|\band\b|-|–)\s*#?\d+)*(?:\s*[(（][^)\n]*read_board[^)\n]*[)）])?(?:[ \t]+(?:for|to|about|on)[ \t]+(?:[^.\n。！？!?]|\.(?=\S))+)?[.。!?！？;；:：]?[ \t]*/iu;
const SWARM_BOARD_DIRECTIVE_FOR_PREFIX_PATTERN =
  /^(?:(?:please|first)[ \t]+)?(?:read|check|see|review)[ \t]+(?:the[ \t]+)?board[ \t]+messages?[ \t]*#\d+(?:\s*(?:,|\band\b|-|–)\s*#?\d+)*(?:\s*[(（][^)\n]*read_board[^)\n]*[)）])?[ \t]+(?:for|to|about|on)[ \t]+(?:the[ \t]+)?/iu;
const BOILERPLATE_BOLD_LABEL_PATTERN =
  /^(?:allowed to edit|forbidden to touch|root cause(?:\s+[a-z])?|fix|note|warning|important|rules?|redlines?|constraints?|typescript standards|hexagonal architecture redline)$/iu;
const ROLE_OPENER_PATTERN =
  /^(?:You are|You're|Act as)\s+(?:a|an)\s+[^.\n!?]{1,90}(?:[.\n!?]+|$)/iu;

/**
 * 从英文子 agent 模板（`You are implementing ...` / `You are a ...`）中提炼干净的任务标题：
 * 优先取任务段落里的加粗标题 `**...**`，否则去掉角色模板与仓库路径后的首句。
 */
function extractEnglishSubagentTask(raw: string): string | undefined {
  const normalized = raw.replace(/\r\n?/gu, '\n').trim();
  if (normalized.length === 0) {
    return undefined;
  }
  const paragraphs = normalized.split(/\n[ \t]*\n+/u);
  for (const rawParagraph of paragraphs) {
    let paragraph = rawParagraph.trim();
    if (paragraph.length === 0) {
      continue;
    }
    const firstLine = paragraph.split('\n')[0]?.trim() ?? '';
    const headingClean = firstLine.replace(/^#+\s*/u, '').trim();
    if (
      BOILERPLATE_HEADING_PATTERN.test(headingClean) &&
      (paragraph.includes('\n') || /^#+\s*/u.test(firstLine))
    ) {
      continue;
    }
    paragraph = paragraph.replace(ROLE_OPENER_PATTERN, '').trim();
    if (paragraph.length === 0) {
      continue;
    }
    paragraph = paragraph.replace(/^(?:#+\s*)?(?:Task|Goal|Objective|Summary)\s*[:：]\s*/iu, '').trim();
    if (paragraph.length === 0) {
      continue;
    }

    // 优先抽取非样板标签的加粗标题 `**...**`
    const boldRegex = /\*\*([^*\n]{3,80})\*\*/gu;
    let boldMatch: RegExpExecArray | null;
    while ((boldMatch = boldRegex.exec(paragraph)) !== null) {
      const candidate = (boldMatch[1] ?? '').replace(/`+/gu, '').trim();
      if (candidate.length >= 3 && !BOILERPLATE_BOLD_LABEL_PATTERN.test(candidate)) {
        return collapseWhitespace(candidate);
      }
    }

    const line = stripListPrefix(paragraph.split('\n')[0]?.replace(/^#+\s*/u, '') ?? '');
    let sentence = takeFirstSentence(line);
    sentence = sentence.replace(/^(?:You are|You're|Act as)\s+/iu, '');
    sentence = sentence.replace(/\s+in\s+`?\/[^\s`]+`?(?=[.!?]?$)/iu, '');
    sentence = stripInlineMarkdown(sentence);
    sentence = collapseWhitespace(sentence).replace(PUNCT_EDGE_PATTERN, '').trim();
    if (sentence.length >= 3) {
      return /^[a-z]/u.test(sentence)
        ? `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`
        : sentence;
    }
  }
  return undefined;
}

/**
 * 净化一条用户 / worker prompt。
 *
 * 输出保证：不含 `You are a focused implementation worker ... Rules: ...` 这类英文模板，
 * 不含粘贴图片的临时文件路径，且空白收敛。
 */
export function cleanPromptText(raw: string): string {
  const source = typeof raw === 'string' ? raw : '';
  if (source.trim().length === 0) {
    return '';
  }
  const stripped = stripPromptMetadata(source);
  if (stripped.trim().length === 0) {
    return '';
  }
  const externalTask = parseExternalTaskPromptMeta(stripped);
  if (externalTask?.triggerSummary !== undefined && externalTask.triggerSummary.length > 0) {
    return clipText(sanitizePromptImages(externalTask.triggerSummary), MAX_CLEAN_CHARS);
  }
  const framed = stripSystemFraming(stripped);
  const role = framed.trim().length > 0
    ? (extractChineseRoleCore(framed) ?? extractLocationRoleCore(framed))
    : undefined;
  if (role !== undefined) {
    return clipText(sanitizePromptImages(role), MAX_CLEAN_CHARS);
  }
  if (
    ENGLISH_SYSTEM_LEAD_PATTERN.test(stripped.trim()) &&
    (framed.trim().length === 0 ||
      ENGLISH_SYSTEM_LEAD_PATTERN.test(framed.trim()) ||
      !CJK_PATTERN.test(framed))
  ) {
    const englishSource =
      framed.trim().length > 0 && !ENGLISH_SYSTEM_LEAD_PATTERN.test(framed.trim())
        ? framed
        : stripped;
    const extracted = extractEnglishSubagentTask(englishSource);
    if (extracted !== undefined) {
      return clipText(sanitizePromptImages(extracted), MAX_CLEAN_CHARS);
    }
  }
  if (framed.trim().length === 0) {
    return '';
  }
  const tidied = tidyText(sanitizePromptImages(framed));
  return clipText(stripListPrefix(tidied), MAX_CLEAN_CHARS);
}

function stripUnclosedTrailingBrackets(text: string): string {
  const stack: Array<{ open: string; index: number }> = [];
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === undefined) continue;
    if (BRACKET_PAIRS[ch] !== undefined) {
      stack.push({ open: ch, index });
      continue;
    }
    const expectedOpen = CLOSING_TO_OPENING[ch];
    if (expectedOpen !== undefined) {
      for (let j = stack.length - 1; j >= 0; j -= 1) {
        if (stack[j]?.open === expectedOpen) {
          stack.splice(j, 1);
          break;
        }
      }
    }
  }
  const earliest = stack[0];
  if (earliest === undefined) {
    return text;
  }
  const before = text.slice(0, earliest.index).trimEnd();
  if (before.length > 0) {
    return before;
  }
  return text.replace(/^[(（\[【「『\s]+/u, '').trim();
}

/**
 * 清理并截断子任务展示标题：
 * - 剥离「你是 / 请你作为 / 你负责 / 请负责」指派口头禅前缀；
 * - 截断时自动清理末尾未闭合左括号及残缺片段，同时保留完整闭合短括号；
 * - 清理尾部孤立标点。
 */
export function sanitizeWorkerDisplayTitle(title: string, maxChars = 24): string {
  const source = collapseWhitespace(typeof title === 'string' ? title : '');
  if (source.length === 0 || maxChars <= 0) {
    return '';
  }
  let text = source.replace(ASSIGNMENT_PREFIX_PATTERN, '').trim();
  if (text.length === 0) {
    return '';
  }
  if (text.length > maxChars) {
    text = CJK_PATTERN.test(text) ? clipText(text, maxChars) : clipWords(text, maxChars);
  }
  text = stripUnclosedTrailingBrackets(text);
  text = text.replace(TRAILING_ISOLATED_PUNCT_PATTERN, '').trim();
  text = stripUnclosedTrailingBrackets(text);
  text = text.replace(TRAILING_ISOLATED_PUNCT_PATTERN, '').trim();
  return text;
}

/**
 * 压缩成「并行波次 worker」可读的角色标题。
 *
 * 优先级：已通过内核校验的 L2 `stageTitle`（本来就是人写的短标题）> prompt 里的中文角色使命
 * > prompt 首句 > 兜底「并行子任务」。
 */
export function extractWorkerRoleTitle(
  prompt: string,
  stageTitle?: string,
  maxChars = MAX_ROLE_CHARS,
): string {
  const limit = maxChars > 0 ? maxChars : MAX_ROLE_CHARS;
  const stage = collapseWhitespace(stageTitle ?? '').replace(PUNCT_EDGE_PATTERN, '');
  if (stage.length >= 2 && stage.length <= limit) {
    const sanitizedStage = sanitizeWorkerDisplayTitle(stage, limit);
    return sanitizedStage.length > 0 ? sanitizedStage : FALLBACK_ROLE_TITLE;
  }

  const cleaned = cleanPromptText(prompt);
  if (cleaned.length === 0) {
    if (stage.length > 0) {
      const sanitizedStage = sanitizeWorkerDisplayTitle(stage, limit);
      return sanitizedStage.length > 0 ? normalizeRole(sanitizedStage) : FALLBACK_ROLE_TITLE;
    }
    return FALLBACK_ROLE_TITLE;
  }
  if (cleaned.length <= limit) {
    const sanitized = sanitizeWorkerDisplayTitle(cleaned, limit);
    return normalizeRole(sanitized.length > 0 ? sanitized : cleaned);
  }

  const role =
    extractChineseRoleCore(prompt) ??
    extractChineseRoleCore(cleaned) ??
    extractLocationRoleCore(prompt) ??
    extractLocationRoleCore(cleaned);
  if (role !== undefined && role.length > 0) {
    return normalizeRole(sanitizeWorkerDisplayTitle(role, limit));
  }

  const joined = stripListPrefix(cleaned);
  const clause = stripListPrefix(takeFirstSentence(joined));
  const candidate = clause.length > 0 ? clause : joined;
  return normalizeRole(sanitizeWorkerDisplayTitle(candidate, limit));
}

/** 标题首尾不带标点（`📎 [截图]. 样式没做好.` => `📎 [截图]. 样式没做好`）。 */
function normalizeRole(text: string): string {
  const trimmed = text.replace(PUNCT_EDGE_PATTERN, '').trim();
  if (trimmed.length === 0 || SCREENSHOT_ONLY_PATTERN.test(trimmed)) {
    return FALLBACK_ROLE_TITLE;
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Agent 最终回复 → 0 Token 交付摘要
// ---------------------------------------------------------------------------

/** 交付摘要上限：一句人话，不能再长（灵动岛卡片只有一行位置）。 */
const MAX_ASSISTANT_SUMMARY_CHARS = 110;
/** 最多拼几行（标题 + 一句结论就够了，再多就是复读）。 */
const MAX_ASSISTANT_SUMMARY_LINES = 2;

/** `[文本](file:///...)` / `[文本](https://...)` => `文本`。 */
const MD_LINK_PATTERN = /\[([^\]]*)\]\([^)]*\)/gu;
/** 分割线：`---` / `***` / `___`（只独占一行时才算）。 */
const MD_HR_PATTERN = /^\s*(?:[-*_][ \t]*){3,}$/u;
/** 标题井号前缀：`### 目标` => `目标`。 */
const MD_HEADING_PATTERN = /^#{1,6}[ \t]+/u;
/** 列表项前缀：`- ` / `* ` / `1. ` / `1、 `。 */
const MD_LIST_PATTERN = /^(?:[-*+•·]|\d+[.)、])[ \t]+/u;

/** 单行 Markdown 内联符号清洗：粗体 / 斜体 / 行内代码。 */
function stripInlineMarkdown(line: string): string {
  return line
    .replace(/\*\*/gu, '')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/`+/gu, '')
    .replace(/~~/gu, '');
}

/**
 * 把 Agent 给用户的最终回复压成一句可屏显的「这轮交付了什么」。
 *
 * 纯确定性字符串手术：链接还原成文本、剥 Markdown 装饰、过滤空行，
 * 取前 1~2 行有效人话用 `；` 衔接，最多 110 字。没有有效内容返回空串。
 */
export function summarizeAssistantNote(
  raw: string,
  maxChars: number = MAX_ASSISTANT_SUMMARY_CHARS,
): string {
  const source = typeof raw === 'string' ? raw : '';
  if (source.trim().length === 0) {
    return '';
  }
  const lines: string[] = [];
  for (const rawLine of source.replace(/\r\n?/gu, '\n').split('\n')) {
    const candidate = rawLine.trim();
    if (candidate.length === 0) {
      continue;
    }
    // 代码块围栏整行丢弃（围栏里的代码不是交付摘要）。
    if (candidate.startsWith('```') || candidate.startsWith('~~~')) {
      continue;
    }
    if (MD_HR_PATTERN.test(candidate)) {
      continue;
    }
    let line = candidate.replace(MD_LINK_PATTERN, '$1');
    line = line.replace(MD_HEADING_PATTERN, '').replace(MD_LIST_PATTERN, '');
    line = stripInlineMarkdown(line);
    line = collapseWhitespace(line).replace(PUNCT_EDGE_PATTERN, '').trim();
    if (line.length === 0) {
      continue;
    }
    if (!lines.includes(line)) {
      lines.push(line);
    }
    if (lines.length >= MAX_ASSISTANT_SUMMARY_LINES) {
      break;
    }
  }
  if (lines.length === 0) {
    return '';
  }
  return clipText(lines.join('；'), maxChars);
}
