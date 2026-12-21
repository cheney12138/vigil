import type {
  ContractConflictDetail,
  ExportedContractChange,
  ExportedContractChangeKind,
  SymbolReferenceRecord,
} from './types.js';

// ============================================================================
// Pure 0-Token Cross-Worktree & Cross-Agent Contract Conflict Radar (M10.2)
//
// Zero Node I/O, zero clocks, zero LLM calls, 100% deterministic.
// Matches breaking exported signature/member changes against consumer-side
// symbol imports, call-site argument counts, and member accesses.
// ============================================================================

const MAX_CONFLICTS_PER_WORKSPACE = 6;
const MAX_SAME_WORKSPACE_CONFLICTS = 6;

const STRIPPABLE_CODE_EXTENSIONS: readonly string[] = [
  '.d.mts',
  '.d.cts',
  '.d.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.js',
  '.swift',
  '.py',
];

const KIND_PRIORITY: Readonly<Record<ExportedContractChangeKind, number>> = {
  symbol_removed: 0,
  required_param_added: 1,
  param_count_changed: 2,
  member_removed: 3,
  member_made_required: 4,
};

export interface ContractWorkspaceParticipant {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly cwd: string;
  readonly mainRepoRoot: string;
  readonly branch?: string;
  readonly agentLabel?: string;
  readonly contractChanges: readonly ExportedContractChange[];
  readonly symbolReferences: readonly SymbolReferenceRecord[];
}

export interface SameWorkspaceSessionParticipant {
  readonly sessionId: string;
  readonly agentLabel: string;
  readonly isRunning: boolean;
  readonly mutatedFiles: readonly string[];
  readonly contractChanges: readonly ExportedContractChange[];
  readonly symbolReferences: readonly SymbolReferenceRecord[];
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function normalizeDirPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/');
  if (trimmed.length === 0) {
    return '';
  }
  if (trimmed === '/') {
    return '/';
  }
  return trimmed.replace(/\/+$/u, '');
}

function normalizeFilePath(rawPath: string, workspaceCwd?: string): string {
  let norm = rawPath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/\/+/gu, '/')
    .replace(/\/+$/u, '')
    .replace(/^(?:\.\/)+/u, '');

  if (norm.length === 0 || norm === '.') {
    return '';
  }

  if (workspaceCwd !== undefined) {
    const candidateCwds: string[] = [];
    const normCwd = normalizeDirPath(workspaceCwd);
    if (normCwd.length > 0) {
      candidateCwds.push(normCwd);
      if (normCwd.startsWith('/private/var/')) {
        candidateCwds.push(normCwd.slice('/private'.length));
      } else if (normCwd.startsWith('/var/')) {
        candidateCwds.push(`/private${normCwd}`);
      }
    }
    for (const cwd of candidateCwds) {
      const prefix = cwd === '/' ? '/' : `${cwd}/`;
      if (norm.startsWith(prefix)) {
        norm = norm.slice(prefix.length).replace(/^(?:\.\/)+/u, '');
        break;
      }
    }
  }

  return norm;
}

function basenameOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function stripKnownExtension(pathWithoutQuery: string): string {
  const lower = pathWithoutQuery.toLowerCase();
  for (const ext of STRIPPABLE_CODE_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return pathWithoutQuery.slice(0, pathWithoutQuery.length - ext.length);
    }
  }
  return pathWithoutQuery;
}

