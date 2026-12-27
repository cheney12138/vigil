import { describe, expect, it } from 'vitest';

import {
  draftPolicyRuleFromIncident,
  escapeRegexLiteral,
  isDraftRegexSafe,
} from '../../src/domain/policy-drafter.js';
import {
  classifyAtomGuardrailKind,
  INVERSE_TRUST_PYRAMID_RANK,
  prioritizeQualifiedAtoms,
} from '../../src/domain/distillation/qualifiers.js';
import type { QualifiedAtom, SignalAtom } from '../../src/domain/distillation/types.js';

function makeAtom(overrides: Partial<SignalAtom> & Pick<SignalAtom, 'atomId' | 'detectorId' | 'fingerprint' | 'summary'>): SignalAtom {
  return {
    scope: 'project',
    projectKey: 'repo-a',
    projectName: 'repo-a',
    evidence: [],
    distinctSessions: 2,
    totalOccurrences: 2,
    latestAt: 1_735_000_000_000,
    triggeredInLiveFlow: false,
    ...overrides,
  };
}

function makeQualified(atom: SignalAtom, accepted = true): QualifiedAtom {
  return {
    atom,
    accepted,
    trace: [],
  };
}

describe('M4 Backend: Policy Rule Drafter', () => {
  it('always defaults drafted rules to private_project scope with safe escaped regex', () => {
    const cmdDraft = draftPolicyRuleFromIncident({
      incidentKind: 'command_reject',
      command: 'cd /repo && git push --force origin feat/my-branch',
      reason: '不要强推远端分支',
    });

    expect(cmdDraft).toBeDefined();
    expect(cmdDraft?.kind).toBe('command_guard');
    expect(cmdDraft?.originScope).toBe('private_project');
    if (cmdDraft?.kind === 'command_guard') {
      expect(isDraftRegexSafe(cmdDraft.pattern)).toBe(true);
      expect(new RegExp(cmdDraft.pattern).test('git push --force origin main')).toBe(true);
      expect(new RegExp(cmdDraft.pattern).test('git push -f origin other')).toBe(true);
      expect(new RegExp(cmdDraft.pattern).test('git status')).toBe(false);
    }

    const importDraft = draftPolicyRuleFromIncident({
      incidentKind: 'import_boundary',
      filePath: 'src/domain/order.ts',
      forbiddenImport: 'src/adapters/**',
      reason: 'Domain must not import adapters',
    });
    expect(importDraft).toMatchObject({
      kind: 'code_rule',
      files: ['src/domain/**'],
      forbidImportsFrom: ['src/adapters/**'],
      originScope: 'private_project',
    });

    const literalDraft = draftPolicyRuleFromIncident({
      incidentKind: 'code_violation',
      filePath: 'macos/Sources/View.swift',
      matchedPattern: '.blur(radius: 10)',
    });
    expect(literalDraft?.kind).toBe('code_rule');
    expect(literalDraft?.originScope).toBe('private_project');
    if (literalDraft?.kind === 'code_rule') {
      expect(literalDraft.forbidPattern).toBe(escapeRegexLiteral('.blur(radius: 10)'));
      expect(isDraftRegexSafe(literalDraft.forbidPattern!)).toBe(true);
      expect(new RegExp(literalDraft.forbidPattern!).test('view.blur(radius: 10)')).toBe(true);
    }
  });

  it('drafts rules from mechanical context-ablation candidates', () => {
    const cmdCand = draftPolicyRuleFromIncident({
      incidentKind: 'mechanical_candidate',
      suggestedGuardKind: 'command_guard',
      lineExcerpt: '严禁执行 git reset --hard 丢弃改动',
    });
    expect(cmdCand?.kind).toBe('command_guard');
    expect(cmdCand?.originScope).toBe('private_project');

    const codeCand = draftPolicyRuleFromIncident({
      incidentKind: 'mechanical_candidate',
      suggestedGuardKind: 'code_rule',
      filePath: 'src/domain/foo.ts',
      lineExcerpt: 'Must not import node:fs inside domain files.',
    });
    expect(codeCand).toMatchObject({
      kind: 'code_rule',
      files: ['src/domain/**'],
      forbidImportsFrom: ['node:fs'],
      originScope: 'private_project',
    });

    const verifyCand = draftPolicyRuleFromIncident({
      incidentKind: 'mechanical_candidate',
      suggestedGuardKind: 'delivery_contract',
      filePath: 'src/domain/bar.ts',
      lineExcerpt: '改动完成后必须运行 npm run typecheck。',
    });
    expect(verifyCand?.kind).toBe('delivery_contract');
    expect(verifyCand?.originScope).toBe('private_project');
  });

  it('rejects overly broad or unsafe regexes', () => {
    expect(isDraftRegexSafe('.*')).toBe(false);
    expect(isDraftRegexSafe('^.*$')).toBe(false);
    expect(isDraftRegexSafe('(a+)+')).toBe(false);
    expect(isDraftRegexSafe('[unclosed')).toBe(false);
    expect(isDraftRegexSafe('')).toBe(false);
    expect(isDraftRegexSafe('\\bgit\\s+push\\b')).toBe(true);
  });
});

