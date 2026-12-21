import { isExemptSecretFixturePath, scanAndRedactSecretLine } from './silent-risk-scanner.js';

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
    const redactedSnippet = scanAndRedactSecretLine(line);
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

function containsExpandedSensitiveEnvVar(stage: string): boolean {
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
      if (varName !== undefined && SENSITIVE_VAR_NAME_RE.test(varName)) {
        return true;
      }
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

function collectAllStagesRecursive(command: string, depth = 0): string[] {
  const { stages, substitutions } = splitCommandStagesAndSubs(command);
  const all = [...stages];
  if (depth < 4) {
    for (const sub of substitutions) {
      all.push(...collectAllStagesRecursive(sub, depth + 1));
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

  const allStages = collectAllStagesRecursive(command);
  if (allStages.length === 0) {
    return { decision: 'allow' };
  }

  const decision: 'deny' | 'confirm' = options?.isHeadless === true ? 'deny' : 'confirm';
  const targetEncoded = `secret_exfil|${clipTarget(command)}`;

  let hasExfilBin = false;
  let hasSecretSource = false;

  for (const stage of allStages) {
    const tokens = tokenizeStageWords(stage);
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
        if (searchTargets.some((t) => containsEnvFileRef(t) || CREDENTIALS_REF_RE.test(t))) {
          hasSecretSource = true;
        }
      }
    } else if (isEchoOnly) {
      // echo/printf 仅当含 `<` 重定向读取敏感文件时算读取，纯打印字符串不算
      if (stage.includes('<') && containsSensitivePrivateKeyPath(stage)) {
        return {
          decision,
          ruleId: 'secret_exfil_guard',
          reason: '【凭据安全拦截】检测到直接读取私钥或敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
          targetEncoded,
        };
      }
    } else if (containsSensitivePrivateKeyPath(stage)) {
      return {
        decision,
        ruleId: 'secret_exfil_guard',
        reason: '【凭据安全拦截】检测到读取或操作私钥/敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
        targetEncoded,
      };
    }

    // 2) 外发命令与敏感凭据源共现检测
    if (EXFIL_BINS.has(bin)) {
      hasExfilBin = true;
    }

    if (bin === 'printenv' || isStandaloneEnv) {
      hasSecretSource = true;
    } else if (!isPureSearch && !isEchoOnly) {
      const stageNonUrl = stage.replace(/https?:\/\/[^\s'"]+/giu, '');
      if (containsEnvFileRef(stageNonUrl) || CREDENTIALS_REF_RE.test(stageNonUrl)) {
        hasSecretSource = true;
      }
    }

    if (containsExpandedSensitiveEnvVar(stage)) {
      hasSecretSource = true;
    }
  }

  if (hasExfilBin && hasSecretSource) {
    return {
      decision,
      ruleId: 'secret_exfil_guard',
      reason: '【凭据安全拦截】检测到同一命令中同时包含敏感凭据源与网络外发/传输命令（curl/wget/nc/scp/ssh 等），存在凭据外泄风险。',
      targetEncoded,
    };
  }

  return { decision: 'allow' };
}