function toModuleSegments(rawPath: string): string[] {
  const clean = stripKnownExtension(rawPath.split('?')[0]!.split('#')[0]!.trim());
  return clean
    .replace(/\\/gu, '/')
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function trailingSegmentsMatch(
  producerSegs: readonly string[],
  specSegs: readonly string[],
): boolean {
  if (specSegs.length === 0 || specSegs.length > producerSegs.length) {
    return false;
  }
  const offset = producerSegs.length - specSegs.length;
  for (let i = 0; i < specSegs.length; i += 1) {
    if (producerSegs[offset + i] !== specSegs[i]) {
      return false;
    }
  }
  return true;
}

function isImportSpecifierCompatible(
  importSpecifier: string,
  producerFilePath: string,
): boolean {
  const spec = importSpecifier.trim();
  if (spec.length === 0) {
    return true;
  }
  if (spec.startsWith('node:')) {
    return false;
  }

  const producerSegs = toModuleSegments(producerFilePath);
  if (producerSegs.length === 0) {
    return false;
  }

  // Python-style dotted module specifiers (e.g. `.user_service`, `app.services.calc`)
  const isPythonFile = producerFilePath.toLowerCase().endsWith('.py');
  if (
    !spec.includes('/') &&
    (isPythonFile || (spec.startsWith('.') && !spec.startsWith('./')))
  ) {
    const dotted = spec.replace(/^\.+/u, '').split('.').filter((s) => s.length > 0);
    if (dotted.length === 0) {
      return true;
    }
    if (trailingSegmentsMatch(producerSegs, dotted)) {
      return true;
    }
    if (producerSegs[producerSegs.length - 1] === '__init__' && producerSegs.length > 1) {
      return trailingSegmentsMatch(producerSegs.slice(0, -1), dotted);
    }
    return false;
  }

  // Strip TS path-alias prefix like `@/` before comparing segments
  const normalizedSpec = spec.startsWith('@/') ? spec.slice(2) : spec;
  const specSegs = toModuleSegments(normalizedSpec);
  if (specSegs.length === 0) {
    return false;
  }

  if (trailingSegmentsMatch(producerSegs, specSegs)) {
    return true;
  }

  // Barrel file support: `src/user/index.ts` imported via `'./user'` or `'./user.js'`
  if (producerSegs[producerSegs.length - 1] === 'index' && producerSegs.length > 1) {
    const barrelSegs = producerSegs.slice(0, -1);
    if (trailingSegmentsMatch(barrelSegs, specSegs)) {
      return true;
    }
  }

  // Also support `'./user/index.js'` matching `src/user/index.ts` (already handled above)
  // or `'./user/index'` vs `src/user.ts` when spec ends with `index`
  if (specSegs[specSegs.length - 1] === 'index' && specSegs.length > 1) {
    if (trailingSegmentsMatch(producerSegs, specSegs.slice(0, -1))) {
      return true;
    }
  }

  return false;
}

interface MatchedConsumerHit {
  readonly consumerFilePath: string;
  readonly consumerFileName: string;
  readonly consumerLine?: number;
}

function groupReferencesByFile(
  references: readonly SymbolReferenceRecord[],
  workspaceCwd?: string,
): Map<string, SymbolReferenceRecord[]> {
  const byFile = new Map<string, SymbolReferenceRecord[]>();
  for (const ref of references) {
    const normFile = normalizeFilePath(ref.filePath, workspaceCwd);
    if (normFile.length === 0) {
      continue;
    }
    const normalizedRef: SymbolReferenceRecord =
      normFile === ref.filePath ? ref : { ...ref, filePath: normFile };
    const bucket = byFile.get(normFile);
    if (bucket === undefined) {
      byFile.set(normFile, [normalizedRef]);
    } else {
      bucket.push(normalizedRef);
    }
  }
  return byFile;
}

function findCompatibleSymbolRefs(
  fileRefs: readonly SymbolReferenceRecord[],
  symbolName: string,
  producerFilePath: string,
): readonly SymbolReferenceRecord[] {
  const allForSymbol = fileRefs.filter((ref) => ref.symbolName === symbolName);
  if (allForSymbol.length === 0) {
    return [];
  }

  const withSpec = allForSymbol.filter((ref) => ref.importSpecifier !== undefined);
  if (withSpec.length > 0) {
    const hasCompatibleSpec = withSpec.some((ref) =>
      isImportSpecifierCompatible(ref.importSpecifier!, producerFilePath),
    );
    // If this file explicitly imports `symbolName` from unrelated modules only,
    // do not treat local calls/references to `symbolName` as consuming the producer.
    if (!hasCompatibleSpec) {
      return [];
    }
  }

  return allForSymbol.filter(
    (ref) =>
      ref.importSpecifier === undefined ||
      isImportSpecifierCompatible(ref.importSpecifier, producerFilePath),
  );
}

function pickEarliestLine(refs: readonly SymbolReferenceRecord[]): number | undefined {
  let minLine: number | undefined;
  for (const ref of refs) {
    if (ref.line !== undefined && (minLine === undefined || ref.line < minLine)) {
      minLine = ref.line;
    }
  }
  return minLine;
}

function matchChangeAgainstFile(
  change: ExportedContractChange,
  producerFilePath: string,
  consumerFilePath: string,
  fileRefs: readonly SymbolReferenceRecord[],
): MatchedConsumerHit | undefined {
  if (consumerFilePath === producerFilePath || fileRefs.length === 0) {
    return undefined;
  }

  const compatibleSymbolRefs = findCompatibleSymbolRefs(
    fileRefs,
    change.symbolName,
    producerFilePath,
  );
  if (compatibleSymbolRefs.length === 0) {
    return undefined;
  }

  const consumerFileName = basenameOf(consumerFilePath);

  switch (change.kind) {
    case 'symbol_removed': {
      // Prefer call sites over import lines so the sync prompt points directly to usage.
      const callRefs = compatibleSymbolRefs.filter((ref) => ref.callArgCount !== undefined);
      const consumerLine =
        pickEarliestLine(callRefs) ?? pickEarliestLine(compatibleSymbolRefs);
      return {
        consumerFilePath,
        consumerFileName,
        ...(consumerLine !== undefined ? { consumerLine } : {}),
      };
    }

    case 'required_param_added': {
      if (change.newMinParams === undefined) {
        return undefined;
      }
      const violatingCalls = compatibleSymbolRefs.filter(
        (ref) =>
          ref.callArgCount !== undefined && ref.callArgCount < change.newMinParams!,
      );
      if (violatingCalls.length === 0) {
        return undefined;
      }
      const consumerLine = pickEarliestLine(violatingCalls);
      return {
        consumerFilePath,
        consumerFileName,
        ...(consumerLine !== undefined ? { consumerLine } : {}),
      };
    }

    case 'param_count_changed': {
      if (change.newMaxParams === undefined) {
        return undefined;
      }
      const violatingCalls = compatibleSymbolRefs.filter(
        (ref) =>
          ref.callArgCount !== undefined && ref.callArgCount > change.newMaxParams!,
      );
      if (violatingCalls.length === 0) {
        return undefined;
      }
      const consumerLine = pickEarliestLine(violatingCalls);
      return {
        consumerFilePath,
        consumerFileName,
        ...(consumerLine !== undefined ? { consumerLine } : {}),
      };
    }

    case 'member_removed': {
      if (change.memberName === undefined) {
        return undefined;
      }
      const memberRefs = fileRefs.filter(
        (ref) =>
          ref.memberName === change.memberName &&
          (ref.importSpecifier === undefined ||
            isImportSpecifierCompatible(ref.importSpecifier, producerFilePath)),
      );
      if (memberRefs.length === 0) {
        return undefined;
      }
      const consumerLine =
        pickEarliestLine(memberRefs) ?? pickEarliestLine(compatibleSymbolRefs);
      return {
        consumerFilePath,
        consumerFileName,
        ...(consumerLine !== undefined ? { consumerLine } : {}),
      };
    }

    case 'member_made_required': {
      if (change.memberName === undefined) {
        return undefined;
      }
      const hasMemberRef = fileRefs.some((ref) => ref.memberName === change.memberName);
      if (hasMemberRef) {
        return undefined;
      }
      const typeOrCallRefs = compatibleSymbolRefs.filter(
        (ref) => ref.importSpecifier === undefined || ref.callArgCount !== undefined,
      );
      const consumerLine =
        pickEarliestLine(typeOrCallRefs) ?? pickEarliestLine(compatibleSymbolRefs);
      return {
        consumerFilePath,
        consumerFileName,
        ...(consumerLine !== undefined ? { consumerLine } : {}),
      };
    }
  }
}

function compareConflicts(
  left: ContractConflictDetail,
  right: ContractConflictDetail,
): number {
  const kindCmp = KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind];
  if (kindCmp !== 0) {
    return kindCmp;
  }
  const prodCmp = left.producerFilePath.localeCompare(right.producerFilePath);
  if (prodCmp !== 0) {
    return prodCmp;
  }
  const symCmp = left.symbolName.localeCompare(right.symbolName);
  if (symCmp !== 0) {
    return symCmp;
  }
  const consCmp = left.consumerFilePath.localeCompare(right.consumerFilePath);
  if (consCmp !== 0) {
    return consCmp;
  }
  return (left.consumerLine ?? 0) - (right.consumerLine ?? 0);
}

