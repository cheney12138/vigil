import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';

// ============================================================================
// Hook 可执行路径与安全配置编辑底座
// ============================================================================

/**
 * 固化 Node 可执行文件绝对路径，避免 Antigravity.app / WorkBuddy.app / Codex.app
 * 等 GUI 宿主进程在 launchd 精简 PATH 下找不到裸 `node`（exit 127）。
 */
export function resolveNodeExecutable(explicitNodePath?: string): string {
  const candidate = (explicitNodePath ?? process.execPath ?? '').trim();
  if (candidate.length > 0 && isAbsolute(candidate)) {
    return candidate;
  }
  return 'node';
}

/** 仅在路径包含空白或壳元字符时加双引号，保持生成命令整洁且跨 shell 安全。 */
export function formatShellExecutableArg(value: string): string {
  if (/[\s"'$`\\]/u.test(value)) {
    return `"${value.replace(/(["$`\\])/gu, '\\$1')}"`;
  }
  return value;
}

/** 组装固化了绝对 Node 路径的 Vigil CLI hook 命令。 */
export function buildVigilHookCommand(
  cliDistPath: string,
  hookArgs: string,
  nodeExecutable?: string,
): string {
  const nodeBin = formatShellExecutableArg(resolveNodeExecutable(nodeExecutable));
  const cliArg = formatShellExecutableArg(cliDistPath);
  return `${nodeBin} ${cliArg} ${hookArgs}`.trim();
}

/**
 * 剥离 JSONC 行注释（`//`）、块注释（`/* ... * /`）以及对象/数组合法尾逗号（`,}` / `,]`），
 * 完整尊重字符串字面量与反斜杠转义。
 */
export function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  let noComments = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n' && raw[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length) {
        if (raw[i] === '*' && raw[i + 1] === '/') {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    noComments += ch;
    i += 1;
  }

  // 第二遍：跳过字符串字面量，去掉 `}` 或 `]` 前的合法尾逗号。
  let result = '';
  inString = false;
  escaped = false;
  i = 0;

  while (i < noComments.length) {
    const ch = noComments[i]!;
    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      i += 1;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/u.test(noComments[j]!)) {
        j += 1;
      }
      if (j < noComments.length && (noComments[j] === '}' || noComments[j] === ']')) {
        i += 1;
        continue;
      }
    }

    result += ch;
    i += 1;
  }

  return result;
}

/**
 * 解析 JSONC 顶层对象；空文件返回 `{}`，非对象或非法语法抛出带路径说明的 Error。
 */
export function parseJsoncObject(
  raw: string,
  filePathForError?: string,
): Record<string, unknown> {
  if (raw.trim().length === 0) return {};
  const cleaned = stripJsoncCommentsAndTrailingCommas(raw);
  const parsed: unknown = JSON.parse(cleaned);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    const label = filePathForError ?? 'JSON';
    throw new Error(`${label} 顶层不是 JSON 对象，拒绝覆盖`);
  }
  return parsed as Record<string, unknown>;
}

// ============================================================================
// JSONC 最小局部编辑（保留原文件注释、键序、缩进与排版）
// ============================================================================

interface TopLevelEntrySpan {
  readonly key: string;
  readonly keyStart: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly trailingCommaIndex: number;
}

function skipWsAndComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function scanJsonString(text: string, start: number): { readonly end: number; readonly value: string } | undefined {
  if (text[start] !== '"') return undefined;
  let i = start + 1;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '"') {
      const rawLiteral = text.slice(start, i + 1);
      try {
        const value = JSON.parse(rawLiteral) as string;
        return { end: i + 1, value };
      } catch {
        return undefined;
      }
    }
    i += 1;
  }
  return undefined;
}

