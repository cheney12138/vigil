import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import {
  parsePolicyJson,
  type CodeRedlineRule,
  type CommandGuardRule,
  type DeliveryContractRule,
} from '@agentpulse/policy';
import type { SmartFlowConfig } from '@smartflow/adapters';
import type { ExportTarget } from '@smartflow/core';
import { DEFAULT_SHADOW_REPLAY_WINDOW_DAYS } from '../../../domain/artifact-effectiveness.js';
import {
  buildDeterministicSkillGuide,
  buildExactCommandFingerprint,
  classifyWorkflowSkillAction,
  compileQualifiedAtom,
  detectApprovalRejectAtoms,
  detectRealEnvTrapAtoms,
  detectSemanticCorrectionAtoms,
  detectWaveRollbackAtoms,
  inferWorkflowFileScope,
  isNoiseErrorSignature,
  isWorkflowCoveredByActiveSkills,
  matchWorkflowTrapPlaybooks,
  mergeOverlappingWorkflowCandidates,
  qualifyAtom,
  qualifyWorkflowSkillSteps,
  unwrapVigilFeedbackWrapper,
  type MergedWorkflowCandidate,
  type QualificationContext,
  type WorkflowMergeCandidateInput,
  type WorkflowSkillStepInput,
  type WorkflowTrapInput,
} from '../../../domain/distillation/index.js';
import type {
  ApprovalRejectInput,
  AssetCandidate,
  AssetEvidenceSnippet,
  AssetTargetOption,
  AtomDetectorId,
  CompiledAtomDraft,
  EnvTrapInput,
  ExistingRuleDocument,
  GateDecisionStep,
  SemanticCorrectionInput,
  SemanticVerdictInput,
  SignalAtom,
  WaveRollbackInput,
} from '../../../domain/types.js';
import type { HandbookRuleTopic } from '../../../ports/managed-artifacts.js';
import {
  listExecutableSkillsSync,
  type ExecutableSkillStep,
} from '../../managed-artifacts/fs-executable-skill-store.js';
import {
  formatDisplayPath,
  vigilHandbookRulesDir,
  vigilManagedSkillMdPath,
  vigilProjectHandbookPath,
  vigilProjectPolicyPath,
} from '../../managed-artifacts/paths.js';
import type { LiveCorrectionKind } from '../correction-recorder.js';
import type { DistillPolicyStore } from '../distill-policy-store.js';
import {
  findDismissedMemory,
  isRescued,
  pushRejectedRecord,
} from './candidate-helpers.js';
import {
  buildProjectTargetOptions,
  findMatchingRulebook,
  getProjectCorpus,
  isAlreadyExported,
  isCoveredByCorpus,
  resolveProject,
} from './corpus-and-targets.js';
import {
  buildPolicyPreviewDiff,
  parseAndValidateL3Rule,
} from './policy-compiler.js';
import {
  ABORTED_ERROR_RE,
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  buildPreviewDiff,
  CATEGORY_LABELS,
  cleanRuleTitle,
  clipText,
  collapseWs,
  computeCandidateSourceDigest,
  DETECTOR_LABELS,
  EXPLICIT_RULE_CUES_RE,
  extractRawWorkflowStepsFromPayload,
  extractShortErrorLine,
  getTableColumns,
  IGNORED_SIGNAL_PROJECTS,
  isLegacyMigratedSignal,
  isNoisyCommand,
  MAX_WORKFLOW_SKILLS_PER_PROJECT,
  MAX_WORKFLOW_SKILLS_TOTAL,
  MS_PER_DAY,
  NOISY_ERROR_SNIPPET_RE,
  normalizeTimestampMs,
  PENDING_SEMANTIC_WINDOW_MS,
  PROHIBITION_OR_CONFIRM_CUE_RE,
  readTargetFileCached,
  sanitizeSlugPart,
  sha1Hex,
  tableExists,
  VERIFY_FAMILY_SPECS,
  type CorpusPool,
  type DistillRunContext,
  type ParsedCorrectionSignalPayload,
  type ParsedTrapSignalPayload,
  type PolicyDraftEnvelope,
  type RawLiveCorrectionRow,
  type RawSignalRow,
  type RawToolInvocationAggRow,
  type ResolvedProject,
  type VerifyFamilySpec,
  type WorkbenchPathContext,
} from './workbench-types.js';

export interface SignalCandidateContext extends Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'> {
  readonly policyStore: DistillPolicyStore;
  readonly candidateAtomFingerprints: Map<string, string>;
  readonly mergedCandidateFingerprints: Map<string, readonly string[]>;
}

