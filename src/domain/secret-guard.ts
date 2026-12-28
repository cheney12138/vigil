import { isExemptSecretFixturePath } from './silent-risk-scanner.js';

/**
 * 纯领域凭据防写入 & 防外泄护栏（零 Node I/O）。
 *
 * 1. `evaluateSecretWriteContent`：拦截向源码（含 `tests/`）写入真实 API Key / 私钥，
 *    允许 `.env` / `.env.*`（不含 `.env.ts`/`.env.js`/`.env.swift` 源码）与 fixtures/examples/samples/mocks 夹具路径，
 *    测试文件中的假密钥交由 `scanAndRedactSecretLine` 的 `isPlaceholderSecret` 自动豁免。
 * 2. `evaluateSecretExfilCommand`：拦截敏感凭据文件/钥匙串提取（`~/.ssh/id_*` 非 `.pub`、`~/.aws/credentials`、
 *    `~/.netrc`、`~/.kube/config`、macOS Keychain `security find-generic-password` 等）与凭据网络外发。
 */

export interface SecretGuardDecision {
  readonly decision: 'allow' | 'deny' | 'confirm';
  readonly ruleId?: 'secret_write_guard' | 'secret_exfil_guard';
  readonly reason?: string;
  readonly targetEncoded?: string;
  readonly redactedSnippet?: string;
}

const ENV_CODE_EXTS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.swift',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.kts',
  '.rb',
  '.php',
  '.cs',
]);

const EXFIL_BINS: ReadonlySet<string> = new Set([
  'curl',
  'wget',
  'nc',
  'ncat',
  'scp',
  'sftp',
  'rsync',
  'ssh',
]);

const PURE_TEXT_SEARCH_BINS: ReadonlySet<string> = new Set([
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'ack',
]);

const WRAPPER_BINS: ReadonlySet<string> = new Set([
  'command',
  'time',
  'nice',
  'nohup',
  'sudo',
  'timeout',
  'gtimeout',
]);

const KEYCHAIN_EXTRACT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'find-generic-password',
  'find-internet-password',
  'dump-keychain',
]);

const SENSITIVE_VAR_NAME_RE =
  /^(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GITHUB_TOKEN|AWS_SECRET_ACCESS_KEY|.*(?:SECRET|TOKEN|API_KEY|PRIVATE_KEY|ACCESS_KEY|PASSWORD|AUTH_KEY).*)$/iu;

const NON_SENSITIVE_VAR_NAMES: ReadonlySet<string> = new Set([
  'MAX_TOKENS',
  'TOKEN_COUNT',
  'TOKEN_LIMIT',
  'TOKENIZER',
  'INPUT_TOKENS',
  'OUTPUT_TOKENS',
  'TOTAL_TOKENS',
  'CACHE_TOKENS',
  'CONTEXT_TOKENS',
  'PROMPT_TOKENS',
  'COMPLETION_TOKENS',
  'TOKENS_BEFORE',
  'TOKENS_AFTER',
]);

function isSensitiveVarName(name: string): boolean {
  if (NON_SENSITIVE_VAR_NAMES.has(name.toUpperCase())) {
    return false;
  }
  return SENSITIVE_VAR_NAME_RE.test(name);
}

const SECRET_PATTERN_SPECS: readonly {
  readonly regex: RegExp;
  readonly keepPrefixGroup1?: boolean;
}[] = [
  { regex: /\b(sk-(?:proj-|ant-)?)([A-Za-z0-9_-]{20,})\b/gu },
  { regex: /\b((?:ghp|gho|ghu|ghs|ghr)_)([A-Za-z0-9]{30,})\b/gu },
  { regex: /\b(AKIA)([0-9A-Z]{16})\b/gu },
  { regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/gu },
  { regex: /\b(SEC)([0-9a-f]{40,})\b/gu },
  { regex: /(access_token=)([0-9a-f]{32,})/gu, keepPrefixGroup1: true },
];

