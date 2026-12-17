// ============================================================================
// Surgical Config Editor — 无损 TOML 根键 / JSONC 嵌套属性编辑与保权保链原子写
//
// 设计红线：
// 1. Codex TOML 顶层根键插入必须在首个 `^\s*\[` 表头之前，绝不追加到文件末尾污染子表；
// 2. JSON/JSONC 顶层与嵌套编辑保留原文件全部注释、键序、缩进与换行风格；
// 3. 写入穿透软链接定位真实目标文件，保留原文件权限位，并在写入 Pi settings.json
//    前检查 `settings.json.lock` 短重试避让（绝不暴力删锁）。
// ============================================================================

import { lstatSync, mkdirSync, writeFileSync, chmodSync, renameSync, rmSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export interface WritePreservingSymlinkOptions {
  /** 新建文件时使用的默认权限位（如 0o600）；既有文件始终保留原权限位。 */
  readonly defaultMode?: number;
  /** 写前是否检测 `<target>.lock`（如 Pi `proper-lockfile` 生成的 `settings.json.lock`）并退避避让。 */
  readonly waitForLock?: boolean;
  /** 可选自定义避让重试间隔列表（毫秒），方便单测验证退避与超时。 */
  readonly lockRetryDelaysMs?: readonly number[];
}

export interface DeleteJsonPropertyOptions {
  /** 删除后若祖先对象变为空对象 `{}`，是否一并清理空父对象（默认 false）。 */
  readonly pruneEmptyParents?: boolean;
}

const DEFAULT_LOCK_RETRY_DELAYS_MS: readonly number[] = [30, 60, 120, 200, 300];

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });
}

