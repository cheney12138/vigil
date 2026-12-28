import type { ActionCategory } from './types.js';

/**
 * Deterministic action classification (Layer 1 helper).
 *
 * Pure functions only: no I/O, no clocks, no randomness. The same tool name +
 * arguments always produce the same `ActionCategory`, which is what makes the
 * replay projection reproducible.
 */

// ---------------------------------------------------------------------------
// Tool name -> category
// ---------------------------------------------------------------------------

/** Tools whose arguments carry a shell command line instead of a file path. */
const SHELL_TOOLS: ReadonlySet<string> = new Set<string>([
  'bash',
  'sh',
  'shell',
  'zsh',
  'fish',
  'terminal',
  'console',
  'command',
  'exec',
  'exec_command',
  'run_command',
  'run_shell_command',
  'run_terminal_cmd',
  'shell_command',
  'local_shell',
  'execute_command',
  'execute_bash',
  'container_exec',
  'repl',
  'monitor',
]);

/** Explicit tool name aliases (already normalized: lowercase, `_` separated). */
const TOOL_CATEGORIES: Readonly<Record<string, ActionCategory>> = {
  // --- inspect -------------------------------------------------------------
  read: 'inspect',
  read_file: 'inspect',
  read_files: 'inspect',
  readfile: 'inspect',
  read_many_files: 'inspect',
  view: 'inspect',
  view_file: 'inspect',
  open_file: 'inspect',
  cat: 'inspect',
  head: 'inspect',
  tail: 'inspect',
  grep: 'inspect',
  search: 'inspect',
  search_files: 'inspect',
  search_workspace: 'inspect',
  codebase_search: 'inspect',
  semantic_search: 'inspect',
  file_search: 'inspect',
  find: 'inspect',
  glob: 'inspect',
  ls: 'inspect',
  list: 'inspect',
  list_dir: 'inspect',
  list_directory: 'inspect',
  list_files: 'inspect',
  tree: 'inspect',
  rg: 'inspect',
  fd: 'inspect',
  notebook_read: 'inspect',
  notebookread: 'inspect',
  todo_read: 'inspect',
  tool_search: 'inspect',
  toolsearch: 'inspect',
  view_image: 'inspect',
  viewimage: 'inspect',
  list_agents: 'inspect',
  listagents: 'inspect',
  todo_write: 'other',
  webfetch: 'other',
  web_fetch: 'other',
  websearch: 'other',
  web_search: 'other',
  fetch_url: 'other',

  // --- mutate --------------------------------------------------------------
  edit: 'mutate',
  edit_file: 'mutate',
  editfiles: 'mutate',
  multiedit: 'mutate',
  multi_edit: 'mutate',
  write: 'mutate',
  write_file: 'mutate',
  writefile: 'mutate',
  create_file: 'mutate',
  create_files: 'mutate',
  delete_file: 'mutate',
  delete_files: 'mutate',
  remove_file: 'mutate',
  move_file: 'mutate',
  rename_file: 'mutate',
  patch: 'mutate',
  patches: 'mutate',
  apply_patch: 'mutate',
  applypatch: 'mutate',
  apply_edits: 'mutate',
  apply_edit: 'mutate',
  str_replace: 'mutate',
  str_replace_editor: 'mutate',
  str_replace_based_edit_tool: 'mutate',
  replace_in_file: 'mutate',
  insert_edit_into_file: 'mutate',
  notebook_edit: 'mutate',
  notebookedit: 'mutate',

  // --- other ---------------------------------------------------------------
  task: 'other',
  agent: 'other',
  spawn_agent: 'other',
  send_input: 'other',
  close_agent: 'other',
  write_stdin: 'other',
  subagent_handback: 'other',
  subagenthandback: 'other',
  task_stop: 'other',
  taskstop: 'other',
  skill: 'other',
  thinking: 'other',
  ask_user: 'other',
  askuser: 'other',
  ask_user_question: 'other',
  askuserquestion: 'other',
  request_user_input: 'other',
  update_plan: 'other',
  enter_plan_mode: 'other',
  enterplanmode: 'other',
  exit_plan_mode: 'other',
  exitplanmode: 'other',
  plan: 'other',
  respond: 'other',
  stop: 'other',
  wait: 'other',
  sleep: 'other',
};

