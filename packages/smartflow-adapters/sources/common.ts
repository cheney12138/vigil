/**
 * 适配器公共工具 · 增量字节流读取、项目键归一化、工具参数与报错提取
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  normalizeTool,
  toCommandSkeleton,
  toErrorFingerprint,
  type ActionKind,
  type ToolInvocation,
} from "@smartflow/core";

export interface IncrementalLine {
  line: string;
  byteOffset: number;
}

export interface IncrementalReadResult {
  lines: IncrementalLine[];
  newByteOffset: number;
}

/**
 * 从指定字节偏移量增量读取完整 JSONL 行。
 * 遇到文件末尾正在流式写入的残缺行时不推进游标越过该行。
 */
export function readLinesIncremental(
  filePath: string,
  fromOffset: number,
  fileSize?: number,
): IncrementalReadResult {
  const size = fileSize ?? statSync(filePath).size;
  if (fromOffset >= size) {
    return { lines: [], newByteOffset: size };
  }

  const len = size - fromOffset;
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync(filePath, "r");
  let bytesRead = 0;
  try {
    while (bytesRead < len) {
      const n = readSync(fd, buf, bytesRead, len - bytesRead, fromOffset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    closeSync(fd);
  }

  const slice = bytesRead < len ? buf.subarray(0, bytesRead) : buf;
  const lines: IncrementalLine[] = [];
  let start = 0;

  for (let i = 0; i < slice.length; i++) {
    if (slice[i] === 0x0a) {
      // '\n'
      let end = i;
      if (end > start && slice[end - 1] === 0x0d) end--;
      const line = slice.subarray(start, end).toString("utf-8").trim();
      if (line) {
        lines.push({ line, byteOffset: fromOffset + start });
      }
      start = i + 1;
    }
  }

  let newByteOffset = fromOffset + start;
  if (start < slice.length) {
    const tail = slice.subarray(start).toString("utf-8").trim();
    if (tail) {
      try {
        JSON.parse(tail);
        // 尾行是完整合法 JSON（仅缺末尾换行符）：安全消费
        lines.push({ line: tail, byteOffset: fromOffset + start });
        newByteOffset = fromOffset + slice.length;
      } catch {
        // 半截行（正在写入中）：保持游标停在 start，下次补读
      }
    } else {
      newByteOffset = fromOffset + slice.length;
    }
  }

  return { lines, newByteOffset };
}

/** 递归收集目录下所有 .jsonl 文件 */
export function walkJsonlFiles(
  rootDir: string,
  options: {
    lookbackSinceMs?: number;
    excludePathPattern?: RegExp;
  } = {},
): Array<{ filePath: string; fileSize: number; mtimeMs: number }> {
  if (!existsSync(rootDir)) return [];
  const out: Array<{ filePath: string; fileSize: number; mtimeMs: number }> = [];

  const visit = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      if (options.excludePathPattern && options.excludePathPattern.test(full)) {
        continue;
      }
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        visit(full);
      } else if (st.isFile() && name.endsWith(".jsonl")) {
        if (
          options.lookbackSinceMs != null &&
          st.mtimeMs < options.lookbackSinceMs
        ) {
          continue;
        }
        out.push({
          filePath: full,
          fileSize: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
        });
      }
    }
  };

  visit(rootDir);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

const projectKeyCache = new Map<string, string>();
const HOME = homedir();

/** 根据 cwd 推导稳定 project_key（优先取 git root basename） */
export function deriveProjectKey(cwd?: string): string | undefined {
  if (!cwd || !cwd.trim()) return undefined;
  const clean = cwd.replace(/\/+$/, "") || "/";
  const cached = projectKeyCache.get(clean);
  if (cached) return cached;

  if (clean === HOME) {
    projectKeyCache.set(clean, "~home");
    return "~home";
  }

  let cur = clean;
  for (let depth = 0; depth < 6; depth++) {
    if (!cur || cur === "/" || cur === HOME) break;
    try {
      if (existsSync(join(cur, ".git"))) {
        const key = basename(cur);
        projectKeyCache.set(clean, key);
        return key;
      }
    } catch {
      // ignore permission errors
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  // Fallback for multica_workspaces/<uuid>/<run>/workdir
  const base = basename(clean);
  const key =
    base === "workdir" && clean.includes("multica_workspaces")
      ? "multica-workdir"
      : base || clean;
  projectKeyCache.set(clean, key);
  return key;
}

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (typeof b === "string") {
      parts.push(b);
    } else if (b && typeof b === "object") {
      const obj = b as Record<string, unknown>;
      if (obj.type === "text" && typeof obj.text === "string") {
        parts.push(obj.text);
      } else if (obj.type === "input_text" && typeof obj.text === "string") {
        parts.push(obj.text);
      } else if (obj.type === "output_text" && typeof obj.text === "string") {
        parts.push(obj.text);
      }
    }
  }
  return parts.join("\n").trim();
}