function pathExistsSyncNoFollow(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function pathExistsNoFollow(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析最终实际应写入的目标路径：
 * 若 `filePath` 是符号链接，则穿透到真实目标文件（含悬空软链），绝不切断 dotfiles 软链。
 */
export async function resolveWriteTargetPath(filePath: string): Promise<string> {
  try {
    const linkStat = await lstat(filePath);
    if (linkStat.isSymbolicLink()) {
      try {
        return await realpath(filePath);
      } catch {
        const linkTarget = await readlink(filePath);
        return resolve(dirname(filePath), linkTarget);
      }
    }
  } catch {
    // 目标尚未存在时直接写回原路径
  }
  return filePath;
}

async function waitForFileLockClear(
  filePath: string,
  targetPath: string,
  delaysMs: readonly number[],
): Promise<void> {
  const lockCandidates = Array.from(new Set([`${targetPath}.lock`, `${filePath}.lock`]));
  const hasActiveLock = async (): Promise<string | undefined> => {
    for (const candidate of lockCandidates) {
      if (await pathExistsNoFollow(candidate)) {
        return candidate;
      }
    }
    return undefined;
  };

  let activeLock = await hasActiveLock();
  if (activeLock === undefined) {
    return;
  }

  for (const delay of delaysMs) {
    await sleepMs(Math.max(0, delay));
    activeLock = await hasActiveLock();
    if (activeLock === undefined) {
      return;
    }
  }

  throw new Error(`配置文件正被外部进程锁定（${activeLock}），已避让写入以防损坏`);
}

/** 读取可选文本文件，ENOENT 时返回 `undefined`。 */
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

/**
 * 原子写入文本文件（tmp + rename），保留符号链接目标、既有权限位，并可选避让 `.lock`。
 */
export async function writeTextFilePreservingSymlink(
  filePath: string,
  content: string,
  options?: WritePreservingSymlinkOptions,
): Promise<void> {
  const targetPath = await resolveWriteTargetPath(filePath);
  if (options?.waitForLock === true) {
    await waitForFileLockClear(
      filePath,
      targetPath,
      options.lockRetryDelaysMs ?? DEFAULT_LOCK_RETRY_DELAYS_MS,
    );
  }

  await mkdir(dirname(targetPath), { recursive: true });

  let existingMode: number | undefined;
  try {
    const info = await stat(targetPath);
    existingMode = info.mode & 0o777;
  } catch {
    // 新文件使用 defaultMode
  }
  const effectiveMode = existingMode ?? options?.defaultMode;

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    await writeFile(
      tmpPath,
      content,
      effectiveMode !== undefined ? { encoding: 'utf8', mode: effectiveMode } : { encoding: 'utf8' },
    );
    if (effectiveMode !== undefined) {
      await chmod(tmpPath, effectiveMode).catch(() => undefined);
    }
    await rename(tmpPath, targetPath);
    if (effectiveMode !== undefined) {
      await chmod(targetPath, effectiveMode).catch(() => undefined);
    }
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/**
 * 若 `removeIfEmpty === true` 且内容仅为空白：
 * - 非软链接：直接删除目标文件（忽略 ENOENT）；
 * - 软链接：写入空串保护 dotfiles 软链。
 */
export async function removeOrWritePreservingSymlink(
  filePath: string,
  content: string,
  options?: WritePreservingSymlinkOptions & { readonly removeIfEmpty?: boolean },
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

  await writeTextFilePreservingSymlink(filePath, content, options);
}

/**
 * 同步原子写入文本文件（供轻量同步配置/状态存储复用），可选保留既有权限或指定 `defaultMode`。
 */
export function writeTextFileAtomicSync(
  filePath: string,
  content: string,
  options?: { readonly defaultMode?: number; readonly dirMode?: number },
): void {
  let targetPath = filePath;
  if (pathExistsSyncNoFollow(filePath)) {
    try {
      const linkInfo = lstatSync(filePath);
      if (linkInfo.isSymbolicLink()) {
        // 同步路径同样尽量穿透真实目标
        targetPath = filePath;
      }
    } catch {
      // ignore
    }
  }
  mkdirSync(dirname(targetPath), { recursive: true, mode: options?.dirMode ?? 0o700 });
  const mode = options?.defaultMode;
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(
      tmpPath,
      content,
      mode !== undefined ? { encoding: 'utf8', mode } : { encoding: 'utf8' },
    );
    if (mode !== undefined) {
      try {
        chmodSync(tmpPath, mode);
      } catch {
        /* 平台不支持时忽略 */
      }
    }
    renameSync(tmpPath, targetPath);
    if (mode !== undefined) {
      try {
        chmodSync(targetPath, mode);
      } catch {
        /* 平台不支持时忽略 */
      }
    }
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }
}

// ============================================================================
// TOML Span 解析与顶层根键外科手术编辑
// ============================================================================

interface TomlStatementSpan {
  readonly start: number;
  readonly lineBreakStart: number;
  readonly end: number;
}

type ParsedTomlStatement =
  | { readonly kind: 'blank_or_comment'; readonly span: TomlStatementSpan }
  | {
      readonly kind: 'table_header';
      readonly span: TomlStatementSpan;
      readonly path: readonly string[];
    }
  | {
      readonly kind: 'array_table_header';
      readonly span: TomlStatementSpan;
      readonly path: readonly string[];
    }
  | {
      readonly kind: 'key_value';
      readonly span: TomlStatementSpan;
      readonly keyPath: readonly string[];
      readonly keyStart: number;
      readonly keyEnd: number;
      readonly valueStart: number;
      readonly valueEnd: number;
    }
  | { readonly kind: 'unknown'; readonly span: TomlStatementSpan };

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function applyTextEdits(raw: string, edits: readonly TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = raw;
  for (const edit of sorted) {
    out = `${out.slice(0, edit.start)}${edit.replacement}${out.slice(edit.end)}`;
  }
  return out;
}

function skipTomlBasicString(raw: string, start: number, limit: number): number {
  const isTriple = raw.startsWith('"""', start);
  let i = start + (isTriple ? 3 : 1);
  let escaped = false;
  while (i < limit) {
    const ch = raw[i]!;
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (!isTriple) {
        return i + 1;
      }
      let qCount = 0;
      while (i + qCount < limit && raw[i + qCount] === '"') {
        qCount += 1;
      }
      if (qCount >= 3) {
        return i + Math.min(qCount, 5);
      }
      i += qCount;
      continue;
    }
    if (!isTriple && (ch === '\n' || ch === '\r')) {
      return i;
    }
    i += 1;
  }
  return limit;
}

function skipTomlLiteralString(raw: string, start: number, limit: number): number {
  const isTriple = raw.startsWith("'''", start);
  let i = start + (isTriple ? 3 : 1);
  while (i < limit) {
    const ch = raw[i]!;
    if (ch === "'") {
      if (!isTriple) {
        return i + 1;
      }
      let qCount = 0;
      while (i + qCount < limit && raw[i + qCount] === "'") {
        qCount += 1;
      }
      if (qCount >= 3) {
        return i + Math.min(qCount, 5);
      }
      i += qCount;
      continue;
    }
    if (!isTriple && (ch === '\n' || ch === '\r')) {
      return i;
    }
    i += 1;
  }
  return limit;
}

function splitTomlStatements(raw: string): readonly TomlStatementSpan[] {
  const spans: TomlStatementSpan[] = [];
  const stack: Array<'[' | '{'> = [];
  let start = 0;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '"') {
      i = skipTomlBasicString(raw, i, raw.length);
      continue;
    }
    if (ch === "'") {
      i = skipTomlLiteralString(raw, i, raw.length);
      continue;
    }
    if (ch === '#') {
      while (i < raw.length && raw[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '[' || ch === '{') {
      stack.push(ch);
      i += 1;
      continue;
    }
    if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (stack[stack.length - 1] === expected) {
        stack.pop();
      }
      i += 1;
      continue;
    }
    if (ch === '\n' && stack.length === 0) {
      const lineBreakStart = i > start && raw[i - 1] === '\r' ? i - 1 : i;
      spans.push({ start, lineBreakStart, end: i + 1 });
      start = i + 1;
    }
    i += 1;
  }

  if (start < raw.length) {
    const lineBreakStart = raw[raw.length - 1] === '\r' ? raw.length - 1 : raw.length;
    spans.push({ start, lineBreakStart, end: raw.length });
  }
  return spans;
}