function scanJsonValueEnd(text: string, start: number): number {
  const i = skipWsAndComments(text, start);
  if (i >= text.length) return -1;
  const ch = text[i]!;

  if (ch === '"') {
    const str = scanJsonString(text, i);
    return str ? str.end : -1;
  }

  if (ch === '{' || ch === '[') {
    let depth = 0;
    let cursor = i;
    while (cursor < text.length) {
      const cur = text[cursor]!;
      if (cur === '"') {
        const str = scanJsonString(text, cursor);
        if (!str) return -1;
        cursor = str.end;
        continue;
      }
      if (cur === '/' && text[cursor + 1] === '/') {
        cursor += 2;
        while (cursor < text.length && text[cursor] !== '\n' && text[cursor] !== '\r') cursor += 1;
        continue;
      }
      if (cur === '/' && text[cursor + 1] === '*') {
        cursor += 2;
        while (cursor < text.length) {
          if (text[cursor] === '*' && text[cursor + 1] === '/') {
            cursor += 2;
            break;
          }
          cursor += 1;
        }
        continue;
      }
      if (cur === '{' || cur === '[') {
        depth += 1;
      } else if (cur === '}' || cur === ']') {
        depth -= 1;
        if (depth === 0) return cursor + 1;
      }
      cursor += 1;
    }
    return -1;
  }

  // primitive: number / true / false / null
  let cursor = i;
  while (cursor < text.length) {
    const cur = text[cursor]!;
    if (
      cur === ',' ||
      cur === '}' ||
      cur === ']' ||
      cur === ' ' ||
      cur === '\t' ||
      cur === '\n' ||
      cur === '\r' ||
      cur === '/'
    ) {
      break;
    }
    cursor += 1;
  }
  return cursor > i ? cursor : -1;
}

function scanTopLevelObject(text: string): {
  readonly openBrace: number;
  readonly closeBrace: number;
  readonly entries: readonly TopLevelEntrySpan[];
} | undefined {
  const openBrace = skipWsAndComments(text, 0);
  if (openBrace >= text.length || text[openBrace] !== '{') return undefined;

  const entries: TopLevelEntrySpan[] = [];
  let cursor = skipWsAndComments(text, openBrace + 1);

  while (cursor < text.length) {
    if (text[cursor] === '}') {
      return { openBrace, closeBrace: cursor, entries };
    }
    const keyToken = scanJsonString(text, cursor);
    if (!keyToken) return undefined;

    const colonPos = skipWsAndComments(text, keyToken.end);
    if (colonPos >= text.length || text[colonPos] !== ':') return undefined;

    const valueStart = skipWsAndComments(text, colonPos + 1);
    const valueEnd = scanJsonValueEnd(text, valueStart);
    if (valueEnd < 0) return undefined;

    const afterValue = skipWsAndComments(text, valueEnd);
    let trailingCommaIndex = -1;
    if (afterValue < text.length && text[afterValue] === ',') {
      trailingCommaIndex = afterValue;
      cursor = skipWsAndComments(text, afterValue + 1);
    } else {
      cursor = afterValue;
    }

    entries.push({
      key: keyToken.value,
      keyStart: cursor >= 0 ? keyToken.end - JSON.stringify(keyToken.value).length : keyToken.end,
      valueStart,
      valueEnd,
      trailingCommaIndex,
    });
  }

  return undefined;
}

function detectIndentUnit(text: string, entries: readonly TopLevelEntrySpan[]): string {
  for (const entry of entries) {
    const lineStart = text.lastIndexOf('\n', entry.keyStart - 1) + 1;
    const prefix = text.slice(lineStart, entry.keyStart);
    if (/^[ \t]+$/u.test(prefix)) {
      return prefix;
    }
  }
  return '  ';
}

function formatIndentedValue(value: unknown, baseIndent: string, eol: string): string {
  const serialized = JSON.stringify(value, null, 2);
  if (!serialized.includes('\n')) return serialized;
  const lines = serialized.split('\n');
  return lines
    .map((line, index) => (index === 0 ? line : `${baseIndent}${line}`))
    .join(eol);
}

function lineStartOf(text: string, index: number): number {
  const prevNl = text.lastIndexOf('\n', Math.max(0, index - 1));
  return prevNl === -1 ? 0 : prevNl + 1;
}

/**
 * 在原始 JSONC 文本中最小粒度地新增、替换或删除某个顶层键，
 * 完整保留其他所有键的注释、顺序、缩进与格式。
 */