const TOOL_HEURISTICS: ReadonlyArray<readonly [RegExp, ActionCategory]> = [
  [/(?:verify|test|lint|typecheck|type_check|check|build|compile)/, 'verify'],
  [/(?:write|edit|patch|replace|create|delete|remove|rename|move|insert|append|apply)/, 'mutate'],
  [/(?:read|view|grep|search|list|glob|find|inspect|show|stat)/, 'inspect'],
];

function normalizeToolName(tool: string): string {
  return tool
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

function extractCommandText(args?: Record<string, unknown>): string | undefined {
  if (args === undefined || args === null) {
    return undefined;
  }
  const keys = [
    'command',
    'cmd',
    'commandLine',
    'command_line',
    'shellCommand',
    'script',
    'input',
    'text',
    'code',
    'args',
  ];
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (const item of value) {
        if (typeof item === 'string' && item.trim().length > 0) {
          parts.push(item);
        }
      }
      if (parts.length > 0) {
        if (
          parts.length >= 3 &&
          /(?:^|\/)(?:ba|z|da|k|fi)?sh$/i.test(parts[0]!) &&
          /^-[a-zA-Z]*c$/i.test(parts[1]!)
        ) {
          return parts.slice(2).join(' ');
        }
        return parts.join(' ');
      }
    }
  }
  return undefined;
}

/**
 * Classify one agent tool invocation into a coarse action category.
 *
 * Rules (priority order for shell commands): verify > mutate > probe > inspect > other.
 */
export function classifyAction(tool: string, args?: Record<string, unknown>): ActionCategory {
  const rawName = typeof tool === 'string' ? tool : '';
  const name = normalizeToolName(rawName);
  if (name.length === 0) {
    return 'other';
  }

  if (SHELL_TOOLS.has(name)) {
    return classifyCommand(extractCommandText(args));
  }

  const direct = TOOL_CATEGORIES[name];
  if (direct !== undefined) {
    return direct;
  }

  for (const [pattern, category] of TOOL_HEURISTICS) {
    if (pattern.test(name)) {
      return category;
    }
  }

  return 'other';
}

// ---------------------------------------------------------------------------
// Shell command classification
// ---------------------------------------------------------------------------

const CATEGORY_PRIORITY: Readonly<Record<ActionCategory, number>> = {
  verify: 4,
  mutate: 3,
  probe: 2,
  inspect: 1,
  other: 0,
};

const SHELL_WRAPPERS =
  /^(?:sudo|env|nohup|command|builtin|exec|nice|xcrun|stdbuf|arch|chrt|unbuffer|mise|direnv\s+exec)\b\s*/i;

