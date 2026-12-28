import type {
  CodeRedlineRule,
  CommandGuardRule,
  DeliveryContractRule,
  PolicySeverity,
} from '@agentpulse/policy';
import type { ExportTarget } from '@smartflow/core';
import {
  buildExactCommandFingerprint,
  isForbiddenBroadRegex,
} from '../../../domain/distillation/index.js';
import {
  asNonEmptyString,
  asRecord,
  cleanRuleTitle,
  clipText,
  escapeRegExp,
  PROHIBITION_CUE_RE,
  PROHIBITION_OR_CONFIRM_CUE_RE,
  readStringArray,
  validateSafeRegexPattern,
  VERIFY_FAMILY_SPECS,
  type ParsedL3Rule,
  type PolicyDraftEnvelope,
} from './workbench-types.js';

export function inferCommandGuardAction(
  text: string,
  defaultAction: 'deny' | 'confirm',
): 'deny' | 'confirm' {
  if (/(?:未经[^。\n]{0,12}确认|确认后|弹窗确认)/u.test(text)) {
    return 'confirm';
  }
  return defaultAction;
}

export function buildPolicyPreviewDiff(envelope: PolicyDraftEnvelope): string {
  const modeText =
    envelope.kind === 'codeRule'
      ? '改文件前 5ms 自动拦截'
      : envelope.kind === 'commandGuard'
        ? envelope.rule.action === 'deny'
          ? '执行命令前直接拦截'
          : '执行命令前弹窗/拦截'
        : '交付与提交前自动核验';
  const scopeText =
    envelope.kind === 'codeRule'
      ? envelope.rule.files.join(', ')
      : envelope.kind === 'commandGuard'
        ? envelope.rule.pattern
        : envelope.rule.whenModified.join(', ');
  const ruleText =
    envelope.kind === 'deliveryContract'
      ? `${envelope.rule.label}（需通过：${envelope.rule.verifyHint}）`
      : envelope.rule.reason;
  return [
    `+ 生效方式：${modeText}`,
    `+ 作用范围：${scopeText}`,
    `+ 拦截规则：${ruleText}`,
    `+ ❌ 会拦截：${envelope.examples.blocked}`,
    `+ ✅ 会放行：${envelope.examples.allowed}`,
  ].join('\n');
}

function compileCodeProtectPathRule(
  text: string,
  shortId: string,
  assetId: string,
  reason: string,
): PolicyDraftEnvelope | undefined {
  if (!PROHIBITION_CUE_RE.test(text)) {
    return undefined;
  }

  if (/\bthrift\b/iu.test(text) && /(?:生成|产物|generated|auto-?generated|\.java)/iu.test(text)) {
    const files = ['**/generated/**', '**/*Thrift*.java', '**/thrift-gen/**'];
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        protectPath: true,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'Thrift 生成产物路径保护',
      triggerSummary: files.join(', '),
      examples: {
        blocked: 'src/main/java/com/example/generated/OrderThrift.java',
        allowed: 'src/main/java/com/example/service/OrderService.java',
      },
    };
  }

  if (
    /(?:lockfile|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Podfile\.lock|Cargo\.lock)/iu.test(
      text,
    )
  ) {
    const files = [
      '**/package-lock.json',
      '**/yarn.lock',
      '**/pnpm-lock.yaml',
      '**/Cargo.lock',
      '**/Podfile.lock',
    ];
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        protectPath: true,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '依赖锁文件 (lockfile) 路径保护',
      triggerSummary: files.join(', '),
      examples: {
        blocked: 'package-lock.json',
        allowed: 'package.json',
      },
    };
  }

  if (
    /(?:node_modules|\bdist\/?\b|\bbuild\/?\b|构建产物|编译产物|依赖目录)/iu.test(text) &&
    /(?:改|修改|编辑|写入|直改|edit|modify|write|touch)/iu.test(text)
  ) {
    const files: string[] = [];
    if (/node_modules|依赖目录/iu.test(text)) files.push('**/node_modules/**');
    if (/\bdist\/?\b|构建产物|编译产物/iu.test(text)) files.push('**/dist/**');
    if (/\bbuild\/?\b|构建产物|编译产物/iu.test(text)) files.push('**/build/**');
    if (files.length === 0) {
      files.push('**/node_modules/**', '**/dist/**', '**/build/**');
    }
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        protectPath: true,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '构建产物/依赖目录路径保护',
      triggerSummary: files.join(', '),
      examples: {
        blocked: files[0]!.includes('node_modules') ? 'node_modules/pkg/index.js' : 'dist/index.js',
        allowed: 'src/index.ts',
      },
    };
  }

  return undefined;
}