export function updateTopLevelJsoncProperty(
  raw: string,
  key: string,
  newValue: unknown | undefined,
): string {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';

  if (raw.trim().length === 0) {
    if (newValue === undefined) return `{}${eol}`;
    return `${JSON.stringify({ [key]: newValue }, null, 2).replace(/\n/gu, eol)}${eol}`;
  }

  // 先做语法合法性守卫（支持 JSONC 与尾逗号），避免破坏半截损坏文件。
  const parsedObj = parseJsoncObject(raw);
  const scanned = scanTopLevelObject(raw);
  if (!scanned) {
    const nextObj: Record<string, unknown> = { ...parsedObj };
    if (newValue === undefined) {
      delete nextObj[key];
    } else {
      nextObj[key] = newValue;
    }
    return `${JSON.stringify(nextObj, null, 2).replace(/\n/gu, eol)}${eol}`;
  }

  // 重新精确记录每个 entry 的 keyStart（scanTopLevelObject 中 key 可能带转义字符）
  const exactEntries: TopLevelEntrySpan[] = [];
  {
    let cursor = skipWsAndComments(raw, scanned.openBrace + 1);
    while (cursor < scanned.closeBrace) {
      if (raw[cursor] === '}') break;
      const keyStart = cursor;
      const keyToken = scanJsonString(raw, cursor)!;
      const colonPos = skipWsAndComments(raw, keyToken.end);
      const valueStart = skipWsAndComments(raw, colonPos + 1);
      const valueEnd = scanJsonValueEnd(raw, valueStart);
      const afterValue = skipWsAndComments(raw, valueEnd);
      let trailingCommaIndex = -1;
      if (afterValue < raw.length && raw[afterValue] === ',') {
        trailingCommaIndex = afterValue;
        cursor = skipWsAndComments(raw, afterValue + 1);
      } else {
        cursor = afterValue;
      }
      exactEntries.push({
        key: keyToken.value,
        keyStart,
        valueStart,
        valueEnd,
        trailingCommaIndex,
      });
    }
  }

  const existingIndex = exactEntries.findIndex((entry) => entry.key === key);
  const indent = detectIndentUnit(raw, exactEntries);

  // Case 1: 替换现有顶层键的值区间（零触碰其他任何行与注释）
  if (existingIndex >= 0 && newValue !== undefined) {
    const target = exactEntries[existingIndex]!;
    const keyLineStart = lineStartOf(raw, target.keyStart);
    const keyIndent = raw.slice(keyLineStart, target.keyStart);
    const baseIndent = /^[ \t]*$/u.test(keyIndent) ? keyIndent : indent;
    const formatted = formatIndentedValue(newValue, baseIndent, eol);
    return `${raw.slice(0, target.valueStart)}${formatted}${raw.slice(target.valueEnd)}`;
  }

  // Case 2: 删除现有顶层键
  if (existingIndex >= 0 && newValue === undefined) {
    const target = exactEntries[existingIndex]!;
    let removeStart = lineStartOf(raw, target.keyStart);
    if (!/^[ \t]*$/u.test(raw.slice(removeStart, target.keyStart))) {
      removeStart = target.keyStart;
    }

    let removeEnd = target.trailingCommaIndex >= 0 ? target.trailingCommaIndex + 1 : target.valueEnd;
    // 吞掉该键所在行尾的空白与单个换行（不吞同行尾随注释以外的内容）
    let tail = removeEnd;
    while (tail < raw.length && (raw[tail] === ' ' || raw[tail] === '\t')) tail += 1;
    if (raw[tail] === '\r' && raw[tail + 1] === '\n') {
      removeEnd = tail + 2;
    } else if (raw[tail] === '\n') {
      removeEnd = tail + 1;
    }

    let nextRaw = `${raw.slice(0, removeStart)}${raw.slice(removeEnd)}`;

    // 若删掉的是最后一项且前一项带有逗号，且原文件风格无尾逗号，清理前一项变成尾逗号的那枚逗号。
    if (existingIndex === exactEntries.length - 1 && existingIndex > 0) {
      const prev = exactEntries[existingIndex - 1]!;
      if (prev.trailingCommaIndex >= 0 && prev.trailingCommaIndex < removeStart) {
        nextRaw =
          nextRaw.slice(0, prev.trailingCommaIndex) + nextRaw.slice(prev.trailingCommaIndex + 1);
      }
    }

    // 最终做一次 JSONC 校验，万一单行紧凑格式有边界异常则安全回退。
    try {
      parseJsoncObject(nextRaw);
      return nextRaw;
    } catch {
      const nextObj: Record<string, unknown> = { ...parsedObj };
      delete nextObj[key];
      return `${JSON.stringify(nextObj, null, 2).replace(/\n/gu, eol)}${eol}`;
    }
  }

  // Case 3: 不存在且要求删除 -> 原样返回
  if (existingIndex < 0 && newValue === undefined) {
    return raw;
  }

  // Case 4: 新增顶层键，插在最后一个条目之后、`}` 之前
  const formattedVal = formatIndentedValue(newValue, indent, eol);
  const newEntryText = `${indent}${JSON.stringify(key)}: ${formattedVal}`;

  if (exactEntries.length === 0) {
    const beforeClose = raw.slice(0, scanned.openBrace + 1);
    const inside = raw.slice(scanned.openBrace + 1, scanned.closeBrace);
    const afterClose = raw.slice(scanned.closeBrace);
    if (inside.trim().length === 0) {
      return `${beforeClose}${eol}${newEntryText}${eol}${afterClose}`;
    }
    const trimmedInside = inside.replace(/[ \t]*$/u, '');
    const sep = trimmedInside.endsWith('\n') ? '' : eol;
    return `${beforeClose}${trimmedInside}${sep}${newEntryText}${eol}${afterClose}`;
  }

  const last = exactEntries[exactEntries.length - 1]!;
  if (last.trailingCommaIndex >= 0) {
    const insertAt = last.trailingCommaIndex + 1;
    const nextRaw = `${raw.slice(0, insertAt)}${eol}${newEntryText}${raw.slice(insertAt)}`;
    return nextRaw;
  }

  // 在最后一项 valueEnd 处补上逗号，再换行插入新项
  return `${raw.slice(0, last.valueEnd)},${eol}${newEntryText}${raw.slice(last.valueEnd)}`;
}