export function capString(s: string | undefined, maxBytes: number): string | undefined {
  if (!s) return undefined;
  return s.length > maxBytes ? s.slice(0, maxBytes) : s;
}

const LIGHTWEIGHT_MUTATE_KEYS = [
  "file_path",
  "path",
  "Path",
  "filePath",
  "TargetFile",
  "AbsolutePath",
  "notebook_path",
  "target_path",
  "Overwrite",
  "Append",
] as const;

const APPLY_PATCH_HEADER_RE = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*[^\r\n]+/g;

function extractApplyPatchHeaders(raw: string): string | undefined {
  APPLY_PATCH_HEADER_RE.lastIndex = 0;
  const lines: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = APPLY_PATCH_HEADER_RE.exec(raw)) !== null) {
    const line = m[0].trim();
    if (line) lines.push(line);
  }
  return lines.length > 0 ? capString(lines.join("\n"), 1024) : undefined;
}

function extractCompactEdits(editsVal: unknown): Array<{ path: string }> {
  let editsArr: unknown[] | undefined = Array.isArray(editsVal) ? editsVal : undefined;
  if (!editsArr && typeof editsVal === "string") {
    const trimmed = editsVal.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) editsArr = parsed;
      } catch {
        // ignore malformed edits JSON
      }
    }
  }
  if (!editsArr) return [];

  const compact: Array<{ path: string }> = [];
  for (const item of editsArr) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const p =
      rec.path ??
      rec.file ??
      rec.file_path ??
      rec.filePath ??
      rec.target ??
      rec.TargetFile ??
      rec.AbsolutePath;
    if (typeof p === "string" && p.trim()) {
      compact.push({ path: p.trim() });
    }
  }
  return compact;
}

/**
 * 裁剪工具调用参数 JSON，消除与 rawCommand/primaryTarget 重复及大块文件正文冗余。
 * 保留多文件 co-edit（apply_patch / edits[]）与 file_read 切片定位字段，确保 DAG 与耗能审计无损。
 */
export function compactArgsJsonForStorage(
  actionKind: ActionKind,
  rawToolName: string,
  args: unknown,
  rawCommand?: string,
  primaryTarget?: string,
): string | undefined {
  if (args == null) return undefined;

  if (actionKind === "exec") {
    if (rawCommand && rawCommand.trim()) {
      return undefined;
    }
    try {
      const serialized = typeof args === "string" ? args : JSON.stringify(args);
      return capString(serialized, 1024);
    } catch {
      return undefined;
    }
  }

  if (actionKind === "file_mutate") {
    let obj: Record<string, unknown> | undefined;
    if (typeof args === "string") {
      obj = tryParseJsonObj(args);
      if (!obj) {
        return extractApplyPatchHeaders(args);
      }
    } else if (typeof args === "object" && !Array.isArray(args)) {
      obj = args as Record<string, unknown>;
    }

    if (!obj) {
      return undefined;
    }

    if (
      rawToolName.toLowerCase() === "apply_patch" &&
      typeof obj.patch === "string"
    ) {
      return extractApplyPatchHeaders(obj.patch);
    }

    const compactEdits = extractCompactEdits(obj.edits);
    const distinctEditPaths = new Set(compactEdits.map((e) => e.path));
    if (distinctEditPaths.size >= 2) {
      return capString(JSON.stringify({ edits: compactEdits }), 512);
    }

    if (primaryTarget && primaryTarget.trim()) {
      return undefined;
    }

    const compactObj: Record<string, unknown> = {};
    for (const key of LIGHTWEIGHT_MUTATE_KEYS) {
      if (obj[key] !== undefined && obj[key] !== null) {
        compactObj[key] = obj[key];
      }
    }
    if (compactEdits.length > 0) {
      compactObj.edits = compactEdits;
    }
    if (Object.keys(compactObj).length === 0) {
      return undefined;
    }
    try {
      return capString(JSON.stringify(compactObj), 512);
    } catch {
      return undefined;
    }
  }

  try {
    const serialized = typeof args === "string" ? args : JSON.stringify(args);
    return capString(serialized, 1024);
  } catch {
    return undefined;
  }
}