const VERIFY_PATTERNS: readonly RegExp[] = [
  /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+|run-script\s+)?(?:test|tests|build|typecheck|type-check|tsc|lint|check|verify|validate|ci|e2e|unit|coverage|audit:code|fmt:check|format:check)\b/,
  /^(?:npx|pnpx|bunx|yarn\s+dlx|pnpm\s+dlx)\b.*\b(?:tsc|vitest|jest|eslint|prettier|mocha|ava|playwright|cypress|biome|oxlint|stylelint|tsup|rollup|webpack|vite\s+build|mrn-verify)\b/,
  /^(?:tsc|vitest|jest|pytest|mocha|ava|eslint|ruff|mypy|pyright|flake8|pylint|swiftlint|golangci-lint|staticcheck|shellcheck|hadolint|phpstan|psalm|phpunit|rspec|rubocop|ktlint|detekt|biome|oxlint|prettier|stylelint|checkstyle|playwright|mrn-verify)\b/,
  /^vite\s+build\b/,
  /^mcak\s+(?:dev|doctor|build|test|check|verify)\b/,
  /^swift\s+(?:build|test)\b/,
  /^swift\s+package\s+(?:test|build)\b/,
  /^swift\s+(?:package\s+)?run\b.*(?:[\w.-]*(?:check|test|tests|verify|lint))\b/,
  /^xcodebuild\b/,
  /^cargo\s+(?:build|test|check|clippy|doc|fmt(?:\s+--check)?|audit)\b/,
  /^go\s+(?:build|test|vet)\b/,
  /^(?:mvn|mvnw|\.\/mvnw|gradle|gradlew|\.\/gradlew|ant)\b/,
  /^(?:make|gmake|just|cmake|ninja|bazel|buck|scons|meson)\b/,
  /^dotnet\s+(?:build|test|format)\b/,
  /^(?:pip|pip3|python|python3|uv)\s+-m\s+(?:pytest|unittest|mypy|compileall|pyright)\b/,
  /^python3?\s+-m\s+(?:pytest|unittest|mypy|compileall)\b/,
  /^python3?\s+-m\s+json\.tool\b/,
  /^jq\s+(?:(?:-[a-z0-9]+|--[a-z-]+)\s+)*(?:-[a-z]*e[a-z]*|--exit-status|['"]?empty['"]?(?:\s|$))/,
  /^plutil\s+(?:-[a-z0-9]+\s+)*-lint\b/,
  /^xmllint\b.*\s(?:--noout|--schema|--valid)\b/,
  /^(?:yamllint|actionlint|sqlfluff)\b/,
  /^buf\s+(?:lint|breaking)\b/,
  /^helm\s+lint\b/,
  /^nginx\s+(?:[^|;&\n]*\s)?-t(?:\s|$)/,
  /^docker(?:\s+compose|-compose)(?:\s+(?:-[a-z]+|--[a-z-]+)(?:\s+\S+)?)*\s+config(?:\s|$)/,
  /^(?:bash|sh|zsh)\s+-[a-z]*n[a-z]*\b/,
  /^(?:node|bun|deno)\b.*\s--test\b/,
  /^(?:(?:bash|sh|zsh|dash|node|bun|deno|tsx|ts-node|python|python3|swift)\s+(?:--(?!eval\b)[A-Za-z0-9-]+(?:=\S+)?\s+|-(?!e\b|c\b)[A-Za-z0-9]+\s+)*)?\.?\/?(?:[\w.-]+\/)*(?:cap(?=[._-])|capture|screenshot|mrn-verify|[\w.-]*(?:regress|regression|test|tests|check|verify|lint|typecheck|type-check|spec|audit|validate|build)|(?:[\w.-]*[._-])?ci(?:[._-][\w.-]*)?)[\w.-]*\.(?:sh|bash|mjs|cjs|js|ts|py|swift)\b/,
  /^(?:bash|sh|zsh|dash)\s+(?:-(?!c\b)[A-Za-z]+\s+)*\.?\/?(?:[\w.-]+\/)*(?:cap(?=[._-])|capture|screenshot|mrn-verify|[\w.-]*(?:regress|regression|test|tests|check|verify|lint|typecheck|type-check|spec|audit|validate|build)|(?:[\w.-]*[._-])?ci(?:[._-][\w.-]*)?)[\w.-]*(?:\.(?:sh|bash|mjs|cjs|js|ts|py|swift))?\b/,
  /^(?:(?:bash|sh|zsh|dash)\s+(?:-(?!c\b)[A-Za-z]+\s+)*)?(?:\.?\/|[\w.-]+\/)(?:[\w.-]+\/)*(?:[\w.-]*(?:regress|regression|verify|check|test|tests|lint|typecheck|type-check|validate)|(?:[\w.-]*[._-])?ci(?:[._-][\w.-]*)?)\/(?:[\w.-]+\/)*[\w.-]+\.(?:sh|bash)\b/,
  /^(?:\.\/|\/)(?:[\w.-]+\/)*(?:cap(?=[._-])|capture|screenshot|mrn-verify|[\w.-]*(?:regress|regression|test|tests|check|verify|lint|typecheck|type-check|spec|audit|validate|build)|(?:[\w.-]*[._-])?ci(?:[._-][\w.-]*)?)[\w.-]*(?:\s|$)/,
];

const MUTATE_PATTERNS: readonly RegExp[] = [
  /^sed\s+(?:-[a-zA-Z]*i\b|--in-place)/,
  /^perl\s+-[a-zA-Z]*i\b/,
  /^(?:rm|rmdir|mv|cp|mkdir|touch|ln|chmod|chown|chgrp|truncate|dd|tee|install|rsync|unzip|zip|tar|gzip|gunzip|bzip2|xz|split|csplit|shred)\b/,
  /^git\s+(?:checkout|switch|reset|restore|apply|am|add|commit|stash|merge|rebase|cherry-pick|clean|rm|mv|init|clone|pull|fetch|push|tag\s+-[adm]|notes|worktree\s+add)\b/,
  /^(?:patch|git-apply)\b/,
  /^(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|rm|uninstall|link|update|upgrade|dedupe|prune|patch)\b/,
  /^(?:pip|pip3|poetry|uv|gem|brew|cargo|go|apt|apt-get|yum|dnf|apk|conda)\s+(?:install|add|remove|update|upgrade|uninstall|get|prune)\b/,
  /^chmod\s+/,
  /^python3?\s+-c\b.*\bopen\(/,
  /^node\s+-e\b.*(?:writeFile|appendFile|unlink|rename)/,
];

const PROBE_PATTERNS: readonly RegExp[] = [
  /^(?:sample|instruments|xctrace|spindump|fs_usage|dtrace|leaks|vmmap|heap|footprint|purge|sc_usage|cpu_profiler)\b/,
  /^log\s+(?:show|stream|collect)\b/,
  /^(?:curl|wget|http|https|ping|nc|netstat|lsof|ss|dig|nslookup|host|traceroute|nmap)\b/,
  /^(?:ps|top|htop|vm_stat|iostat|iotop|mpstat|uptime|powermetrics|pmset|system_profiler|mysql|psql|redis-cli|sqlite3)\b/,
  /^(?:node|python|python3|ruby|perl|deno|bun|tsx|ts-node|swift|osascript|php|lua|java|kotlin)\s+(?:--?[A-Za-z0-9-]+(?:=\S+)?\s+)*(?!--version\b|--help\b|-v\s|-\?\s)\S+/,
  /^(?:open|osascript)\b/,
  /^swift\s+(?:run|package\s+run)\b/,
  /^cargo\s+run\b/,
  /^go\s+run\b/,
  /^dotnet\s+run\b/,
  /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview|watch|repro|reproduce)\b/,
  /^(?:bash|sh|zsh|dash)\s+[\w./-]+\.(?:sh|bash)\b/,
  /^\.\/[\w./-]+$/,
];

const INSPECT_PATTERNS: readonly RegExp[] = [
  /^(?:ls|ll|la|cat|head|tail|less|more|most|bat|wc|pwd|echo|printf|which|type|file|stat|du|df|basename|dirname|realpath|readlink|cd|export|env|printenv|sort|uniq|cut|awk|jq|yq|column|xxd|hexdump|od|md5|md5sum|shasum|sha1sum|sha256sum|diff|cmp|tr|fmt|nl|whoami|id|date|uname|sw_vers|hostname|man|help|locale|tty|cal)\b/,
  /^(?:rg|ripgrep|grep|egrep|fgrep|ag|ack|find|fd|fdfind|tree|locate|mdfind|plutil|defaults\s+read)\b/,
  /^sed\s+-n\b/,
  /^git\s+(?:status|diff|log|show|branch|blame|rev-parse|ls-files|ls-tree|remote|describe|shortlog|reflog|config|grep|cat-file|name-rev|tag\s*$|tag\s+-l|tag\s+--list|show-ref|for-each-ref|count-objects|fsck)\b/,
  /^(?:npm|pnpm|yarn|bun)\s+(?:list|ls|why|info|view|outdated|--version|-v|root|bin|config\s+get)\b/,
  /^(?:node|python|python3|swift|tsc|npx|deno|bun|java|go|cargo)\s+(?:--version|-version|-v|--help|-h)\b/,
  /^cat\s+\/dev\/null\b/,
];

const INSPECT_LOOSE_PATTERNS: readonly RegExp[] = [
  /(?:^|\s)--(?:version|help)\b/,
  /(?:^|\s)-(?:v|h)\s*$/,
  /^(?:git)\s+\S+\s+--(?:stat|name-only|name-status|porcelain|oneline)\b/,
];

/** Split a shell command on `&&`, `||`, `;`, `|`, `&` and newlines, respecting quotes. */
function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let buffer = '';
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;

  const flush = (): void => {
    const trimmed = buffer.trim();
    if (trimmed.length > 0) {
      segments.push(trimmed);
    }
    buffer = '';
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (escaped) {
      buffer += char;
      escaped = false;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      buffer += char;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      buffer += char;
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      buffer += char;
      continue;
    }
    if (char === '\n' || char === ';') {
      flush();
      continue;
    }
    if (char === '&') {
      const next = command[index + 1];
      flush();
      if (next === '&') {
        index += 1;
      }
      continue;
    }
    if (char === '|') {
      const next = command[index + 1];
      flush();
      if (next === '|') {
        index += 1;
      }
      continue;
    }
    buffer += char;
  }
  flush();
  return segments;
}