describe('M4 Backend: Inverse Trust Pyramid Priority & Suppression', () => {
  it('ranks command_guard > code_rule > delivery_contract > workflow_skill > text_hint', () => {
    expect(INVERSE_TRUST_PYRAMID_RANK.command_guard).toBeLessThan(INVERSE_TRUST_PYRAMID_RANK.code_rule);
    expect(INVERSE_TRUST_PYRAMID_RANK.code_rule).toBeLessThan(INVERSE_TRUST_PYRAMID_RANK.delivery_contract);
    expect(INVERSE_TRUST_PYRAMID_RANK.delivery_contract).toBeLessThan(INVERSE_TRUST_PYRAMID_RANK.workflow_skill);
    expect(INVERSE_TRUST_PYRAMID_RANK.workflow_skill).toBeLessThan(INVERSE_TRUST_PYRAMID_RANK.text_hint);

    const textHint = makeAtom({
      atomId: 'hint-1',
      detectorId: 'semantic_correction',
      fingerprint: 'semantic:keep-functions-small',
      summary: '保持函数简洁清晰，方便团队后续阅读和维护',
      distinctSessions: 9,
      totalOccurrences: 9,
    });
    const skill = makeAtom({
      atomId: 'skill-1',
      detectorId: 'workflow_skill',
      fingerprint: 'skill:release-flow',
      summary: '发布前执行清单检查流程',
    });
    const delivery = makeAtom({
      atomId: 'delivery-1',
      detectorId: 'semantic_correction',
      fingerprint: 'semantic:verify-typecheck',
      summary: '每次改动完成后必须运行 npm run typecheck',
    });
    const codeRule = makeAtom({
      atomId: 'code-1',
      detectorId: 'semantic_correction',
      fingerprint: 'semantic:no-node-fs',
      summary: '禁止在 domain 层引入 node:fs 模块',
    });
    const cmdGuard = makeAtom({
      atomId: 'cmd-1',
      detectorId: 'approval_reject_exact',
      fingerprint: 'git push --force',
      rawCommand: 'git push --force origin main',
      summary: '不要强推远端仓库',
      distinctSessions: 1,
      totalOccurrences: 1,
    });

    expect(classifyAtomGuardrailKind(cmdGuard)).toBe('command_guard');
    expect(classifyAtomGuardrailKind(codeRule)).toBe('code_rule');
    expect(classifyAtomGuardrailKind(delivery)).toBe('delivery_contract');
    expect(classifyAtomGuardrailKind(skill)).toBe('workflow_skill');
    expect(classifyAtomGuardrailKind(textHint)).toBe('text_hint');

    const ordered = prioritizeQualifiedAtoms([
      makeQualified(textHint),
      makeQualified(skill),
      makeQualified(delivery),
      makeQualified(codeRule),
      makeQualified(cmdGuard),
    ]);

    expect(ordered.filter((q) => q.accepted).map((q) => q.atom.atomId)).toEqual([
      'cmd-1',
      'code-1',
      'delivery-1',
      'skill-1',
      'hint-1',
    ]);
  });

  it('suppresses a redundant text_hint when an accepted deterministic rule covers the same pitfall', () => {
    const cmdGuard = makeAtom({
      atomId: 'cmd-push',
      detectorId: 'approval_reject_exact',
      fingerprint: 'git push --force',
      rawCommand: 'git push --force origin main',
      summary: '强推远端历史会导致同事分支冲突',
    });

    const redundantTextHint = makeAtom({
      atomId: 'hint-push',
      detectorId: 'semantic_correction',
      fingerprint: 'semantic:avoid-history-conflict',
      summary: '强推远端历史会导致同事分支冲突需要提前沟通',
    });

    const unrelatedTextHint = makeAtom({
      atomId: 'hint-style',
      detectorId: 'semantic_correction',
      fingerprint: 'semantic:concise-naming',
      summary: '变量命名保持简短并避免缩写歧义',
    });

    const result = prioritizeQualifiedAtoms([
      makeQualified(redundantTextHint),
      makeQualified(unrelatedTextHint),
      makeQualified(cmdGuard),
    ]);

    const acceptedIds = result.filter((q) => q.accepted).map((q) => q.atom.atomId);
    expect(acceptedIds).toEqual(['cmd-push', 'hint-style']);

    const suppressed = result.find((q) => q.atom.atomId === 'hint-push');
    expect(suppressed?.accepted).toBe(false);
    expect(suppressed?.filteredReasonCode).toBe('superseded_by_deterministic_rule');
    expect(suppressed?.trace.some((step) => step.gateId === 'inverse_trust_pyramid')).toBe(true);
  });

  it('does not let a project-scoped rule suppress a global text_hint', () => {
    const projectRule = makeAtom({
      atomId: 'proj-rule',
      detectorId: 'approval_reject_exact',
      scope: 'project',
      projectKey: 'repo-a',
      fingerprint: 'git push --force',
      rawCommand: 'git push --force origin main',
      summary: '强推远端历史会导致分支冲突',
    });
    const globalHint = makeAtom({
      atomId: 'global-hint',
      detectorId: 'semantic_correction',
      scope: 'global',
      fingerprint: 'semantic:global-push-note',
      summary: '强推远端历史会导致分支冲突',
    });

    const result = prioritizeQualifiedAtoms([
      makeQualified(globalHint),
      makeQualified(projectRule),
    ]);

    expect(result.filter((q) => q.accepted).map((q) => q.atom.atomId)).toEqual([
      'proj-rule',
      'global-hint',
    ]);
  });
});