function formatLineSuffix(line: number | undefined): string {
  return line !== undefined ? `:${line}` : '';
}

function formatWorkspaceDescriptor(name: string, branch?: string): string {
  if (branch !== undefined && branch.length > 0 && branch !== name) {
    return `${name}（${branch}）`;
  }
  return name;
}

function buildCrossWorktreeConsumerSyncPrompt(params: {
  readonly producerLabel: string;
  readonly producerFilePath: string;
  readonly symbolName: string;
  readonly signatureDelta: string;
  readonly consumerFilePath: string;
  readonly consumerLine?: number;
}): string {
  const loc = `${params.consumerFilePath}${formatLineSuffix(params.consumerLine)}`;
  return `兄弟工作区 ${params.producerLabel} 修改了 ${params.producerFilePath} 的导出契约 ${params.symbolName}（${params.signatureDelta}），请同步更新 ${loc} 的引用/调用。`;
}

function buildCrossWorktreeProducerSyncPrompt(params: {
  readonly producerFilePath: string;
  readonly symbolName: string;
  readonly signatureDelta: string;
  readonly consumerLabel: string;
  readonly consumerFilePath: string;
  readonly consumerLine?: number;
}): string {
  const loc = `${params.consumerFilePath}${formatLineSuffix(params.consumerLine)}`;
  return `你在 ${params.producerFilePath} 修改的导出契约 ${params.symbolName}（${params.signatureDelta}）影响了兄弟工作区 ${params.consumerLabel} 的 ${loc}，请同步通知对方或保留兼容签名。`;
}