function skipTomlHorizontalWs(raw: string, start: number, limit: number): number {
  let i = start;
  while (i < limit && (raw[i] === ' ' || raw[i] === '\t')) {
    i += 1;
  }
  return i;
}

function parseTomlQuotedKeySegment(
  raw: string,
  start: number,
  limit: number,
): { readonly value: string; readonly end: number } | undefined {
  const quote = raw[start];
  if (quote !== '"' && quote !== "'") return undefined;
  if (quote === '"') {
    if (raw.startsWith('"""', start)) return undefined;
    const end = skipTomlBasicString(raw, start, limit);
    if (end <= start + 1 || raw[end - 1] !== '"') return undefined;
    try {
      const value = JSON.parse(raw.slice(start, end)) as string;
      return { value, end };
    } catch {
      return { value: raw.slice(start + 1, end - 1), end };
    }
  }
  if (raw.startsWith("'''", start)) return undefined;
  const end = skipTomlLiteralString(raw, start, limit);
  if (end <= start + 1 || raw[end - 1] !== "'") return undefined;
  return { value: raw.slice(start + 1, end - 1), end };
}

function parseTomlDottedKey(
  raw: string,
  start: number,
  limit: number,
): { readonly path: readonly string[]; readonly keyEnd: number; readonly next: number } | undefined {
  const path: string[] = [];
  let i = start;

  for (;;) {
    i = skipTomlHorizontalWs(raw, i, limit);
    if (i >= limit) return undefined;
    const ch = raw[i]!;
    let keyEnd: number;

    if (ch === '"' || ch === "'") {
      const parsed = parseTomlQuotedKeySegment(raw, i, limit);
      if (parsed === undefined) return undefined;
      path.push(parsed.value);
      i = parsed.end;
      keyEnd = i;
    } else {
      const begin = i;
      while (i < limit && /[A-Za-z0-9_-]/u.test(raw[i]!)) {
        i += 1;
      }
      if (i === begin) return undefined;
      path.push(raw.slice(begin, i));
      keyEnd = i;
    }

    i = skipTomlHorizontalWs(raw, i, limit);
    if (i >= limit || raw[i] !== '.') {
      return { path, keyEnd, next: i };
    }
    i += 1;
  }
}

function findTomlValueEnd(raw: string, valueStart: number, limit: number): number {
  let i = valueStart;
  let lastNonWs = valueStart;

  while (i < limit) {
    const ch = raw[i]!;
    if (ch === '"') {
      i = skipTomlBasicString(raw, i, limit);
      lastNonWs = i;
      continue;
    }
    if (ch === "'") {
      i = skipTomlLiteralString(raw, i, limit);
      lastNonWs = i;
      continue;
    }
    if (ch === '#') {
      break;
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      lastNonWs = i + 1;
    }
    i += 1;
  }

  return lastNonWs;
}

function parseTomlStatement(raw: string, span: TomlStatementSpan): ParsedTomlStatement {
  const limit = span.lineBreakStart;
  const first = skipTomlHorizontalWs(raw, span.start, limit);
  if (first >= limit || raw[first] === '#') {
    return { kind: 'blank_or_comment', span };
  }

  if (raw[first] === '[') {
    const isArray = first + 1 < limit && raw[first + 1] === '[';
    const parsedKey = parseTomlDottedKey(raw, first + (isArray ? 2 : 1), limit);
    if (parsedKey === undefined) {
      return { kind: 'unknown', span };
    }
    const closePos = parsedKey.next;
    if (closePos >= limit || raw[closePos] !== ']') {
      return { kind: 'unknown', span };
    }
    if (isArray && (closePos + 1 >= limit || raw[closePos + 1] !== ']')) {
      return { kind: 'unknown', span };
    }
    const afterClose = skipTomlHorizontalWs(raw, closePos + (isArray ? 2 : 1), limit);
    if (afterClose < limit && raw[afterClose] !== '#') {
      return { kind: 'unknown', span };
    }
    return {
      kind: isArray ? 'array_table_header' : 'table_header',
      span,
      path: parsedKey.path,
    };
  }

  const parsedKey = parseTomlDottedKey(raw, first, limit);
  if (parsedKey === undefined) {
    return { kind: 'unknown', span };
  }
  const eqPos = parsedKey.next;
  if (eqPos >= limit || raw[eqPos] !== '=') {
    return { kind: 'unknown', span };
  }
  const valueStart = skipTomlHorizontalWs(raw, eqPos + 1, limit);
  const valueEnd = findTomlValueEnd(raw, valueStart, limit);
  if (valueEnd <= valueStart) {
    return { kind: 'unknown', span };
  }

  return {
    kind: 'key_value',
    span,
    keyPath: parsedKey.path,
    keyStart: first,
    keyEnd: parsedKey.keyEnd,
    valueStart,
    valueEnd,
  };
}

function parseTomlStatements(raw: string): readonly ParsedTomlStatement[] {
  return splitTomlStatements(raw).map((span) => parseTomlStatement(raw, span));
}

