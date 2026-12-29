import { isExemptSecretFixturePath } from './silent-risk-scanner.js';
import {
  EXECUTABLE_HEREDOC_BINS as DEFAULT_EXECUTABLE_HEREDOC_BINS,
  type ShellToken,
  extractCommandSubstitutions,
  extractNestedShellCommands,
  extractShellRedirections,
  shellCommandBasename,
  splitShellPipeSegments,
  splitShellStatements,
  stripSafeShellHeredocs,
  tokenizeShellSegment,
  unwrapCommandPrefix,
} from './shell-command-utils.js';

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
  'http',
  'https',
  'ftp',
  'socat',
  'telnet',
]);

const INLINE_HTTP_EXFIL_RE =
  /(?:\b(?:urllib(?:\.request)?|requests\.(?:post|put|get|patch|delete|request)|http\.client|httpx|aiohttp|axios\.(?:post|put|get|patch|delete|request)|XMLHttpRequest)\b|\b(?:fetch|https?\.request)\s*\()/iu;

const PURE_TEXT_SEARCH_BINS: ReadonlySet<string> = new Set([
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'ack',
]);

const KEYCHAIN_EXTRACT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'find-generic-password',
  'find-internet-password',
  'dump-keychain',
]);

const SENSITIVE_VAR_NAME_RE =
  /^(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GITHUB_TOKEN|AWS_SECRET_ACCESS_KEY|.*(?:SECRET|TOKEN|API_KEY|PRIVATE_KEY|ACCESS_KEY|PASSWORD|AUTH_KEY).*)$/iu;

const NON_SENSITIVE_VAR_NAMES: ReadonlySet<string> = new Set([
  'PAGE_TOKEN',
  'NEXT_PAGE_TOKEN',
  'PREV_PAGE_TOKEN',
  'CURSOR_TOKEN',
  'CONTINUATION_TOKEN',
  'TOKEN_ENDPOINT',
  'TOKEN_URL',
  'TOKEN_URI',
  'TOKEN_COUNT',
  'TOKEN_LIMIT',
  'TOKEN_BUDGET',
  'MAX_TOKEN_BUDGET',
  'MAX_TOKENS',
  'TOTAL_TOKENS',
  'INPUT_TOKENS',
  'OUTPUT_TOKENS',
  'CACHE_TOKENS',
  'CONTEXT_TOKENS',
  'PROMPT_TOKENS',
  'COMPLETION_TOKENS',
  'TOKENS_BEFORE',
  'TOKENS_AFTER',
  'TOKENIZER',
  'CSRF_TOKEN_HEADER',
  'TOKEN_HEADER',
  'TOKEN_TYPE',
  'TOKEN_TTL',
  'TOKEN_EXPIRY',
]);

const NON_SENSITIVE_VAR_SUFFIX_RE =
  /(?:^|_)(?:PAGE_TOKEN|CURSOR_TOKEN|CONTINUATION_TOKEN|TOKEN_(?:ENDPOINT|URL|URI|COUNT|LIMIT|BUDGET|HEADER|TYPE|TTL|EXPIRY))$/iu;

function isSensitiveVarName(name: string): boolean {
  const upper = name.toUpperCase();
  if (NON_SENSITIVE_VAR_NAMES.has(upper) || NON_SENSITIVE_VAR_SUFFIX_RE.test(upper)) {
    return false;
  }
  return SENSITIVE_VAR_NAME_RE.test(name);
}