const PLACEHOLDER_BOUNDARY_WORD_RE =
  /(?:^|[-_.:/=])(?:test|testing|example|dummy|placeholder|fake|sample|redacted|your|mock|demo|stub|invalid|changeme|replace|insert|not[-_]a[-_]real)(?:$|[-_.:/=])/iu;

const PLACEHOLDER_PATTERN_RE =
  /your[-_]|replace[-_]|insert[-_]|not[-_]a[-_]real|xxxx|000000|0123456789/iu;

const ALL_SAME_CHAR_RE = /^(.)\1+$/u;

function isPlaceholderSecretToken(fullMatch: string, secretBody: string): boolean {
  if (PLACEHOLDER_PATTERN_RE.test(fullMatch) || PLACEHOLDER_BOUNDARY_WORD_RE.test(fullMatch)) {
    return true;
  }
  return secretBody.length > 0 && ALL_SAME_CHAR_RE.test(secretBody);
}

function maskSecretValue(token: string): string {
  if (token.length <= 8) {
    return '***';
  }
  return `${token.slice(0, 4)}***${token.slice(-4)}`;
}

function scanSecretWriteLine(lineText: string): string | undefined {
  let hasRealSecret = false;
  let redacted = lineText;

  for (const spec of SECRET_PATTERN_SPECS) {
    spec.regex.lastIndex = 0;
    redacted = redacted.replace(
      spec.regex,
      (fullMatch: string, g1?: string, g2?: string): string => {
        const body = g2 ?? g1 ?? fullMatch;
        if (isPlaceholderSecretToken(fullMatch, body)) {
          return fullMatch;
        }
        hasRealSecret = true;
        if (spec.keepPrefixGroup1 && g1 !== undefined && g2 !== undefined) {
          return `${g1}${maskSecretValue(g2)}`;
        }
        return maskSecretValue(fullMatch);
      },
    );
  }

  return hasRealSecret ? clipTarget(redacted, 160) : undefined;
}

const EXECUTABLE_HEREDOC_BINS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'eval',
  'source',
  '.',
  'ssh',
  'osascript',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
]);

const PROSE_FLAG_QUOTED_RE =
  /(^|[\s])(-m|--message|--body|--title|--notes|--comment|--description|--prompt|--summary)(\s+|=)(?:"(?:\\.|[^"\\])*"|'[^']*')/gu;

const LOCAL_KEY_ALLOWED_BINS: ReadonlySet<string> = new Set([
  'ssh-add',
  'chmod',
  'stat',
  'ls',
]);

const ASSIGNMENT_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  'export',
  'local',
  'readonly',
  'declare',
  'typeset',
]);

const SENSITIVE_SSH_PATH_RE =
  /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+)\/\.ssh\/(?:id_[^\s/'"]+|[^\s/'"]+\.pem)(?=$|[\s'";|&)])/gu;