function buildSameWorkspaceSyncPrompt(params: {
  readonly producerAgentLabel: string;
  readonly consumerAgentLabel: string;
  readonly producerFilePath: string;
  readonly symbolName: string;
  readonly signatureDelta: string;
  readonly consumerFilePath: string;
  readonly consumerLine?: number;
}): string {
  const loc = `${params.consumerFilePath}${formatLineSuffix(params.consumerLine)}`;
  return `${params.producerAgentLabel} 修改了 ${params.producerFilePath} 的导出契约 ${params.symbolName}（${params.signatureDelta}），请 ${params.consumerAgentLabel} 同步更新 ${loc} 的引用/调用。`;
}

/**
 * Detects breaking exported contract conflicts across sibling git worktrees
 * sharing the same `mainRepoRoot` across distinct physical working directories (`cwd`).
 *
 * Returns a map of `workspaceId -> ContractConflictDetail[]` (capped at 6 per workspace).
 * Conflicts are attached to both the impacted consumer workspace and the producer workspace.
 */
export function detectCrossWorktreeContractConflicts(
  workspaces: readonly ContractWorkspaceParticipant[],
): Map<string, readonly ContractConflictDetail[]> {
  const result = new Map<string, readonly ContractConflictDetail[]>();
  if (workspaces.length < 2) {
    return result;
  }

  interface PreparedWorkspace {
    readonly workspaceId: string;
    readonly workspaceName: string;
    readonly normCwd: string;
    readonly branch?: string;
    readonly agentLabel?: string;
    readonly normalizedChanges: readonly ExportedContractChange[];
    readonly refsByFile: ReadonlyMap<string, readonly SymbolReferenceRecord[]>;
  }

  const byRepoRoot = new Map<string, PreparedWorkspace[]>();
  const seenIds = new Set<string>();

  for (const ws of workspaces) {
    const workspaceId = ws.workspaceId.trim();
    const normCwd = normalizeDirPath(ws.cwd);
    const normRepoRoot = normalizeDirPath(ws.mainRepoRoot);
    if (
      workspaceId.length === 0 ||
      normCwd.length === 0 ||
      normRepoRoot.length === 0 ||
      seenIds.has(workspaceId)
    ) {
      continue;
    }
    seenIds.add(workspaceId);

    const branch = ws.branch?.trim();
    const agentLabel = ws.agentLabel?.trim();
    const normalizedChanges: ExportedContractChange[] = [];
    for (const change of ws.contractChanges) {
      const normFile = normalizeFilePath(change.filePath, ws.cwd);
      if (normFile.length === 0) {
        continue;
      }
      normalizedChanges.push(
        normFile === change.filePath ? change : { ...change, filePath: normFile },
      );
    }

    const prepared: PreparedWorkspace = {
      workspaceId,
      workspaceName: collapseWhitespace(ws.workspaceName) || workspaceId,
      normCwd,
      ...(branch !== undefined && branch.length > 0 ? { branch } : {}),
      ...(agentLabel !== undefined && agentLabel.length > 0 ? { agentLabel } : {}),
      normalizedChanges,
      refsByFile: groupReferencesByFile(ws.symbolReferences, ws.cwd),
    };

    const group = byRepoRoot.get(normRepoRoot);
    if (group === undefined) {
      byRepoRoot.set(normRepoRoot, [prepared]);
    } else {
      group.push(prepared);
    }
  }

  const collectedByWorkspace = new Map<
    string,
    { readonly entries: ContractConflictDetail[]; readonly seenKeys: Set<string> }
  >();

  const pushEntry = (workspaceId: string, entry: ContractConflictDetail): void => {
    let bucket = collectedByWorkspace.get(workspaceId);
    if (bucket === undefined) {
      bucket = { entries: [], seenKeys: new Set<string>() };
      collectedByWorkspace.set(workspaceId, bucket);
    }
    const dedupeKey = [
      entry.producerFilePath,
      entry.symbolName,
      entry.kind,
      entry.consumerFilePath,
    ].join('\0');
    if (bucket.seenKeys.has(dedupeKey)) {
      return;
    }
    bucket.seenKeys.add(dedupeKey);
    bucket.entries.push(entry);
  };

  for (const group of byRepoRoot.values()) {
    const distinctCwds = new Set(group.map((ws) => ws.normCwd));
    if (distinctCwds.size < 2) {
      continue;
    }

    for (const producer of group) {
      if (producer.normalizedChanges.length === 0) {
        continue;
      }

      for (const consumer of group) {
        if (
          consumer.workspaceId === producer.workspaceId ||
          consumer.normCwd === producer.normCwd ||
          consumer.refsByFile.size === 0
        ) {
          continue;
        }

        const producerDescriptor = formatWorkspaceDescriptor(
          producer.workspaceName,
          producer.branch,
        );
        const consumerDescriptor = formatWorkspaceDescriptor(
          consumer.workspaceName,
          consumer.branch,
        );

        for (const change of producer.normalizedChanges) {
          const producerFileName = basenameOf(change.filePath);

          for (const [consumerFilePath, fileRefs] of consumer.refsByFile) {
            const hit = matchChangeAgainstFile(
              change,
              change.filePath,
              consumerFilePath,
              fileRefs,
            );
            if (hit === undefined) {
              continue;
            }

            const baseId = [
              producer.workspaceId,
              consumer.workspaceId,
              change.filePath,
              change.symbolName,
              change.kind,
              hit.consumerFilePath,
            ].join(':');

            // 1. Consumer perspective (primary actionability)
            pushEntry(consumer.workspaceId, {
              id: `${baseId}:consumer`,
              producerFilePath: change.filePath,
              producerFileName,
              symbolName: change.symbolName,
              kind: change.kind,
              signatureDelta: change.signatureDelta,
              consumerFilePath: hit.consumerFilePath,
              consumerFileName: hit.consumerFileName,
              ...(hit.consumerLine !== undefined
                ? { consumerLine: hit.consumerLine }
                : {}),
              siblingWorkspaceId: producer.workspaceId,
              siblingWorkspaceName: producer.workspaceName,
              ...(producer.branch !== undefined ? { siblingBranch: producer.branch } : {}),
              ...(producer.agentLabel !== undefined
                ? { producerAgentLabel: producer.agentLabel }
                : {}),
              ...(consumer.agentLabel !== undefined
                ? { consumerAgentLabel: consumer.agentLabel }
                : {}),
              syncPrompt: buildCrossWorktreeConsumerSyncPrompt({
                producerLabel: producerDescriptor,
                producerFilePath: change.filePath,
                symbolName: change.symbolName,
                signatureDelta: change.signatureDelta,
                consumerFilePath: hit.consumerFilePath,
                ...(hit.consumerLine !== undefined
                  ? { consumerLine: hit.consumerLine }
                  : {}),
              }),
            });

            // 2. Producer perspective (cross-worktree awareness)
            pushEntry(producer.workspaceId, {
              id: `${baseId}:producer`,
              producerFilePath: change.filePath,
              producerFileName,
              symbolName: change.symbolName,
              kind: change.kind,
              signatureDelta: change.signatureDelta,
              consumerFilePath: hit.consumerFilePath,
              consumerFileName: hit.consumerFileName,
              ...(hit.consumerLine !== undefined
                ? { consumerLine: hit.consumerLine }
                : {}),
              siblingWorkspaceId: consumer.workspaceId,
              siblingWorkspaceName: consumer.workspaceName,
              ...(consumer.branch !== undefined ? { siblingBranch: consumer.branch } : {}),
              ...(producer.agentLabel !== undefined
                ? { producerAgentLabel: producer.agentLabel }
                : {}),
              ...(consumer.agentLabel !== undefined
                ? { consumerAgentLabel: consumer.agentLabel }
                : {}),
              syncPrompt: buildCrossWorktreeProducerSyncPrompt({
                producerFilePath: change.filePath,
                symbolName: change.symbolName,
                signatureDelta: change.signatureDelta,
                consumerLabel: consumerDescriptor,
                consumerFilePath: hit.consumerFilePath,
                ...(hit.consumerLine !== undefined
                  ? { consumerLine: hit.consumerLine }
                  : {}),
              }),
            });
          }
        }
      }
    }
  }

  for (const [workspaceId, bucket] of collectedByWorkspace) {
    if (bucket.entries.length === 0) {
      continue;
    }
    bucket.entries.sort(compareConflicts);
    result.set(workspaceId, bucket.entries.slice(0, MAX_CONFLICTS_PER_WORKSPACE));
  }

  return result;
}

