/**
 * 领域模型 · 命令骨架归一化与错误指纹提取（纯函数，零 IO）
 */
import { sha1Hex } from "./hash.js";
import type { ActionKind } from "./trace.js";

const PATH_EXT_RE = /\.([A-Za-z0-9]{1,10})$/;

function formatPathToken(rawPath: string): string {
  // Trim trailing punctuation that might cling to path
  const cleaned = rawPath.replace(/[),;:]+$/, "");
  const base = cleaned.split("/").pop() ?? "";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0) {
    const m = PATH_EXT_RE.exec(base);
    if (m) {
      return `<PATH:.${m[1]}>`;
    }
  }
  return "<PATH>";
}

function normalizeQuotedStrings(input: string): string {
  let out = "";
  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i];
    if (ch !== '"' && ch !== "'") {
      out += ch;
      i += 1;
      continue;
    }
    const quote = ch;
    let j = i + 1;
    let closed = false;
    while (j < n) {
      const c = input[j];
      if (c === "\\" && j + 1 < n) {
        j += 2;
        continue;
      }
      if (c === quote) {
        closed = true;
        break;
      }
      j += 1;
    }
    if (!closed) {
      // Unmatched quote: emit literally in O(1) without backtracking
      out += ch;
      i += 1;
      continue;
    }
    const inner = input.slice(i + 1, j);
    const trimmed = inner.trim();
    if (trimmed.startsWith("/") || trimmed.startsWith("~/")) {
      out += formatPathToken(trimmed);
    } else if (inner.length > 24) {
      out += "<STR>";
    } else {
      out += input.slice(i, j + 1);
    }
    i = j + 1;
  }
  return out;
}

function collapseHeredocs(rawCmd: string): string {
  if (!rawCmd.includes("<<")) return rawCmd;
  const lines = rawCmd.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (!m || !m[2]) {
      out.push(line);
      continue;
    }
    const delim = m[2];
    let endIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j]!.trim() === delim) {
        endIdx = j;
        break;
      }
    }
    if (endIdx > i) {
      out.push(line.replace(m[0], `<<${delim} <HEREDOC>`));
      i = endIdx;
    } else {
      out.push(line);
    }
  }
  return out.join("\n");
}