const SENSITIVE_CRED_FILE_RE =
  /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+)\/(?:\.aws\/credentials|\.netrc|\.kube\/config)(?=$|[\s'";|&)])/iu;

const ENV_FILE_REF_RE =
  /(?:^|[/\s'"@<])(\.env(?:\.[A-Za-z0-9_.-]+)?)(?=$|[\s'";|&)])/gu;

const CREDENTIALS_REF_RE =
  /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+)\/\.ssh\b|(?:^|[/\s'"@<])(?:\.aws\/credentials|credentials\.json|credentials)(?=$|[\s'";|&)])/iu;

function normalizeSlashes(filePath: string): string {
  return filePath.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
}

function fileBasename(filePath: string): string {
  const norm = normalizeSlashes(filePath);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function commandBasename(token: string): string {
  const unquoted = token.replace(/^['"]|['"]$/gu, '');
  const idx = Math.max(unquoted.lastIndexOf('/'), unquoted.lastIndexOf('\\'));
  return (idx >= 0 ? unquoted.slice(idx + 1) : unquoted).toLowerCase();
}

function clipTarget(text: string, max = 140): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  return collapsed.length <= max ? collapsed : collapsed.slice(0, max);
}

/**
 * 仅匹配 `.env` 或 `.env.<suffix>`（如 `.env.local` / `.env.production` / `.env.development`），
 * 不包含 `.env.ts` / `.env.js` / `.env.swift` 等源码文件。
 */
export function isEnvFilePath(filePath: string): boolean {
  const base = fileBasename(filePath);
  if (base.length === 0) {
    return false;
  }
  const lower = base.toLowerCase();
  if (lower === '.env') {
    return true;
  }
  if (!lower.startsWith('.env.')) {
    return false;
  }
  const lastDot = lower.lastIndexOf('.');
  const ext = lastDot > 0 ? lower.slice(lastDot) : '';
  return !ENV_CODE_EXTS.has(ext);
}

/**
 * 校验文件写入/编辑的新增行是否包含硬编码真实密钥或私钥。
 */
export function evaluateSecretWriteContent(input: {
  readonly filePath: string;
  readonly addedLines: readonly string[];
}): SecretGuardDecision {
  if (isEnvFilePath(input.filePath) || isExemptSecretFixturePath(input.filePath)) {
    return { decision: 'allow' };
  }

  for (const line of input.addedLines) {
    const redactedSnippet = scanSecretWriteLine(line);
    if (redactedSnippet !== undefined) {
      const base = fileBasename(input.filePath) || input.filePath;
      return {
        decision: 'deny',
        ruleId: 'secret_write_guard',
        reason: `【凭据安全拦截】检测到疑似真实密钥/私钥硬编码写入 ${input.filePath}（已脱敏：${redactedSnippet}）。请改用环境变量或安全配置读取，切勿将真实凭据写入源码。`,
        targetEncoded: `secret_write|${base}`,
        redactedSnippet,
      };
    }
  }

  return { decision: 'allow' };
}

interface ParsedStageToken {
  readonly value: string;
  readonly singleQuotedOnly: boolean;
}

function splitCommandStagesAndSubs(command: string): {
  readonly stages: readonly string[];
  readonly substitutions: readonly string[];
} {
  const stages: string[] = [];
  const substitutions: string[] = [];
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      let depth = 1;
      let subSingle = false;
      let subDouble = false;
      let end = i + 2;
      while (end < command.length && depth > 0) {
        const sc = command[end]!;
        if (subSingle) {
          if (sc === "'") subSingle = false;
        } else if (sc === '\\') {
          end += 1;
        } else if (subDouble) {
          if (sc === '"') subDouble = false;
          else if (sc === '$' && command[end + 1] === '(') {
            depth += 1;
            end += 1;
          }
        } else if (sc === "'") {
          subSingle = true;
        } else if (sc === '"') {
          subDouble = true;
        } else if (sc === '(') {
          depth += 1;
        } else if (sc === ')') {
          depth -= 1;
          if (depth === 0) break;
        }
        end += 1;
      }
      const inner = command.slice(i + 2, end).trim();
      if (inner.length > 0) {
        substitutions.push(inner);
      }
      i = end;
      continue;
    }
    if (ch === '`') {
      let end = i + 1;
      while (end < command.length) {
        if (command[end] === '\\') {
          end += 2;
          continue;
        }
        if (command[end] === '`') break;
        end += 1;
      }
      const inner = command.slice(i + 1, end).trim();
      if (inner.length > 0) {
        substitutions.push(inner);
      }
      i = end;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (
      ch === '#' &&
      (i === segStart || /^\s+$/u.test(command.slice(segStart, i)) || (i > 0 && /\s/u.test(command[i - 1]!)))
    ) {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) stages.push(seg);
      let eol = i + 1;
      while (eol < command.length && command[eol] !== '\n') eol += 1;
      segStart = eol < command.length ? eol + 1 : command.length;
      i = eol;
      continue;
    }
    const next = command[i + 1];
    if (ch === '\n' || ch === ';' || (ch === '|' && next !== '|')) {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) stages.push(seg);
      segStart = i + 1;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) stages.push(seg);
      i += 1;
      segStart = i + 1;
    }
  }
  const tail = command.slice(segStart).trim();
  if (tail.length > 0) stages.push(tail);

  return { stages, substitutions };
}

function tokenizeStageWords(stage: string): ParsedStageToken[] {
  const tokens: ParsedStageToken[] = [];
  let cur = '';
  let hasToken = false;
  let sawSingle = false;
  let sawUnquotedOrDouble = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i]!;
    if (escaped) {
      cur += ch;
      hasToken = true;
      sawUnquotedOrDouble = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      sawUnquotedOrDouble = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      sawSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      sawUnquotedOrDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push({ value: cur, singleQuotedOnly: sawSingle && !sawUnquotedOrDouble });
        cur = '';
        hasToken = false;
        sawSingle = false;
        sawUnquotedOrDouble = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
    sawUnquotedOrDouble = true;
  }

  if (hasToken) {
    tokens.push({ value: cur, singleQuotedOnly: sawSingle && !sawUnquotedOrDouble });
  }
  return tokens;
}

function unwrapStageCommand(tokens: readonly ParsedStageToken[]): {
  readonly bin: string;
  readonly cmdIdx: number;
  readonly isStandaloneEnv: boolean;
} {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (!tok.singleQuotedOnly && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tok.value)) {
      idx += 1;
      continue;
    }
    const base = commandBasename(tok.value);
    if (base === 'env') {
      let scan = idx + 1;
      while (scan < tokens.length) {
        const arg = tokens[scan]!;
        if (/^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(arg.value)) {
          scan += 1;
          continue;
        }
        if (arg.value === '-u' || arg.value === '--unset' || arg.value === '-C' || arg.value === '--chdir') {
          scan += 2;
          continue;
        }
        if (arg.value.startsWith('-')) {
          scan += 1;
          continue;
        }
        break;
      }
      if (scan >= tokens.length) {
        return { bin: 'env', cmdIdx: idx, isStandaloneEnv: true };
      }
      idx = scan;
      continue;
    }
    if (WRAPPER_BINS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.value.startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    return { bin: base, cmdIdx: idx, isStandaloneEnv: false };
  }
  return { bin: '', cmdIdx: idx, isStandaloneEnv: false };
}

function containsSensitivePrivateKeyPath(text: string): boolean {
  SENSITIVE_SSH_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SENSITIVE_SSH_PATH_RE.exec(text)) !== null) {
    if (!match[0].toLowerCase().endsWith('.pub')) {
      return true;
    }
  }
  return SENSITIVE_CRED_FILE_RE.test(text);
}