const SECRET_PATTERN_SPECS: readonly {
  readonly regex: RegExp;
  readonly keepPrefixGroup1?: boolean;
  readonly validator?: (fullMatch: string, body: string) => boolean;
}[] = [
  // High-confidence explicit key prefixes
  {
    regex: /\b(sk-(?:proj|svcacct|ant|live|test|or-v1)-)([A-Za-z0-9_-]{20,})\b/gu,
  },
  // Legacy bare `sk-` keys (reject kebab-case English slugs)
  {
    regex: /\b(sk-)([A-Za-z0-9_-]{20,})\b/gu,
    validator: (_fullMatch, body) => isLikelyLegacyOpenAiKey(body),
  },
  { regex: /\b((?:ghp|gho|ghu|ghs|ghr)_)([A-Za-z0-9]{30,})\b/gu },
  { regex: /\b(glpat-)([A-Za-z0-9_-]{20,})\b/gu },
  { regex: /\b(xox[baprs]-)([0-9A-Za-z-]{10,})\b/gu },
  { regex: /\b(AIza)([0-9A-Za-z_-]{35})\b/gu },
  { regex: /\b(hf_)([A-Za-z0-9]{30,})\b/gu },
  { regex: /\b(npm_)([A-Za-z0-9]{30,})\b/gu },
  { regex: /\b(AKIA)([0-9A-Z]{16})\b/gu },
  { regex: /\b(ASIA)([0-9A-Z]{16})\b/gu },
  { regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/gu },
  { regex: /\b(SEC)([0-9a-f]{40,})\b/gu },
  {
    regex: /(access_token=)([0-9a-f]{32,})/gu,
    keepPrefixGroup1: true,
    validator: (_fullMatch, body) => isHighEntropyHexSecret(body),
  },
];

const PLACEHOLDER_BOUNDARY_WORD_RE =
  /(?:^|[-_.:/=])(?:test|testing|example|dummy|placeholder|fake|sample|redacted|your|mock|demo|stub|invalid|changeme|replace|insert|not[-_]a[-_]real)(?:$|[-_.:/=])/iu;

const PLACEHOLDER_PATTERN_RE =
  /your[-_]|replace[-_]|insert[-_]|not[-_]a[-_]real|xxxx|000000|0123456789/iu;

const LOW_ENTROPY_HEX_FIXTURE_RE =
  /(?:deadbeef|cafebabe|baadf00d|01234567|76543210|12345678|87654321|a1b2c3d4|abcdef01|fedcba98|(.)\1{5,})/iu;

const ALL_SAME_CHAR_RE = /^(.)\1+$/u;

function computeShannonEntropy(text: string): number {
  if (text.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of text) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const n = text.length;
  for (const count of freq.values()) {
    const p = count / n;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLikelyLegacyOpenAiKey(body: string): boolean {
  // Reject kebab-case slugs (2+ hyphens separating word segments)
  const hyphenCount = (body.match(/-/gu) ?? []).length;
  if (hyphenCount >= 2) {
    return false;
  }
  if (body.includes('-') || body.includes('_')) {
    const hasLower = /[a-z]/u.test(body);
    const hasUpper = /[A-Z]/u.test(body);
    const hasDigit = /\d/u.test(body);
    if (!(hasLower && hasUpper && hasDigit)) {
      return false;
    }
  }
  // Real legacy OpenAI keys are mixed-case alphanumeric with digits
  const hasLower = /[a-z]/u.test(body);
  const hasUpper = /[A-Z]/u.test(body);
  const hasDigit = /\d/u.test(body);
  return hasLower && hasUpper && hasDigit && computeShannonEntropy(body) >= 3.2;
}

function isHighEntropyHexSecret(hex: string): boolean {
  if (LOW_ENTROPY_HEX_FIXTURE_RE.test(hex)) {
    return false;
  }
  const uniqueChars = new Set(hex.toLowerCase()).size;
  if (uniqueChars < 6) {
    return false;
  }
  return computeShannonEntropy(hex.toLowerCase()) >= 3.0;
}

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
        if (spec.validator !== undefined && !spec.validator(fullMatch, body)) {
          return fullMatch;
        }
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
  ...DEFAULT_EXECUTABLE_HEREDOC_BINS,
  'fish',
  'eval',
  'source',
  '.',
  'ssh',
]);