export function buildToolInvocation(params: {
  sessionId: string;
  turnId: string;
  toolCallId: string;
  seq: number;
  timestamp: number;
  rawToolName: string;
  args: unknown;
}): ToolInvocation {
  const { toolName, actionKind } = normalizeTool(params.rawToolName);
  const argsObj =
    params.args && typeof params.args === "object"
      ? (params.args as Record<string, unknown>)
      : typeof params.args === "string"
        ? tryParseJsonObj(params.args)
        : undefined;

  let rawCommand: string | undefined;
  let cmdSkeleton: string | undefined;
  let primaryTarget: string | undefined;

  if (actionKind === "exec") {
    const cmdVal =
      argsObj?.command ??
      argsObj?.cmd ??
      argsObj?.CommandLine ??
      argsObj?.script ??
      (typeof params.args === "string" ? params.args : undefined);
    if (typeof cmdVal === "string" && cmdVal.trim()) {
      rawCommand = capString(cmdVal.trim(), 8192);
      cmdSkeleton = toCommandSkeleton(rawCommand!);
    }
  } else if (actionKind === "file_read" || actionKind === "file_mutate") {
    const p =
      argsObj?.file_path ??
      argsObj?.path ??
      argsObj?.TargetFile ??
      argsObj?.AbsolutePath ??
      argsObj?.notebook_path;
    if (typeof p === "string" && p.trim()) {
      primaryTarget = p.trim();
    } else if (
      params.rawToolName.toLowerCase() === "apply_patch" &&
      typeof params.args === "string"
    ) {
      const m = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)/.exec(params.args);
      if (m) primaryTarget = m[1].trim();
    }
  } else if (actionKind === "search") {
    const t =
      argsObj?.pattern ??
      argsObj?.query ??
      argsObj?.path ??
      argsObj?.SearchPath ??
      argsObj?.Pattern;
    if (typeof t === "string" && t.trim()) {
      primaryTarget = capString(t.trim(), 512);
    }
  } else if (actionKind === "mcp") {
    if (typeof argsObj?.server === "string") {
      primaryTarget = argsObj.server;
    } else if (params.rawToolName.toLowerCase().startsWith("mcp__")) {
      const parts = params.rawToolName.split("__");
      primaryTarget = parts[1] ?? params.rawToolName;
    } else if (typeof argsObj?.tool === "string") {
      primaryTarget = argsObj.tool.split(/[_-]/)[0];
    }
  } else if (actionKind === "skill") {
    if (typeof argsObj?.skill === "string") primaryTarget = argsObj.skill;
    else if (typeof argsObj?.name === "string") primaryTarget = argsObj.name;
    else if (params.rawToolName.toLowerCase().startsWith("skill:")) {
      primaryTarget = params.rawToolName.slice(6);
    }
  }

  const argsJson = compactArgsJsonForStorage(
    actionKind as ActionKind,
    params.rawToolName,
    params.args,
    rawCommand,
    primaryTarget,
  );

  return {
    invocationId: `${params.sessionId}:${params.toolCallId}`,
    sessionId: params.sessionId,
    turnId: params.turnId,
    seq: params.seq,
    timestamp: params.timestamp,
    toolName,
    rawToolName: params.rawToolName,
    actionKind: actionKind as ActionKind,
    rawCommand,
    cmdSkeleton,
    primaryTarget,
    argsJson,
    isError: -1,
  };
}

export function closeToolInvocation(
  inv: ToolInvocation,
  res: {
    timestamp: number;
    isError: boolean;
    exitCode?: number;
    errorText?: string;
    durationMs?: number;
    resultBytes?: number;
  },
): void {
  inv.isError = res.isError ? 1 : 0;
  if (res.exitCode != null) inv.exitCode = res.exitCode;
  inv.durationMs =
    res.durationMs ?? Math.max(0, res.timestamp - inv.timestamp);
  if (res.resultBytes != null) inv.resultBytes = res.resultBytes;

  if (res.isError && res.errorText) {
    inv.errorSnippet = capString(res.errorText.trim(), 1024);
    const fp = toErrorFingerprint(
      inv.toolName,
      inv.cmdSkeleton ?? "",
      inv.errorSnippet ?? "",
    );
    if (fp) inv.errorFingerprint = fp;
  }
}

export function extractExitCodeFromText(text: string): number | undefined {
  const m = /(?:exit(?:ed with)? code|status)[:\s]+(-?\d+)/i.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

export function tryParseJsonObj(s: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseTimestamp(ts: unknown, fallback: number): number {
  if (typeof ts === "number" && Number.isFinite(ts)) {
    return ts < 1e12 ? ts * 1000 : ts;
  }
  if (typeof ts === "string") {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}