function containsEnvFileRef(text: string): boolean {
  ENV_FILE_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENV_FILE_REF_RE.exec(text)) !== null) {
    const fileRef = match[1]!;
    const lower = fileRef.toLowerCase();
    if (
      lower === '.env.example' ||
      lower === '.env.sample' ||
      lower === '.env.template' ||
      !isEnvFilePath(fileRef)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function stripNonExecutableHeredocBodies(
  command: string,
): { readonly stripped: string; readonly extractedSubs: readonly string[] } {
  if (!command.includes('<<')) {
    return { stripped: command, extractedSubs: [] };
  }
  const lines = command.split('\n');
  const outLines: string[] = [];
  const extractedSubs: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const heredocMatch = /<<(-?)\s*(?:\\([A-Za-z_][A-Za-z0-9_-]*)|(['"]?)([A-Za-z_][A-Za-z0-9_-]*)\3)/u.exec(line);
    if (heredocMatch === null) {
      outLines.push(line);
      i += 1;
      continue;
    }

    const allowTabIndent = heredocMatch[1] === '-';
    const isBackslashQuoted = heredocMatch[2] !== undefined;
    const quoteChar = isBackslashQuoted ? "'" : (heredocMatch[3] ?? '');
    const delimiter = heredocMatch[2] ?? heredocMatch[4]!;
    const headerBeforeHeredoc = line.slice(0, heredocMatch.index);
    const { stages } = splitCommandStagesAndSubs(headerBeforeHeredoc);
    const lastStage = stages[stages.length - 1] ?? '';
    const { bin } = unwrapStageCommand(tokenizeStageWords(lastStage));
    const executesAsCode = EXECUTABLE_HEREDOC_BINS.has(bin);

    let endIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = allowTabIndent ? lines[j]!.replace(/^\t+/u, '') : lines[j]!;
      if (candidate === delimiter) {
        endIdx = j;
        break;
      }
    }

    if (endIdx < 0 || executesAsCode) {
      outLines.push(line);
      i += 1;
      continue;
    }

    outLines.push(line);
    if (quoteChar !== "'") {
      const bodyText = lines.slice(i + 1, endIdx).join('\n');
      const { substitutions } = splitCommandStagesAndSubs(bodyText);
      extractedSubs.push(...substitutions);
    }
    outLines.push(lines[endIdx]!);
    i = endIdx + 1;
  }

  return { stripped: outLines.join('\n'), extractedSubs };
}

function maskProseFlagQuotedValues(stage: string): string {
  return stage.replace(
    PROSE_FLAG_QUOTED_RE,
    (_full, prefix: string, flag: string, sep: string) => `${prefix}${flag}${sep}""`,
  );
}

function splitShellStatementsAndSubs(command: string): {
  readonly statements: readonly string[];
  readonly substitutions: readonly string[];
} {
  const statements: string[] = [];
  const substitutions: string[] = [];
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      let depth = 1;
      let subSingle = false;
      let subDouble = false;
      let end = i + 2;
      while (end < command.length && depth > 0) {
        const sc = command[end]!;
        if (subSingle) {
          if (sc === "'") subSingle = false;
        } else if (sc === '\\') {
          end += 1;
        } else if (subDouble) {
          if (sc === '"') subDouble = false;
          else if (sc === '$' && command[end + 1] === '(') {
            depth += 1;
            end += 1;
          }
        } else if (sc === "'") {
          subSingle = true;
        } else if (sc === '"') {
          subDouble = true;
        } else if (sc === '(') {
          depth += 1;
        } else if (sc === ')') {
          depth -= 1;
          if (depth === 0) break;
        }
        end += 1;
      }
      const inner = command.slice(i + 2, end).trim();
      if (inner.length > 0) substitutions.push(inner);
      i = end;
      continue;
    }
    if (ch === '`') {
      let end = i + 1;
      while (end < command.length) {
        if (command[end] === '\\') {
          end += 2;
          continue;
        }
        if (command[end] === '`') break;
        end += 1;
      }
      const inner = command.slice(i + 1, end).trim();
      if (inner.length > 0) substitutions.push(inner);
      i = end;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (
      ch === '#' &&
      (i === segStart || /^\s+$/u.test(command.slice(segStart, i)) || (i > 0 && /\s/u.test(command[i - 1]!)))
    ) {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) statements.push(seg);
      let eol = i + 1;
      while (eol < command.length && command[eol] !== '\n') eol += 1;
      segStart = eol < command.length ? eol + 1 : command.length;
      i = eol;
      continue;
    }
    const next = command[i + 1];
    if (ch === '\n' || ch === ';') {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) statements.push(seg);
      segStart = i + 1;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) statements.push(seg);
      i += 1;
      segStart = i + 1;
    }
  }
  const tail = command.slice(segStart).trim();
  if (tail.length > 0) statements.push(tail);
  return { statements, substitutions };
}