function sameTomlPath(left: readonly string[] | undefined, right: readonly string[]): boolean {
  if (left === undefined || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function unquoteTomlScalarValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    if (first === "'" && last === "'") {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseTomlIntegerLiteral(rawValue: string): number | undefined {
  const trimmed = rawValue.trim();
  if (!/^[+-]?\d(?:_?\d)*$/u.test(trimmed)) {
    return undefined;
  }
  const normalized = trimmed.replace(/_/gu, '');
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed)) {
    return undefined;
  }
  return parsed;
}

function formatTomlKeySegment(segment: string): string {
  if (/^[A-Za-z0-9_-]+$/u.test(segment)) {
    return segment;
  }
  return JSON.stringify(segment);
}

function formatTomlKeyPath(path: readonly string[]): string {
  return path.map(formatTomlKeySegment).join('.');
}

function normalizeTomlKeyPathInput(key: string): readonly string[] {
  const trimmed = key.trim();
  if (trimmed.length === 0) {
    throw new Error('TOML 键名不能为空');
  }
  if (/^[A-Za-z0-9_-]+$/u.test(trimmed)) {
    return [trimmed];
  }
  const parsed = parseTomlDottedKey(trimmed, 0, trimmed.length);
  if (parsed === undefined || parsed.next < trimmed.length) {
    return [trimmed];
  }
  return parsed.path;
}

function findFirstTomlTableIndex(statements: readonly ParsedTomlStatement[]): number {
  return statements.findIndex(
    (stmt) => stmt.kind === 'table_header' || stmt.kind === 'array_table_header',
  );
}

/**
 * 读取 TOML 顶层根表中的某个整数键（严格在首个 `[table]` 表头之前查找）。
 */
export function readTomlRootIntegerKey(content: string, key: string): number | undefined {
  const targetPath = normalizeTomlKeyPathInput(key);
  const statements = parseTomlStatements(content);
  const firstTableIdx = findFirstTomlTableIndex(statements);
  const rootEnd = firstTableIdx >= 0 ? firstTableIdx : statements.length;

  let found: number | undefined;
  for (let i = 0; i < rootEnd; i += 1) {
    const stmt = statements[i]!;
    if (stmt.kind === 'key_value' && sameTomlPath(stmt.keyPath, targetPath)) {
      found = parseTomlIntegerLiteral(content.slice(stmt.valueStart, stmt.valueEnd));
    }
  }
  return found;
}

/**
 * 读取 TOML 顶层根表（或当前激活 `[profiles.<profile>]`）中的字符串标量键。
 */
export function readTomlRootStringKey(content: string, key: string): string | undefined {
  const targetPath = normalizeTomlKeyPathInput(key);
  const statements = parseTomlStatements(content);
  const firstTableIdx = findFirstTomlTableIndex(statements);
  const rootEnd = firstTableIdx >= 0 ? firstTableIdx : statements.length;

  let found: string | undefined;
  for (let i = 0; i < rootEnd; i += 1) {
    const stmt = statements[i]!;
    if (stmt.kind === 'key_value' && sameTomlPath(stmt.keyPath, targetPath)) {
      const rawVal = content.slice(stmt.valueStart, stmt.valueEnd).trim();
      if (rawVal.length > 0 && (rawVal.startsWith('"') || rawVal.startsWith("'"))) {
        found = unquoteTomlScalarValue(rawVal);
      }
    }
  }
  return found;
}

/**
 * 读取 TOML 顶层根表中某键的原始文本值（可用于诊断非整数或异常外部配置）。
 */
export function readTomlRootKeyRaw(content: string, key: string): string | undefined {
  const targetPath = normalizeTomlKeyPathInput(key);
  const statements = parseTomlStatements(content);
  const firstTableIdx = findFirstTomlTableIndex(statements);
  const rootEnd = firstTableIdx >= 0 ? firstTableIdx : statements.length;

  let found: string | undefined;
  for (let i = 0; i < rootEnd; i += 1) {
    const stmt = statements[i]!;
    if (stmt.kind === 'key_value' && sameTomlPath(stmt.keyPath, targetPath)) {
      found = content.slice(stmt.valueStart, stmt.valueEnd).trim();
    }
  }
  return found;
}

/**
 * 外科手术式写入/更新 TOML 顶层根表整数键：
 * - 若根表已存在该键，只替换值区间，完整保留注释、空行与内联注释；
 * - 若不存在，**严格插在首个 `^\s*\[` 表头之前**（绝不追加到末尾污染子表）；
 * - 若值已相同，原样返回 `content`。
 */
export function upsertTomlRootIntegerKey(content: string, key: string, value: number): string {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`TOML 整数值非法（必须为安全整数）：${String(value)}`);
  }

  const targetPath = normalizeTomlKeyPathInput(key);
  const formattedKey = formatTomlKeyPath(targetPath);
  const eol = content.includes('\r\n') ? '\r\n' : '\n';

  if (content.trim().length === 0) {
    return `${content}${content.length > 0 && !content.endsWith('\n') ? eol : ''}${formattedKey} = ${value}${eol}`;
  }

  const statements = parseTomlStatements(content);
  const firstTableIdx = findFirstTomlTableIndex(statements);
  const rootEnd = firstTableIdx >= 0 ? firstTableIdx : statements.length;

  const matches: Array<Extract<ParsedTomlStatement, { kind: 'key_value' }>> = [];
  let lastRootKv: Extract<ParsedTomlStatement, { kind: 'key_value' }> | undefined;

  for (let i = 0; i < rootEnd; i += 1) {
    const stmt = statements[i]!;
    if (stmt.kind === 'key_value') {
      lastRootKv = stmt;
      if (sameTomlPath(stmt.keyPath, targetPath)) {
        matches.push(stmt);
      }
    }
  }

  if (matches.length > 0) {
    const primary = matches[0]!;
    const currentInt = parseTomlIntegerLiteral(content.slice(primary.valueStart, primary.valueEnd));
    if (matches.length === 1 && currentInt === value) {
      return content;
    }

    const edits: TextEdit[] = [];
    if (currentInt !== value) {
      edits.push({
        start: primary.valueStart,
        end: primary.valueEnd,
        replacement: String(value),
      });
    }
    for (let idx = 1; idx < matches.length; idx += 1) {
      edits.push({
        start: matches[idx]!.span.start,
        end: matches[idx]!.span.end,
        replacement: '',
      });
    }
    let next = applyTextEdits(content, edits);
    if (!next.endsWith('\n')) {
      next += eol;
    }
    return next;
  }

  // Case B: 根表尚未包含该键
  const lineText = `${formattedKey} = ${value}${eol}`;

  if (lastRootKv !== undefined) {
    const insertAt = lastRootKv.span.end;
    const needsLeadingEol = insertAt > 0 && content[insertAt - 1] !== '\n';
    return `${content.slice(0, insertAt)}${needsLeadingEol ? eol : ''}${lineText}${content.slice(insertAt)}`;
  }

  if (firstTableIdx >= 0) {
    const firstTable = statements[firstTableIdx]!;
    // 若首个表头前存在空行，插在表头前并确保与表头间至少隔一个空行；若无根键但有文件头注释，紧插在表头前。
    const insertAt = firstTable.span.start;
    const before = content.slice(0, insertAt);
    const hasPrecedingBlankLine =
      before.length === 0 || before.endsWith('\n\n') || before.endsWith('\r\n\r\n');
    const needsLeadingEol = before.length > 0 && !before.endsWith('\n');
    const prefixSep = needsLeadingEol ? eol : '';
    const suffixBlank = hasPrecedingBlankLine && before.length > 0 ? '' : eol;
    return `${before}${prefixSep}${lineText}${suffixBlank}${content.slice(insertAt)}`;
  }

  // 全文件既无表头也无根键值对（仅有注释/空行）
  const needsLeadingEol = content.length > 0 && !content.endsWith('\n');
  return `${content}${needsLeadingEol ? eol : ''}${lineText}`;
}

