import { buildExactCommandFingerprint, isNoiseErrorSignature } from './detectors.js';
import type {
  DismissedNegativeMemory,
  DistillPolicyConfig,
  ExistingRuleDocument,
  GateDecisionStep,
  QualifiedAtom,
  SemanticVerdictInput,
  SignalAtom,
} from './types.js';

export interface QualificationContext {
  readonly policy: DistillPolicyConfig;
  readonly coreProjectKeys?: ReadonlySet<string>;
  readonly dismissedMemories: readonly DismissedNegativeMemory[];
  readonly hasLlmConfigured: boolean;
  readonly existingRuleDocs: readonly (ExistingRuleDocument | string)[];
}

const NORMATIVE_BOUNDARY_RE =
  /(禁止|严禁|不得|必须|一律|严防|切勿|务必|不要|别用|只能|必须先|never|must|forbidden|always|do\s+not|don't|prohibit)/iu;

const STRONG_BOUNDARY_RE =
  /(禁止|严禁|不得|必须|一律|严防|切勿|never|must|forbidden|always)/iu;

const QUESTION_LIKE_RE =
  /[?？]\s*$|(?:是不是|为什么|怎么|能否|可否|吗|呢)(?:\s|[?？])*$/u;

const CASUAL_NARRATIVE_RE =
  /^(?:但是|不过|其实|好像|刚才|顺便|那个|我觉得|顺带|刚刚)/u;

const CLASS_OR_STACK_PASTE_RE =
  /(?:^|\s)(?:com|org|net|io|java|javax|jakarta)\.[a-z0-9_]+(?:\.[A-Za-z0-9_$]+){2,}|^\s*at\s+[A-Za-z0-9_$.]+\(/u;

const BUG_REPORT_NARRATIVE_RE =
  /(?:动效|动画|卡顿|闪烁|弹窗|错位|没反应|不显示|报了个错|崩了|白屏)/u;

const HOLLOW_REASON_SET = new Set([
  '不行',
  '算了',
  '拒绝',
  '取消',
  '不要',
  '不用了',
  '波次变更回退',
  '波次回退',
  '回退',
  'no',
  'nope',
  'cancel',
  'reject',
  'rollback',
]);

function hasMeaningfulReasonText(text: string | undefined): boolean {
  if (!text) return false;
  const compact = text.trim().toLowerCase().replace(/[\s，。！？,.!?、；;：:]+/gu, '');
  return compact.length >= 6 && !HOLLOW_REASON_SET.has(compact);
}

function normalizeFingerprintKey(fp: string): string {
  return fp.trim().toLowerCase().replace(/\s+/gu, ' ');
}

function stripTrailingTrapMetadata(
  value: string,
  projectTokens: readonly string[],
): string {
  let current = value.trim();
  let changed = true;
  while (changed && current.length > 0) {
    changed = false;
    const fixKindStripped = current.replace(
      /::(?:env_or_config|command_flag|source_edit|unknown)$/u,
      '',
    );
    if (fixKindStripped !== current && fixKindStripped.length > 0) {
      current = fixKindStripped;
      changed = true;
    }

    for (const proj of projectTokens) {
      for (const sep of ['::', ':', '@']) {
        const suffix = `${sep}${proj}`;
        if (current.endsWith(suffix) && current.length > suffix.length) {
          current = current.slice(0, current.length - suffix.length);
          changed = true;
        }
      }
    }

    const hashMatch = /^(.*?)(?:::|:|#)([0-9a-f]{6,40})$/u.exec(current);
    if (
      hashMatch?.[1] &&
      hashMatch[2] &&
      (hashMatch[2].length >= 8 || /[a-f]/u.test(hashMatch[2]))
    ) {
      current = hashMatch[1];
      changed = true;
    }
  }
  return current;
}

function collectTrapAlignmentKeys(
  fp: string,
  atom: SignalAtom,
): Set<string> {
  const keys = new Set<string>();
  const norm = normalizeFingerprintKey(fp);
  if (!norm) return keys;

  const projectTokens = [atom.projectName, atom.projectKey]
    .filter((p): p is string => Boolean(p && p.trim().length > 0))
    .map((p) => p.trim().toLowerCase());

  const seeds = new Set<string>([norm]);
  if (norm.startsWith('signal:')) {
    const afterSignal = norm.slice('signal:'.length);
    if (afterSignal) {
      seeds.add(afterSignal);
      const afterType = afterSignal.replace(
        /^(?:real_env_trap|env_trap|trap|correction|workflow):/u,
        '',
      );
      if (afterType) {
        seeds.add(afterType);
        for (const proj of projectTokens) {
          if (afterType.startsWith(`${proj}:`) && afterType.length > proj.length + 1) {
            seeds.add(afterType.slice(proj.length + 1));
          }
        }
        const genericProjMatch = /^[^\s:]+:(?!:)(?!\s)(.+)$/u.exec(afterType);
        if (genericProjMatch?.[1] && !afterType.startsWith('trap:')) {
          seeds.add(genericProjMatch[1]);
        }
      }
    }
  }

  for (const seed of [...seeds]) {
    if (seed.startsWith('trap:') && seed.length > 'trap:'.length) {
      seeds.add(seed.slice('trap:'.length));
    }
  }

  for (const seed of seeds) {
    keys.add(seed);
    const stripped = stripTrailingTrapMetadata(seed, projectTokens);
    if (stripped) {
      keys.add(stripped);
      if (stripped.startsWith('trap:') && stripped.length > 'trap:'.length) {
        keys.add(stripped.slice('trap:'.length));
      }
    }
  }

  return keys;
}

function normalizeSummaryForSimilarity(text: string): string {
  return text.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '');
}

function buildCharBigrams(normalized: string): Set<string> {
  const bigrams = new Set<string>();
  for (let i = 0; i + 1 < normalized.length; i += 1) {
    bigrams.add(normalized.slice(i, i + 2));
  }
  return bigrams;
}

function computeCharBigramJaccard(a: string, b: string): number {
  const gramsA = buildCharBigrams(a);
  const gramsB = buildCharBigrams(b);
  if (gramsA.size === 0 || gramsB.size === 0) return 0;
  let intersect = 0;
  for (const gram of gramsA) {
    if (gramsB.has(gram)) intersect += 1;
  }
  const union = gramsA.size + gramsB.size - intersect;
  return union > 0 ? intersect / union : 0;
}

function dismissedReasonLabel(reason: DismissedNegativeMemory['reason']): string {
  switch (reason) {
    case 'one_off':
      return '一次性噪音';
    case 'too_broad':
      return '规则过宽';
    case 'low_value':
      return '低价值';
    case 'covered':
      return '已被既有规则覆盖';
    case 'other':
      return '其他个人偏好';
  }
}

function normalizeRuleClause(text: string): string {
  return text
    .toLowerCase()
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/[`*_>#]/gu, ' ')
    .replace(/^\s*(?:[-+]|\d+[.)])\s+/gmu, '')
    .replace(/[，。！？、；;：:（）()【】[\]"'“”‘’]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function buildTextShingles(normalized: string): Set<string> {
  const tokens = new Set<string>();
  const words = normalized.split(' ').filter((w) => w.length >= 2);
  for (const w of words) {
    tokens.add(w);
  }
  const compactCjk = normalized.replace(/[^\u4e00-\u9fff]/gu, '');
  for (let i = 0; i + 1 < compactCjk.length; i += 1) {
    tokens.add(compactCjk.slice(i, i + 2));
  }
  return tokens;
}

function computeOverlapScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersect = 0;
  for (const item of a) {
    if (b.has(item)) intersect += 1;
  }
  const minSize = Math.min(a.size, b.size);
  return minSize > 0 ? intersect / minSize : 0;
}

function normalizeDocInput(doc: ExistingRuleDocument | string, index: number): ExistingRuleDocument {
  if (typeof doc === 'string') {
    const firstLine = doc.split('\n').find((l) => l.trim().length > 0)?.trim() ?? `既有规则 #${index + 1}`;
    return {
      id: `doc-${index + 1}`,
      title: firstLine.replace(/^#+\s*/u, '').slice(0, 60),
      content: doc,
    };
  }
  return doc;
}

interface PreIndexedRuleClause {
  readonly trimmed: string;
  readonly norm: string;
  readonly shingles: Set<string>;
  readonly hasNormativeBoundary: boolean;
}

const RULE_DOC_CLAUSE_CACHE_MAX = 256;
const ruleDocClauseCache = new Map<string, readonly PreIndexedRuleClause[]>();

function getPreIndexedRuleClauses(content: string): readonly PreIndexedRuleClause[] {
  const cached = ruleDocClauseCache.get(content);
  if (cached !== undefined) {
    return cached;
  }

  const rawClauses = content.split(/[\n。；;]+/u);
  const indexed: PreIndexedRuleClause[] = [];
  for (const rawClause of rawClauses) {
    const trimmed = rawClause.trim();
    if (trimmed.length < 6) continue;
    const norm = normalizeRuleClause(trimmed);
    if (norm.length < 6) continue;
    indexed.push({
      trimmed: trimmed.slice(0, 100),
      norm,
      shingles: buildTextShingles(norm),
      hasNormativeBoundary: NORMATIVE_BOUNDARY_RE.test(trimmed),
    });
  }

  if (ruleDocClauseCache.size >= RULE_DOC_CLAUSE_CACHE_MAX) {
    const oldestKey = ruleDocClauseCache.keys().next().value;
    if (oldestKey !== undefined) {
      ruleDocClauseCache.delete(oldestKey);
    }
  }
  ruleDocClauseCache.set(content, indexed);
  return indexed;
}

function findDuplicateInRuleCorpus(
  atom: SignalAtom,
  semanticVerdict: SemanticVerdictInput | undefined,
  existingRuleDocs: readonly (ExistingRuleDocument | string)[],
): { readonly docTitle: string; readonly matchedClause: string } | undefined {
  const candidateTexts = [
    semanticVerdict?.normalizedConstraint,
    semanticVerdict?.normalizedTitle,
    atom.userReason,
    atom.summary,
  ]
    .filter((t): t is string => Boolean(t && t.trim().length >= 6))
    .map((t) => normalizeRuleClause(t))
    .filter((t) => t.length >= 6);

  if (candidateTexts.length === 0) return undefined;

  const candidateShingles = candidateTexts.map((t) => ({
    text: t,
    shingles: buildTextShingles(t),
  }));

  const cmdNorm = atom.rawCommand
    ? buildExactCommandFingerprint(atom.rawCommand)
    : undefined;
  const cmdKey =
    cmdNorm && !cmdNorm.isOverlyGeneric && cmdNorm.keyTokens.length >= 2
      ? cmdNorm.fingerprint.toLowerCase()
      : undefined;

  for (let i = 0; i < existingRuleDocs.length; i += 1) {
    const doc = normalizeDocInput(existingRuleDocs[i]!, i);
    if (
      doc.scope === 'project' &&
      doc.projectKey &&
      atom.projectKey &&
      doc.projectKey !== atom.projectKey
    ) {
      continue;
    }

    // 全量切分并预索引整个规则文档（严禁截断前 8KB），避免 900+ 候选重复切分构建 shingle
    const clauses = getPreIndexedRuleClauses(doc.content);
    for (const clause of clauses) {
      for (const cand of candidateShingles) {
        if (
          cand.text.length >= 10 &&
          (clause.norm.includes(cand.text) || cand.text.includes(clause.norm))
        ) {
          return {
            docTitle: doc.title,
            matchedClause: clause.trimmed,
          };
        }

        const overlap = computeOverlapScore(cand.shingles, clause.shingles);
        if (overlap >= 0.72 && Math.min(cand.shingles.size, clause.shingles.size) >= 4) {
          return {
            docTitle: doc.title,
            matchedClause: clause.trimmed,
          };
        }
      }

      if (cmdKey && clause.norm.includes(cmdKey) && clause.hasNormativeBoundary) {
        return {
          docTitle: doc.title,
          matchedClause: clause.trimmed,
        };
      }
    }
  }

  return undefined;
}

/**
 * 7 道串行闸门资格审核，为每个原子记录完整可白盒解释的 `GateDecisionStep[]`。
 */
export function qualifyAtom(
  atom: SignalAtom,
  ctx: QualificationContext,
): QualifiedAtom {
  const trace: GateDecisionStep[] = [];
  let semanticVerdict = atom.preExistingVerdict;

  const rejectWith = (
    gateId: string,
    gateLabel: string,
    reason: string,
    filteredReasonCode: string,
  ): QualifiedAtom => {
    trace.push({ gateId, gateLabel, outcome: 'reject', reason });
    return {
      atom,
      accepted: false,
      trace,
      semanticVerdict,
      filteredReasonCode,
    };
  };

  // Gate 1: DetectorEnabledGate
  if (!ctx.policy.enabledDetectors[atom.detectorId]) {
    return rejectWith(
      'detector_enabled',
      '探测器开关校验',
      `探测器「${atom.detectorId}」已在当前策略中关闭`,
      'detector_disabled',
    );
  }
  trace.push({
    gateId: 'detector_enabled',
    gateLabel: '探测器开关校验',
    outcome: 'pass',
    reason: `探测器「${atom.detectorId}」已启用`,
  });

  // Gate 2: CoreProjectGate
  if (atom.scope === 'global') {
    trace.push({
      gateId: 'core_project',
      gateLabel: '核心项目与作用域闸门',
      outcome: 'pass',
      reason: '全局作用域规则直接放行',
    });
  } else if (atom.triggeredInLiveFlow) {
    trace.push({
      gateId: 'core_project',
      gateLabel: '核心项目与作用域闸门',
      outcome: 'pass',
      reason: '来自实时审批/交互现场的高意向信号，免核心仓白名单限制',
    });
  } else if (ctx.coreProjectKeys === undefined) {
    trace.push({
      gateId: 'core_project',
      gateLabel: '核心项目与作用域闸门',
      outcome: 'pass',
      reason: '未设置核心项目白名单限制，放行当前项目信号',
    });
  } else if (atom.projectKey && ctx.coreProjectKeys.has(atom.projectKey)) {
    trace.push({
      gateId: 'core_project',
      gateLabel: '核心项目与作用域闸门',
      outcome: 'pass',
      reason: `项目「${atom.projectName}」属于核心项目白名单`,
    });
  } else {
    return rejectWith(
      'core_project',
      '核心项目与作用域闸门',
      `项目「${atom.projectName}」不在核心项目白名单内且非实时强拒绝现场`,
      'non_core_project',
    );
  }

  // Gate 3: NoiseFilterGate
  const flags = new Set(atom.qualityFlags ?? []);
  if (
    flags.has('hollow_wave_rollback') ||
    (atom.detectorId === 'wave_rollback_context' &&
      !hasMeaningfulReasonText(atom.userReason) &&
      !atom.summary.includes('风险标签') &&
      !atom.summary.includes('冲突文件') &&
      !atom.summary.includes('失败上下文'))
  ) {
    return rejectWith(
      'noise_filter',
      '噪音与日常开发循环过滤',
      '空洞波次回退（缺少具体回退原因、风险标签或冲突文件），已作为噪音过滤',
      'hollow_wave_rollback',
    );
  }

  if (
    flags.has('noise_error_signature') ||
    (atom.errorSignature !== undefined && isNoiseErrorSignature(atom.errorSignature))
  ) {
    return rejectWith(
      'noise_filter',
      '噪音与日常开发循环过滤',
      `报错签名「${atom.errorSignature ?? atom.summary}」属于测试横幅、编译器告警或泛型沙箱提示，非真实环境暗坑`,
      'noise_error_signature',
    );
  }

  if (
    flags.has('normal_source_fix_cycle') ||
    (atom.detectorId === 'real_env_trap' &&
      (atom.fixKind === 'source_edit' || atom.fixKind === 'unknown'))
  ) {
    return rejectWith(
      'noise_filter',
      '噪音与日常开发循环过滤',
      '属于“改业务代码→重跑测试通过”的正常开发循环，不沉淀为环境避坑指南',
      'normal_source_fix_cycle',
    );
  }

  if (
    flags.has('overly_generic_command') ||
    (atom.detectorId === 'approval_reject_exact' &&
      atom.rawCommand !== undefined &&
      buildExactCommandFingerprint(atom.rawCommand).isOverlyGeneric &&
      !hasMeaningfulReasonText(atom.userReason))
  ) {
    return rejectWith(
      'noise_filter',
      '噪音与日常开发循环过滤',
      `命令「${atom.rawCommand ?? atom.fingerprint}」指纹过于宽泛且缺少明确修改理由，拒绝沉淀`,
      'overly_generic_command',
    );
  }

  if (atom.detectorId === 'semantic_correction' && !semanticVerdict) {
    const text = (atom.userReason ?? atom.summary).trim();
    const compactLen = text.replace(/\s+/gu, '').length;
    const hasNormative = NORMATIVE_BOUNDARY_RE.test(text);

    if (compactLen < 6) {
      return rejectWith(
        'noise_filter',
        '噪音与日常开发循环过滤',
        '纠偏内容过短，缺乏可执行的规则语义',
        'casual_chatter_noise',
      );
    }
    if (flags.has('casual_chatter_or_unstructured')) {
      return rejectWith(
        'noise_filter',
        '噪音与日常开发循环过滤',
        '属于非结构化日常闲聊或碎片发言，不参与规则沉淀',
        'casual_chatter_noise',
      );
    }
    if (!hasNormative && QUESTION_LIKE_RE.test(text)) {
      return rejectWith(
        'noise_filter',
        '噪音与日常开发循环过滤',
        `发言「${text.slice(0, 40)}」为疑问/探讨句且无明确规范约束词，过滤为日常对话`,
        'casual_chatter_noise',
      );
    }
    if (!hasNormative && CLASS_OR_STACK_PASTE_RE.test(text)) {
      return rejectWith(
        'noise_filter',
        '噪音与日常开发循环过滤',
        '内容为贴入的类名/包路径或堆栈片段且缺少明确规范约束，不作为规则沉淀',
        'casual_chatter_noise',
      );
    }
    if (!hasNormative && BUG_REPORT_NARRATIVE_RE.test(text)) {
      return rejectWith(
        'noise_filter',
        '噪音与日常开发循环过滤',
        '属于单次 UI/缺陷现象反馈且无泛化约束边界，过滤为一次性 Bug 报告',
        'casual_chatter_noise',
      );
    }
    if (!hasNormative && CASUAL_NARRATIVE_RE.test(text)) {
      return rejectWith(
        'noise_filter',
        '噪音与日常开发循环过滤',
        `属于口语叙事讨论（「${text.slice(0, 40)}」）而非工程红线，直接刷除`,
        'casual_chatter_noise',
      );
    }
    if (!hasNormative) {
      return rejectWith(
        'noise_filter',
        '噪音与日常开发循环过滤',
        `未检测到明确约束语义且未经语义模型验证（${text.slice(0, 40)}）`,
        'casual_chatter_noise',
      );
    }
  }

  trace.push({
    gateId: 'noise_filter',
    gateLabel: '噪音与日常开发循环过滤',
    outcome: 'pass',
    reason: '通过噪音、横幅、常规修 Bug 与口语闲聊过滤',
  });

  // Gate 4: DismissedMemoryGate
  const atomFpNorm = normalizeFingerprintKey(atom.fingerprint);
  const rawCmdFpNorm = atom.rawCommand
    ? normalizeFingerprintKey(buildExactCommandFingerprint(atom.rawCommand).fingerprint)
    : undefined;
  const atomTrapKeys =
    atom.detectorId === 'real_env_trap' ? collectTrapAlignmentKeys(atom.fingerprint, atom) : undefined;
  const atomSummaryNorm = normalizeSummaryForSimilarity(atom.summary);

  const matchedDismissed = ctx.dismissedMemories.find((mem) => {
    if (mem.detectorId && mem.detectorId !== atom.detectorId) {
      return false;
    }
    const memNorm = normalizeFingerprintKey(mem.fingerprint);
    if (memNorm) {
      if (memNorm === atomFpNorm || (rawCmdFpNorm !== undefined && memNorm === rawCmdFpNorm)) {
        return true;
      }
      if (atomTrapKeys !== undefined) {
        const memTrapKeys = collectTrapAlignmentKeys(mem.fingerprint, atom);
        for (const key of memTrapKeys) {
          if (atomTrapKeys.has(key) || (rawCmdFpNorm !== undefined && key === rawCmdFpNorm)) {
            return true;
          }
        }
      }
    }

    if (
      mem.detectorId === atom.detectorId &&
      mem.summary !== undefined &&
      atomSummaryNorm.length >= 8
    ) {
      const memSummaryNorm = normalizeSummaryForSimilarity(mem.summary);
      if (
        memSummaryNorm.length >= 8 &&
        computeCharBigramJaccard(memSummaryNorm, atomSummaryNorm) >= 0.72
      ) {
        return true;
      }
    }

    return false;
  });

  if (matchedDismissed) {
    const label = dismissedReasonLabel(matchedDismissed.reason);
    const extra = matchedDismissed.summary ? `（${matchedDismissed.summary}）` : '';
    return rejectWith(
      'dismissed_memory',
      '负样本忽略记忆屏蔽',
      `你曾将该类候选标记为“${label}”${extra}，跨版本永久屏蔽不再反复打扰`,
      'dismissed_negative_memory',
    );
  }
  trace.push({
    gateId: 'dismissed_memory',
    gateLabel: '负样本忽略记忆屏蔽',
    outcome: 'pass',
    reason: '未命中历史忽略负样本记忆',
  });

  // Gate 5: SemanticJudgeGate
  if (atom.detectorId !== 'semantic_correction') {
    trace.push({
      gateId: 'semantic_judge',
      gateLabel: '分层语义裁决闸门',
      outcome: 'skipped',
      reason: '纯机械高确定性原子，无需模型判定',
    });
  } else if (semanticVerdict) {
    const minConfidence = ctx.policy.strictness === 'strict' ? 0.80 : 0.72;
    if (semanticVerdict.reusable && semanticVerdict.confidence >= minConfidence) {
      trace.push({
        gateId: 'semantic_judge',
        gateLabel: '分层语义裁决闸门',
        outcome: 'pass',
        reason: `语义模型裁决通过（置信度 ${semanticVerdict.confidence.toFixed(2)} ≥ ${minConfidence.toFixed(2)}）：${semanticVerdict.rationale}`,
      });
    } else {
      return rejectWith(
        'semantic_judge',
        '分层语义裁决闸门',
        `语义模型裁决未通过（reusable=${String(semanticVerdict.reusable)}, confidence=${semanticVerdict.confidence.toFixed(2)} < ${minConfidence.toFixed(2)}）：${semanticVerdict.rationale}`,
        semanticVerdict.reusable ? 'semantic_low_confidence' : 'semantic_not_reusable',
      );
    }
  } else if (!ctx.hasLlmConfigured) {
    return rejectWith(
      'semantic_judge',
      '分层语义裁决闸门',
      '未配置轻量模型，按宁缺毋滥策略跳过口语对话挖掘，仅运行高确定性机械原子',
      'llm_not_configured',
    );
  } else {
    trace.push({
      gateId: 'semantic_judge',
      gateLabel: '分层语义裁决闸门',
      outcome: 'skipped',
      reason: '已配置轻量模型但尚未精判，入队 `pendingSemanticBatch` 等待闲时批处理（绝不直接放行）',
    });
    return {
      atom,
      accepted: false,
      trace,
      filteredReasonCode: 'pending_semantic_judge',
      pendingSemanticJudge: true,
    };
  }

  // Gate 6: RecurrenceGate
  const isStrict = ctx.policy.strictness === 'strict';
  let recurrencePass = false;
  let recurrenceReason = '';

  switch (atom.detectorId) {
    case 'approval_reject_exact': {
      const hasLiveReason = atom.triggeredInLiveFlow && hasMeaningfulReasonText(atom.userReason);
      const hasStandardReason = !isStrict && hasMeaningfulReasonText(atom.userReason);
      if (atom.totalOccurrences >= 2) {
        recurrencePass = true;
        recurrenceReason = `同类命令已被拒绝/退回 ${atom.totalOccurrences} 次，满足复现门槛`;
      } else if (hasLiveReason || hasStandardReason) {
        recurrencePass = true;
        recurrenceReason = '携带明确修改理由的实时退回/拒绝信号，可直接生成草案供确认';
      } else {
        recurrenceReason = `单次无明确理由的审批拒绝（occurrences=${atom.totalOccurrences} < 2），暂不沉淀`;
      }
      break;
    }
    case 'real_env_trap': {
      const minSessions = isStrict ? 3 : 2;
      if (atom.distinctSessions >= minSessions) {
        recurrencePass = true;
        recurrenceReason = `真实环境暗坑已在 ${atom.distinctSessions} 个独立会话中复现（≥ ${minSessions}）`;
      } else {
        recurrenceReason = `环境暗坑独立会话数不足（${atom.distinctSessions} < ${minSessions}）`;
      }
      break;
    }
    case 'l1_violation_upgrade': {
      if (atom.totalOccurrences >= 2) {
        recurrencePass = true;
        recurrenceReason = `已生效 L1 规则复发 ${atom.totalOccurrences} 次（≥ 2），具备升维条件`;
      } else {
        recurrenceReason = `L1 规则复发次数不足（${atom.totalOccurrences} < 2）`;
      }
      break;
    }
    case 'wave_rollback_context': {
      const minOcc = isStrict ? 2 : 1;
      const hasLiveContext =
        atom.triggeredInLiveFlow &&
        (hasMeaningfulReasonText(atom.userReason) ||
          atom.summary.includes('风险标签') ||
          atom.summary.includes('冲突文件') ||
          atom.summary.includes('失败上下文'));
      if (atom.totalOccurrences >= minOcc || hasLiveContext) {
        recurrencePass = true;
        recurrenceReason = hasLiveContext
          ? '携带明确原因或冲突/风险上下文的实时波次回退信号'
          : `有上下文的波次回退出现 ${atom.totalOccurrences} 次（≥ ${minOcc}）`;
      } else {
        recurrenceReason = `波次回退复现次数不足（${atom.totalOccurrences} < ${minOcc}）`;
      }
      break;
    }
    case 'semantic_correction': {
      const constraintText = semanticVerdict?.normalizedConstraint || atom.summary;
      const hasStrongBoundary = STRONG_BOUNDARY_RE.test(constraintText);
      const highConfThreshold = isStrict ? 0.85 : 0.78;
      if (atom.distinctSessions >= 2) {
        recurrencePass = true;
        recurrenceReason = `语义纠偏已在 ${atom.distinctSessions} 个独立会话中复现（≥ 2）`;
      } else if (
        semanticVerdict &&
        semanticVerdict.confidence >= highConfThreshold &&
        hasStrongBoundary
      ) {
        recurrencePass = true;
        recurrenceReason = `单次高置信强边界规范（confidence=${semanticVerdict.confidence.toFixed(2)} ≥ ${highConfThreshold.toFixed(2)}，含明确禁止/必须边界词）`;
      } else {
        recurrenceReason = `语义纠偏独立会话数不足（${atom.distinctSessions} < 2）且未达到单次高置信强边界标准`;
      }
      break;
    }
  }

  if (!recurrencePass) {
    return rejectWith('recurrence', '复现频次与稳定性闸门', recurrenceReason, 'insufficient_recurrence');
  }
  trace.push({
    gateId: 'recurrence',
    gateLabel: '复现频次与稳定性闸门',
    outcome: 'pass',
    reason: recurrenceReason,
  });

  // Gate 7: CorpusDedupeGate（全量既有规则语料，绝不截断前 8KB）
  const dupMatch = findDuplicateInRuleCorpus(atom, semanticVerdict, ctx.existingRuleDocs);
  if (dupMatch) {
    return rejectWith(
      'corpus_dedupe',
      '全量既有规则语料去重',
      `已被既有规则「${dupMatch.docTitle}」覆盖（命中条款：「${dupMatch.matchedClause}」）`,
      'duplicate_existing_rule',
    );
  }
  trace.push({
    gateId: 'corpus_dedupe',
    gateLabel: '全量既有规则语料去重',
    outcome: 'pass',
    reason: `全量检索 ${ctx.existingRuleDocs.length} 份既有规则文档，未发现重复条款`,
  });

  return {
    atom,
    accepted: true,
    trace,
    semanticVerdict,
  };
}