function splitPipelineStagesOnly(statement: string): string[] {
  const stages: string[] = [];
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '|' && statement[i + 1] !== '|' && statement[i - 1] !== '|') {
      const seg = statement.slice(segStart, i).trim();
      if (seg.length > 0) stages.push(seg);
      segStart = i + 1;
    }
  }
  const tail = statement.slice(segStart).trim();
  if (tail.length > 0) stages.push(tail);
  return stages;
}

function containsExpandedVar(stage: string, predicate: (varName: string) => boolean): boolean {
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) {
      continue;
    }
    if (ch === '$') {
      const rest = stage.slice(i + 1);
      const braced = /^\{([A-Za-z_][A-Za-z0-9_]*)(?:[^}]*)\}/u.exec(rest);
      const bare = braced === null ? /^([A-Za-z_][A-Za-z0-9_]*)/u.exec(rest) : null;
      const varName = braced?.[1] ?? bare?.[1];
      if (varName !== undefined && predicate(varName)) {
        return true;
      }
    }
  }
  return false;
}

function containsExpandedSensitiveEnvVar(stage: string): boolean {
  return containsExpandedVar(stage, isSensitiveVarName);
}

function hasUnsafePrivateKeyAccess(
  bin: string,
  tokens: readonly ParsedStageToken[],
  cmdIdx: number,
  maskedStage: string,
): boolean {
  if (!containsSensitivePrivateKeyPath(maskedStage)) {
    return false;
  }
  if (LOCAL_KEY_ALLOWED_BINS.has(bin)) {
    // Only reject if redirected via stdin (`< ~/.ssh/id_rsa`)
    const stdinRedirMatch = /<\s*([^\s;|&]+)/gu;
    let m: RegExpExecArray | null;
    while ((m = stdinRedirMatch.exec(maskedStage)) !== null) {
      if (containsSensitivePrivateKeyPath(m[1]!)) {
        return true;
      }
    }
    return false;
  }
  if (bin === 'kubectl') {
    for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!.value;
      if (tok === '--kubeconfig') {
        i += 1;
        continue;
      }
      if (tok.startsWith('--kubeconfig=')) {
        continue;
      }
      if (containsSensitivePrivateKeyPath(tok)) {
        return true;
      }
    }
    return false;
  }
  if (bin === 'ssh' || bin === 'scp' || bin === 'sftp' || bin === 'rsync') {
    for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!.value;
      if (tok === '-i') {
        i += 1;
        continue;
      }
      if (tok.startsWith('-i') && tok.length > 2) {
        continue;
      }
      if (containsSensitivePrivateKeyPath(tok)) {
        return true;
      }
    }
    return false;
  }
  return true;
}