/** Strip single/double quoted strings so arrows or `>` inside expressions don't trigger redirect detection. */
function stripQuotedLiterals(segment: string): string {
  return segment
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

/** Detect `> file` / `>> file` writes that target real files (ignoring `/dev/null`, `/tmp/`, fd dup, `->`, `=>`, `>=`). */
function hasFileRedirect(segment: string): boolean {
  const unquoted = stripQuotedLiterals(segment);
  const redirect = /(?:^|[^\d&\-=])>>?\s*([^\s;&|)`=]+)/g;
  let match = redirect.exec(unquoted);
  while (match !== null) {
    const target = (match[1] ?? '').toLowerCase();
    if (
      target.length > 0 &&
      target !== '/dev/null' &&
      !target.startsWith('&') &&
      !target.startsWith('/tmp/') &&
      !target.startsWith('/private/tmp/')
    ) {
      return true;
    }
    match = redirect.exec(unquoted);
  }
  return false;
}

function matchesAny(value: string, patterns: readonly RegExp[]): boolean {
  for (const pattern of patterns) {
    if (pattern.test(value)) {
      return true;
    }
  }
  return false;
}

/** Strip wrappers / env assignments / prompt noise from one command segment. */
function stripSegmentPrefix(raw: string): { text: string; timed: boolean } {
  let text = raw.trim();
  let timed = false;
  for (let guard = 0; guard < 16; guard += 1) {
    const before = text;
    text = text.replace(/^[({!\s]+/, '').trim();
    text = text.replace(/^[$#>]\s+/, '').trim();
    if (/^(?:\/usr\/bin\/)?time(?:\s+-[a-zA-Z]+)*\s+/i.test(text)) {
      timed = true;
      text = text.replace(/^(?:\/usr\/bin\/)?time(?:\s+-[a-zA-Z]+)*\s+/i, '').trim();
    }
    text = text.replace(SHELL_WRAPPERS, '').trim();
    text = text.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '').trim();
    if (text === before) {
      break;
    }
  }
  return { text, timed };
}

function classifySegment(rawSegment: string): ActionCategory {
  const { text, timed } = stripSegmentPrefix(rawSegment);
  if (text.length === 0) {
    return 'other';
  }
  const lowered = text.toLowerCase();

  if (matchesAny(lowered, VERIFY_PATTERNS)) {
    return 'verify';
  }
  if (matchesAny(lowered, MUTATE_PATTERNS) || hasFileRedirect(text)) {
    return 'mutate';
  }
  if (timed || matchesAny(lowered, PROBE_PATTERNS)) {
    return 'probe';
  }
  if (matchesAny(lowered, INSPECT_PATTERNS) || matchesAny(lowered, INSPECT_LOOSE_PATTERNS)) {
    return 'inspect';
  }
  if (/^time\s*$/i.test(lowered)) {
    return 'probe';
  }
  return 'other';
}

/** Classify a raw shell command line (exported through `classifyAction` for shell tools). */
function classifyCommand(command: string | undefined): ActionCategory {
  if (command === undefined || command.trim().length === 0) {
    return 'other';
  }
  const withoutShebang = command.replace(/^\s*#![^\n]*\n/, '');
  const segments = splitCommandSegments(withoutShebang);
  if (segments.length === 0) {
    return 'other';
  }

  let best: ActionCategory = 'other';
  for (const segment of segments) {
    const category = classifySegment(segment);
    if (CATEGORY_PRIORITY[category] > CATEGORY_PRIORITY[best]) {
      best = category;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Error fingerprint normalization
// ---------------------------------------------------------------------------

const ANSI_ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]/g;
const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:z|[+-]\d{2}:?\d{2})?/g;
const CLOCK_TIMESTAMP = /\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g;
const EPOCH_TIMESTAMP = /\b(?:1[6-9]\d{11}|1[6-9]\d{8})\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_ADDRESS = /\b0x[0-9a-f]+\b/gi;
const LONG_HEX = /\b[0-9a-f]{12,}\b/gi;
const TEMP_PATH = /\/(?:var\/folders|tmp|private\/tmp|private\/var\/folders)\/[^\s:,'")]+/gi;
const FILE_PATH =
  /(?:\b[a-z]:)?(?:\.{0,2}\/|\/)?(?:[\w.@+~-]+\/)+[\w.@+~-]+\.[a-z0-9]{1,10}(?::\d+(?::\d+)?)?/gi;
const LINE_COL = /(?::\d+){1,2}\b/g;
const LINE_WORD = /\bline\s+\d+/gi;
const COL_WORD = /\bcol(?:umn)?\s+\d+/gi;
const LONG_NUMBER = /\b\d{4,}\b/g;
const ANY_NUMBER = /\b\d+\b/g;
/**
 * Log-line prefixes (`<ts> ERROR worker=3 pid=…`) carry no root-cause signal.
 * Repeatedly eats them so `2026-… ERROR 0xdeadbeef uuid=… ENOENT: …` collapses
 * onto the same fingerprint as a bare `ENOENT: …` line.
 */
const LOG_PREFIX =
  /^(?:(?:<ts>|<addr>|<uuid>|<hash>|<tmp>)|(?:error|err|warn|warning|info|debug|trace|fatal|critical|notice|verbose)|(?:[a-z_][a-z0-9_.-]*=(?:"[^"]*"|'[^']*'|<\w+>|\S*))|[\s:;,\-[\](){}|]+)+/i;
const ERROR_KEYWORDS =
  /(error|exception|fail|fatal|panic|cannot|can't|unable|refused|denied|not found|no such|undefined|unexpected|invalid|timeout|abort|crash|warn|traceback|errno|enoent)/i;
const GENERIC_TEST_HEADER_LINE =
  /^(?:fail|error)\s+\S+\.(?:test|spec)\.[a-z0-9]+$|^test files\s+\d+\s+failed\b|^tests\s+\d+\s+failed\b/i;
const SPECIFIC_ERROR_LINE =
  /\berror\s+ts\d{3,5}\b|\b(?:assertionerror|typeerror|syntaxerror|referenceerror|rangeerror)\b|^[×✕●✗❯]\s|\bexpected\b.+\b(?:to\s+(?:equal|be|match|contain|have|throw)|received)\b/i;

const AGY_SANDBOX_BOILERPLATE =
  /there were sandbox errors that may or may not be related to the failure\.[\s\S]*?explicit user permission\.?\s*/gi;
const COMMAND_EXITED_PREFIX = /^\s*command exited with code \d+\.?\s*/i;
const COMMAND_OUTPUT_PREFIX = /^\s*command output:\s*/i;

function isBoilerplateWrapperLine(line: string): boolean {
  return (
    /^command exited with code \d+\.?$/i.test(line) ||
    /^there were sandbox errors\b/i.test(line) ||
    /^if you think the failure is because of running in the sandbox\b/i.test(line) ||
    /^command output:?$/i.test(line) ||
    /^(?:created|completed) at:/i.test(line)
  );
}

/** Last path segment of `a/b/c.ts:12:5` -> `c.ts`. */
function basenameOf(matchText: string): string {
  const withoutLines = matchText.replace(/(?::\d+)+$/, '');
  const parts = withoutLines.split(/[\\/]/);
  const last = parts[parts.length - 1];
  return last !== undefined && last.length > 0 ? last : matchText;
}

/**
 * Normalize an error string into a short, stable fingerprint so that repeated
 * failures of the same root cause collapse onto one comparable key.
 *
 * Strips: ANSI color, timestamps, UUIDs, memory addresses, temp paths, file
 * path prefixes (basename only), line/column numbers and bare numbers.
 */
export function normalizeErrorFingerprint(text: string): string {
  if (typeof text !== 'string') {
    return '';
  }
  const ansiStripped = text.replace(ANSI_ESCAPE, ' ');
  const withoutSandbox = ansiStripped.replace(AGY_SANDBOX_BOILERPLATE, '\n');
  const afterSandbox = withoutSandbox.trim().length > 0 ? withoutSandbox : ansiStripped;
  const withoutExitPrefix = afterSandbox
    .replace(COMMAND_EXITED_PREFIX, '')
    .replace(COMMAND_OUTPUT_PREFIX, '');
  const exitPrefixCandidateLines = withoutExitPrefix
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !isBoilerplateWrapperLine(line));
  const cleaned = exitPrefixCandidateLines.length > 0 ? withoutExitPrefix : afterSandbox;
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return '';
  }

  const meaningfulLines = lines.filter((line) => !isBoilerplateWrapperLine(line));
  const candidateLines =
    meaningfulLines.length > 0
      ? meaningfulLines
      : lines.filter((line) => /^command exited with code \d+/i.test(line));
  const fallbackLines = candidateLines.length > 0 ? candidateLines : lines;
  const specificLines = fallbackLines.filter((line) => !GENERIC_TEST_HEADER_LINE.test(line));
  const head =
    specificLines.find((line) => SPECIFIC_ERROR_LINE.test(line)) ??
    specificLines.find((line) => ERROR_KEYWORDS.test(line)) ??
    fallbackLines.find((line) => ERROR_KEYWORDS.test(line)) ??
    fallbackLines[0]!;
  let value = head.toLowerCase();

  value = value.replace(ISO_TIMESTAMP, '<ts>');
  value = value.replace(EPOCH_TIMESTAMP, '<ts>');
  value = value.replace(TEMP_PATH, '<tmp>');
  value = value.replace(UUID, '<uuid>');
  value = value.replace(HEX_ADDRESS, '<addr>');
  value = value.replace(LONG_HEX, '<hash>');
  value = value.replace(CLOCK_TIMESTAMP, '<ts>');
  value = value.replace(FILE_PATH, (match) => basenameOf(match));
  value = value.replace(LINE_WORD, 'line <n>');
  value = value.replace(COL_WORD, 'col <n>');
  value = value.replace(LINE_COL, '');
  value = value.replace(/^[\s\w$.]*?parse\s+(?:error|exception)\s*/i, '').trim();
  value = value.replace(/^[a-z]*error\s*[:|-]?\s*/, '').trim();
  value = value.replace(/^exception\s*[:|-]?\s*/, '').trim();
  value = value.replace(LONG_NUMBER, '<n>');
  value = value.replace(ANY_NUMBER, '<n>');
  value = value.replace(/[\u2018\u2019\u201c\u201d]/g, "'");
  value = value.replace(/\s+/g, ' ').trim();
  value = value.replace(LOG_PREFIX, '').trim();
  value = value.replace(/[\s:;,._-]+$/, '').trim();

  if (value.length === 0) {
    return '';
  }
  return value.length > 96 ? `${value.slice(0, 93).trimEnd()}...` : value;
}

// ---------------------------------------------------------------------------
// Sandbox vs. hard compile/syntax error classification
// ---------------------------------------------------------------------------

const HARD_COMPILE_OR_SYNTAX_PATTERNS: readonly RegExp[] = [
  /\berror\s+TS\d{3,5}:/i,
  /\bTS\d{4,5}:\s/,
  /\.(?:swift|c|cc|cpp|m|mm|h|hpp|rs|go|java|kt):\d+(?::\d+)?:\s*error:/i,
  /\berror\[E\d{4}\]:/,
  /\b(?:SyntaxError|IndentationError|ParseError|CompileError)\b/,
  /\blinker command failed\b/i,
  /\bUndefined symbols for architecture\b/i,
  /\bcannot find (?:type|module|symbol)\b/i,
];

const SANDBOX_BLOCKED_PATTERNS: readonly RegExp[] = [
  /there were sandbox errors that may or may not be related to the failure/i,
  /if you think the failure is because of running in the sandbox/i,
  /\b(?:connect|listen|bind)\s+EPERM\b/i,
  /\boperation not permitted\b/i,
  /\bsandbox[- ]exec\b/i,
  /\bnot permitted in sandbox\b/i,
  /\berrSecInteractionNotAllowed\b/i,
  /\bRead-only file system\b/i,
];

/**
 * Returns `true` when output contains unambiguous compiler, typechecker, syntax,
 * parse, or linker errors. Used so real code errors are never downgraded to
 * sandbox-blocked warnings even when wrapped in AGY sandbox boilerplate.
 */
export function hasHardCompileOrSyntaxError(text: string | undefined): boolean {
  if (text === undefined || text.trim().length === 0) {
    return false;
  }
  return HARD_COMPILE_OR_SYNTAX_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Returns `true` when failure output reflects sandbox or OS permission restrictions
 * (EPERM, sandbox-exec, read-only FS, errSecInteractionNotAllowed, AGY sandbox notice)
 * and contains NO hard compiler/type/syntax/linker errors.
 */
export function isSandboxBlockedFailure(text: string | undefined): boolean {
  if (text === undefined || text.trim().length === 0) {
    return false;
  }
  if (hasHardCompileOrSyntaxError(text)) {
    return false;
  }
  return SANDBOX_BLOCKED_PATTERNS.some((pattern) => pattern.test(text));
}