function normalizeSegment(seg: string): string {
  let s = seg.trim();
  if (!s) return "";

  // 1. Strip leading env var assignments: FOO=bar cmd ... -> FOO=<VAL> cmd ...
  // Handle repeated leading VAR=val prefixes
  s = s.replace(
    /^((?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+)/,
    (match) =>
      match.replace(
        /([A-Za-z_][A-Za-z0-9_]*)=(?:"[^"]*"|'[^']*'|\S+)/g,
        "$1=<VAL>",
      ),
  );

  // 2. Quoted strings (O(N) linear scan, immune to ReDoS on unmatched quotes)
  s = normalizeQuotedStrings(s);

  // 3. Protect URLs from path normalization, collapse long URLs or leave scheme+host
  // Actually normalize URL path/query if very long or just replace URLs after preserving host
  const urlPlaceholders: string[] = [];
  s = s.replace(/https?:\/\/[^\s"'`]+/g, (url) => {
    const idx = urlPlaceholders.length;
    // Strip UUID/hash/ts inside URL query/path
    const normUrl = url
      .replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, "<HASH>")
      .replace(/\b[0-9a-fA-F]{40,}\b/g, "<HASH>");
    urlPlaceholders.push(normUrl);
    return `__URL_PH_${idx}__`;
  });

  // 4. Absolute paths: /... or ~/... preceded by start, whitespace, '=', ':', '('
  s = s.replace(/(^|[\s=:(])((?:\/|~\/)[^\s"'`|;&)]+)/g, (_m, lead: string, p: string) => {
    return `${lead}${formatPathToken(p)}`;
  });

  // 5. ISO dates / timestamps & 10/13-digit epoch timestamps (before hex/hash!)
  s = s.replace(
    /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?\b/g,
    "<TS>",
  );
  s = s.replace(/\b1[5-9]\d{8}(?:\d{3})?\b/g, "<TS>");

  // 6. SemVer (e.g. v1.2.3-beta.1, 1.2.3)
  s = s.replace(/\bv?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/g, "<VER>");

  // 7. UUIDs
  s = s.replace(
    /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
    "<HASH>",
  );

  // 8. 40+ hex SHAs, or 8-39 mixed hex tokens containing both a digit and hex letter
  s = s.replace(/\b[0-9a-fA-F]{8,}\b/g, (tok) => {
    if (tok.length >= 32 || (/\d/.test(tok) && /[a-fA-F]/.test(tok))) {
      return "<HASH>";
    }
    return tok;
  });

  // Restore URLs
  s = s.replace(/__URL_PH_(\d+)__/g, (_m, i) => urlPlaceholders[Number(i)] ?? "<URL>");

  return s.replace(/\s+/g, " ").trim();
}

/**
 * 将原始 shell 命令归一化为稳定意图骨架。
 * 保留文件扩展名（如 <PATH:.app>），剥离 UUID / SHA / SemVer / 时间戳 / 长引号串。
 */
export function toCommandSkeleton(rawCmd: string): string {
  if (!rawCmd) return "";

  // Collapse heredocs (O(N) linear) to avoid inline script bodies bloating skeletons
  let pre = collapseHeredocs(rawCmd);
  if (pre.length > 4096) {
    pre = pre.slice(0, 4096);
  }

  // Drop full-line shell comments before collapsing newlines
  pre = pre
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => !l.trimStart().startsWith("#"))
    .join(" ");

  const collapsed = pre.replace(/\\\s+/g, " ").replace(/\s+/g, " ").trim();
  if (!collapsed) return "";

  // Split by shell chain operators outside quotes
  const parts: string[] = [];
  let buf = "";
  let quote: string | null = null;
  for (let i = 0; i < collapsed.length; i++) {
    const ch = collapsed[i];
    if (quote) {
      buf += ch;
      if (ch === "\\" && i + 1 < collapsed.length) {
        buf += collapsed[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    const two = collapsed.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      parts.push(normalizeSegment(buf));
      parts.push(two);
      buf = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|") {
      parts.push(normalizeSegment(buf));
      parts.push(ch);
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) {
    parts.push(normalizeSegment(buf));
  }

  return parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

/** 提取命令骨架的稳定前缀（跳过 cd/pushd/export/环境变量赋值，保留 -m module 等子目标） */
export function commandPrefix(cmdSkeleton: string): string {
  if (!cmdSkeleton) return "";
  const segments = cmdSkeleton.split(/\s*(?:&&|\|\||;|\|)\s*/).filter(Boolean);
  for (const seg of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    const nonEnv: string[] = [];
    for (const t of tokens) {
      if (nonEnv.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;
      nonEnv.push(t);
      if (nonEnv.length >= 3) break;
    }
    if (nonEnv.length === 0) continue;
    const head = nonEnv[0];
    // Skip directory-change / env setup prelude segments when a real command follows
    if (
      (head === "cd" || head === "pushd" || head === "export" || head === "set") &&
      segments.length > 1
    ) {
      continue;
    }
    if (nonEnv.length >= 3 && nonEnv[1] === "-m") {
      return `${nonEnv[0]} -m ${nonEnv[2]}`;
    }
    if (nonEnv.length >= 2 && nonEnv[1].startsWith("-")) {
      return nonEnv[0];
    }
    return nonEnv.slice(0, 2).join(" ");
  }
  return "";
}

const BOILERPLATE_ERROR_RE =
  /^(?:traceback \(most recent call last\):|file\s+"[^"]+",\s+line\s+\d+.*|command exited with code\s+-?\d+|exit(?:ed with)? code[:\s]+-?\d+|\(no output\)|during handling of the above exception.*|the above exception was the direct cause.*|\^+)$/i;

const EXCEPTION_HEAD_RE = /^[A-Z][A-Za-z0-9_]*(?:Error|Exception|Failure)\b/;

const ERROR_PRIORITY_RE =
  /\b(error|exception|fatal|err!|cannot|failed|denied|not found|enoent|eacces|permission|timeout|panic|syntaxerror|typeerror|referenceerror|command not found|no such file)\b/i;

function normalizeErrorLine(line: string): string {
  return line
    .trim()
    .replace(/https?:\/\/[^\s]+/g, "<URL>")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?\b/g, "<TS>")
    .replace(/\b1[5-9]\d{8}(?:\d{3})?\b/g, "<TS>")
    .replace(/\b0x[0-9a-fA-F]+\b/g, "<ADDR>")
    .replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, "<HASH>")
    .replace(/(?:^|[\s(:="'])(?:\/|~\/)[^\s"'`:)]+/g, (m) => {
      const lead = /^[\s(:="']/.test(m) ? m[0] : "";
      return `${lead}<PATH>`;
    })
    .replace(/:\d+(?::\d+)?/g, ":N")
    .replace(/\bline\s+\d+\b/gi, "line N")
    .replace(/\b[0-9a-fA-F]{8,}\b/g, (t) =>
      t.length >= 32 || (/\d/.test(t) && /[a-fA-F]/.test(t)) ? "<HASH>" : t,
    )
    .replace(/\b\d+\b/g, "<N>")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .trim();
}

/**
 * 提取稳定错误指纹（sha1 前 12 位）。
 * 跳过 Python Traceback 样板头、File/line 栈帧与裸 Exit code / (no output)；
 * 多行堆栈优先从尾部向上提取真实异常行。无实质报错信息时返回 ""。
 */
export function toErrorFingerprint(
  toolName: string,
  cmdSkeleton: string,
  errorText: string,
): string {
  if (!errorText || !errorText.trim()) return "";

  const substantial = errorText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length > 0 &&
        !/^[-=_*#]{3,}$/.test(l) &&
        !BOILERPLATE_ERROR_RE.test(l),
    );

  if (substantial.length === 0) return "";

  // Walk from tail upward for real exception classes (Python/JVM/JS stacktraces)
  const tailExceptions: string[] = [];
  for (let i = substantial.length - 1; i >= 0; i--) {
    if (EXCEPTION_HEAD_RE.test(substantial[i])) {
      tailExceptions.unshift(substantial[i]);
      if (tailExceptions.length >= 2) break;
    }
  }

  let picked: string[];
  if (tailExceptions.length > 0) {
    picked = tailExceptions;
  } else {
    const priority = substantial.filter((l) => ERROR_PRIORITY_RE.test(l));
    picked = (priority.length > 0 ? priority : substantial).slice(0, 2);
  }

  const normalizedLines = picked.map(normalizeErrorLine).filter(Boolean).join("\n");
  if (!normalizedLines) return "";

  const prefix = commandPrefix(cmdSkeleton);
  return sha1Hex(`${toolName}|${prefix}|${normalizedLines}`).slice(0, 12);
}

const EXPLORATION_HEAD_CMDS = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "grep",
  "rg",
  "find",
  "echo",
  "which",
  "whereis",
  "type",
  "cd",
  "pushd",
  "popd",
  "wc",
  "less",
  "more",
  "tree",
  "stat",
  "file",
  "env",
  "printenv",
  "whoami",
  "date",
  "true",
  "false",
  "clear",
  "history",
  "ps",
  "awk",
  "cut",
  "sort",
  "uniq",
  "jq",
  "tr",
  "sleep",
  "dirname",
  "basename",
  "realpath",
  "readlink",
]);

const EXPLORATION_GIT_SUBCMDS = new Set(["status", "diff", "log", "show", "branch", "remote"]);

/** 按顶层 `&&`、`||`、`;`（跳过引号与 Heredoc）拆分原子子命令（供探查/内联脚本判定） */
export function splitCommandChain(rawCmd: string): string[] {
  const pre = rawCmd
    .replace(
      /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\r?\n[\s\S]*?\r?\n\s*\2(?=\r?\n|$)/g,
      "<<$2 <HEREDOC>",
    )
    .split(/\r?\n/)
    .filter((l) => !l.trimStart().startsWith("#"))
    .join(" ")
    .trim();
  if (!pre) return [];

  const out: string[] = [];
  let buf = "";
  let quote: string | null = null;
  for (let i = 0; i < pre.length; i++) {
    const ch = pre[i];
    if (quote) {
      buf += ch;
      if (ch === "\\" && i + 1 < pre.length) {
        buf += pre[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    const two = pre.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      if (buf.trim()) out.push(buf.trim());
      buf = "";
      i++;
      continue;
    }
    if (ch === ";") {
      if (buf.trim()) out.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

export function isExplorationOnlyCommand(rawCmd: string): boolean {
  const withoutComments = rawCmd
    .split(/\r?\n/)
    .filter((l) => !l.trimStart().startsWith("#"))
    .join("\n")
    .trim();
  if (!withoutComments) return true;
  if (/(?:^|[^-2&])>{1,2}(?!\s*&)/.test(withoutComments)) return false;

  const segments = splitCommandChain(withoutComments);
  if (segments.length === 0) return true;

  let hasCommand = false;
  for (const seg of segments) {
    const pipeHead = seg.split("|")[0].trim();
    const tokens = pipeHead.split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      idx++;
    }
    if (idx >= tokens.length) continue;

    const cmd = (tokens[idx] ?? "").split("/").pop() ?? "";
    if (!cmd) continue;
    hasCommand = true;
    const sub = tokens[idx + 1] ?? "";
    if (cmd === "export" || cmd === "set" || cmd === "unset") continue;
    if (cmd === "sed") {
      const hasInPlace = tokens
        .slice(idx + 1)
        .some((t) => t === "--in-place" || /^-[^-]*i/.test(t));
      if (!hasInPlace) continue;
      return false;
    }
    if (cmd === "git" && EXPLORATION_GIT_SUBCMDS.has(sub)) {
      continue;
    }
    if (EXPLORATION_HEAD_CMDS.has(cmd)) {
      continue;
    }
    return false;
  }
  return hasCommand;
}

/** 检测无名内联一次性脚本（python3 -c / python3 - <<EOF / node -e 等），保留具名脚本与 -m 模块 */
export function isUnnamedInlineScript(rawCmd: string): boolean {
  const segments = splitCommandChain(rawCmd);
  if (segments.length === 0) return false;
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      idx++;
    }
    if (idx >= tokens.length) continue;
    const cmd = (tokens[idx] ?? "").split("/").pop() ?? "";
    if (cmd === "cd" || cmd === "pushd" || cmd === "export" || cmd === "set" || cmd === "unset") {
      continue;
    }
    const rest = tokens.slice(idx + 1);
    if (cmd === "python" || cmd === "python3") {
      if (rest.includes("-m")) return false;
      const hasNamedPy = rest.some((t) => !t.startsWith("-") && /\.py\b/i.test(t));
      if (hasNamedPy) return false;
      if (rest[0] === "-c" || rest[0] === "-" || rest.some((t) => t.startsWith("<<"))) {
        return true;
      }
      return false;
    }
    if (cmd === "node" || cmd === "tsx" || cmd === "ruby" || cmd === "perl") {
      if (rest.includes("-e") || rest.includes("--eval")) return true;
      return false;
    }
    return false;
  }
  return false;
}

const TRANSIENT_SLIP_TOOLS = new Set([
  "read",
  "edit",
  "write",
  "grep",
  "glob",
  "find",
  "ls",
  "subagent",
  "contact_supervisor",
  "update_goal",
  "monitor",
  "ask_question",
  "update_steps",
  "update_focus",
  "swarm",
  "read_board",
  "post_message",
  "swarm_wait",
]);

const TRANSIENT_SNIPPET_RE =
  /the user doesn't want to proceed|tool use was rejected|permission for this action was denied|requested permissions to use|interrupted by user|user rejected|cancelled by user|the assistant message that issued this call has no text/i;

/**
 * 识别低成本可自愈的 Agent 局部试错/探查噪声（用于 stats Top Error 降噪）。
 * 如：read ENOENT、edit 未匹配、grep 无命中、subagent/协作工具误用、用户拒签、无名内联脚本报错。
 */
export function isTransientAgentSlip(
  toolName: string,
  rawCommand?: string | null,
  errorSnippet?: string | null,
  actionKind?: ActionKind | string,
): boolean {
  if (
    actionKind === "file_read" ||
    actionKind === "file_mutate" ||
    actionKind === "search"
  ) {
    return true;
  }
  if (TRANSIENT_SLIP_TOOLS.has(toolName.toLowerCase())) {
    return true;
  }
  if (errorSnippet && TRANSIENT_SNIPPET_RE.test(errorSnippet)) {
    return true;
  }
  if (rawCommand) {
    if (isExplorationOnlyCommand(rawCommand)) return true;
    if (isUnnamedInlineScript(rawCommand)) return true;
  }
  return false;
}