function isPrintenvSecretSource(args: readonly string[]): boolean {
  const vars: string[] = [];
  let afterDoubleDash = false;
  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
      continue;
    }
    vars.push(arg);
  }
  if (vars.length === 0) {
    return true;
  }
  return vars.some((v) => isSensitiveVarName(v));
}

function extractAssignedVarName(stage: string): { readonly varName: string; readonly rhs: string } | undefined {
  const trimmed = stage.trim();
  if (trimmed.length === 0) return undefined;
  const parts = trimmed.match(/^(?:(export|local|readonly|declare|typeset)\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su);
  if (parts === null) return undefined;
  const kw = parts[1];
  if (kw !== undefined && !ASSIGNMENT_PREFIX_KEYWORDS.has(kw)) return undefined;
  return { varName: parts[2]!, rhs: parts[3]! };
}

function extractSearchFileTargets(tokens: readonly ParsedStageToken[], cmdIdx: number): string[] {
  const targets: string[] = [];
  let hasExplicitPattern = false;
  let afterDoubleDash = false;
  const positional: string[] = [];

  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!.value;
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
      if (tok === '-e' || tok === '--regexp' || tok === '-f' || tok === '--file') {
        hasExplicitPattern = true;
        if (tok === '-f' || tok === '--file') {
          const val = tokens[i + 1]?.value;
          if (val !== undefined) targets.push(val);
        }
        i += 1;
        continue;
      }
      if (
        tok === '-A' ||
        tok === '-B' ||
        tok === '-C' ||
        tok === '-m' ||
        tok === '-g' ||
        tok === '--glob' ||
        tok === '-t' ||
        tok === '--type'
      ) {
        i += 1;
      }
      continue;
    }
    positional.push(tok);
  }

  targets.push(...(hasExplicitPattern ? positional : positional.slice(1)));
  return targets;
}