/**
 * 外科手术式删除 TOML 顶层根表键（严格仅作用于首个 `[table]` 表头之前的根表）。
 * 完整保留所有注释、其余根键值及子表。
 */
export function deleteTomlRootKey(content: string, key: string): string {
  if (content.trim().length === 0) {
    return content;
  }

  const targetPath = normalizeTomlKeyPathInput(key);
  const statements = parseTomlStatements(content);
  const firstTableIdx = findFirstTomlTableIndex(statements);
  const rootEnd = firstTableIdx >= 0 ? firstTableIdx : statements.length;

  const matches: Array<{ readonly idx: number; readonly stmt: Extract<ParsedTomlStatement, { kind: 'key_value' }> }> = [];
  for (let i = 0; i < rootEnd; i += 1) {
    const stmt = statements[i]!;
    if (stmt.kind === 'key_value' && sameTomlPath(stmt.keyPath, targetPath)) {
      matches.push({ idx: i, stmt });
    }
  }

  if (matches.length === 0) {
    return content;
  }

  const edits: TextEdit[] = [];
  for (const match of matches) {
    let removeEnd = match.stmt.span.end;
    // 若删除的是首行根键且紧随其后是一个纯空行 + 表头（insert before first table 的对称恢复），一并清理该冗余空行
    if (match.idx === 0 && statements.length >= 3) {
      const nextStmt = statements[1]!;
      const afterNext = statements[2]!;
      if (
        nextStmt.kind === 'blank_or_comment' &&
        content.slice(nextStmt.span.start, nextStmt.span.end).trim().length === 0 &&
        (afterNext.kind === 'table_header' || afterNext.kind === 'array_table_header')
      ) {
        removeEnd = nextStmt.span.end;
      }
    }
    edits.push({
      start: match.stmt.span.start,
      end: removeEnd,
      replacement: '',
    });
  }

  const next = applyTextEdits(content, edits);
  if (next.length > 0 && next.trim().length === 0 && content.trim().length > 0) {
    return '';
  }
  return next;
}

// ============================================================================
// JSON / JSONC 递归 Span 解析与无损属性编辑
// ============================================================================

interface JsonObjectEntrySpan {
  readonly key: string;
  readonly keyStart: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly trailingCommaIndex: number;
}

interface JsonObjectSpan {
  readonly openBrace: number;
  readonly closeBrace: number;
  readonly entries: readonly JsonObjectEntrySpan[];
}