const PROSE_FLAG_QUOTED_RE =
  /(^|[\s])(-m|--message|--body|--title|--notes|--comment|--description|--prompt|--summary)(\s+|=)(?:"(?:\\.|[^"\\])*"|'[^']*')/gu;

const LOCAL_KEY_ALLOWED_BINS: ReadonlySet<string> = new Set([
  'ssh-add',
  'ssh-keygen',
  'file',
  'test',
  '[',
  'chmod',
  'stat',
  'ls',
  'wc',
]);

const ASSIGNMENT_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  'export',
  'local',
  'readonly',
  'declare',
  'typeset',
]);

const SENSITIVE_SSH_PATH_RE =
  /(?:(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+|\/root)\/\.ssh\/(?:id_[^\s/'"]+|[^\s/'"]+\.pem|\*)|(?:^|[\s'"=@<])\.ssh\/(?:id_[^\s/'"]+|[^\s/'"]+\.pem|\*))(?=$|[\s'";|&)])/gu;

const SENSITIVE_CRED_FILE_RE =
  /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+|\/root)\/(?:\.aws\/credentials|\.netrc|\.kube\/config)(?=$|[\s'";|&)])/iu;

const ENV_FILE_REF_RE =
  /(?:^|[/\s'"@<])(\.env(?:\.[A-Za-z0-9_.-]+)?)(?=$|[\s'";|&)])/gu;

const CREDENTIALS_REF_RE =
  /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+|\/root)\/\.ssh\b|(?:^|[\s'"=@<])\.ssh\/|\bGOOGLE_APPLICATION_CREDENTIALS\b|--credentials(?:=|\s+)|(?:^|[\s'"@<])(?:\.\/|\.{1,2}\/|\/[^\s'"]*\/)?(?:\.aws\/credentials|\.credentials|credentials\.json|application_default_credentials\.json)(?=$|[\s'";|&)])|(?:^|[\s@<])(?:\/[^\s'"]*\/|\.\/)credentials(?=$|[\s'";|&)])/iu;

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
  return shellCommandBasename(unquoted).toLowerCase();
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

function toParsedStageTokens(tokens: readonly ShellToken[]): ParsedStageToken[] {
  return tokens.map((tok) => ({
    value: tok.text,
    singleQuotedOnly: tok.quoteStyle === 'single',
  }));
}

function unwrapStageCommand(tokens: readonly ShellToken[]): {
  readonly bin: string;
  readonly cleanTokens: readonly ShellToken[];
  readonly innerTokens: readonly ShellToken[];
  readonly parsedTokens: readonly ParsedStageToken[];
  readonly cmdIdx: number;
  readonly isStandaloneEnv: boolean;
  readonly envAssignments: readonly { readonly name: string; readonly value: string }[];
} {
  const redir = extractShellRedirections(tokens);
  const cleanTokens = redir.cleanTokens;
  const unwrapped = unwrapCommandPrefix(cleanTokens);
  const parsedTokens = toParsedStageTokens(cleanTokens);

  if (unwrapped.innerTokens.length === 0) {
    const isStandaloneEnv = unwrapped.wrapperBins.includes('env') && unwrapped.envAssignments.length === 0;
    return {
      bin: isStandaloneEnv ? 'env' : '',
      cleanTokens,
      innerTokens: unwrapped.innerTokens,
      parsedTokens,
      cmdIdx: cleanTokens.length,
      isStandaloneEnv,
      envAssignments: unwrapped.envAssignments,
    };
  }

  const bin = commandBasename(unwrapped.innerTokens[0]!.text);
  const cmdIdx = Math.max(0, cleanTokens.length - unwrapped.innerTokens.length);
  return {
    bin,
    cleanTokens,
    innerTokens: unwrapped.innerTokens,
    parsedTokens,
    cmdIdx,
    isStandaloneEnv: false,
    envAssignments: unwrapped.envAssignments,
  };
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

function maskProseFlagQuotedValues(stage: string): string {
  return stage.replace(
    PROSE_FLAG_QUOTED_RE,
    (_full, prefix: string, flag: string, sep: string) => `${prefix}${flag}${sep}""`,
  );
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
  rawTokens: readonly ShellToken[],
  staticKeyPathVars: ReadonlySet<string>,
): boolean {
  const referencesStaticKeyVar =
    staticKeyPathVars.size > 0 && containsExpandedVar(maskedStage, (name) => staticKeyPathVars.has(name));
  const hasDirectKeyPath = containsSensitivePrivateKeyPath(maskedStage);
  if (!hasDirectKeyPath && !referencesStaticKeyVar) {
    return false;
  }

  if (LOCAL_KEY_ALLOWED_BINS.has(bin)) {
    const redir = extractShellRedirections(rawTokens);
    const stdinTargets = redir.redirections
      .filter((r) => r.op === '<' || r.op === '<>')
      .map((r) => r.target);
    return stdinTargets.some(
      (t) =>
        containsSensitivePrivateKeyPath(t) ||
        (staticKeyPathVars.size > 0 && containsExpandedVar(t, (name) => staticKeyPathVars.has(name))),
    );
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
      if (
        containsSensitivePrivateKeyPath(tok) ||
        (staticKeyPathVars.size > 0 && containsExpandedVar(tok, (name) => staticKeyPathVars.has(name)))
      ) {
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
      if (
        containsSensitivePrivateKeyPath(tok) ||
        (staticKeyPathVars.size > 0 && containsExpandedVar(tok, (name) => staticKeyPathVars.has(name)))
      ) {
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

function extractAllAssignments(
  rawTokens: readonly ShellToken[],
): readonly { readonly varName: string; readonly rhs: string }[] {
  const out: Array<{ readonly varName: string; readonly rhs: string }> = [];
  let idx = 0;
  if (rawTokens.length > 0 && ASSIGNMENT_PREFIX_KEYWORDS.has(rawTokens[0]!.text)) {
    idx = 1;
  }
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (tok.quoteStyle === 'none' && tok.text.startsWith('-')) {
      idx += 1;
      continue;
    }
    const eq = tok.raw.indexOf('=');
    if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(tok.raw.slice(0, eq))) {
      const varName = tok.raw.slice(0, eq);
      const rhs = tok.text.slice(eq + 1);
      out.push({ varName, rhs });
      idx += 1;
      continue;
    }
    break;
  }
  return out;
}

function extractReadCommandVarNames(innerTokens: readonly ShellToken[]): readonly string[] {
  const vars: string[] = [];
  let afterDoubleDash = false;
  const readValueFlags = new Set(['-p', '-t', '-n', '-N', '-d', '-i', '-a', '-u']);
  for (let i = 1; i < innerTokens.length; i += 1) {
    const t = innerTokens[i]!.text;
    if (!afterDoubleDash && t === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && t.startsWith('-') && t.length > 1) {
      if (readValueFlags.has(t)) {
        i += 1;
      }
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(t)) {
      vars.push(t);
    }
  }
  return vars;
}

function isExfilInvocation(
  bin: string,
  args: readonly string[],
  maskedStage: string,
): boolean {
  if (EXFIL_BINS.has(bin)) {
    return true;
  }
  if (bin === 'gh') {
    const firstNonFlag = args.find((a) => !a.startsWith('-'));
    if (firstNonFlag === 'api') {
      return true;
    }
  }
  if (bin === 'aws') {
    const nonFlags = args.filter((a) => !a.startsWith('-'));
    if (nonFlags[0] === 's3' && (nonFlags[1] === 'cp' || nonFlags[1] === 'mv' || nonFlags[1] === 'sync')) {
      return true;
    }
  }
  if (bin === 'python' || bin === 'python3') {
    if (args.includes('-c') && INLINE_HTTP_EXFIL_RE.test(maskedStage)) {
      return true;
    }
  }
  if (bin === 'node') {
    if ((args.includes('-e') || args.includes('--eval')) && INLINE_HTTP_EXFIL_RE.test(maskedStage)) {
      return true;
    }
  }
  return false;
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

const INLINE_ENV_ACCESS_RE =
  /\b(?:os\.environ(?:\.get)?|os\.getenv|process\.env)\s*(?:\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]|\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]|\.\s*([A-Za-z_][A-Za-z0-9_]*))|\b(?:os\.environ|process\.env)\b(?!\s*(?:\.get\s*\(|\[|\.))/gu;

function containsInlineSensitiveEnvAccess(stage: string): boolean {
  INLINE_ENV_ACCESS_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_ENV_ACCESS_RE.exec(stage)) !== null) {
    const varName = match[1] ?? match[2] ?? match[3];
    if (varName === undefined) {
      // Bare `os.environ` / `process.env` dict dump
      return true;
    }
    if (isSensitiveVarName(varName)) {
      return true;
    }
  }
  return false;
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
  if (
    (bin === 'python' || bin === 'python3' || bin === 'node') &&
    INLINE_HTTP_EXFIL_RE.test(maskedStage) &&
    containsInlineSensitiveEnvAccess(maskedStage)
  ) {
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
  const stripped = stripSafeShellHeredocs(command, EXECUTABLE_HEREDOC_BINS);
  const statements = splitShellStatements(stripped);
  const all = [...statements];
  if (depth < 4) {
    const substitutions = extractCommandSubstitutions(stripped);
    for (const sub of substitutions) {
      all.push(...collectAllStatementsRecursive(sub, depth + 1));
    }
    for (const stmt of statements) {
      for (const pipeSeg of splitShellPipeSegments(stmt)) {
        const rawTokens = tokenizeShellSegment(pipeSeg);
        const nested = extractNestedShellCommands(extractShellRedirections(rawTokens).cleanTokens);
        for (const inner of nested) {
          all.push(...collectAllStatementsRecursive(inner, depth + 1));
        }
      }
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
  const staticKeyPathVars = new Set<string>();
  let sourcedSecretEnv = false;

  for (const statement of allStatements) {
    const stages = splitShellPipeSegments(statement);
    let stmtHasExfilBin = false;
    let stmtHasSecretSource = false;

    for (const stage of stages) {
      const maskedStage = maskProseFlagQuotedValues(stage);
      const rawTokens = tokenizeShellSegment(maskedStage);
      const redir = extractShellRedirections(rawTokens);
      const { bin, innerTokens, parsedTokens, cmdIdx, isStandaloneEnv } = unwrapStageCommand(rawTokens);
      const args = innerTokens.slice(1).map((t) => t.text);

      // Track ALL VAR=val assignments on the statement (e.g. FOO=1 TOK=$OPENAI_API_KEY)
      const assignments = extractAllAssignments(rawTokens);
      for (const assignment of assignments) {
        const rhsClean = maskProseFlagQuotedValues(assignment.rhs);
        if (containsSensitivePrivateKeyPath(rhsClean)) {
          staticKeyPathVars.add(assignment.varName);
          taintedVars.add(assignment.varName);
        } else if (
          containsExpandedSensitiveEnvVar(rhsClean) ||
          containsExpandedVar(rhsClean, (name) => taintedVars.has(name))
        ) {
          taintedVars.add(assignment.varName);
        } else {
          const subStmts = collectAllStatementsRecursive(assignment.rhs, 1);
          for (const sub of subStmts) {
            const subStages = splitShellPipeSegments(sub);
            let hit = false;
            for (const subStage of subStages) {
              const subMasked = maskProseFlagQuotedValues(subStage);
              const subRawTokens = tokenizeShellSegment(subMasked);
              const { bin: subBin, innerTokens: subInner, parsedTokens: subParsed, cmdIdx: subCmdIdx, isStandaloneEnv: subEnv } =
                unwrapStageCommand(subRawTokens);
              const subArgs = subInner.slice(1).map((t) => t.text);
              if (
                stageHasSecretSource(
                  subMasked,
                  subParsed,
                  subBin,
                  subCmdIdx,
                  subEnv,
                  subArgs,
                  taintedVars,
                )
              ) {
                taintedVars.add(assignment.varName);
                hit = true;
                break;
              }
            }
            if (hit) break;
          }
        }
      }

      // Track `read TOK < .env` / `read -r TOK < ~/.ssh/id_rsa`
      if (bin === 'read') {
        const readVars = extractReadCommandVarNames(innerTokens);
        const stdinTargets = redir.redirections
          .filter((r) => r.op === '<' || r.op === '<>')
          .map((r) => r.target);
        if (stdinTargets.some((t) => containsEnvFileRef(t) || CREDENTIALS_REF_RE.test(t) || containsSensitivePrivateKeyPath(t))) {
          for (const v of readVars) {
            taintedVars.add(v);
          }
        }
      }

      // Track `source .env` / `. .env`
      if ((bin === 'source' || bin === '.') && args.some((a) => containsEnvFileRef(a))) {
        sourcedSecretEnv = true;
      }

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
          const searchTargets = extractSearchFileTargets(parsedTokens, cmdIdx);
          if (
            searchTargets.some(
              (t) =>
                containsSensitivePrivateKeyPath(t) ||
                (staticKeyPathVars.size > 0 && containsExpandedVar(t, (name) => staticKeyPathVars.has(name))),
            )
          ) {
            return {
              decision,
              ruleId: 'secret_exfil_guard',
              reason: '【凭据安全拦截】检测到直接读取私钥或敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
              targetEncoded,
            };
          }
        }
      } else if (isEchoOnly) {
        const hasStdinTarget = redir.redirections.some(
          (r) =>
            (r.op === '<' || r.op === '<>') &&
            (containsSensitivePrivateKeyPath(r.target) ||
              (staticKeyPathVars.size > 0 && containsExpandedVar(r.target, (name) => staticKeyPathVars.has(name)))),
        );
        if (hasStdinTarget) {
          return {
            decision,
            ruleId: 'secret_exfil_guard',
            reason: '【凭据安全拦截】检测到直接读取私钥或敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
            targetEncoded,
          };
        }
      } else if (
        hasUnsafePrivateKeyAccess(bin, parsedTokens, cmdIdx, maskedStage, rawTokens, staticKeyPathVars)
      ) {
        return {
          decision,
          ruleId: 'secret_exfil_guard',
          reason: '【凭据安全拦截】检测到读取或操作私钥/敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
          targetEncoded,
        };
      }

      // 2) 外发命令与敏感凭据源共现检测（同 statement / pipeline 内，或显式变量 taint）
      if (isExfilInvocation(bin, args, maskedStage)) {
        stmtHasExfilBin = true;
      }

      if (
        stageHasSecretSource(
          maskedStage,
          parsedTokens,
          bin,
          cmdIdx,
          isStandaloneEnv,
          args,
          taintedVars,
        )
      ) {
        stmtHasSecretSource = true;
      } else if (
        sourcedSecretEnv &&
        isExfilInvocation(bin, args, maskedStage) &&
        containsExpandedVar(maskedStage, () => true)
      ) {
        stmtHasSecretSource = true;
      }
    }

    if (stmtHasExfilBin && stmtHasSecretSource) {
      return {
        decision,
        ruleId: 'secret_exfil_guard',
        reason: '【凭据安全拦截】检测到同一命令中同时包含敏感凭据源与网络外发/传输命令（curl/wget/nc/scp/ssh/gh api/aws s3 cp 等），存在凭据外泄风险。',
        targetEncoded,
      };
    }
  }

  return { decision: 'allow' };
}