function stageHasSecretSource(
  maskedStage: string,
  tokens: readonly ParsedStageToken[],
  bin: string,
  cmdIdx: number,
  isStandaloneEnv: boolean,
  args: readonly string[],
  taintedVars: ReadonlySet<string>,
): boolean {
  const isPureSearch =
    PURE_TEXT_SEARCH_BINS.has(bin) || (bin === 'git' && args[0] === 'grep');
  const isEchoOnly = bin === 'echo' || bin === 'printf';

  if (isPureSearch && bin !== 'git') {
    const searchTargets = extractSearchFileTargets(tokens, cmdIdx);
    if (searchTargets.some((t) => containsEnvFileRef(t) || CREDENTIALS_REF_RE.test(t))) {
      return true;
    }
  } else if (bin === 'printenv') {
    if (isPrintenvSecretSource(args)) {
      return true;
    }
  } else if (isStandaloneEnv) {
    return true;
  } else if (!isPureSearch && !isEchoOnly && !LOCAL_KEY_ALLOWED_BINS.has(bin)) {
    let stageNonUrl = maskedStage.replace(/https?:\/\/[^\s'"]+/giu, '');
    if (bin === 'ssh' || bin === 'scp' || bin === 'sftp' || bin === 'rsync') {
      stageNonUrl = stageNonUrl.replace(/(^|\s)-i(?:\s+\S+|\S+)/gu, '$1');
    } else if (bin === 'kubectl') {
      stageNonUrl = stageNonUrl.replace(/(^|\s)--kubeconfig(?:=\S+|\s+\S+)/gu, '$1');
    }
    if (containsEnvFileRef(stageNonUrl) || CREDENTIALS_REF_RE.test(stageNonUrl)) {
      return true;
    }
  }

  if (containsExpandedSensitiveEnvVar(maskedStage)) {
    return true;
  }
  if (taintedVars.size > 0 && containsExpandedVar(maskedStage, (name) => taintedVars.has(name))) {
    return true;
  }
  return false;
}

function collectAllStatementsRecursive(
  command: string,
  depth = 0,
): readonly string[] {
  const { stripped, extractedSubs } = stripNonExecutableHeredocBodies(command);
  const { statements, substitutions } = splitShellStatementsAndSubs(stripped);
  const all = [...statements];
  if (depth < 4) {
    for (const sub of [...extractedSubs, ...substitutions]) {
      all.push(...collectAllStatementsRecursive(sub, depth + 1));
    }
  }
  return all;
}

/**
 * 评估终端命令是否涉及敏感凭据读取（SSH 私钥 / AWS credentials / Keychain 等）或凭据网络外发。
 */
export function evaluateSecretExfilCommand(
  command: string,
  options?: { readonly isHeadless?: boolean },
): SecretGuardDecision {
  if (command.trim().length === 0) {
    return { decision: 'allow' };
  }

  const allStatements = collectAllStatementsRecursive(command);
  if (allStatements.length === 0) {
    return { decision: 'allow' };
  }

  const decision: 'deny' | 'confirm' = options?.isHeadless === true ? 'deny' : 'confirm';
  const targetEncoded = `secret_exfil|${clipTarget(command)}`;
  const taintedVars = new Set<string>();

  for (const statement of allStatements) {
    // Track explicit variable assignments capturing a secret (e.g. TOK=$(cat .env))
    const assignment = extractAssignedVarName(statement);
    if (assignment !== undefined) {
      const rhsClean = maskProseFlagQuotedValues(assignment.rhs);
      if (
        containsExpandedSensitiveEnvVar(rhsClean) ||
        containsExpandedVar(rhsClean, (name) => taintedVars.has(name)) ||
        containsSensitivePrivateKeyPath(rhsClean)
      ) {
        taintedVars.add(assignment.varName);
      } else {
        const subStmts = collectAllStatementsRecursive(assignment.rhs, 1);
        for (const sub of subStmts) {
          const subStages = splitPipelineStagesOnly(sub);
          for (const subStage of subStages) {
            const subMasked = maskProseFlagQuotedValues(subStage);
            const subTokens = tokenizeStageWords(subMasked);
            const { bin: subBin, cmdIdx: subCmdIdx, isStandaloneEnv: subEnv } =
              unwrapStageCommand(subTokens);
            const subArgs = subTokens.slice(subCmdIdx + 1).map((t) => t.value);
            if (
              stageHasSecretSource(
                subMasked,
                subTokens,
                subBin,
                subCmdIdx,
                subEnv,
                subArgs,
                taintedVars,
              )
            ) {
              taintedVars.add(assignment.varName);
              break;
            }
          }
        }
      }
    }

    const stages = splitPipelineStagesOnly(statement);
    let stmtHasExfilBin = false;
    let stmtHasSecretSource = false;

    for (const stage of stages) {
      const maskedStage = maskProseFlagQuotedValues(stage);
      const tokens = tokenizeStageWords(maskedStage);
      const { bin, cmdIdx, isStandaloneEnv } = unwrapStageCommand(tokens);
      const args = tokens.slice(cmdIdx + 1).map((t) => t.value);

      // 1A) macOS Keychain 提密命令
      if (bin === 'security' && args.some((arg) => KEYCHAIN_EXTRACT_SUBCOMMANDS.has(arg))) {
        return {
          decision,
          ruleId: 'secret_exfil_guard',
          reason: '【凭据安全拦截】检测到从 macOS Keychain 提取敏感凭据的命令，存在高危凭据泄露风险。',
          targetEncoded,
        };
      }

      const isPureSearch =
        PURE_TEXT_SEARCH_BINS.has(bin) || (bin === 'git' && args[0] === 'grep');
      const isEchoOnly = bin === 'echo' || bin === 'printf';

      // 1B) 敏感私钥 / 凭据文件读取或提取
      if (isPureSearch) {
        if (bin !== 'git') {
          const searchTargets = extractSearchFileTargets(tokens, cmdIdx);
          if (searchTargets.some((t) => containsSensitivePrivateKeyPath(t))) {
            return {
              decision,
              ruleId: 'secret_exfil_guard',
              reason: '【凭据安全拦截】检测到直接读取私钥或敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
              targetEncoded,
            };
          }
        }
      } else if (isEchoOnly) {
        // echo/printf 仅当含 `<` 重定向读取敏感文件时算读取，纯打印字符串不算
        if (maskedStage.includes('<') && containsSensitivePrivateKeyPath(maskedStage)) {
          return {
            decision,
            ruleId: 'secret_exfil_guard',
            reason: '【凭据安全拦截】检测到直接读取私钥或敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
            targetEncoded,
          };
        }
      } else if (hasUnsafePrivateKeyAccess(bin, tokens, cmdIdx, maskedStage)) {
        return {
          decision,
          ruleId: 'secret_exfil_guard',
          reason: '【凭据安全拦截】检测到读取或操作私钥/敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
          targetEncoded,
        };
      }

      // 2) 外发命令与敏感凭据源共现检测（同 statement / pipeline 内，或显式变量 taint）
      if (EXFIL_BINS.has(bin)) {
        stmtHasExfilBin = true;
      }

      if (
        stageHasSecretSource(
          maskedStage,
          tokens,
          bin,
          cmdIdx,
          isStandaloneEnv,
          args,
          taintedVars,
        )
      ) {
        stmtHasSecretSource = true;
      }
    }

    if (stmtHasExfilBin && stmtHasSecretSource) {
      return {
        decision,
        ruleId: 'secret_exfil_guard',
        reason: '【凭据安全拦截】检测到同一命令中同时包含敏感凭据源与网络外发/传输命令（curl/wget/nc/scp/ssh 等），存在凭据外泄风险。',
        targetEncoded,
      };
    }
  }

  return { decision: 'allow' };
}