function compileCodeForbidPatternRule(
  text: string,
  shortId: string,
  assetId: string,
  reason: string,
): PolicyDraftEnvelope | undefined {
  if (!PROHIBITION_CUE_RE.test(text)) {
    return undefined;
  }

  // 1. Java Util / Impl static inner class or enum
  if (
    /(?:util|impl|工具类|实现类)/iu.test(text) &&
    /(?:静态内部类|静态枚举|static\s+(?:class|enum|inner))/iu.test(text)
  ) {
    const files = ['**/*Util.java', '**/*Impl.java'];
    const forbidPattern = '\\bstatic\\s+(?:class|enum)\\b';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        forbidPattern,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'Java Util/Impl 禁止静态内部类/枚举',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: 'public static class Helper {} (FooUtil.java)',
        allowed: 'public class Helper {} (standalone Helper.java)',
      },
    };
  }

  // 2. Java JSON snake_case annotations
  if (
    /(?:json|jackson|fastjson|gson|序列化|反序列化)/iu.test(text) &&
    /(?:蛇形|snake_case|下划线|JsonProperty|JSONField|SerializedName)/iu.test(text)
  ) {
    const files = ['**/*.java'];
    const forbidPattern = '@(?:JsonProperty|JSONField|SerializedName)\\(\\s*"[a-z0-9]+_[a-z0-9_]+"';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        forbidPattern,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'Java JSON 禁止蛇形命名映射',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: '@JsonProperty("user_id")',
        allowed: '@JsonProperty("userId")',
      },
    };
  }

  // 3. log.warn / logger.warn
  if (/\b(?:[a-z0-9_]+(?:Log|Logger|_LOG|_LOGGER)|log|logger|Log|Logger|LOG|LOGGER)\.warn\b/u.test(text)) {
    const files = /\.java\b|\bjava\b/iu.test(text)
      ? ['**/*.java']
      : /\.(?:ts|tsx)\b|\btypescript\b/iu.test(text)
        ? ['**/*.ts', '**/*.tsx']
        : ['**/*.java', '**/*.ts', '**/*.js'];
    const forbidPattern =
      '\\b(?:[a-z0-9_]+(?:Log|Logger|_LOG|_LOGGER)|log|logger|LOG|LOGGER)\\s*\\.\\s*warn\\s*\\(';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        forbidPattern,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止使用 log.warn / logger.warn',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: 'logger.warn("unexpected state: {}", id);',
        allowed: 'logger.error("unexpected state: {}", id);',
      },
    };
  }

  // 4. SwiftUI .blur( / .compositingGroup(
  const hasBlur = /\.blur\s*\(/iu.test(text);
  const hasCompositingGroup = /\.compositingGroup\s*\(/iu.test(text);
  if (hasBlur || hasCompositingGroup) {
    const files = ['**/*.swift'];
    const forbidPattern =
      hasBlur && hasCompositingGroup
        ? '\\.(?:blur|compositingGroup)\\s*\\('
        : hasBlur
          ? '\\.blur\\s*\\('
          : '\\.compositingGroup\\s*\\(';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        forbidPattern,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'SwiftUI 渲染红线拦截',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: hasBlur ? '.blur(radius: 8)' : '.compositingGroup()',
        allowed: '.background(.ultraThinMaterial)',
      },
    };
  }

  // 5. console.log
  if (/\bconsole\.log\b/iu.test(text)) {
    const files = ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'];
    const exclude = ['**/*.test.ts', '**/*.test.js', '**/tests/**'];
    const forbidPattern = '\\bconsole\\.log\\s*\\(';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        exclude,
        forbidPattern,
        severity: /(?:严禁|禁止|不得)/u.test(text) ? 'red' : 'amber',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止在生产代码残留 console.log',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: 'console.log("debug payload", data);',
        allowed: 'logger.debug({ data }, "debug payload");',
      },
    };
  }

  // 6. pkill -9 / kill -9 inside source code/scripts
  if (
    /\bp?kill\s+-9\b/iu.test(text) &&
    /(?:代码中|源码|脚本中|\.(?:ts|js|swift|sh|py)\b|Process|NSTask)/iu.test(text)
  ) {
    const files = ['**/*.ts', '**/*.js', '**/*.swift', '**/*.sh'];
    const forbidPattern = '\\bp?kill\\s+-9\\b';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        forbidPattern,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止在代码/脚本中写入 kill -9 / pkill -9',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: 'pkill -9 AgentPulseNotch',
        allowed: 'pkill -TERM AgentPulseNotch',
      },
    };
  }

  return undefined;
}