function loadSessionMutatedPaths(
  db: DatabaseSync,
  targetSessionIds: ReadonlySet<string>,
): Map<string, string[]> {
  const bySession = new Map<string, string[]>();
  if (targetSessionIds.size === 0 || !tableExists(db, 'tool_invocations')) {
    return bySession;
  }
  try {
    const cols = getTableColumns(db, 'tool_invocations');
    if (!cols.has('session_id') || !cols.has('action_kind')) {
      return bySession;
    }
    const nullChecks: string[] = [];
    if (cols.has('primary_target')) nullChecks.push("NULLIF(primary_target, '') IS NULL");
    if (cols.has('target_path')) nullChecks.push("NULLIF(target_path, '') IS NULL");
    if (cols.has('file_path')) nullChecks.push("NULLIF(file_path, '') IS NULL");
    const argsProjection =
      nullChecks.length > 0
        ? `CASE WHEN ${nullChecks.join(' AND ')} THEN SUBSTR(args_json, 1, 512) ELSE NULL END AS args_json`
        : 'SUBSTR(args_json, 1, 512) AS args_json';

    const selectCols = [
      ...(cols.has('primary_target') ? ['primary_target'] : []),
      ...(cols.has('target_path') ? ['target_path'] : []),
      ...(cols.has('file_path') ? ['file_path'] : []),
      ...(cols.has('args_json') ? [argsProjection] : []),
      ...(cols.has('raw_command') ? ['SUBSTR(raw_command, 1, 512) AS raw_command'] : []),
    ];
    if (selectCols.length === 0) {
      return bySession;
    }

    const sessionIdList = [...targetSessionIds];
    const CHUNK_SIZE = 400;
    let remaining = 5000;
    const orderClause = cols.has('timestamp') ? 'ORDER BY timestamp DESC ' : '';

    for (let i = 0; i < sessionIdList.length && remaining > 0; i += CHUNK_SIZE) {
      const chunk = sessionIdList.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT session_id, ${selectCols.join(', ')}
           FROM tool_invocations
           WHERE action_kind = 'file_mutate'
             AND session_id IN (${placeholders})
           ${orderClause}LIMIT ?`,
        )
        .all(...chunk, remaining) as readonly Record<string, unknown>[];
      remaining -= rows.length;

      for (const row of rows) {
        const sid = asNonEmptyString(row.session_id);
        if (sid === undefined) continue;
        let filePath =
          asNonEmptyString(row.primary_target) ??
          asNonEmptyString(row.target_path) ??
          asNonEmptyString(row.file_path);

        if (filePath === undefined && typeof row.args_json === 'string') {
          try {
            const parsed = JSON.parse(row.args_json) as Record<string, unknown>;
            filePath =
              asNonEmptyString(parsed.file_path) ??
              asNonEmptyString(parsed.target_path) ??
              asNonEmptyString(parsed.path) ??
              asNonEmptyString(parsed.file);
          } catch {
            // Fallback for args_json truncated at 512 chars
            const m = /"(?:file_path|target_path|path|file)"\s*:\s*"([^"\\]+)"/u.exec(
              row.args_json,
            );
            if (m?.[1] !== undefined) {
              filePath = asNonEmptyString(m[1]);
            }
          }
        }
        if (filePath === undefined) {
          const rawCmd = asNonEmptyString(row.raw_command);
          if (rawCmd !== undefined && !/[\r\n]/u.test(rawCmd)) {
            filePath = rawCmd;
          }
        }
        if (filePath === undefined) continue;

        let list = bySession.get(sid);
        if (list === undefined) {
          list = [];
          bySession.set(sid, list);
        }
        list.push(filePath);
      }
    }
  } catch {
    // Fail-open
  }
  return bySession;
}

function loadHistoricalProjectTraps(
  db: DatabaseSync,
  projectMap: ReadonlyMap<string, ResolvedProject>,
): Map<string, WorkflowTrapInput[]> {
  const byProject = new Map<string, WorkflowTrapInput[]>();
  if (!tableExists(db, 'signals')) {
    return byProject;
  }
  try {
    const cols = getTableColumns(db, 'signals');
    if (!cols.has('signal_type') || !cols.has('payload_json')) {
      return byProject;
    }
    const fields = [
      'payload_json',
      ...(cols.has('project_key') ? ['project_key'] : []),
      ...(cols.has('detected_at') ? ['detected_at'] : []),
    ];
    const orderBy = cols.has('detected_at') ? 'ORDER BY detected_at DESC' : '';
    const rows = db
      .prepare(
        `SELECT ${fields.join(', ')}
         FROM signals
         WHERE signal_type = 'trap'
         ${orderBy}
         LIMIT 2000`,
      )
      .all() as readonly Record<string, unknown>[];

    for (const row of rows) {
      const rawPayload = typeof row.payload_json === 'string' ? row.payload_json : '';
      if (rawPayload.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawPayload) as unknown;
      } catch {
        continue;
      }
      const payload = asRecord(parsed);
      if (payload === undefined) continue;
      const act1 = asRecord(payload.act1);
      const act3 = asRecord(payload.act3);
      const errorSnippet = asNonEmptyString(act1?.errorSnippet);
      if (errorSnippet === undefined) continue;
      const cmdPrefix = asNonEmptyString(payload.cmdPrefix);
      const rawCommand = asNonEmptyString(act1?.rawCommand);
      const fixCommand = asNonEmptyString(act3?.rawCommand);
      const detectedAt = normalizeTimestampMs(row.detected_at);

      const resolved = resolveProject(asNonEmptyString(row.project_key), projectMap);
      const trapKey = resolved.projectCwd ?? resolved.projectKey ?? resolved.projectName;
      let list = byProject.get(trapKey);
      if (list === undefined) {
        list = [];
        byProject.set(trapKey, list);
      }
      list.push({
        ...(cmdPrefix === undefined ? {} : { cmdPrefix }),
        ...(rawCommand === undefined ? {} : { rawCommand }),
        errorSnippet,
        ...(fixCommand === undefined ? {} : { fixCommand }),
        ...(detectedAt === undefined ? {} : { detectedAt }),
      });
    }
  } catch {
    // Fail-open
  }
  return byProject;
}

function parseStoredSemanticVerdict(rawJson: string | undefined): SemanticVerdictInput | undefined {
  if (rawJson === undefined) return undefined;
  try {
    const obj = JSON.parse(rawJson) as Record<string, unknown>;
    if (typeof obj.reusable !== 'boolean') return undefined;
    const confidence = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence) ? obj.confidence : 0;
    const suggestedLayer = obj.suggestedLayer === 'L3' ? 'L3' : 'L1';
    const normalizedTitle = asNonEmptyString(obj.normalizedTitle);
    const normalizedConstraint = asNonEmptyString(obj.normalizedConstraint);
    const rationale = asNonEmptyString(obj.rationale) ?? '';
    const modelId = asNonEmptyString(obj.modelId) ?? asNonEmptyString(obj.model);
    if (normalizedTitle === undefined || normalizedConstraint === undefined) return undefined;
    return {
      reusable: obj.reusable,
      confidence,
      suggestedLayer,
      normalizedTitle,
      normalizedConstraint,
      rationale,
      ...(modelId === undefined ? {} : { modelId }),
    };
  } catch {
    return undefined;
  }
}

function buildCorrectionSignalCandidate(
  ctx: SignalCandidateContext,
  fingerprint: string,
  rawSignalFingerprint: string,
  config: SmartFlowConfig,
  resolved: ResolvedProject,
  rows: ReadonlyArray<{
    readonly signalId: string;
    readonly sessionId: string;
    readonly detectedAt: number;
    readonly confidence: number;
    readonly payload: unknown;
    readonly llmVerdictJson?: string;
  }>,
  distinctSessionCount: number,
  fileCache: Map<string, string | null>,
  projectCorpusCache: Map<string, CorpusPool>,
  v2Ctx: DistillRunContext,
): AssetCandidate | undefined {
  if (resolved.projectCwd === undefined) {
    return undefined;
  }

  const validTexts = new Map<string, string>();
  const corrInputs: SemanticCorrectionInput[] = [];
  let storedVerdict: SemanticVerdictInput | undefined;

  for (const row of rows) {
    const parsedStored = parseStoredSemanticVerdict(row.llmVerdictJson);
    if (parsedStored !== undefined && storedVerdict === undefined) {
      storedVerdict = parsedStored;
    }
    if (typeof row.payload !== 'object' || row.payload === null) {
      continue;
    }
    const payload = row.payload as ParsedCorrectionSignalPayload;
    const userText = asNonEmptyString(payload.userText);
    if (userText === undefined) {
      continue;
    }
    validTexts.set(row.signalId, userText);
  }

  const primaryTexts = [...validTexts.values()];
  if (primaryTexts.length === 0) {
    return undefined;
  }

  const semanticFp = rawSignalFingerprint;
  const cachedVerdict =
    ctx.policyStore.getCachedSemanticVerdict(semanticFp) ??
    ctx.policyStore.getCachedSemanticVerdict(fingerprint) ??
    storedVerdict;

  const latestAt = Math.max(...rows.map((item) => item.detectedAt));
  const id = `sf_sig_${sha1Hex(fingerprint).slice(0, 12)}`;

  for (const row of rows) {
    const userText = validTexts.get(row.signalId);
    if (userText === undefined) continue;
    corrInputs.push({
      sessionId: row.sessionId,
      projectKey: resolved.projectKey ?? resolved.projectCwd,
      projectName: resolved.projectName,
      scope: 'project',
      fingerprint: semanticFp,
      userText,
      ...(cachedVerdict === undefined ? {} : { preExistingVerdict: cachedVerdict }),
      distinctSessions: distinctSessionCount,
      totalOccurrences: 1,
      timestamp: row.detectedAt,
      evidence: [
        {
          sessionId: row.sessionId,
          quote: clipText(collapseWs(userText), 260),
          timestamp: row.detectedAt,
          projectName: resolved.projectName,
        },
      ],
    });
  }

  const atoms = detectSemanticCorrectionAtoms(corrInputs);
  const atom = atoms[0];
  if (atom === undefined) {
    return undefined;
  }

  const matchedRulebook = findMatchingRulebook(ctx.homeDir, resolved.projectCwd, config);
  const corpus = getProjectCorpus(
    ctx.homeDir,
    ctx.pathOpts,
    resolved.projectCwd,
    matchedRulebook,
    fileCache,
    projectCorpusCache,
  );
  const projectDocs: ExistingRuleDocument[] = [
    ...v2Ctx.existingRuleDocs,
    ...(corpus.rawText.trim().length > 0
      ? [
          {
            id: `project-corpus:${resolved.projectName}`,
            title: `${resolved.projectName} 既有规则库`,
            content: corpus.rawText,
            scope: 'project' as const,
            projectKey: resolved.projectKey ?? resolved.projectCwd,
          },
        ]
      : []),
  ];

  const qualCtx: QualificationContext = {
    policy: v2Ctx.policy,
    dismissedMemories: v2Ctx.dismissedMemories,
    hasLlmConfigured: v2Ctx.hasLlmConfigured,
    existingRuleDocs: projectDocs,
  };

  const qualified = qualifyAtom(atom, qualCtx);
  const rescued = isRescued(v2Ctx, atom.fingerprint, semanticFp, fingerprint);

  if (!qualified.accepted && !rescued) {
    if (qualified.pendingSemanticJudge) {
      const normalizedLatestAt = normalizeTimestampMs(latestAt) ?? latestAt;
      if (normalizedLatestAt > 0 && v2Ctx.nowMs - normalizedLatestAt > PENDING_SEMANTIC_WINDOW_MS) {
        return undefined;
      }
      if (
        v2Ctx.policy.idleSemanticBudgetPerDay <= 0 ||
        v2Ctx.pendingSemanticBatch.length < v2Ctx.remainingSemanticBudget
      ) {
        v2Ctx.pendingSemanticBatch.push(atom);
      } else {
        const exhaustedReason = `今日 AI 精判额度已用完（已用 ${v2Ctx.idleBudgetUsedToday}/${v2Ctx.policy.idleSemanticBudgetPerDay}），明日自动恢复或可在沉淀策略调高上限`;
        const baseTrace =
          qualified.trace.length > 0 &&
          qualified.trace[qualified.trace.length - 1]?.gateId === 'semantic_judge'
            ? qualified.trace.slice(0, -1)
            : qualified.trace;
        pushRejectedRecord(v2Ctx, {
          atomId: atom.atomId,
          detectorId: 'semantic_correction',
          fingerprint: atom.fingerprint,
          projectName: resolved.projectName,
          title: clipText(cleanRuleTitle(collapseWs(primaryTexts[0]!)), 48),
          summary: collapseWs(primaryTexts[0]!),
          filteredReasonCode: 'idle_semantic_budget_exceeded',
          filteredReason: exhaustedReason,
          trace: [
            ...baseTrace,
            {
              gateId: 'semantic_judge',
              gateLabel: '分层语义裁决闸门',
              outcome: 'reject',
              reason: exhaustedReason,
            },
          ],
          migratedFromLegacy: isLegacyMigratedSignal(latestAt, v2Ctx.policyState),
          latestAt,
        });
      }
      return undefined;
    }

    const lastStep = qualified.trace[qualified.trace.length - 1];
    pushRejectedRecord(v2Ctx, {
      atomId: atom.atomId,
      detectorId: 'semantic_correction',
      fingerprint: atom.fingerprint,
      projectName: resolved.projectName,
      title:
        cachedVerdict?.normalizedTitle ??
        clipText(cleanRuleTitle(collapseWs(primaryTexts[0]!)), 48),
      summary: collapseWs(primaryTexts[0]!),
      filteredReasonCode: qualified.filteredReasonCode ?? 'rejected',
      filteredReason: lastStep?.reason ?? '未通过语义精判或质量闸门筛选',
      trace: qualified.trace,
      migratedFromLegacy: isLegacyMigratedSignal(latestAt, v2Ctx.policyState),
      latestAt,
    });
    return undefined;
  }

  const effectiveTrace: GateDecisionStep[] = rescued
    ? [
        ...qualified.trace,
        {
          gateId: 'user_rescue',
          gateLabel: '用户手动捞回',
          outcome: 'pass',
          reason: '已由用户在「已筛除记录」中一键捞回，进入待审候选池',
        },
      ]
    : [...qualified.trace];

  const compiled = qualified.accepted
    ? compileQualifiedAtom(qualified)
    : undefined;

  const cleanTitle =
    compiled?.title ??
    cachedVerdict?.normalizedTitle ??
    clipText(cleanRuleTitle(collapseWs(primaryTexts[0]!)), 64);
  const body =
    cachedVerdict?.normalizedConstraint ??
    collapseWs(primaryTexts[0]!);
  const queryText = `${cleanTitle} ${body}`;
  if (!rescued && isCoveredByCorpus(queryText, id, cleanTitle, corpus)) {
    pushRejectedRecord(v2Ctx, {
      atomId: atom.atomId,
      detectorId: 'semantic_correction',
      fingerprint: atom.fingerprint,
      projectName: resolved.projectName,
      title: cleanTitle,
      summary: body,
      filteredReasonCode: 'duplicate_existing_rule',
      filteredReason: '已被既有规则语料覆盖，跳过重复推荐',
      trace: [
        ...effectiveTrace,
        {
          gateId: 'corpus_dedupe',
          gateLabel: '全量既有规则语料去重',
          outcome: 'reject',
          reason: '已被既有规则语料覆盖，跳过重复推荐',
        },
      ],
      migratedFromLegacy: isLegacyMigratedSignal(latestAt, v2Ctx.policyState),
      latestAt,
    });
    return undefined;
  }

  const recommendedTarget: ExportTarget | undefined =
    compiled?.targetLayer === 'L3' ? 'L3_HOOK' : undefined;
  const isBoundary =
    recommendedTarget === 'L3_HOOK' ||
    EXPLICIT_RULE_CUES_RE.test(body) ||
    PROHIBITION_OR_CONFIRM_CUE_RE.test(body);
  const categoryLabel = isBoundary
    ? (CATEGORY_LABELS.boundary ?? '协作红线')
    : (CATEGORY_LABELS.human_sop ?? '标准流程');
  const topic: HandbookRuleTopic = isBoundary ? 'boundary' : 'workflow';

  let downgradedFromL3Reason = compiled?.downgradedFromL3Reason;
  const targetOptions = buildProjectTargetOptions(ctx, {
    id,
    title: cleanTitle,
    body,
    topic,
    ...(recommendedTarget === undefined ? {} : { recommendedTarget }),
    allowAutoDeliveryContracts: v2Ctx.policy.autoDeliveryContractsEnabled,
    onBroadRegexDowngrade: (reason) => {
      downgradedFromL3Reason ??= reason;
    },
    projectName: resolved.projectName,
    projectCwd: resolved.projectCwd,
    matchedRulebook,
    queryText,
    fileCache,
  });
  const primaryOption = targetOptions[0];
  if (primaryOption === undefined) {
    return undefined;
  }

  if (isAlreadyExported(primaryOption.targetPath, id, cleanTitle, fileCache)) {
    return undefined;
  }

  const avgConfidence =
    cachedVerdict?.confidence ??
    rows.reduce((sum, item) => sum + item.confidence, 0) / rows.length;
  const evidences: AssetEvidenceSnippet[] = rows.slice(0, 6).map((item) => ({
    id: item.signalId,
    timestamp: item.detectedAt,
    quote: clipText(collapseWs(validTexts.get(item.signalId) ?? body), 200),
    contextNote: `${resolved.projectName} · 语义纠偏`,
  }));
  const sourceDigest = computeCandidateSourceDigest(
    cleanTitle,
    primaryOption.draftContent,
    evidences,
    { exportKind: primaryOption.exportKind, scope: 'project' },
  );

  return {
    id,
    fingerprint,
    rawSignalFingerprint,
    source: 'mined_signal',
    tier: 'repo_rule',
    exportKind: primaryOption.exportKind,
    scope: 'project',
    projectName: resolved.projectName,
    ...(resolved.projectKey !== undefined || resolved.projectCwd !== undefined
      ? { projectKey: resolved.projectKey ?? resolved.projectCwd }
      : {}),
    projectCwd: resolved.projectCwd,
    categoryLabel,
    title: cleanTitle,
    draftContent: primaryOption.draftContent,
    targetPath: primaryOption.targetPath,
    displayTargetPath: primaryOption.displayTargetPath,
    writeMode: primaryOption.writeMode,
    previewDiff: primaryOption.previewDiff,
    canWrite: primaryOption.canWrite,
    targetOptions,
    hitCount: rows.length,
    distinctSessionCount,
    totalFollowupTokens: 0,
    confidence: avgConfidence,
    latestAt,
    evidences,
    sourceDigest,
    detectorId: 'semantic_correction',
    detectorLabel: DETECTOR_LABELS.semantic_correction,
    decisionTrace: effectiveTrace,
    ...(downgradedFromL3Reason === undefined ? {} : { downgradedFromL3Reason }),
    ...(asNonEmptyString(cachedVerdict?.modelId) === undefined
      ? {}
      : { originModel: asNonEmptyString(cachedVerdict?.modelId)! }),
    triggeredInLiveFlow: false,
  };
}

function qualifyWorkflowSkillGroup(params: {
  readonly fingerprint: string;
  readonly rawSignalFingerprint: string;
  readonly resolved: ResolvedProject;
  readonly rows: ReadonlyArray<{
    readonly signalId: string;
    readonly sessionId: string;
    readonly detectedAt: number;
    readonly confidence: number;
    readonly payload: unknown;
  }>;
  readonly sessionIds: readonly string[];
  readonly sessionMutatedPaths: ReadonlyMap<string, readonly string[]>;
  readonly projectTrapsMap: ReadonlyMap<string, readonly WorkflowTrapInput[]>;
  readonly v2Ctx: DistillRunContext;
}):
  | WorkflowMergeCandidateInput<{
      readonly fingerprint: string;
      readonly rawSignalFingerprint: string;
      readonly resolved: ResolvedProject;
      readonly rows: ReadonlyArray<{
        readonly signalId: string;
        readonly sessionId: string;
        readonly detectedAt: number;
        readonly confidence: number;
        readonly payload: unknown;
      }>;
      readonly rescued: boolean;
    }>
  | undefined {
  const {
    fingerprint,
    rawSignalFingerprint,
    resolved,
    rows,
    sessionIds,
    sessionMutatedPaths,
    projectTrapsMap,
    v2Ctx,
  } = params;
  if (resolved.projectCwd === undefined) {
    return undefined;
  }

  const distinctSessionCount = sessionIds.length;
  const rescued = isRescued(v2Ctx, fingerprint, rawSignalFingerprint);
  const extractedRows = rows
    .map((row) => ({
      row,
      extracted: extractRawWorkflowStepsFromPayload(row.payload),
    }))
    .sort((a, b) => Number(b.extracted.hasStepSamples) - Number(a.extracted.hasStepSamples));

  let acceptedQual: ReturnType<typeof qualifyWorkflowSkillSteps> | undefined;
  let firstRejection: ReturnType<typeof qualifyWorkflowSkillSteps> | undefined;
  let firstRejectedSteps: WorkflowSkillStepInput[] = [];

  for (const item of extractedRows) {
    if (item.extracted.steps.length === 0) {
      continue;
    }
    const qual = qualifyWorkflowSkillSteps({
      steps: item.extracted.steps,
      projectName: resolved.projectName,
      projectCwd: resolved.projectCwd,
      distinctSessionCount,
      totalOccurrences: rows.length,
      strictness: v2Ctx.policy.strictness,
      fingerprint,
      dismissedMemories: rescued ? [] : v2Ctx.dismissedMemories,
    });
    if (qual.accepted) {
      acceptedQual = qual;
      break;
    }
    if (firstRejection === undefined) {
      firstRejection = qual;
      firstRejectedSteps = item.extracted.steps;
    }
  }

  const latestAt = Math.max(...rows.map((item) => item.detectedAt), 0);
  const id = `sf_sig_${sha1Hex(fingerprint).slice(0, 12)}`;

  if (acceptedQual === undefined) {
    const fallbackQual =
      firstRejection ??
      qualifyWorkflowSkillSteps({
        steps: [],
        projectName: resolved.projectName,
        projectCwd: resolved.projectCwd,
        distinctSessionCount,
        totalOccurrences: rows.length,
        strictness: v2Ctx.policy.strictness,
        fingerprint,
        dismissedMemories: rescued ? [] : v2Ctx.dismissedMemories,
      });
    const reason = fallbackQual.rejectReason ?? '未通过 L2 可执行技能质量门禁';
    const summaryChain =
      firstRejectedSteps.map((s) => s.command).join(' -> ') || rawSignalFingerprint;
    pushRejectedRecord(v2Ctx, {
      atomId: id,
      detectorId: 'workflow_skill',
      fingerprint,
      projectName: resolved.projectName,
      title: clipText(`${resolved.projectName} · 工作流（${fallbackQual.actionLabel}）`, 48),
      summary: clipText(summaryChain, 200),
      filteredReasonCode: fallbackQual.rejectReasonCode ?? 'rejected',
      filteredReason: reason,
      trace: [
        {
          gateId: 'workflow_skill_qualifier',
          gateLabel: 'L2 可执行技能质量门禁',
          outcome: 'reject',
          reason,
        },
      ],
      migratedFromLegacy: isLegacyMigratedSignal(latestAt, v2Ctx.policyState),
      latestAt,
    });
    return undefined;
  }

  const modifiedPaths: string[] = [];
  for (const sid of sessionIds) {
    const paths = sessionMutatedPaths.get(sid);
    if (paths !== undefined) {
      modifiedPaths.push(...paths);
    }
  }
  const fileScopes = inferWorkflowFileScope(modifiedPaths, resolved.projectCwd);
  const projectKey = resolved.projectCwd ?? resolved.projectKey ?? resolved.projectName;
  const projectTraps = projectTrapsMap.get(projectKey) ?? [];
  const trapHints = matchWorkflowTrapPlaybooks(acceptedQual.steps, projectTraps);

  return {
    projectKey,
    fingerprint,
    steps: acceptedQual.steps,
    sessionIds,
    totalOccurrences: rows.length,
    latestAt,
    fileScopes,
    trapHints,
    meta: {
      fingerprint,
      rawSignalFingerprint,
      resolved,
      rows,
      rescued,
    },
  };
}

function buildMergedWorkflowSkillCandidate(
  ctx: Pick<SignalCandidateContext, 'homeDir' | 'pathOpts' | 'candidateAtomFingerprints' | 'mergedCandidateFingerprints'>,
  merged: MergedWorkflowCandidate<{
    readonly fingerprint: string;
    readonly rawSignalFingerprint: string;
    readonly resolved: ResolvedProject;
    readonly rows: ReadonlyArray<{
      readonly signalId: string;
      readonly sessionId: string;
      readonly detectedAt: number;
      readonly confidence: number;
      readonly payload: unknown;
    }>;
    readonly rescued: boolean;
  }>,
): { readonly candidate: AssetCandidate; readonly score: number } | undefined {
  const primary = merged.sources[0];
  if (primary === undefined || primary.resolved.projectCwd === undefined) {
    return undefined;
  }

  const resolved = primary.resolved;
  const fingerprint = merged.fingerprint;
  const rawSignalFingerprint = primary.rawSignalFingerprint;
  const rescued = merged.sources.some((s) => s.rescued);
  const id = `sf_sig_${sha1Hex(fingerprint).slice(0, 12)}`;

  const cleanedSteps: ExecutableSkillStep[] = merged.steps.map((s) => ({
    command: s.command,
    ...(s.skeleton === undefined ? {} : { skeleton: s.skeleton }),
  }));
  const actionMeta = classifyWorkflowSkillAction(cleanedSteps);
  const slug = `${sanitizeSlugPart(resolved.projectName, 20)}-${actionMeta.tag}-${sha1Hex(fingerprint).slice(0, 6)}`;
  const skillMdPath = vigilManagedSkillMdPath(slug, ctx.pathOpts);
  if (existsSync(skillMdPath)) {
    return undefined;
  }

  const workflowLabel = actionMeta.label.endsWith('工作流')
    ? actionMeta.label
    : `${actionMeta.label}工作流`;
  const title = `${resolved.projectName} · ${workflowLabel} (${cleanedSteps.length} 步)`;
  const guide = buildDeterministicSkillGuide({
    projectName: resolved.projectName,
    actionLabel: actionMeta.label,
    steps: merged.steps,
    fileScopes: merged.fileScopes,
    trapHints: merged.trapHints,
  });
  const fileScopesLine =
    merged.fileScopes.length > 0
      ? `关联文件范围：${merged.fileScopes.map((s) => `\`${s}\``).join('、')}`
      : undefined;
  const bashLines = cleanedSteps.map((s) => s.command);
  const draftContent = [
    `<!-- vigil-executable-skill slug=${slug} -->`,
    `### ${title}`,
    '',
    `触发描述：${guide.description}`,
    ...(fileScopesLine !== undefined ? ['', fileScopesLine] : []),
    '',
    `工作流 Skill：\`~/.vigil/skills/${slug}/SKILL.md\`（附带固化步骤脚本 \`scripts/run.sh\`，仅存仓外零 Git 污染；默认按需复用与软提醒，不会默认硬拦截；支持 \`--dry-run\` 预演）`,
    '',
    '## 适用场景',
    guide.triggerHint,
    '',
    '```bash',
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    ...bashLines,
    '```',
    '',
    '## 失败排查',
    guide.failureHint,
  ].join('\n');

  const previewDiff = [
    `+ 生效方式：保存为项目级工作流 Skill (vigil-${slug})（默认软提醒，不自动硬拦截）`,
    `+ 存储隔离：仅存仓外 ~/.vigil/skills/${slug}/，零 Git 污染`,
    ...(merged.fileScopes.length > 0
      ? [`+ 关联范围：${merged.fileScopes.join(', ')}`]
      : []),
    ...(merged.trapHints.length > 0
      ? [`+ 历史排障：融合 ${merged.trapHints.length} 条本仓真实踩坑`]
      : []),
    `+ 产物路径：${formatDisplayPath(skillMdPath, ctx.homeDir)}`,
    `+ 预演支持：bash ./scripts/run.sh --dry-run`,
    ...cleanedSteps.map((s, idx) => `+ [${idx + 1}] ${s.command}`),
  ].join('\n');

  const executableOption: AssetTargetOption = {
    id: 'vigil:skill:executable',
    label: `项目级工作流 Skill（~/.vigil/skills/${slug}/ · 零 Git 污染，默认按需复用）`,
    exportKind: 'l2_skill',
    targetPath: skillMdPath,
    displayTargetPath: formatDisplayPath(skillMdPath, ctx.homeDir),
    writeMode: 'create',
    draftContent,
    previewDiff,
    canWrite: true,
  };

  const handbookBody = cleanedSteps
    .map((s, idx) => `${idx + 1}. \`${s.command}\``)
    .join('\n');
  const handbookPath = vigilProjectHandbookPath(resolved.projectCwd!, ctx.pathOpts);
  const handbookDraft = `### ${title}\n${handbookBody}`;
  const handbookOption: AssetTargetOption = {
    id: 'vigil:handbook:project',
    label: 'Vigil 托管手册（仅记录步骤文本 · 可卸载）',
    exportKind: 'l1_rule',
    targetPath: handbookPath,
    displayTargetPath: formatDisplayPath(handbookPath, ctx.homeDir),
    writeMode: 'append',
    draftContent: handbookDraft,
    previewDiff: buildPreviewDiff(handbookDraft),
    canWrite: true,
  };

  const allRowsMap = new Map<
    string,
    {
      readonly signalId: string;
      readonly sessionId: string;
      readonly detectedAt: number;
      readonly confidence: number;
    }
  >();
  const representativeRows: Array<{
    readonly signalId: string;
    readonly sessionId: string;
    readonly detectedAt: number;
    readonly confidence: number;
  }> = [];
  for (const src of merged.sources) {
    for (const r of src.rows) {
      if (!allRowsMap.has(r.signalId)) {
        allRowsMap.set(r.signalId, r);
      }
    }
    const firstRow = src.rows[0];
    if (firstRow !== undefined) {
      representativeRows.push(firstRow);
    }
  }
  const allRows = [...allRowsMap.values()].sort((a, b) => b.detectedAt - a.detectedAt);
  const evidenceRows: typeof representativeRows = [];
  const seenEvidenceIds = new Set<string>();
  for (const row of [...representativeRows, ...allRows]) {
    if (seenEvidenceIds.has(row.signalId)) continue;
    seenEvidenceIds.add(row.signalId);
    evidenceRows.push(row);
    if (evidenceRows.length >= 12) break;
  }

  const avgConfidence =
    allRows.length > 0
      ? allRows.reduce((sum, item) => sum + item.confidence, 0) / allRows.length
      : 0.9;
  const evidences: AssetEvidenceSnippet[] = evidenceRows.map((item) => ({
    id: item.signalId,
    timestamp: item.detectedAt,
    quote: cleanedSteps.map((s) => s.command).join(' -> '),
    contextNote: `${resolved.projectName} · 跨 ${merged.distinctSessionCount} 会话 · ${cleanedSteps.length} 步工作流`,
  }));
  const sourceDigest = computeCandidateSourceDigest(
    title,
    executableOption.draftContent,
    evidences,
    { exportKind: 'l2_skill', scope: 'project' },
  );

  const mergeDetail =
    merged.mergedFingerprints.length > 1
      ? `，已归并 ${merged.mergedFingerprints.length} 条同仓重叠链`
      : '';
  const trapDetail =
    merged.trapHints.length > 0
      ? `，融合 ${merged.trapHints.length} 条真实排障`
      : '';
  const decisionTrace: GateDecisionStep[] = [
    {
      gateId: 'workflow_skill_qualifier',
      gateLabel: 'L2 可执行技能质量门禁',
      outcome: 'pass',
      reason: `通过跨会话稳定性（${merged.distinctSessionCount} 会话 / ${merged.totalOccurrences} 次）与脚本安全清洗（${actionMeta.label}，${cleanedSteps.length} 步${mergeDetail}${trapDetail}）`,
    },
    ...(rescued
      ? [
          {
            gateId: 'user_rescue',
            gateLabel: '用户手动捞回',
            outcome: 'pass' as const,
            reason: '已由用户在「已筛除记录」中一键捞回，进入待审候选池',
          },
        ]
      : []),
  ];

  ctx.candidateAtomFingerprints.set(id, rawSignalFingerprint);
  ctx.mergedCandidateFingerprints.set(
    id,
    merged.sources.flatMap((s) => [s.fingerprint, s.rawSignalFingerprint]),
  );

  const score =
    merged.distinctSessionCount * 30 +
    cleanedSteps.length * 10 +
    merged.totalOccurrences * 6 +
    avgConfidence * 15;

  return {
    score,
    candidate: {
      id,
      fingerprint,
      rawSignalFingerprint,
      source: 'mined_signal',
      tier: 'repo_rule',
      exportKind: 'l2_skill',
      scope: 'project',
      projectName: resolved.projectName,
      ...(resolved.projectKey !== undefined || resolved.projectCwd !== undefined
        ? { projectKey: resolved.projectKey ?? resolved.projectCwd }
        : {}),
      projectCwd: resolved.projectCwd!,
      categoryLabel: CATEGORY_LABELS.workflow_skill ?? '可执行技能',
      title,
      draftContent: executableOption.draftContent,
      targetPath: executableOption.targetPath,
      displayTargetPath: executableOption.displayTargetPath,
      writeMode: executableOption.writeMode,
      previewDiff: executableOption.previewDiff,
      canWrite: true,
      targetOptions: [executableOption, handbookOption],
      hitCount: merged.totalOccurrences,
      distinctSessionCount: merged.distinctSessionCount,
      totalFollowupTokens: 0,
      confidence: avgConfidence,
      latestAt: merged.latestAt,
      evidences,
      sourceDigest,
      detectorId: 'workflow_skill',
      detectorLabel: DETECTOR_LABELS.workflow_skill,
      decisionTrace,
    },
  };
}

function buildTrapSignalCandidate(
  ctx: Pick<SignalCandidateContext, 'homeDir' | 'pathOpts' | 'candidateAtomFingerprints'>,
  fingerprint: string,
  rawSignalFingerprint: string,
  config: SmartFlowConfig,
  resolved: ResolvedProject,
  rows: ReadonlyArray<{
    readonly signalId: string;
    readonly sessionId: string;
    readonly detectedAt: number;
    readonly confidence: number;
    readonly payload: unknown;
  }>,
  distinctSessionCount: number,
  fileCache: Map<string, string | null>,
  projectCorpusCache: Map<string, CorpusPool>,
  v2Ctx: DistillRunContext,
): AssetCandidate | undefined {
  if (resolved.projectCwd === undefined) {
    return undefined;
  }

  const trapInputs: EnvTrapInput[] = [];
  let firstValidMeta:
    | {
        readonly cmdPrefix: string;
        readonly act1Cmd: string;
        readonly act3Cmd: string;
        readonly errorSnippet: string;
      }
    | undefined;

  for (const row of rows) {
    if (typeof row.payload !== 'object' || row.payload === null) {
      continue;
    }
    const payload = row.payload as ParsedTrapSignalPayload & {
      readonly fixKind?: unknown;
      readonly fixSummary?: unknown;
      readonly changedFiles?: unknown;
    };
    const act1Cmd = asNonEmptyString(payload.act1?.rawCommand) ?? '';
    const errorSnippet = asNonEmptyString(payload.act1?.errorSnippet);
    const act3Cmd = asNonEmptyString(payload.act3?.rawCommand);
    const cmdPrefix = asNonEmptyString(payload.cmdPrefix) ?? act1Cmd.split(/\s+/u)[0] ?? '';

    if (errorSnippet === undefined || act3Cmd === undefined || cmdPrefix.length === 0) {
      continue;
    }

    const rawFixKind = asNonEmptyString(payload.fixKind);
    const fixKind: EnvTrapInput['fixKind'] =
      rawFixKind === 'source_edit' ||
      rawFixKind === 'env_or_config' ||
      rawFixKind === 'command_flag'
        ? rawFixKind
        : undefined;
    const fixSummary = asNonEmptyString(payload.fixSummary);
    const changedFiles = Array.isArray(payload.changedFiles)
      ? payload.changedFiles.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      : undefined;

    const isAbortedOrNoisy =
      ABORTED_ERROR_RE.test(errorSnippet) ||
      NOISY_ERROR_SNIPPET_RE.test(errorSnippet) ||
      isNoiseErrorSignature(errorSnippet) ||
      isNoisyCommand(cmdPrefix) ||
      isNoisyCommand(act1Cmd) ||
      isNoisyCommand(act3Cmd);

    trapInputs.push({
      sessionId: row.sessionId,
      projectKey: resolved.projectKey ?? resolved.projectCwd,
      projectName: resolved.projectName,
      scope: 'project',
      failedCommand: act1Cmd || cmdPrefix,
      errorSignature: errorSnippet,
      fixCommand: act3Cmd,
      ...(fixKind === undefined ? {} : { fixKind }),
      ...(fixSummary !== undefined
        ? { fixSummary }
        : act3Cmd !== act1Cmd
          ? { fixSummary: `验证通过的修复命令：${act3Cmd}` }
          : {}),
      ...(changedFiles !== undefined && changedFiles.length > 0 ? { changedFiles } : {}),
      timestamp: row.detectedAt,
    });

    if (!isAbortedOrNoisy && firstValidMeta === undefined) {
      firstValidMeta = { cmdPrefix, act1Cmd, act3Cmd, errorSnippet };
    }
  }

  if (trapInputs.length === 0) {
    return undefined;
  }

  const trapAtoms = detectRealEnvTrapAtoms(trapInputs);
  const primaryAtom = trapAtoms[0];
  if (primaryAtom === undefined) {
    return undefined;
  }

  const extraFlags = new Set(primaryAtom.qualityFlags ?? []);
  if (firstValidMeta === undefined) {
    extraFlags.add('noise_error_signature');
  }
  const atom: SignalAtom =
    extraFlags.size > (primaryAtom.qualityFlags?.length ?? 0)
      ? { ...primaryAtom, qualityFlags: [...extraFlags] }
      : primaryAtom;

  const matchedRulebook = findMatchingRulebook(ctx.homeDir, resolved.projectCwd, config);
  const corpus = getProjectCorpus(
    ctx.homeDir,
    ctx.pathOpts,
    resolved.projectCwd,
    matchedRulebook,
    fileCache,
    projectCorpusCache,
  );
  const projectDocs: ExistingRuleDocument[] = [
    ...v2Ctx.existingRuleDocs,
    ...(corpus.rawText.trim().length > 0
      ? [
          {
            id: `project-corpus:${resolved.projectName}`,
            title: `${resolved.projectName} 既有规则库`,
            content: corpus.rawText,
            scope: 'project' as const,
            projectKey: resolved.projectKey ?? resolved.projectCwd,
          },
        ]
      : []),
  ];

  const qualCtx: QualificationContext = {
    policy: v2Ctx.policy,
    dismissedMemories: v2Ctx.dismissedMemories,
    hasLlmConfigured: v2Ctx.hasLlmConfigured,
    existingRuleDocs: projectDocs,
  };

  const qualified = qualifyAtom(atom, qualCtx);
  const rescued = isRescued(v2Ctx, atom.fingerprint, fingerprint, rawSignalFingerprint);
  const latestAt = Math.max(...rows.map((item) => item.detectedAt));

  if (!qualified.accepted && !rescued) {
    const lastStep = qualified.trace[qualified.trace.length - 1];
    pushRejectedRecord(v2Ctx, {
      atomId: atom.atomId,
      detectorId: 'real_env_trap',
      fingerprint: atom.fingerprint,
      projectName: resolved.projectName,
      title: `环境避坑：${atom.rawCommand ?? atom.fingerprint}`,
      summary: atom.summary,
      filteredReasonCode: qualified.filteredReasonCode ?? 'rejected',
      filteredReason: lastStep?.reason ?? '未通过环境暗坑质量闸门筛选',
      trace: qualified.trace,
      migratedFromLegacy: isLegacyMigratedSignal(latestAt, v2Ctx.policyState),
      latestAt,
    });
    return undefined;
  }

  const dismissedMem = !rescued
    ? findDismissedMemory(
        v2Ctx,
        'real_env_trap',
        atom.fingerprint,
        fingerprint,
        rawSignalFingerprint,
      )
    : undefined;
  if (dismissedMem !== undefined) {
    const reasonText = `你曾将该类候选标记为“${dismissedMem.reason}”，跨版本永久屏蔽不再反复打扰`;
    pushRejectedRecord(v2Ctx, {
      atomId: atom.atomId,
      detectorId: 'real_env_trap',
      fingerprint: atom.fingerprint,
      projectName: resolved.projectName,
      title: `环境避坑：${atom.rawCommand ?? atom.fingerprint}`,
      summary: atom.summary,
      filteredReasonCode: 'dismissed_negative_memory',
      filteredReason: reasonText,
      trace: [
        ...qualified.trace,
        {
          gateId: 'dismissed_memory',
          gateLabel: '负样本忽略记忆屏蔽',
          outcome: 'reject',
          reason: reasonText,
        },
      ],
      migratedFromLegacy: isLegacyMigratedSignal(latestAt, v2Ctx.policyState),
      latestAt,
    });
    return undefined;
  }

  const effectiveTrace: GateDecisionStep[] = rescued
    ? [
        ...qualified.trace,
        {
          gateId: 'user_rescue',
          gateLabel: '用户手动捞回',
          outcome: 'pass',
          reason: '已由用户在「已筛除记录」中一键捞回',
        },
      ]
    : [...qualified.trace];

  const fallbackMeta = firstValidMeta ?? {
    cmdPrefix: trapInputs[0]!.failedCommand.split(/\s+/u)[0] ?? 'cmd',
    act1Cmd: trapInputs[0]!.failedCommand,
    act3Cmd: trapInputs[0]!.fixCommand ?? trapInputs[0]!.failedCommand,
    errorSnippet: trapInputs[0]!.errorSignature,
  };

  const id = `sf_sig_${sha1Hex(fingerprint).slice(0, 12)}`;
  const shortErr = extractShortErrorLine(fallbackMeta.errorSnippet);
  const shortFix = clipText(collapseWs(fallbackMeta.act3Cmd), 180);
  const title = `避坑（${fallbackMeta.cmdPrefix}）：${clipText(shortErr, 48)}`;
  const body = `遇到报错 \`${shortErr}\` 时，验证通过的修复命令为 \`${shortFix}\`（已在 ${distinctSessionCount} 个会话复现）。`;

  const queryText = `${title} ${body}`;
  if (!rescued && isCoveredByCorpus(queryText, id, title, corpus)) {
    pushRejectedRecord(v2Ctx, {
      atomId: atom.atomId,
      detectorId: 'real_env_trap',
      fingerprint: atom.fingerprint,
      projectName: resolved.projectName,
      title,
      summary: body,
      filteredReasonCode: 'duplicate_existing_rule',
      filteredReason: '已被既有规则语料覆盖，跳过重复推荐',
      trace: [
        ...effectiveTrace,
        {
          gateId: 'corpus_dedupe',
          gateLabel: '全量既有规则语料去重',
          outcome: 'reject',
          reason: '已被既有规则语料覆盖，跳过重复推荐',
        },
      ],
      migratedFromLegacy: isLegacyMigratedSignal(latestAt, v2Ctx.policyState),
      latestAt,
    });
    return undefined;
  }

  const targetOptions = buildProjectTargetOptions(ctx, {
    id,
    title,
    body,
    topic: 'trap',
    allowAutoDeliveryContracts: v2Ctx.policy.autoDeliveryContractsEnabled,
    projectName: resolved.projectName,
    projectCwd: resolved.projectCwd,
    matchedRulebook,
    queryText,
    fileCache,
  });
  const primaryOption = targetOptions[0];
  if (primaryOption === undefined) {
    return undefined;
  }

  if (isAlreadyExported(primaryOption.targetPath, id, title, fileCache)) {
    return undefined;
  }

  const avgConfidence =
    rows.reduce((sum, item) => sum + item.confidence, 0) / rows.length;
  const evidences: AssetEvidenceSnippet[] = rows.slice(0, 6).map((item) => {
    const p =
      typeof item.payload === 'object' && item.payload !== null
        ? (item.payload as ParsedTrapSignalPayload)
        : undefined;
    const err = asNonEmptyString(p?.act1?.errorSnippet) ?? shortErr;
    return {
      id: item.signalId,
      timestamp: item.detectedAt,
      quote: extractShortErrorLine(err),
      contextNote: `解法：${clipText(collapseWs(asNonEmptyString(p?.act3?.rawCommand) ?? shortFix), 90)}`,
    };
  });
  const sourceDigest = computeCandidateSourceDigest(
    title,
    primaryOption.draftContent,
    evidences,
    { exportKind: primaryOption.exportKind, scope: 'project' },
  );

  ctx.candidateAtomFingerprints.set(id, atom.fingerprint);

  return {
    id,
    fingerprint,
    rawSignalFingerprint,
    source: 'mined_signal',
    tier: 'repo_rule',
    exportKind: primaryOption.exportKind,
    scope: 'project',
    projectName: resolved.projectName,
    ...(resolved.projectKey !== undefined || resolved.projectCwd !== undefined
      ? { projectKey: resolved.projectKey ?? resolved.projectCwd }
      : {}),
    projectCwd: resolved.projectCwd,
    categoryLabel: CATEGORY_LABELS.trap ?? '历史避坑',
    title,
    draftContent: primaryOption.draftContent,
    targetPath: primaryOption.targetPath,
    displayTargetPath: primaryOption.displayTargetPath,
    writeMode: primaryOption.writeMode,
    previewDiff: primaryOption.previewDiff,
    canWrite: primaryOption.canWrite,
    targetOptions,
    hitCount: rows.length,
    distinctSessionCount,
    totalFollowupTokens: 0,
    confidence: avgConfidence,
    latestAt,
    evidences,
    sourceDigest,
    detectorId: 'real_env_trap',
    detectorLabel: DETECTOR_LABELS.real_env_trap,
    decisionTrace: effectiveTrace,
    triggeredInLiveFlow: false,
  };
}

export function buildSignalCandidates(
  ctx: SignalCandidateContext,
  db: DatabaseSync,
  config: SmartFlowConfig,
  projectMap: ReadonlyMap<string, ResolvedProject>,
  handledFingerprints: ReadonlySet<string>,
  fileCache: Map<string, string | null>,
  projectCorpusCache: Map<string, CorpusPool>,
  v2Ctx: DistillRunContext,
): AssetCandidate[] {
  if (!tableExists(db, 'signals')) {
    return [];
  }

  const rows = db
    .prepare(
      `SELECT signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, payload_json, llm_verdict_json
       FROM signals
       WHERE status = 'raw' AND signal_type IN ('trap', 'workflow', 'correction')
       ORDER BY detected_at DESC
       LIMIT 2000`,
    )
    .all() as ReadonlyArray<RawSignalRow & { readonly llm_verdict_json?: unknown }>;

  interface SignalGroup {
    readonly signalType: 'trap' | 'workflow' | 'correction';
    readonly resolved: ResolvedProject;
    readonly rawFingerprint: string;
    readonly rows: Array<{
      readonly signalId: string;
      readonly sessionId: string;
      readonly detectedAt: number;
      readonly confidence: number;
      readonly payload: unknown;
      readonly llmVerdictJson?: string;
    }>;
  }

  const groups = new Map<string, SignalGroup>();

  for (const row of rows) {
    const signalId = asNonEmptyString(row.signal_id);
    const signalType = asNonEmptyString(row.signal_type);
    const rawFingerprint = asNonEmptyString(row.fingerprint);
    const sessionId = asNonEmptyString(row.session_id);
    const payloadRaw = typeof row.payload_json === 'string' ? row.payload_json : '';
    if (
      signalId === undefined ||
      (signalType !== 'trap' && signalType !== 'workflow' && signalType !== 'correction') ||
      rawFingerprint === undefined ||
      sessionId === undefined ||
      payloadRaw.length === 0
    ) {
      continue;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(payloadRaw) as unknown;
    } catch {
      continue;
    }

    const resolved = resolveProject(asNonEmptyString(row.project_key), projectMap);
    const groupKey = `${signalType}::${resolved.projectKey ?? resolved.projectName}::${rawFingerprint}`;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = {
        signalType,
        resolved,
        rawFingerprint,
        rows: [],
      };
      groups.set(groupKey, group);
    }
    const llmVerdictJson = asNonEmptyString(row.llm_verdict_json);
    group.rows.push({
      signalId,
      sessionId,
      detectedAt: asFiniteNumber(row.detected_at) ?? 0,
      confidence: asFiniteNumber(row.confidence) ?? 0.9,
      payload,
      ...(llmVerdictJson === undefined ? {} : { llmVerdictJson }),
    });
  }

  const trapCandidates: AssetCandidate[] = [];
  const correctionCandidates: AssetCandidate[] = [];
  const workflowSkillEnabled =
    v2Ctx.policy.enabledDetectors.workflow_skill !== false &&
    v2Ctx.policy.autoL2ScriptsEnabled !== false;

  interface QualifiedWorkflowGroupMeta {
    readonly fingerprint: string;
    readonly rawSignalFingerprint: string;
    readonly resolved: ResolvedProject;
    readonly rows: ReadonlyArray<{
      readonly signalId: string;
      readonly sessionId: string;
      readonly detectedAt: number;
      readonly confidence: number;
      readonly payload: unknown;
    }>;
    readonly rescued: boolean;
  }

  const qualifiedWorkflowInputs: Array<WorkflowMergeCandidateInput<QualifiedWorkflowGroupMeta>> = [];
  const workflowSessionIds = new Set<string>();
  if (workflowSkillEnabled) {
    for (const g of groups.values()) {
      if (g.signalType !== 'workflow') continue;
      if (IGNORED_SIGNAL_PROJECTS.has(g.resolved.projectName)) continue;
      if (g.rows.some((r) => r.sessionId.startsWith('multica:'))) continue;
      const fingerprint = `signal:workflow:${g.resolved.projectName}:${g.rawFingerprint}`;
      if (handledFingerprints.has(fingerprint) || handledFingerprints.has(g.rawFingerprint)) {
        continue;
      }
      for (const r of g.rows) {
        workflowSessionIds.add(r.sessionId);
      }
    }
  }
  const hasWorkflowGroups = workflowSessionIds.size > 0;
  const sessionMutatedPaths = hasWorkflowGroups
    ? loadSessionMutatedPaths(db, workflowSessionIds)
    : new Map<string, string[]>();
  const projectTrapsMap = hasWorkflowGroups
    ? loadHistoricalProjectTraps(db, projectMap)
    : new Map<string, WorkflowTrapInput[]>();

  for (const group of groups.values()) {
    if (
      IGNORED_SIGNAL_PROJECTS.has(group.resolved.projectName) ||
      group.rows.some((r) => r.sessionId.startsWith('multica:'))
    ) {
      continue;
    }

    // Gate 2: Living Core Repo Gate
    if (!group.resolved.isCoreWorkspace || group.resolved.projectCwd === undefined) {
      if (group.signalType === 'workflow' && !workflowSkillEnabled) {
        continue;
      }
      const signalFp = `signal:${group.signalType}:${group.resolved.projectName}:${group.rawFingerprint}`;
      if (handledFingerprints.has(signalFp) || handledFingerprints.has(group.rawFingerprint)) {
        continue;
      }
      const rescued = isRescued(v2Ctx, signalFp, group.rawFingerprint);
      if (!rescued || group.resolved.projectCwd === undefined) {
        const latestAt = Math.max(...group.rows.map((r) => r.detectedAt), 0);
        const detectorId: AtomDetectorId =
          group.signalType === 'trap'
            ? 'real_env_trap'
            : group.signalType === 'workflow'
              ? 'workflow_skill'
              : 'semantic_correction';
        const firstPayload = group.rows[0]?.payload;
        const payloadRec =
          typeof firstPayload === 'object' && firstPayload !== null
            ? (firstPayload as Record<string, unknown>)
            : undefined;
        const rawWorkflowChain =
          group.signalType === 'workflow'
            ? extractRawWorkflowStepsFromPayload(firstPayload)
                .steps.map((s) => s.command)
                .join(' -> ')
            : undefined;
        const rawText =
          asNonEmptyString(payloadRec?.userText) ??
          asNonEmptyString(asRecord(payloadRec?.act1)?.rawCommand) ??
          asNonEmptyString(rawWorkflowChain) ??
          group.rawFingerprint;
        const reason = `项目「${group.resolved.projectName}」非当前聚焦项目工作区，已默认收起，可随时捞回`;
        pushRejectedRecord(v2Ctx, {
          atomId: `sf_sig_${sha1Hex(signalFp).slice(0, 12)}`,
          detectorId,
          fingerprint: signalFp,
          projectName: group.resolved.projectName,
          title: clipText(cleanRuleTitle(collapseWs(rawText)), 48),
          summary: collapseWs(rawText),
          filteredReasonCode: 'non_core_project',
          filteredReason: reason,
          trace: [
            {
              gateId: 'core_project',
              gateLabel: '核心项目与作用域闸门',
              outcome: 'reject',
              reason,
            },
          ],
          migratedFromLegacy: isLegacyMigratedSignal(latestAt, v2Ctx.policyState),
          latestAt,
        });
        continue;
      }
    }

    const distinctSessions = new Set(group.rows.map((item) => item.sessionId));

    if (group.signalType === 'trap') {
      const fingerprint = `signal:trap:${group.resolved.projectName}:${group.rawFingerprint}`;
      if (handledFingerprints.has(fingerprint) || handledFingerprints.has(group.rawFingerprint)) {
        continue;
      }
      const candidate = buildTrapSignalCandidate(
        ctx,
        fingerprint,
        group.rawFingerprint,
        config,
        group.resolved,
        group.rows,
        distinctSessions.size,
        fileCache,
        projectCorpusCache,
        v2Ctx,
      );
      if (candidate !== undefined) {
        trapCandidates.push(candidate);
      }
      continue;
    }

    if (group.signalType === 'correction') {
      const fingerprint = `signal:correction:${group.resolved.projectName}:${group.rawFingerprint}`;
      if (handledFingerprints.has(fingerprint) || handledFingerprints.has(group.rawFingerprint)) {
        continue;
      }
      const candidate = buildCorrectionSignalCandidate(
        ctx,
        fingerprint,
        group.rawFingerprint,
        config,
        group.resolved,
        group.rows,
        distinctSessions.size,
        fileCache,
        projectCorpusCache,
        v2Ctx,
      );
      if (candidate !== undefined) {
        correctionCandidates.push(candidate);
      }
      continue;
    }

    // High-threshold workflow signals -> L2 executable script skill (6th atom: workflow_skill)
    if (!workflowSkillEnabled) {
      continue;
    }
    const fingerprint = `signal:workflow:${group.resolved.projectName}:${group.rawFingerprint}`;
    if (handledFingerprints.has(fingerprint) || handledFingerprints.has(group.rawFingerprint)) {
      continue;
    }
    const qualifiedInput = qualifyWorkflowSkillGroup({
      fingerprint,
      rawSignalFingerprint: group.rawFingerprint,
      resolved: group.resolved,
      rows: group.rows,
      sessionIds: [...distinctSessions],
      sessionMutatedPaths,
      projectTrapsMap,
      v2Ctx,
    });
    if (qualifiedInput !== undefined) {
      qualifiedWorkflowInputs.push(qualifiedInput);
    }
  }

  const activeSkillsByProject = new Map<string, Array<readonly string[]>>();
  for (const skill of listExecutableSkillsSync(ctx.pathOpts)) {
    if (skill.steps.length === 0) continue;
    const keys = new Set<string>();
    if (skill.projectCwd !== undefined && skill.projectCwd.trim().length > 0) {
      keys.add(skill.projectCwd.trim());
    }
    if (skill.projectName !== undefined && skill.projectName.trim().length > 0) {
      keys.add(skill.projectName.trim());
    }
    for (const key of keys) {
      const list = activeSkillsByProject.get(key) ?? [];
      list.push(skill.steps);
      activeSkillsByProject.set(key, list);
    }
  }

  const mergedWorkflows = mergeOverlappingWorkflowCandidates(qualifiedWorkflowInputs);
  const workflowCandidates: Array<{ readonly candidate: AssetCandidate; readonly score: number }> = [];
  for (const merged of mergedWorkflows) {
    const primaryMeta = merged.sources[0];
    if (primaryMeta !== undefined) {
      const activeSets = [
        ...(primaryMeta.resolved.projectCwd !== undefined
          ? (activeSkillsByProject.get(primaryMeta.resolved.projectCwd) ?? [])
          : []),
        ...(activeSkillsByProject.get(primaryMeta.resolved.projectName) ?? []),
      ];
      if (
        activeSets.length > 0 &&
        isWorkflowCoveredByActiveSkills(merged.steps, activeSets)
      ) {
        continue;
      }
    }
    const built = buildMergedWorkflowSkillCandidate(ctx, merged);
    if (built !== undefined) {
      workflowCandidates.push(built);
    }
  }

  workflowCandidates.sort(
    (a, b) =>
      b.score - a.score ||
      b.candidate.latestAt - a.candidate.latestAt ||
      a.candidate.id.localeCompare(b.candidate.id),
  );

  const selectedWorkflows: AssetCandidate[] = [];
  const perProjectCount = new Map<string, number>();
  for (const item of workflowCandidates) {
    if (selectedWorkflows.length >= MAX_WORKFLOW_SKILLS_TOTAL) {
      break;
    }
    const projKey = item.candidate.projectCwd ?? item.candidate.projectName;
    const count = perProjectCount.get(projKey) ?? 0;
    if (count >= MAX_WORKFLOW_SKILLS_PER_PROJECT) {
      continue;
    }
    selectedWorkflows.push(item.candidate);
    perProjectCount.set(projKey, count + 1);
  }

  return [...correctionCandidates, ...trapCandidates, ...selectedWorkflows];
}