/**
 * 剥离 JSONC 行注释（`//`）、块注释（`/* ... * /`）与尾逗号（`,}` / `,]`）。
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
 * 解析 JSONC 顶层对象；空文件返回 `{}`，非对象或非法语法抛出 Error。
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

function skipJsonWsAndComments(text: string, start: number): number {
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

function scanJsonString(
  text: string,
  start: number,
): { readonly end: number; readonly value: string } | undefined {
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
  const i = skipJsonWsAndComments(text, start);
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

function scanObjectAt(text: string, openBracePos: number): JsonObjectSpan | undefined {
  const openBrace = skipJsonWsAndComments(text, openBracePos);
  if (openBrace >= text.length || text[openBrace] !== '{') return undefined;

  const entries: JsonObjectEntrySpan[] = [];
  let cursor = skipJsonWsAndComments(text, openBrace + 1);

  while (cursor < text.length) {
    if (text[cursor] === '}') {
      return { openBrace, closeBrace: cursor, entries };
    }
    const keyStart = cursor;
    const keyToken = scanJsonString(text, cursor);
    if (!keyToken) return undefined;

    const colonPos = skipJsonWsAndComments(text, keyToken.end);
    if (colonPos >= text.length || text[colonPos] !== ':') return undefined;

    const valueStart = skipJsonWsAndComments(text, colonPos + 1);
    const valueEnd = scanJsonValueEnd(text, valueStart);
    if (valueEnd < 0) return undefined;

    const afterValue = skipJsonWsAndComments(text, valueEnd);
    let trailingCommaIndex = -1;
    if (afterValue < text.length && text[afterValue] === ',') {
      trailingCommaIndex = afterValue;
      cursor = skipJsonWsAndComments(text, afterValue + 1);
    } else {
      cursor = afterValue;
    }

    entries.push({
      key: keyToken.value,
      keyStart,
      valueStart,
      valueEnd,
      trailingCommaIndex,
    });
  }

  return undefined;
}

function lineStartOf(text: string, index: number): number {
  const prevNl = text.lastIndexOf('\n', Math.max(0, index - 1));
  return prevNl === -1 ? 0 : prevNl + 1;
}

function detectObjectEntryIndent(
  text: string,
  span: JsonObjectSpan,
  fallbackIndent: string,
): string {
  for (const entry of span.entries) {
    const lineStart = lineStartOf(text, entry.keyStart);
    const prefix = text.slice(lineStart, entry.keyStart);
    if (/^[ \t]+$/u.test(prefix)) {
      return prefix;
    }
  }
  const openLineStart = lineStartOf(text, span.openBrace);
  const closeLineStart = lineStartOf(text, span.closeBrace);
  const openIndentMatch = /^([ \t]*)/u.exec(text.slice(openLineStart, span.openBrace));
  const closeIndentMatch = /^([ \t]*)/u.exec(text.slice(closeLineStart, span.closeBrace));
  const outerIndent =
    closeLineStart > openLineStart
      ? (closeIndentMatch?.[1] ?? '')
      : (openIndentMatch?.[1] ?? '');
  return `${outerIndent}${fallbackIndent}`;
}

function formatIndentedJsonValue(value: unknown, baseIndent: string, eol: string): string {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) {
    throw new Error('JSON 属性值不可序列化');
  }
  if (!serialized.includes('\n')) {
    return serialized;
  }
  return serialized
    .split('\n')
    .map((line, index) => (index === 0 ? line : `${baseIndent}${line}`))
    .join(eol);
}

function buildNestedObjectValue(segments: readonly string[], leafValue: unknown): unknown {
  let acc: unknown = leafValue;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    acc = { [segments[i]!]: acc };
  }
  return acc;
}

function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, idx) => deepJsonEqual(item, right[idx]));
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const lRec = left as Record<string, unknown>;
    const rRec = right as Record<string, unknown>;
    const lKeys = Object.keys(lRec);
    const rKeys = Object.keys(rRec);
    if (lKeys.length !== rKeys.length) return false;
    return lKeys.every((k) => Object.prototype.hasOwnProperty.call(rRec, k) && deepJsonEqual(lRec[k], rRec[k]));
  }
  return false;
}

function normalizeJsonKeyPath(keyOrPath: string | readonly string[]): readonly string[] {
  const segments = typeof keyOrPath === 'string' ? [keyOrPath] : [...keyOrPath];
  if (segments.length === 0) {
    throw new Error('JSON 属性路径不能为空');
  }
  return segments;
}

function upsertInObjectSpan(
  raw: string,
  span: JsonObjectSpan,
  segments: readonly string[],
  depth: number,
  value: unknown,
  eol: string,
  indentUnit: string,
): string {
  const key = segments[depth]!;
  const existing = span.entries.find((entry) => entry.key === key);
  const entryIndent = detectObjectEntryIndent(raw, span, indentUnit);

  if (depth < segments.length - 1) {
    if (existing !== undefined && raw[existing.valueStart] === '{') {
      const childSpan = scanObjectAt(raw, existing.valueStart);
      if (childSpan !== undefined) {
        return upsertInObjectSpan(raw, childSpan, segments, depth + 1, value, eol, indentUnit);
      }
    }
    // 中间键不存在或原值不是对象：构建嵌套子对象写入本层
    const nestedValue = buildNestedObjectValue(segments.slice(depth + 1), value);
    return upsertInObjectSpan(raw, span, [key], 0, nestedValue, eol, indentUnit);
  }

  // Leaf level
  if (existing !== undefined) {
    try {
      const existingParsed: unknown = JSON.parse(
        stripJsoncCommentsAndTrailingCommas(raw.slice(existing.valueStart, existing.valueEnd)),
      );
      if (deepJsonEqual(existingParsed, value)) {
        return raw;
      }
    } catch {
      // 如果旧值片段含有特殊格式无法单段解析，继续替换
    }
    const keyLineStart = lineStartOf(raw, existing.keyStart);
    const keyIndent = raw.slice(keyLineStart, existing.keyStart);
    const baseIndent = /^[ \t]*$/u.test(keyIndent) ? keyIndent : entryIndent;
    const formatted = formatIndentedJsonValue(value, baseIndent, eol);
    return `${raw.slice(0, existing.valueStart)}${formatted}${raw.slice(existing.valueEnd)}`;
  }

  const formattedVal = formatIndentedJsonValue(value, entryIndent, eol);
  const newEntryText = `${entryIndent}${JSON.stringify(key)}: ${formattedVal}`;

  if (span.entries.length === 0) {
    const beforeClose = raw.slice(0, span.openBrace + 1);
    const inside = raw.slice(span.openBrace + 1, span.closeBrace);
    const afterClose = raw.slice(span.closeBrace);
    const closeLineStart = lineStartOf(raw, span.closeBrace);
    const closePrefix = raw.slice(closeLineStart, span.closeBrace);
    const closingIndent =
      closeLineStart > span.openBrace && /^[ \t]*$/u.test(closePrefix) ? closePrefix : '';
    if (inside.trim().length === 0) {
      return `${beforeClose}${eol}${newEntryText}${eol}${closingIndent}${afterClose.slice(0)}`;
    }
    const trimmedInside = inside.replace(/[ \t]*$/u, '');
    const sep = trimmedInside.endsWith('\n') ? '' : eol;
    return `${beforeClose}${trimmedInside}${sep}${newEntryText}${eol}${closingIndent}${afterClose}`;
  }

  const last = span.entries[span.entries.length - 1]!;
  if (last.trailingCommaIndex >= 0) {
    const insertAt = last.trailingCommaIndex + 1;
    return `${raw.slice(0, insertAt)}${eol}${newEntryText}${raw.slice(insertAt)}`;
  }
  return `${raw.slice(0, last.valueEnd)},${eol}${newEntryText}${raw.slice(last.valueEnd)}`;
}

function deleteEntryFromObjectSpan(
  raw: string,
  span: JsonObjectSpan,
  targetIndex: number,
  eol: string,
): string {
  const target = span.entries[targetIndex]!;
  let removeStart = lineStartOf(raw, target.keyStart);
  if (!/^[ \t]*$/u.test(raw.slice(removeStart, target.keyStart))) {
    removeStart = target.keyStart;
  }

  let removeEnd = target.trailingCommaIndex >= 0 ? target.trailingCommaIndex + 1 : target.valueEnd;
  let tail = removeEnd;
  while (tail < raw.length && (raw[tail] === ' ' || raw[tail] === '\t')) tail += 1;
  if (raw[tail] === '\r' && raw[tail + 1] === '\n') {
    removeEnd = tail + 2;
  } else if (raw[tail] === '\n') {
    removeEnd = tail + 1;
  }

  let nextRaw = `${raw.slice(0, removeStart)}${raw.slice(removeEnd)}`;

  if (targetIndex === span.entries.length - 1 && targetIndex > 0) {
    const prev = span.entries[targetIndex - 1]!;
    if (prev.trailingCommaIndex >= 0 && prev.trailingCommaIndex < removeStart) {
      nextRaw =
        nextRaw.slice(0, prev.trailingCommaIndex) + nextRaw.slice(prev.trailingCommaIndex + 1);
    }
  }

  try {
    parseJsoncObject(nextRaw);
    return nextRaw;
  } catch {
    // 单行紧凑对象的安全回退
    const cleaned = `${raw.slice(0, target.keyStart)}${raw.slice(target.trailingCommaIndex >= 0 ? target.trailingCommaIndex + 1 : target.valueEnd)}`;
    try {
      parseJsoncObject(cleaned);
      return cleaned;
    } catch {
      const obj = parseJsoncObject(raw);
      delete obj[target.key];
      return `${JSON.stringify(obj, null, 2).replace(/\n/gu, eol)}${eol}`;
    }
  }
}

/**
 * 读取 JSON / JSONC 中顶层或嵌套路径属性的值（不存在或解析失败返回 `undefined`）。
 */