function compileCommandGuardRule(
  text: string,
  shortId: string,
  assetId: string,
  reason: string,
  recommendedTarget?: ExportTarget,
): PolicyDraftEnvelope | undefined {
  if (!PROHIBITION_OR_CONFIRM_CUE_RE.test(text)) {
    return undefined;
  }

  if (/\bgit\s+reset\s+--hard\b/iu.test(text)) {
    const pattern = '\\bgit\\s+reset\\s+--hard\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'git reset --hard 门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'git reset --hard HEAD~1',
        allowed: 'git status && git diff',
      },
    };
  }

  if (/(?:\bgit\s+push\s+(?:--force|-f|--force-with-lease)\b|强推)/iu.test(text)) {
    const pattern = '\\bgit\\s+push\\s+(?:--force|-f|--force-with-lease)\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'confirm'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'git push --force 门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'git push --force origin main',
        allowed: 'git push origin feat/safe',
      },
    };
  }

  if (
    /(?:\bgit\s+(?:checkout\s+-b|switch\s+-c)\b|(?:创建|新建|切|切换)[^。\n]{0,16}(?:新)?分支)/iu.test(
      text,
    )
  ) {
    const pattern = '\\bgit\\s+(?:checkout\\s+-b|switch\\s+-c)\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止擅自创建新分支',
      triggerSummary: pattern,
      examples: {
        blocked: 'git checkout -b feat/auto-new',
        allowed: 'git status && git branch --show-current',
      },
    };
  }

  if (
    /(?:(?:\bgit\s+(?:add|push)|push|推送|提交|暂存)[^。\n]{0,24}\bmock\b|\bmock\b[^。\n]{0,20}(?:push|推送|提交|git))/iu.test(
      text,
    )
  ) {
    const pattern = '\\bgit\\s+(?:add|push).*[Mm][Oo][Cc][Kk]';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止提交/推送本地 mock 文件',
      triggerSummary: pattern,
      examples: {
        blocked: 'git push origin mock-test && git add local-mock.json',
        allowed: 'git add src/domain/types.ts',
      },
    };
  }

  if (
    /(?:\bgit\s+merge\s+(?:origin\/)?(?:stage|main|master)\b|(?:合并|merge)[^。\n]{0,24}\b(?:stage|main|master)\b)/iu.test(
      text,
    )
  ) {
    const pattern = '\\bgit\\s+merge\\s+(?:origin\\/)?(?:stage|main|master)\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止直接合并主干/stage 分支',
      triggerSummary: pattern,
      examples: {
        blocked: 'git merge main',
        allowed: 'git diff main...HEAD',
      },
    };
  }

  if (/\bp?kill\s+-9\b/iu.test(text)) {
    const pattern = '\\bp?kill\\s+-9\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止 kill -9 / pkill -9 强杀进程',
      triggerSummary: pattern,
      examples: {
        blocked: 'pkill -9 AgentPulseNotch',
        allowed: 'pkill -TERM AgentPulseNotch',
      },
    };
  }

  if (/\brm\s+-[a-zA-Z]*(?:rf|fr)\b/iu.test(text)) {
    const pattern = '\\brm\\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '高危 rm -rf 命令门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'rm -rf ./dist',
        allowed: 'rm ./tmp-single-file.log',
      },
    };
  }

  const guardsCommit =
    /(?:\bgit\s+commit\b|(?:禁止|严禁|不得|不要|未经)[^。\n]{0,24}\bcommit\b)/iu.test(text);
  const guardsPush =
    /(?:\bgit\s+push\b|(?:禁止|严禁|不得|不要|未经)[^。\n]{0,24}\bpush\b)/iu.test(text);

  if (guardsCommit && guardsPush) {
    const pattern = '\\bgit\\s+(?:commit|push)\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'confirm'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'git commit / push 门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'git commit -m "auto" && git push',
        allowed: 'git status && git diff --stat',
      },
    };
  }
  if (guardsCommit) {
    const pattern = '\\bgit\\s+commit\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'confirm'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'git commit 门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'git commit -m "auto"',
        allowed: 'git diff --staged',
      },
    };
  }
  if (guardsPush) {
    const isForcePush = /(?:\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|-f)\b|(?:强推|强制推送))/iu.test(text);
    const pattern = isForcePush
      ? '\\bgit\\b[^\\n]*\\bpush\\b[^\\n]*(?:--force(?:-with-lease)?|-f)\\b'
      : '\\bgit\\s+push\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'confirm'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: isForcePush ? 'git push --force 门禁' : 'git push 门禁',
      triggerSummary: pattern,
      examples: {
        blocked: isForcePush ? 'git push --force origin HEAD' : 'git push origin HEAD',
        allowed: isForcePush ? 'git push origin feat/topic' : 'git status',
      },
    };
  }

  if (recommendedTarget === 'L3_HOOK') {
    const backtickMatch = /`([a-zA-Z0-9_.-]+(?:\s+[^\n`]+)?)`/u.exec(text);
    const cmdCandidate = backtickMatch?.[1]?.trim();
    if (
      cmdCandidate !== undefined &&
      /^(?:rm|npm|pnpm|yarn|bun|docker|kubectl|terraform|git|python3?|node)\b/iu.test(cmdCandidate)
    ) {
      const fp = buildExactCommandFingerprint(cmdCandidate);
      if (!fp.isOverlyGeneric && fp.keyTokens.length >= 2) {
        const pattern = `\\b${fp.keyTokens.map((t) => escapeRegExp(t)).join('\\s+')}\\b`;
        if (
          validateSafeRegexPattern(pattern, 'pattern').ok &&
          !isForbiddenBroadRegex(pattern).forbidden
        ) {
          return {
            kind: 'commandGuard',
            rule: {
              id: `sf-guard-${shortId}`,
              pattern,
              action: 'confirm',
              reason,
              source: 'smartflow',
              assetId,
            },
            humanLabel: `${fp.fingerprint} 命令门禁`,
            triggerSummary: pattern,
            examples: {
              blocked: cmdCandidate,
              allowed: 'git status',
            },
          };
        }
      }
    }
  }

  return undefined;
}

function compileDeliveryContractRule(
  text: string,
  shortId: string,
  assetId: string,
  reason: string,
): PolicyDraftEnvelope | undefined {
  const hasDeliveryCue =
    /(?:改完|修改[^。\n]{0,24}后|提交前|交付前|完成前|推送前|发版前|before\s+(?:commit|push|delivery|pr)|after\s+(?:edit|modify))[^。\n]{0,36}(?:必须|务必|需要|一定|一律|先)?(?:跑|运行|执行|通过|校验|验证|run|pass)/iu.test(
      text,
    ) ||
    /(?:必须|一律)(?:运行|执行|跑通|通过)[^。\n]{0,24}(?:typecheck|vitest|swift\s+test|check:purity|check-architecture|mcak|mvn\s+(?:test|verify|install)|pytest)/iu.test(
      text,
    );
  if (!hasDeliveryCue) {
    return undefined;
  }

  const matchedSpecs = VERIFY_FAMILY_SPECS.filter((spec) => spec.matchRe.test(text));
  if (matchedSpecs.length === 0) {
    return undefined;
  }

  const whenModified = [...new Set(matchedSpecs.flatMap((s) => s.whenModified))];
  const requireVerify = [...new Set(matchedSpecs.map((s) => s.requireVerify))];
  const verifyHint = matchedSpecs.map((s) => s.verifyHint).join(' && ');
  const label =
    matchedSpecs.length === 1
      ? matchedSpecs[0]!.label
      : clipText(reason, 48);

  return {
    kind: 'deliveryContract',
    rule: {
      id: `sf-contract-${shortId}`,
      whenModified,
      requireVerify,
      label,
      verifyHint,
      source: 'smartflow',
      assetId,
    },
    humanLabel: label,
    triggerSummary: `${whenModified.join(', ')} -> ${verifyHint}`,
    examples: {
      blocked: matchedSpecs[0]!.blockedExample,
      allowed: matchedSpecs[0]!.allowedExample,
    },
  };
}

export function compilePolicyDraftForCandidate(
  params: {
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly canonicalTopic?: string;
    readonly recommendedTarget?: ExportTarget;
    readonly allowAutoDeliveryContracts?: boolean;
  },
  options?: { readonly allowAutoDeliveryContracts?: boolean },
): PolicyDraftEnvelope | undefined {
  const combined = `${params.title}\n${params.body}${params.canonicalTopic ? `\n${params.canonicalTopic}` : ''}`;
  const shortId = params.id.replace(/^sf_(?:cluster|sig|contract|upgrade)_/u, '');
  const reason = clipText(cleanRuleTitle(params.title), 120);
  const allowAutoDeliveryContracts =
    options?.allowAutoDeliveryContracts ?? params.allowAutoDeliveryContracts ?? false;

  return (
    compileCodeProtectPathRule(combined, shortId, params.id, reason) ??
    compileCodeForbidPatternRule(combined, shortId, params.id, reason) ??
    (allowAutoDeliveryContracts
      ? compileDeliveryContractRule(combined, shortId, params.id, reason)
      : undefined) ??
    compileCommandGuardRule(combined, shortId, params.id, reason, params.recommendedTarget)
  );
}

export function parseAndValidateL3Rule(
  draftContent: string,
  candidateId: string,
): { readonly ok: true; readonly parsed: ParsedL3Rule } | { readonly ok: false; readonly message: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(draftContent);
  } catch {
    return { ok: false, message: '规则语法校验未通过：L3 规则草案不是合法 JSON' };
  }

  const root = asRecord(raw);
  if (root === undefined) {
    return { ok: false, message: '规则语法校验未通过：L3 规则必须是 JSON 对象' };
  }

  const shortId = candidateId.replace(/^sf_(?:cluster|sig|contract|upgrade)_/u, '');
  const wrapperKind = asNonEmptyString(root.kind);
  const targetObj = wrapperKind !== undefined ? asRecord(root.rule) : root;
  if (targetObj === undefined) {
    return { ok: false, message: '规则语法校验未通过：包装对象缺少 rule 字段' };
  }

  if (wrapperKind === undefined || wrapperKind === 'commandGuard') {
    const patternCheck = validateSafeRegexPattern(targetObj.pattern, 'pattern');
    if (!patternCheck.ok) {
      return patternCheck;
    }
    const broadCheck = isForbiddenBroadRegex(patternCheck.pattern);
    if (broadCheck.forbidden) {
      return {
        ok: false,
        message: `规则语法校验未通过：${broadCheck.reason ?? '正则过宽，会误伤正常命令'}`,
      };
    }
    const action = targetObj.action;
    if (action !== 'deny' && action !== 'confirm') {
      return {
        ok: false,
        message: '规则语法校验未通过：CommandGuardRule.action 必须是 deny 或 confirm',
      };
    }
    const reason = asNonEmptyString(targetObj.reason);
    if (reason === undefined) {
      return { ok: false, message: '规则语法校验未通过：CommandGuardRule.reason 不能为空' };
    }
    const id = asNonEmptyString(targetObj.id) ?? `sf-guard-${shortId}`;
    const enabled = typeof targetObj.enabled === 'boolean' ? targetObj.enabled : undefined;
    const rule: CommandGuardRule = {
      id,
      pattern: patternCheck.pattern,
      action,
      reason,
      ...(enabled === undefined ? {} : { enabled }),
      assetId: asNonEmptyString(targetObj.assetId) ?? candidateId,
      source:
        targetObj.source === 'manual' || targetObj.source === 'smartflow'
          ? targetObj.source
          : 'smartflow',
    };
    return { ok: true, parsed: { kind: 'commandGuard', rule } };
  }

  if (wrapperKind === 'codeRule') {
    const files = readStringArray(targetObj.files);
    if (files.length === 0) {
      return { ok: false, message: '规则语法校验未通过：CodeRedlineRule.files 不能为空' };
    }
    const reason = asNonEmptyString(targetObj.reason);
    if (reason === undefined) {
      return { ok: false, message: '规则语法校验未通过：CodeRedlineRule.reason 不能为空' };
    }
    const protectPath = targetObj.protectPath === true;
    let forbidPattern: string | undefined;
    if (!protectPath || targetObj.forbidPattern !== undefined) {
      const check = validateSafeRegexPattern(targetObj.forbidPattern, 'forbidPattern');
      if (!check.ok) {
        return check;
      }
      forbidPattern = check.pattern;
    }
    const rawSeverity = targetObj.severity;
    const severity: PolicySeverity = rawSeverity === 'amber' ? 'amber' : 'red';
    const exclude = readStringArray(targetObj.exclude);
    const fixHint = asNonEmptyString(targetObj.fixHint);
    const ignoreCommentLines =
      typeof targetObj.ignoreCommentLines === 'boolean'
        ? targetObj.ignoreCommentLines
        : undefined;
    const enabled = typeof targetObj.enabled === 'boolean' ? targetObj.enabled : undefined;
    const rule: CodeRedlineRule = {
      id: asNonEmptyString(targetObj.id) ?? `sf-code-${shortId}`,
      files,
      ...(exclude.length > 0 ? { exclude } : {}),
      ...(forbidPattern === undefined ? {} : { forbidPattern }),
      ...(protectPath ? { protectPath: true } : {}),
      ...(ignoreCommentLines === undefined ? {} : { ignoreCommentLines }),
      severity,
      reason,
      ...(fixHint === undefined ? {} : { fixHint }),
      ...(enabled === undefined ? {} : { enabled }),
      assetId: asNonEmptyString(targetObj.assetId) ?? candidateId,
      source:
        targetObj.source === 'manual' || targetObj.source === 'smartflow'
          ? targetObj.source
          : 'smartflow',
    };
    return { ok: true, parsed: { kind: 'codeRule', rule } };
  }

  if (wrapperKind === 'deliveryContract') {
    const whenModified = readStringArray(targetObj.whenModified);
    if (whenModified.length === 0) {
      return {
        ok: false,
        message: '规则语法校验未通过：DeliveryContractRule.whenModified 不能为空',
      };
    }
    if (!Array.isArray(targetObj.requireVerify) || targetObj.requireVerify.length === 0) {
      return {
        ok: false,
        message: '规则语法校验未通过：DeliveryContractRule.requireVerify 不能为空',
      };
    }
    const requireVerify: string[] = [];
    for (const rawEntry of targetObj.requireVerify) {
      const check = validateSafeRegexPattern(rawEntry, 'requireVerify');
      if (!check.ok) {
        return check;
      }
      requireVerify.push(check.pattern);
    }
    const label = asNonEmptyString(targetObj.label);
    const verifyHint = asNonEmptyString(targetObj.verifyHint);
    if (label === undefined || verifyHint === undefined) {
      return {
        ok: false,
        message: '规则语法校验未通过：DeliveryContractRule 缺少 label 或 verifyHint',
      };
    }
    const exclude = readStringArray(targetObj.exclude);
    const enabled = typeof targetObj.enabled === 'boolean' ? targetObj.enabled : undefined;
    const rule: DeliveryContractRule = {
      id: asNonEmptyString(targetObj.id) ?? `sf-contract-${shortId}`,
      whenModified,
      ...(exclude.length > 0 ? { exclude } : {}),
      requireVerify,
      label,
      verifyHint,
      ...(enabled === undefined ? {} : { enabled }),
      assetId: asNonEmptyString(targetObj.assetId) ?? candidateId,
      source:
        targetObj.source === 'manual' || targetObj.source === 'smartflow'
          ? targetObj.source
          : 'smartflow',
    };
    return { ok: true, parsed: { kind: 'deliveryContract', rule } };
  }

  return {
    ok: false,
    message: `规则语法校验未通过：不支持的 L3 规则类型 ${wrapperKind}`,
  };
}