function readExistingDeliveryContracts(
  policyPath: string,
  fileCache: Map<string, string | null>,
): readonly DeliveryContractRule[] {
  const raw = readTargetFileCached(policyPath, fileCache);
  if (raw === null || raw.trim().length === 0) {
    return [];
  }
  return parsePolicyJson(raw).deliveryContracts;
}

export function buildAutoDeliveryContractCandidates(
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  db: DatabaseSync,
  projectMap: ReadonlyMap<string, ResolvedProject>,
  handledFingerprints: ReadonlySet<string>,
  verdictCandidates: readonly AssetCandidate[],
  fileCache: Map<string, string | null>,
  nowMs: number = Date.now(),
): AssetCandidate[] {
  if (!tableExists(db, 'tool_invocations') || !tableExists(db, 'sessions')) {
    return [];
  }

  const ninetyDaysAgoMs = nowMs - 90 * 86_400_000;
  const ninetyDaysAgoSec = Math.floor(ninetyDaysAgoMs / 1000);
  const rows = db
    .prepare(
      `SELECT
         s.project_key AS project_key,
         COALESCE(NULLIF(TRIM(ri.cmd_skeleton), ''), TRIM(ri.raw_command)) AS cmd_key,
         MIN(COALESCE(NULLIF(TRIM(ri.raw_command), ''), TRIM(ri.cmd_skeleton))) AS sample_raw_cmd,
         COUNT(*) AS total_count,
         SUM(CASE WHEN COALESCE(ri.is_error, 0) = 0 AND (ri.exit_code IS NULL OR ri.exit_code = 0) THEN 1 ELSE 0 END) AS pass_count,
         GROUP_CONCAT(DISTINCT s.session_id) AS session_ids_csv,
         MAX(ri.timestamp) AS latest_at
       FROM (
         SELECT ti.session_id,
                SUBSTR(ti.cmd_skeleton, 1, 256) AS cmd_skeleton,
                SUBSTR(ti.raw_command, 1, 512) AS raw_command,
                ti.is_error,
                ti.exit_code,
                ti.timestamp
         FROM tool_invocations ti
         WHERE (ti.timestamp >= ? OR (ti.timestamp < 100000000000 AND ti.timestamp >= ?))
           AND ti.action_kind IN ('exec', 'command_exec', 'bash')
           AND (ti.raw_command IS NOT NULL OR ti.cmd_skeleton IS NOT NULL)
           AND (
             LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%typecheck%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%tsc%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%vitest%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%test%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%check:purity%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%check-architecture%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%xcodebuild%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%mcak%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%mvn%'
           )
         ORDER BY ti.timestamp DESC
         LIMIT 15000
       ) ri
       JOIN sessions s ON s.session_id = ri.session_id
       WHERE s.agent != 'multica'
         AND s.session_id NOT LIKE 'multica:%'
         AND s.project_key IS NOT NULL
       GROUP BY s.project_key, COALESCE(NULLIF(TRIM(ri.cmd_skeleton), ''), TRIM(ri.raw_command))`,
    )
    .all(ninetyDaysAgoMs, ninetyDaysAgoSec) as readonly RawToolInvocationAggRow[];

  interface FamilyAgg {
    readonly spec: VerifyFamilySpec;
    readonly sessions: Set<string>;
    totalCount: number;
    passCount: number;
    latestAt: number;
    readonly cmdCounts: Map<string, number>;
  }

  interface ProjectAgg {
    readonly resolved: ResolvedProject;
    readonly families: Map<string, FamilyAgg>;
  }

  const byProject = new Map<string, ProjectAgg>();

  for (const row of rows) {
    const resolved = resolveProject(asNonEmptyString(row.project_key), projectMap);
    if (
      !resolved.isCoreWorkspace ||
      resolved.projectCwd === undefined ||
      IGNORED_SIGNAL_PROJECTS.has(resolved.projectName)
    ) {
      continue;
    }

    const cmdKey = asNonEmptyString(row.cmd_key);
    const sampleRawCmd = asNonEmptyString(row.sample_raw_cmd);
    const primaryCmd =
      cmdKey !== undefined && !/<(?:PATH|ARG|FILE)>/u.test(cmdKey)
        ? cmdKey
        : (sampleRawCmd ?? cmdKey);
    if (primaryCmd === undefined) {
      continue;
    }
    const normalizedCmd = collapseWs(primaryCmd);
    if (isNoisyCommand(normalizedCmd)) {
      continue;
    }

    const strippedCmd = normalizedCmd
      .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/u, '')
      .trim();
    const matchedSpecs = VERIFY_FAMILY_SPECS.filter(
      (spec) =>
        spec.matchRe.test(strippedCmd) ||
        (sampleRawCmd !== undefined && spec.matchRe.test(collapseWs(sampleRawCmd))),
    );
    if (matchedSpecs.length === 0) {
      continue;
    }

    const totalCount = Math.max(0, asFiniteNumber(row.total_count) ?? 0);
    const passCount = Math.max(0, asFiniteNumber(row.pass_count) ?? 0);
    const ts = asFiniteNumber(row.latest_at) ?? 0;
    const sessionCsv = asNonEmptyString(row.session_ids_csv) ?? '';
    const sessionIds = sessionCsv
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && !id.startsWith('multica:'));
    if (totalCount === 0 || sessionIds.length === 0) {
      continue;
    }

    let projAgg = byProject.get(resolved.projectCwd);
    if (projAgg === undefined) {
      projAgg = { resolved, families: new Map() };
      byProject.set(resolved.projectCwd, projAgg);
    }

    for (const spec of matchedSpecs) {
      let fam = projAgg.families.get(spec.key);
      if (fam === undefined) {
        fam = {
          spec,
          sessions: new Set<string>(),
          totalCount: 0,
          passCount: 0,
          latestAt: ts,
          cmdCounts: new Map<string, number>(),
        };
        projAgg.families.set(spec.key, fam);
      }
      for (const sid of sessionIds) {
        fam.sessions.add(sid);
      }
      fam.totalCount += totalCount;
      fam.passCount += passCount;
      if (ts > fam.latestAt) {
        fam.latestAt = ts;
      }
      fam.cmdCounts.set(strippedCmd, (fam.cmdCounts.get(strippedCmd) ?? 0) + totalCount);
    }
  }

  const out: AssetCandidate[] = [];

  for (const projAgg of byProject.values()) {
    const projectCwd = projAgg.resolved.projectCwd!;
    const qualifying = [...projAgg.families.values()].filter(
      (fam) =>
        fam.sessions.size >= 4 &&
        fam.totalCount > 0 &&
        fam.passCount / fam.totalCount >= 0.6,
    );
    if (qualifying.length === 0) {
      continue;
    }

    const existingContracts = [
      ...readExistingDeliveryContracts(
        vigilProjectPolicyPath(projectCwd, ctx.pathOpts),
        fileCache,
      ),
      ...readExistingDeliveryContracts(
        join(projectCwd, '.agentpulse', 'rules.json'),
        fileCache,
      ),
    ].filter((c) => c.enabled !== false);

    // Also avoid duplicating a deliveryContract already surfaced by verdict_cluster for the same repo
    const pendingVerdictContracts: DeliveryContractRule[] = [];
    for (const vc of verdictCandidates) {
      if (vc.projectCwd !== projectCwd || vc.exportKind !== 'l3_hook') {
        continue;
      }
      const parsed = parseAndValidateL3Rule(vc.draftContent, vc.id);
      if (parsed.ok && parsed.parsed.kind === 'deliveryContract') {
        pendingVerdictContracts.push(parsed.parsed.rule);
      }
    }

    const allKnownContracts = [...existingContracts, ...pendingVerdictContracts];
    const uncovered = qualifying.filter((fam) => {
      const covered = allKnownContracts.some((contract) =>
        contract.requireVerify.some((pattern) => {
          if (pattern === fam.spec.requireVerify) {
            return true;
          }
          try {
            return new RegExp(pattern, 'iu').test(fam.spec.verifyHint);
          } catch {
            return false;
          }
        }),
      );
      return !covered;
    });

    if (uncovered.length === 0) {
      continue;
    }

    uncovered.sort(
      (a, b) => b.sessions.size - a.sessions.size || b.totalCount - a.totalCount,
    );
    const fingerprint = `auto_contract:${projAgg.resolved.projectName}:${uncovered
      .map((u) => u.spec.key)
      .sort()
      .join('+')}`;
    if (handledFingerprints.has(fingerprint)) {
      continue;
    }

    const id = `sf_contract_${sha1Hex(fingerprint).slice(0, 12)}`;
    const shortId = sha1Hex(fingerprint).slice(0, 12);
    const whenModified = [...new Set(uncovered.flatMap((u) => u.spec.whenModified))];
    const requireVerify = [...new Set(uncovered.map((u) => u.spec.requireVerify))];
    const hints = uncovered.map((u) => {
      const sortedCmds = [...u.cmdCounts.entries()].sort((a, b) => b[1] - a[1]);
      const bestCmd = sortedCmds[0]?.[0];
      if (bestCmd !== undefined && bestCmd.length <= 80 && !/[;&|]/u.test(bestCmd)) {
        return bestCmd;
      }
      return u.spec.verifyHint;
    });
    const verifyHint = [...new Set(hints)].join(' && ');
    const shortSummary = uncovered.map((u) => u.spec.label.replace(/校验$/u, '')).join(' + ');
    const label = `${projAgg.resolved.projectName} 核心交付校验（${shortSummary}）`;

    const rule: DeliveryContractRule = {
      id: `sf-contract-${shortId}`,
      whenModified,
      requireVerify,
      label,
      verifyHint,
      source: 'smartflow',
      assetId: id,
    };
    const envelope: PolicyDraftEnvelope = {
      kind: 'deliveryContract',
      rule,
      humanLabel: label,
      triggerSummary: `${whenModified.join(', ')} -> ${verifyHint}`,
      examples: {
        blocked: uncovered[0]!.spec.blockedExample,
        allowed: uncovered[0]!.spec.allowedExample,
      },
    };

    const policyDraft = JSON.stringify(
      {
        kind: envelope.kind,
        rule: envelope.rule,
        examples: envelope.examples,
      },
      null,
      2,
    );
    const policyPreview = buildPolicyPreviewDiff(envelope);
    const vigilPolicyPath = vigilProjectPolicyPath(projectCwd, ctx.pathOpts);
    const repoPolicyPath = join(projectCwd, '.agentpulse', 'rules.json');
    if (isAlreadyExported(vigilPolicyPath, id, label, fileCache)) {
      continue;
    }

    const vigilPolicyOption: AssetTargetOption = {
      id: 'vigil:policy:project',
      label: 'Vigil 私密硬门禁（不脏 Git · 自动生效）',
      exportKind: 'l3_hook',
      targetPath: vigilPolicyPath,
      displayTargetPath: formatDisplayPath(vigilPolicyPath, ctx.homeDir),
      writeMode: 'append',
      draftContent: policyDraft,
      previewDiff: policyPreview,
      canWrite: true,
    };
    const repoPolicyOption: AssetTargetOption = {
      id: 'repo:policy',
      label: '团队仓库 .agentpulse/rules.json（团队共享 · 写入 Git）',
      exportKind: 'l3_hook',
      targetPath: repoPolicyPath,
      displayTargetPath: `${projAgg.resolved.projectName}/.agentpulse/rules.json`,
      writeMode: 'append',
      draftContent: policyDraft,
      previewDiff: policyPreview,
      canWrite: true,
    };

    const handbookPath = vigilProjectHandbookPath(projectCwd, ctx.pathOpts);
    const handbookDraft = `### ${label}\n- 修改 \`${whenModified.join('`, `')}\` 后，交付前必须执行 \`${verifyHint}\` 并通过。`;
    const handbookOption: AssetTargetOption = {
      id: 'vigil:handbook:project',
      label: 'Vigil 托管手册（项目私密 · 不脏 Git · 可卸载）',
      exportKind: 'l1_rule',
      targetPath: handbookPath,
      displayTargetPath: formatDisplayPath(handbookPath, ctx.homeDir),
      writeMode: 'append',
      draftContent: handbookDraft,
      previewDiff: buildPreviewDiff(handbookDraft),
      canWrite: true,
    };

    const maxSessions = Math.max(...uncovered.map((u) => u.sessions.size));
    const totalHits = uncovered.reduce((sum, u) => sum + u.totalCount, 0);
    const avgPassRate =
      uncovered.reduce((sum, u) => sum + u.passCount / u.totalCount, 0) / uncovered.length;
    const latestAt = Math.max(...uncovered.map((u) => u.latestAt));

    const evidences: AssetEvidenceSnippet[] = uncovered.slice(0, 6).map((u) => {
      const passPct = Math.round((u.passCount / u.totalCount) * 100);
      return {
        id: `inv_${u.spec.key}`,
        timestamp: u.latestAt,
        quote: `命令 ${u.spec.verifyHint} 在 ${u.sessions.size} 个会话执行 ${u.totalCount} 次（通过率 ${passPct}%）`,
        contextNote: `${projAgg.resolved.projectName} · 交付校验`,
      };
    });
    const sourceDigest = computeCandidateSourceDigest(
      `自动交付契约：${label}`,
      policyDraft,
      evidences,
      { exportKind: 'l3_hook', scope: 'project' },
    );

    out.push({
      id,
      fingerprint,
      source: 'mined_signal',
      tier: 'repo_rule',
      exportKind: 'l3_hook',
      scope: 'project',
      projectName: projAgg.resolved.projectName,
      ...(projAgg.resolved.projectKey !== undefined || projectCwd !== undefined
        ? { projectKey: projAgg.resolved.projectKey ?? projectCwd }
        : {}),
      projectCwd,
      categoryLabel: CATEGORY_LABELS.delivery_contract ?? '交付契约',
      title: `自动交付契约：${label}`,
      draftContent: policyDraft,
      targetPath: vigilPolicyOption.targetPath,
      displayTargetPath: vigilPolicyOption.displayTargetPath,
      writeMode: 'append',
      previewDiff: policyPreview,
      canWrite: true,
      targetOptions: [vigilPolicyOption, repoPolicyOption, handbookOption],
      hitCount: totalHits,
      distinctSessionCount: maxSessions,
      totalFollowupTokens: 0,
      confidence: Math.min(0.98, Math.max(0.6, avgPassRate)),
      latestAt,
      evidences,
      sourceDigest,
    });
  }

  return out;
}