// ============================================================================
// Symlink 穿透原子写入（保护 dotfiles 软链接不被 rename 破坏）
// ============================================================================

/**
 * 解析最终实际应写入的目标路径：
 * - 若 `filePath` 是符号链接，则穿透到真实目标文件（哪怕目标暂不存在也能解析其目标路径），
 *   确保原子 `rename` 发生在真实目标文件上，绝不切断用户的 dotfiles 符号链接。
 */
export async function resolveWriteTargetPath(filePath: string): Promise<string> {
  try {
    const linkStat = await lstat(filePath);
    if (linkStat.isSymbolicLink()) {
      try {
        return await realpath(filePath);
      } catch {
        // 悬空软链接：保留原路径逻辑不做破坏性覆盖，直接通过 readlink 解析相对路径
        const { readlink } = await import('node:fs/promises');
        const linkTarget = await readlink(filePath);
        return resolve(dirname(filePath), linkTarget);
      }
    }
  } catch {
    // 文件尚不存在，直接写到 filePath
  }
  return filePath;
}

/**
 * 原子写入文本文件并保护符号链接与既有权限位。
 */
export async function writeTextFilePreservingSymlink(
  filePath: string,
  content: string,
): Promise<void> {
  const targetPath = await resolveWriteTargetPath(filePath);
  await mkdir(dirname(targetPath), { recursive: true });

  let existingMode: number | undefined;
  try {
    const info = await stat(targetPath);
    existingMode = info.mode & 0o777;
  } catch {
    // 新文件使用默认权限
  }

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    await writeFile(
      tmpPath,
      content,
      existingMode !== undefined ? { encoding: 'utf8', mode: existingMode } : { encoding: 'utf8' },
    );
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/**
 * 若 `removeIfEmpty === true` 且内容仅为空白：
 * - 非软链接：直接删除目标文件（忽略 ENOENT），避免留下 0 字节空文件；
 * - 软链接：仍然通过 `writeTextFilePreservingSymlink` 写入空串，保护 dotfiles 软链接不被误删。
 * 其他情况统一通过 `writeTextFilePreservingSymlink` 原子写入。
 */
export async function removeOrWritePreservingSymlink(
  filePath: string,
  content: string,
  options?: { readonly removeIfEmpty?: boolean },
): Promise<void> {
  if (options?.removeIfEmpty === true && content.trim().length === 0) {
    let isSymlink = false;
    try {
      const info = await lstat(filePath);
      isSymlink = info.isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }

    if (!isSymlink) {
      await unlink(filePath).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      });
      return;
    }
  }

  await writeTextFilePreservingSymlink(filePath, content);
}

/** 读取文本文件，ENOENT 时返回 `undefined`。 */
export async function readOptionalTextFile(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}