export function readJsonProperty(
  content: string,
  keyOrPath: string | readonly string[],
): unknown {
  const segments = normalizeJsonKeyPath(keyOrPath);
  if (content.trim().length === 0) return undefined;
  try {
    let cursor: unknown = parseJsoncObject(content);
    for (const segment of segments) {
      if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) {
        return undefined;
      }
      const rec = cursor as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(rec, segment)) {
        return undefined;
      }
      cursor = rec[segment];
    }
    return cursor;
  } catch {
    return undefined;
  }
}

/**
 * 无损新增或更新 JSON / JSONC 的顶层或嵌套属性，完整保留注释、键序与缩进。
 */
export function upsertJsonProperty(
  content: string,
  keyOrPath: string | readonly string[],
  value: unknown,
): string {
  const segments = normalizeJsonKeyPath(keyOrPath);
  const eol = content.includes('\r\n') ? '\r\n' : '\n';

  if (content.trim().length === 0) {
    const obj = buildNestedObjectValue(segments, value) as Record<string, unknown>;
    return `${JSON.stringify(obj, null, 2).replace(/\n/gu, eol)}${eol}`;
  }

  const parsedObj = parseJsoncObject(content);
  const rootSpan = scanObjectAt(content, 0);
  if (rootSpan === undefined) {
    const cloned = structuredClone(parsedObj) as Record<string, unknown>;
    let cur = cloned;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      const next = cur[seg];
      if (typeof next !== 'object' || next === null || Array.isArray(next)) {
        cur[seg] = {};
      }
      cur = cur[seg] as Record<string, unknown>;
    }
    cur[segments[segments.length - 1]!] = value;
    return `${JSON.stringify(cloned, null, 2).replace(/\n/gu, eol)}${eol}`;
  }

  const indentUnit = detectObjectEntryIndent(content, rootSpan, '  ');
  const next = upsertInObjectSpan(content, rootSpan, segments, 0, value, eol, indentUnit);
  // 语法校验守卫
  parseJsoncObject(next);
  return next;
}