const MULTICA_WORKSPACE_SEGMENT = '/multica_workspaces/';
const DIFF_REVIEW_SPLIT_STEPS_PRESET_RE = /^请先将改文件\/提交与|先拆分后再提交/u;

function isTemporaryWorkspacePath(filePath: string | undefined): boolean {
  if (!filePath) return false;
  const normalized = filePath.replace(/\\/gu, '/');
  if (normalized.includes(MULTICA_WORKSPACE_SEGMENT)) {
    return true;
  }
  return IGNORED_SIGNAL_PROJECTS.has(basename(normalized).toLowerCase());
}

function extractRepoPathFromCommand(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const patterns = [
    /(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/gu,
    /\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/gu,
  ];
  for (const re of patterns) {
    for (const match of command.matchAll(re)) {
      const rawCandidate = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (!rawCandidate || !rawCandidate.startsWith('/')) continue;
      if (rawCandidate.includes('..')) continue;
      if (isTemporaryWorkspacePath(rawCandidate)) continue;
      const resolvedCandidate = resolve(rawCandidate);
      if (isTemporaryWorkspacePath(resolvedCandidate)) continue;
      if (existsSync(resolvedCandidate)) {
        return resolvedCandidate;
      }
    }
  }
  return undefined;
}

function resolvePermanentRepoFromProjectName(
  rawProjName: string | undefined,
  projectMap: ReadonlyMap<string, ResolvedProject>,
): ResolvedProject | undefined {
  if (!rawProjName || !rawProjName.includes('·')) return undefined;
  const parts = rawProjName.split('·');
  const repoName = parts[parts.length - 1]?.trim();
  if (!repoName) return undefined;
  const candidate = resolveProject(repoName, projectMap);
  if (candidate.projectCwd !== undefined && !isTemporaryWorkspacePath(candidate.projectCwd)) {
    return candidate;
  }
  const repoLower = repoName.toLowerCase();
  for (const entry of projectMap.values()) {
    if (
      entry.projectCwd !== undefined &&
      !isTemporaryWorkspacePath(entry.projectCwd) &&
      (entry.projectName.toLowerCase() === repoLower ||
        basename(entry.projectCwd).toLowerCase() === repoLower)
    ) {
      return entry;
    }
  }
  return undefined;
}

export function buildLiveCorrectionCandidates(
  ctx: Pick<SignalCandidateContext, 'homeDir' | 'pathOpts' | 'policyStore' | 'candidateAtomFingerprints'>,
  db: DatabaseSync,
  projectMap: ReadonlyMap<string, ResolvedProject>,
  handledFingerprints: ReadonlySet<string>,
  handledAssetIds: ReadonlySet<string>,
  v2Ctx: DistillRunContext,
): AssetCandidate[] {
  if (!tableExists(db, 'live_correction_events')) {
    return [];
  }

  const sinceMs = v2Ctx.nowMs - DEFAULT_SHADOW_REPLAY_WINDOW_DAYS * MS_PER_DAY;
  const rows = db
    .prepare(
      `SELECT event_id, timestamp, kind, fingerprint, agent, project_key,
              project_name, cwd, title, detail, command, reason, session_id
       FROM live_correction_events
       WHERE timestamp >= ?
       ORDER BY timestamp DESC
       LIMIT 2000`,
    )
    .all(sinceMs) as readonly RawLiveCorrectionRow[];

  if (rows.length === 0) {
    return [];
  }

  const approvalInputs: ApprovalRejectInput[] = [];
  const denyRuleEventFingerprints = new Set<string>();
  const waveInputs: WaveRollbackInput[] = [];
  const semanticInputs: SemanticCorrectionInput[] = [];
  const cwdByScopeKey = new Map<string, string>();
  const projectKeyByScopeKey = new Map<string, string>();
  const eventsByBucketHint = new Map<string, RawLiveCorrectionRow[]>();

  for (const row of rows) {
    const kind = asNonEmptyString(row.kind) as LiveCorrectionKind | undefined;
    if (kind === undefined || kind === 'cold_cache_handoff') {
      continue;
    }

    const rawCwd = asNonEmptyString(row.cwd) ?? asNonEmptyString(row.project_key);
    const rawProjName = asNonEmptyString(row.project_name);
    const command = asNonEmptyString(row.command);
    let resolvedFromMap = resolveProject(rawCwd, projectMap);
    if (resolvedFromMap.projectCwd === undefined && rawProjName !== undefined) {
      resolvedFromMap = resolveProject(rawProjName, projectMap);
    }
    if (resolvedFromMap.projectCwd === undefined && rawCwd !== undefined) {
      const normCwd = resolve(rawCwd);
      for (const entry of projectMap.values()) {
        if (entry.projectCwd !== undefined && resolve(entry.projectCwd) === normCwd) {
          resolvedFromMap = entry;
          break;
        }
      }
    }
    let effectiveCwd = resolvedFromMap.projectCwd ?? rawCwd;
    let recoveredFromTempWorkdir = false;
    if (isTemporaryWorkspacePath(effectiveCwd)) {
      const recoveredPath = extractRepoPathFromCommand(command);
      if (recoveredPath !== undefined) {
        effectiveCwd = recoveredPath;
        recoveredFromTempWorkdir = true;
        resolvedFromMap = resolveProject(recoveredPath, projectMap);
        if (resolvedFromMap.projectCwd === undefined) {
          resolvedFromMap = {
            ...resolvedFromMap,
            projectKey: recoveredPath,
            projectCwd: recoveredPath,
            projectName: basename(recoveredPath) || resolvedFromMap.projectName,
            exists: true,
          };
        }
      } else {
        const byName = resolvePermanentRepoFromProjectName(rawProjName, projectMap);
        if (byName !== undefined && byName.projectCwd !== undefined) {
          resolvedFromMap = byName;
          effectiveCwd = byName.projectCwd;
          recoveredFromTempWorkdir = true;
        }
      }
    }
    const scope: 'project' | 'global' = effectiveCwd !== undefined ? 'project' : 'global';
    const projectName =
      resolvedFromMap.projectCwd !== undefined
        ? resolvedFromMap.projectName
        : (asNonEmptyString(row.project_name) ??
          (effectiveCwd !== undefined ? basename(effectiveCwd) || effectiveCwd : '全局'));
    const projectKey = recoveredFromTempWorkdir
      ? (resolvedFromMap.projectKey ?? effectiveCwd)
      : (resolvedFromMap.projectKey ?? asNonEmptyString(row.project_key) ?? effectiveCwd);
    const scopeKey = scope === 'global' ? 'global' : projectKey ?? projectName;
    if (effectiveCwd !== undefined) {
      cwdByScopeKey.set(scopeKey, effectiveCwd);
    }
    if (projectKey !== undefined) {
      projectKeyByScopeKey.set(scopeKey, projectKey);
    }

    const ts = asFiniteNumber(row.timestamp) ?? v2Ctx.nowMs;
    const sessionId = asNonEmptyString(row.session_id);
    const reason = asNonEmptyString(row.reason);
    const detail = asNonEmptyString(row.detail);
    const title = asNonEmptyString(row.title) ?? kind;
    const list = eventsByBucketHint.get(scopeKey) ?? [];
    list.push(row);
    eventsByBucketHint.set(scopeKey, list);

    if (kind === 'approval_deny' || kind === 'approval_deny_rule') {
      if (command === undefined && reason === undefined) {
        continue;
      }
      const unwrapped = unwrapVigilFeedbackWrapper(reason);
      if (kind === 'approval_deny' && unwrapped.fromDiffReviewWindow) {
        const cleanText = unwrapped.text.trim();
        if (
          cleanText.length === 0 ||
          DIFF_REVIEW_SPLIT_STEPS_PRESET_RE.test(cleanText)
        ) {
          continue;
        }
        const rawKey = `live_sem:diff_review:${cleanText.toLowerCase().replace(/\s+/gu, ' ')}`;
        const cachedVerdict = ctx.policyStore.getCachedSemanticVerdict(rawKey);
        semanticInputs.push({
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(projectKey === undefined ? {} : { projectKey }),
          projectName,
          scope,
          fingerprint: rawKey,
          userText: cleanText,
          ...(cachedVerdict === undefined ? {} : { preExistingVerdict: cachedVerdict }),
          timestamp: ts,
          triggeredInLiveFlow: true,
          evidence: [
            {
              ...(sessionId === undefined ? {} : { sessionId }),
              ...(command === undefined ? {} : { command }),
              quote: clipText(cleanText, 260),
              timestamp: ts,
              projectName,
            },
          ],
        });
        continue;
      }

      const cmdOrTitle = command ?? title;
      if (kind === 'approval_deny_rule') {
        const exactFp = buildExactCommandFingerprint(cmdOrTitle).fingerprint || cmdOrTitle;
        denyRuleEventFingerprints.add(`${scopeKey}::${exactFp}`);
      }
      const cleanReason = unwrapped.text.length > 0 ? unwrapped.text : undefined;
      approvalInputs.push({
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(projectKey === undefined ? {} : { projectKey }),
        projectName,
        scope,
        command: cmdOrTitle,
        ...(cleanReason === undefined ? {} : { reason: cleanReason }),
        decision: kind === 'approval_deny_rule' ? 'deny' : 'reject',
        timestamp: ts,
        triggeredInLiveFlow: true,
      });
    } else if (kind === 'wave_rollback') {
      const isGenericRollbackDetail =
        detail !== undefined &&
        /^已回退\s*\d+\s*个(?:工作区)?文件(?:[，,]\s*(?:清理|删除)\s*\d+\s*个(?:新建|新增)?文件)?$/u.test(
          detail,
        );
      const failureContext = isGenericRollbackDetail ? undefined : detail;
      waveInputs.push({
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(projectKey === undefined ? {} : { projectKey }),
        projectName,
        scope,
        title,
        ...(reason === undefined ? {} : { reason, userReason: reason }),
        ...(failureContext === undefined ? {} : { failureContext }),
        ...(command === undefined ? {} : { command }),
        timestamp: ts,
        triggeredInLiveFlow: true,
      });
    } else if (kind === 'manual_interrupt' || kind === 'copy_steering') {
      const userText = reason ?? title;
      const rawKey = `live_sem:${kind}:${userText.trim().toLowerCase().replace(/\s+/gu, ' ')}`;
      const cachedVerdict = ctx.policyStore.getCachedSemanticVerdict(rawKey);
      semanticInputs.push({
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(projectKey === undefined ? {} : { projectKey }),
        projectName,
        scope,
        fingerprint: rawKey,
        userText,
        ...(cachedVerdict === undefined ? {} : { preExistingVerdict: cachedVerdict }),
        timestamp: ts,
        triggeredInLiveFlow: true,
        evidence: [
          {
            ...(sessionId === undefined ? {} : { sessionId }),
            ...(command === undefined ? {} : { command }),
            quote: clipText(userText, 260),
            timestamp: ts,
            projectName,
          },
        ],
      });
    }
  }

  const allAtoms: SignalAtom[] = [
    ...detectApprovalRejectAtoms(approvalInputs),
    ...detectWaveRollbackAtoms(waveInputs),
    ...detectSemanticCorrectionAtoms(semanticInputs),
  ];

  const qualCtx: QualificationContext = {
    policy: v2Ctx.policy,
    dismissedMemories: v2Ctx.dismissedMemories,
    hasLlmConfigured: v2Ctx.hasLlmConfigured,
    existingRuleDocs: v2Ctx.existingRuleDocs,
  };

  const out: AssetCandidate[] = [];
  for (const atom of allAtoms) {
    const scopeKey =
      atom.scope === 'global' ? 'global' : atom.projectKey ?? atom.projectName;
    const effectiveCwd = cwdByScopeKey.get(scopeKey);
    const effectiveProjectKey = projectKeyByScopeKey.get(scopeKey) ?? effectiveCwd;

    const shortHash = createHash('sha256')
      .update(`${atom.detectorId}:${atom.fingerprint}\0${effectiveProjectKey ?? ''}`)
      .digest('hex')
      .slice(0, 12);
    const id = `sf_corr_${shortHash}`;
    const fingerprint = `live_corr:${atom.detectorId}:${atom.fingerprint}:${effectiveProjectKey ?? 'global'}`;
    if (handledAssetIds.has(id) || handledFingerprints.has(fingerprint)) {
      continue;
    }

    const qualified = qualifyAtom(atom, qualCtx);
    const rescued = isRescued(v2Ctx, atom.fingerprint, fingerprint);

    if (!qualified.accepted && !rescued) {
      if (qualified.pendingSemanticJudge) {
        const normalizedLatestAt = normalizeTimestampMs(atom.latestAt) ?? atom.latestAt;
        if (
          normalizedLatestAt > 0 &&
          v2Ctx.nowMs - normalizedLatestAt > PENDING_SEMANTIC_WINDOW_MS
        ) {
          continue;
        }
        if (
          v2Ctx.policy.idleSemanticBudgetPerDay <= 0 ||
          v2Ctx.pendingSemanticBatch.length < v2Ctx.remainingSemanticBudget
        ) {
          v2Ctx.pendingSemanticBatch.push(atom);
        } else {
          const exhaustedReason = `今日 AI 精判额度已用完（已用 ${v2Ctx.idleBudgetUsedToday}/${v2Ctx.policy.idleSemanticBudgetPerDay}），明日自动恢复或可在沉淀策略调高上限`;
          const baseTrace =
            qualified.trace.length > 0 &&
            qualified.trace[qualified.trace.length - 1]?.gateId === 'semantic_judge'
              ? qualified.trace.slice(0, -1)
              : qualified.trace;
          pushRejectedRecord(v2Ctx, {
            atomId: atom.atomId,
            detectorId: atom.detectorId,
            fingerprint: atom.fingerprint,
            projectName: atom.projectName,
            title: atom.summary,
            summary: atom.summary,
            filteredReasonCode: 'idle_semantic_budget_exceeded',
            filteredReason: exhaustedReason,
            trace: [
              ...baseTrace,
              {
                gateId: 'semantic_judge',
                gateLabel: '分层语义裁决闸门',
                outcome: 'reject',
                reason: exhaustedReason,
              },
            ],
            migratedFromLegacy: isLegacyMigratedSignal(atom.latestAt, v2Ctx.policyState),
            latestAt: atom.latestAt,
          });
        }
        continue;
      }

      const lastStep = qualified.trace[qualified.trace.length - 1];
      pushRejectedRecord(v2Ctx, {
        atomId: atom.atomId,
        detectorId: atom.detectorId,
        fingerprint: atom.fingerprint,
        projectName: atom.projectName,
        title: atom.userReason ?? atom.summary,
        summary: atom.summary,
        filteredReasonCode: qualified.filteredReasonCode ?? 'rejected',
        filteredReason: lastStep?.reason ?? '未通过质量闸门筛选',
        trace: qualified.trace,
        migratedFromLegacy: isLegacyMigratedSignal(atom.latestAt, v2Ctx.policyState),
        latestAt: atom.latestAt,
      });
      continue;
    }

    const compiled: CompiledAtomDraft = qualified.accepted
      ? compileQualifiedAtom(qualified)
      : {
          atomId: atom.atomId,
          detectorId: atom.detectorId,
          fingerprint: atom.fingerprint,
          targetLayer: 'L1',
          scope: atom.scope,
          ...(atom.projectKey === undefined ? {} : { projectKey: atom.projectKey }),
          projectName: atom.projectName,
          title: atom.userReason ?? atom.summary,
          draftContent: atom.summary,
          evidence: atom.evidence,
          distinctSessions: atom.distinctSessions,
          totalOccurrences: atom.totalOccurrences,
          latestAt: atom.latestAt,
          trace: [
            ...qualified.trace,
            {
              gateId: 'user_rescue',
              gateLabel: '用户手动捞回',
              outcome: 'pass',
              reason: '已由用户在「已筛除记录」中一键捞回',
            },
          ],
        };

    const isL3 = compiled.targetLayer === 'L3' && compiled.policyRule !== undefined;
    const scope = compiled.scope;
    const projectName = compiled.projectName;
    const isDenyRule = denyRuleEventFingerprints.has(`${scopeKey}::${atom.fingerprint}`);
    const handbookPath =
      scope === 'project' && effectiveCwd !== undefined
        ? vigilProjectHandbookPath(effectiveCwd, ctx.pathOpts)
        : join(vigilHandbookRulesDir(ctx.pathOpts), 'boundary.md');
    const handbookDraft = `### ${cleanRuleTitle(compiled.title)}\n- ${compiled.draftContent}`;
    const handbookOption: AssetTargetOption = {
      id:
        scope === 'project' && effectiveCwd !== undefined
          ? 'vigil:handbook:project'
          : 'vigil:handbook:global',
      label:
        scope === 'project' && effectiveCwd !== undefined
          ? 'Vigil 托管手册（项目私密 · 不脏 Git · 可卸载）'
          : 'Vigil 托管手册（全局渐进披露 · 可卸载）',
      exportKind: 'l1_rule',
      targetPath: handbookPath,
      displayTargetPath: formatDisplayPath(handbookPath, ctx.homeDir),
      writeMode: 'append',
      draftContent: handbookDraft,
      previewDiff: buildPreviewDiff(handbookDraft),
      canWrite: true,
    };

    const targetOptions: AssetTargetOption[] = [];
    if (isL3 && compiled.policyRule !== undefined) {
      if (compiled.policyRule.kind === 'code_rule') {
        const codeRule: CodeRedlineRule = {
          id: `corr-code-${shortHash}`,
          files: [...(compiled.policyRule.files ?? ['**/*.ts'])],
          forbidPattern: compiled.policyRule.pattern,
          severity: 'red',
          reason: clipText(compiled.policyRule.reason, 120),
          enabled: true,
          assetId: id,
          source: 'smartflow',
        };
        const policyDraft = JSON.stringify(
          {
            kind: 'codeRule',
            rule: codeRule,
          },
          null,
          2,
        );
        const policyPath =
          scope === 'project' && effectiveCwd !== undefined
            ? vigilProjectPolicyPath(effectiveCwd, ctx.pathOpts)
            : join(ctx.homeDir, '.agentpulse', 'rules.json');
        targetOptions.push({
          id: scope === 'project' && effectiveCwd !== undefined ? 'vigil:policy:project' : 'global:policy',
          label:
            scope === 'project' && effectiveCwd !== undefined
              ? 'Vigil 私密硬门禁（不脏 Git · 自动生效）'
              : '硬门禁 · rules.json',
          exportKind: 'l3_hook',
          targetPath: policyPath,
          displayTargetPath: formatDisplayPath(policyPath, ctx.homeDir),
          writeMode: 'append',
          draftContent: policyDraft,
          previewDiff: `+ 实时信号捕获（${atom.totalOccurrences} 次）\n${buildPreviewDiff(policyDraft)}`,
          canWrite: true,
        });
      } else {
        const guardRule: CommandGuardRule = {
          id: `corr-${shortHash}`,
          pattern: compiled.policyRule.pattern,
          action: isDenyRule ? 'deny' : compiled.policyRule.action,
          reason: clipText(compiled.policyRule.reason, 120),
          enabled: true,
          assetId: id,
          source: 'smartflow',
        };
        const policyDraft = JSON.stringify(
          {
            kind: 'commandGuard',
            rule: guardRule,
            examples: {
              blocked: atom.rawCommand ?? atom.fingerprint,
              allowed: '# 确认安全参数或改用替代命令后执行',
            },
          },
          null,
          2,
        );
        const policyPath =
          scope === 'project' && effectiveCwd !== undefined
            ? vigilProjectPolicyPath(effectiveCwd, ctx.pathOpts)
            : join(ctx.homeDir, '.agentpulse', 'rules.json');
        targetOptions.push({
          id: scope === 'project' && effectiveCwd !== undefined ? 'vigil:policy:project' : 'global:policy',
          label:
            scope === 'project' && effectiveCwd !== undefined
              ? 'Vigil 私密硬门禁（不脏 Git · 自动生效）'
              : '硬门禁 · rules.json',
          exportKind: 'l3_hook',
          targetPath: policyPath,
          displayTargetPath: formatDisplayPath(policyPath, ctx.homeDir),
          writeMode: 'append',
          draftContent: policyDraft,
          previewDiff: `+ ${compiled.policyRule.exactBoundarySummary}\n${buildPreviewDiff(policyDraft)}`,
          canWrite: true,
        });
      }
      targetOptions.push(handbookOption);
    } else {
      targetOptions.push(handbookOption);
      if (scope === 'project' && effectiveCwd !== undefined && existsSync(effectiveCwd)) {
        const agentsDraft = `<!-- smartflow-asset: ${id} -->\n- **${cleanRuleTitle(compiled.title)}**：${compiled.draftContent}`;
        targetOptions.push({
          id: 'repo:agents',
          label: '团队仓库 AGENTS.md（团队共享 · 写入 Git）',
          exportKind: 'l1_rule',
          targetPath: join(effectiveCwd, 'AGENTS.md'),
          displayTargetPath: `${projectName}/AGENTS.md`,
          writeMode: 'append',
          draftContent: agentsDraft,
          previewDiff: buildPreviewDiff(agentsDraft),
          canWrite: true,
        });
      }
    }

    const primaryOption = targetOptions[0];
    if (primaryOption === undefined) {
      continue;
    }

    const evidences: AssetEvidenceSnippet[] = atom.evidence.slice(0, 6).map((ev, idx) => ({
      id: `${id}_ev_${idx + 1}`,
      timestamp: ev.timestamp ?? atom.latestAt,
      quote: clipText(ev.quote, 200),
      contextNote: `${projectName} · ${DETECTOR_LABELS[atom.detectorId]}`,
    }));
    const sourceDigest = computeCandidateSourceDigest(
      compiled.title,
      primaryOption.draftContent,
      evidences,
      { exportKind: isL3 ? 'l3_hook' : 'l1_rule', scope },
    );

    const triggeredInLiveFlow =
      atom.triggeredInLiveFlow ||
      (atom.detectorId === 'approval_reject_exact' && atom.totalOccurrences >= 2);

    ctx.candidateAtomFingerprints.set(id, atom.fingerprint);

    out.push({
      id,
      fingerprint,
      rawSignalFingerprint: atom.fingerprint,
      source: 'live_correction',
      tier: scope === 'project' ? 'repo_rule' : 'global_stage',
      exportKind: isL3 ? 'l3_hook' : 'l1_rule',
      scope,
      projectName,
      ...(effectiveProjectKey !== undefined ? { projectKey: effectiveProjectKey } : {}),
      ...(effectiveCwd === undefined ? {} : { projectCwd: effectiveCwd }),
      categoryLabel:
        isL3 || atom.detectorId === 'wave_rollback_context'
          ? (CATEGORY_LABELS.boundary ?? '协作红线')
          : (CATEGORY_LABELS.trap ?? '历史避坑'),
      title: compiled.title,
      draftContent: primaryOption.draftContent,
      targetPath: primaryOption.targetPath,
      displayTargetPath: primaryOption.displayTargetPath,
      writeMode: primaryOption.writeMode,
      previewDiff: primaryOption.previewDiff,
      canWrite: primaryOption.canWrite,
      targetOptions,
      hitCount: atom.totalOccurrences,
      distinctSessionCount: Math.max(1, atom.distinctSessions),
      totalFollowupTokens: 0,
      confidence: Math.min(0.95, 0.7 + atom.totalOccurrences * 0.08),
      latestAt: atom.latestAt,
      evidences,
      sourceDigest,
      detectorId: atom.detectorId,
      detectorLabel: DETECTOR_LABELS[atom.detectorId],
      decisionTrace: compiled.trace,
      ...(compiled.downgradedFromL3Reason === undefined
        ? {}
        : { downgradedFromL3Reason: compiled.downgradedFromL3Reason }),
      ...(asNonEmptyString(atom.preExistingVerdict?.modelId) === undefined
        ? {}
        : { originModel: asNonEmptyString(atom.preExistingVerdict?.modelId)! }),
      triggeredInLiveFlow,
    });
  }

  return out;
}