/**
 * Detects breaking exported contract conflicts between concurrent coding agent
 * sessions operating inside the SAME workspace on DIFFERENT files.
 */
export function detectSameWorkspaceContractConflicts(
  participants: readonly SameWorkspaceSessionParticipant[],
): readonly ContractConflictDetail[] {
  if (participants.length < 2) {
    return [];
  }

  interface PreparedSession {
    readonly sessionId: string;
    readonly agentLabel: string;
    readonly isRunning: boolean;
    readonly mutatedFilesSet: ReadonlySet<string>;
    readonly normalizedChanges: readonly ExportedContractChange[];
    readonly refsByFile: ReadonlyMap<string, readonly SymbolReferenceRecord[]>;
  }

  const prepared: PreparedSession[] = [];
  const seenSessions = new Set<string>();

  for (const participant of participants) {
    const sessionId = participant.sessionId.trim();
    if (sessionId.length === 0 || seenSessions.has(sessionId)) {
      continue;
    }
    seenSessions.add(sessionId);

    const mutatedFilesSet = new Set<string>();
    for (const file of participant.mutatedFiles) {
      const norm = normalizeFilePath(file);
      if (norm.length > 0) {
        mutatedFilesSet.add(norm);
      }
    }

    const normalizedChanges: ExportedContractChange[] = [];
    for (const change of participant.contractChanges) {
      const normFile = normalizeFilePath(change.filePath);
      if (normFile.length === 0) {
        continue;
      }
      normalizedChanges.push(
        normFile === change.filePath ? change : { ...change, filePath: normFile },
      );
    }

    prepared.push({
      sessionId,
      agentLabel: collapseWhitespace(participant.agentLabel) || sessionId,
      isRunning: participant.isRunning,
      mutatedFilesSet,
      normalizedChanges,
      refsByFile: groupReferencesByFile(participant.symbolReferences),
    });
  }

  const conflicts: ContractConflictDetail[] = [];
  const seenKeys = new Set<string>();

  for (const producer of prepared) {
    if (producer.normalizedChanges.length === 0) {
      continue;
    }

    for (const consumer of prepared) {
      if (
        consumer.sessionId === producer.sessionId ||
        !consumer.isRunning ||
        consumer.mutatedFilesSet.size === 0
      ) {
        continue;
      }

      for (const change of producer.normalizedChanges) {
        const producerFileName = basenameOf(change.filePath);

        for (const consumerFilePath of consumer.mutatedFilesSet) {
          if (consumerFilePath === change.filePath) {
            continue;
          }
          const fileRefs = consumer.refsByFile.get(consumerFilePath);
          if (fileRefs === undefined || fileRefs.length === 0) {
            continue;
          }

          const hit = matchChangeAgainstFile(
            change,
            change.filePath,
            consumerFilePath,
            fileRefs,
          );
          if (hit === undefined) {
            continue;
          }

          const dedupeKey = [
            change.filePath,
            change.symbolName,
            change.kind,
            hit.consumerFilePath,
          ].join('\0');
          if (seenKeys.has(dedupeKey)) {
            continue;
          }
          seenKeys.add(dedupeKey);

          conflicts.push({
            id: [
              producer.sessionId,
              consumer.sessionId,
              change.filePath,
              change.symbolName,
              change.kind,
              hit.consumerFilePath,
            ].join(':'),
            producerFilePath: change.filePath,
            producerFileName,
            symbolName: change.symbolName,
            kind: change.kind,
            signatureDelta: change.signatureDelta,
            consumerFilePath: hit.consumerFilePath,
            consumerFileName: hit.consumerFileName,
            ...(hit.consumerLine !== undefined
              ? { consumerLine: hit.consumerLine }
              : {}),
            producerAgentLabel: producer.agentLabel,
            consumerAgentLabel: consumer.agentLabel,
            syncPrompt: buildSameWorkspaceSyncPrompt({
              producerAgentLabel: producer.agentLabel,
              consumerAgentLabel: consumer.agentLabel,
              producerFilePath: change.filePath,
              symbolName: change.symbolName,
              signatureDelta: change.signatureDelta,
              consumerFilePath: hit.consumerFilePath,
              ...(hit.consumerLine !== undefined
                ? { consumerLine: hit.consumerLine }
                : {}),
            }),
          });
        }
      }
    }
  }

  conflicts.sort(compareConflicts);
  return conflicts.slice(0, MAX_SAME_WORKSPACE_CONFLICTS);
}