/**
 * 无损删除 JSON / JSONC 的顶层或嵌套属性，完整保留其余属性与注释。
 */
export function deleteJsonProperty(
  content: string,
  keyOrPath: string | readonly string[],
  options?: DeleteJsonPropertyOptions,
): string {
  const segments = normalizeJsonKeyPath(keyOrPath);
  if (content.trim().length === 0) {
    return content;
  }

  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  parseJsoncObject(content);
  const rootSpan = scanObjectAt(content, 0);
  if (rootSpan === undefined) {
    return content;
  }

  // 定位从根到叶子的每层 span 与命中条目索引
  const chain: Array<{ readonly span: JsonObjectSpan; readonly entryIndex: number }> = [];
  let currentSpan: JsonObjectSpan = rootSpan;

  for (let depth = 0; depth < segments.length; depth += 1) {
    const seg = segments[depth]!;
    const entryIndex = currentSpan.entries.findIndex((entry) => entry.key === seg);
    if (entryIndex < 0) {
      return content;
    }
    chain.push({ span: currentSpan, entryIndex });
    if (depth < segments.length - 1) {
      const entry = currentSpan.entries[entryIndex]!;
      if (content[entry.valueStart] !== '{') {
        return content;
      }
      const childSpan = scanObjectAt(content, entry.valueStart);
      if (childSpan === undefined) {
        return content;
      }
      currentSpan = childSpan;
    }
  }

  const leaf = chain[chain.length - 1]!;
  let next = deleteEntryFromObjectSpan(content, leaf.span, leaf.entryIndex, eol);

  if (options?.pruneEmptyParents === true && chain.length > 1) {
    for (let depth = chain.length - 2; depth >= 0; depth -= 1) {
      const refreshedRoot = scanObjectAt(next, 0);
      if (refreshedRoot === undefined) break;
      let spanCursor: JsonObjectSpan | undefined = refreshedRoot;
      let parentEntryIndex = -1;
      let parentSpan: JsonObjectSpan | undefined;
      for (let d = 0; d <= depth; d += 1) {
        if (spanCursor === undefined) break;
        const idx = spanCursor.entries.findIndex((e) => e.key === segments[d]!);
        if (idx < 0) {
          spanCursor = undefined;
          break;
        }
        if (d === depth) {
          parentSpan = spanCursor;
          parentEntryIndex = idx;
          const childEntry: JsonObjectEntrySpan = spanCursor.entries[idx]!;
          spanCursor = next[childEntry.valueStart] === '{' ? scanObjectAt(next, childEntry.valueStart) : undefined;
        } else {
          const childEntry: JsonObjectEntrySpan = spanCursor.entries[idx]!;
          spanCursor = next[childEntry.valueStart] === '{' ? scanObjectAt(next, childEntry.valueStart) : undefined;
        }
      }
      if (parentSpan === undefined || parentEntryIndex < 0 || spanCursor === undefined) {
        break;
      }
      if (spanCursor.entries.length > 0) {
        break;
      }
      const inside = next.slice(spanCursor.openBrace + 1, spanCursor.closeBrace);
      if (/\/\/|\/\*/u.test(inside)) {
        break;
      }
      next = deleteEntryFromObjectSpan(next, parentSpan, parentEntryIndex, eol);
    }
  }

  parseJsoncObject(next);
  return next;
}
