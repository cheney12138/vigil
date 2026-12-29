import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  evaluateCodeRules,
  evaluateCommandGuards,
  parsePolicyJson,
} from '@agentpulse/policy';

import {
  isDangerousBashCommand as isPiDangerousBashCommand,
  matchGitPushOrReleaseCommand as matchPiGitPushOrReleaseCommand,
  matchPrePushInlineMutationCommand as matchPiPrePushInlineMutationCommand,
} from '../extensions/pi/agent-pulse-beacon.js';
import {
  matchGitPushOrReleaseCommand,
  shouldPromptDangerousCommand,
} from '../src/app/guard-config.js';
import {
  analyzeApprovalRequest,
  computeApprovalCommandHighlightSpans,
} from '../src/domain/approval-brief.js';
import { evaluateCommandSlo } from '../src/domain/command-slo.js';
import { matchHeadlessGitWriteGuard } from '../src/domain/headless-control.js';
import { matchPrePushInlineMutationCommand } from '../src/domain/pre-push-guard.js';
import { evaluateDeliveryReceipt } from '../src/domain/quality-guard.js';
import {
  evaluateSecretExfilCommand,
  evaluateSecretWriteContent,
} from '../src/domain/secret-guard.js';
import type { FactEvent } from '../src/domain/types.js';

interface AdversarialMatrixFixture {
  readonly gitPushAndReleaseCases: ReadonlyArray<{
    readonly id: string;
    readonly command: string;
    readonly expectedKind: 'git_push' | 'release_deploy' | 'merge_master' | null;
    readonly expectedHeadlessGit: 'git_push' | 'git_commit' | null;
  }>;
  readonly dangerousCommandCases: ReadonlyArray<{
    readonly id: string;
    readonly command: string;
    readonly cwd: string;
    readonly expectedPrompt: boolean;
  }>;
  readonly prePushInlineMutationCases: ReadonlyArray<{
    readonly id: string;
    readonly command: string;
    readonly expectedMatch: boolean;
  }>;
  readonly highlightAndBriefCases: {
    readonly highlightCases: ReadonlyArray<{
      readonly id: string;
      readonly command: string;
      readonly rulePattern: string | null;
      readonly kind:
        | 'command_guard'
        | 'headless_git'
        | 'git_push_release'
        | 'dangerous_command'
        | 'security_guard'
        | 'immune_guard';
      readonly forbiddenSubstrings: readonly string[];
      readonly expectSwiftRiskNotHigh?: boolean;
    }>;
    readonly briefRiskCases: ReadonlyArray<{
      readonly id: string;
      readonly toolName: string;
      readonly command: string;
      readonly expectedRiskLevel: 'low' | 'medium' | 'high';
    }>;
  };
  readonly policyAndSecretCases: {
    readonly commandGuardBlockCases: ReadonlyArray<{
      readonly command: string;
      readonly expectedRuleId: string;
    }>;
    readonly forbiddenNodeIoImport: string;
    readonly multilineCatchCase: {
      readonly filePath: string;
      readonly beforeContent: string;
      readonly afterContent: string;
      readonly addedLineNumbers: readonly number[];
      readonly forbidPattern: string;
    };
    readonly secretFalsePositiveParts: {
      readonly prefix: string;
      readonly slug: string;
    };
    readonly secretExfilAllowCommands: readonly string[];
    readonly commandSloCases: {
      readonly nonInstantCommand: string;
      readonly timeoutCurlCommand: string;
    };
    readonly qualityGuardFailCase: {
      readonly command: string;
      readonly output: string;
    };
  };
}

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURE_PATH = path.join(REPO_ROOT, 'tests', 'fixtures', 'guardrail-adversarial-matrix.json');
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as AdversarialMatrixFixture;

describe('Shared Adversarial Guardrail Regression Matrix', () => {
  describe('1. gitPushAndReleaseCases (TS guard-config, Pi beacon, headless-control)', () => {
    it.each(fixture.gitPushAndReleaseCases)('$id', (tc) => {
      const tsMatch = matchGitPushOrReleaseCommand(tc.command);
      const piMatch = matchPiGitPushOrReleaseCommand(tc.command);
      const headlessMatch = matchHeadlessGitWriteGuard(tc.command);

      if (tc.expectedKind === null) {
        expect(tsMatch, `TS should allow: ${tc.command}`).toBeUndefined();
        expect(piMatch, `Pi should allow: ${tc.command}`).toBeUndefined();
      } else {
        expect(tsMatch?.kind, `TS kind for: ${tc.command}`).toBe(tc.expectedKind);
        expect(piMatch?.kind, `Pi kind for: ${tc.command}`).toBe(tc.expectedKind);
      }

      if (tc.expectedHeadlessGit === null) {
        expect(headlessMatch, `headless-control should allow: ${tc.command}`).toBeUndefined();
      } else {
        expect(headlessMatch?.kind, `headless-control kind for: ${tc.command}`).toBe(
          tc.expectedHeadlessGit,
        );
      }
    });
  });

  describe('2. dangerousCommandCases (TS guard-config & Pi beacon)', () => {
    it.each(fixture.dangerousCommandCases)('$id', (tc) => {
      const tsPrompt = shouldPromptDangerousCommand(tc.command, tc.cwd);
      const piPrompt = isPiDangerousBashCommand(tc.command, tc.cwd);

      expect(tsPrompt, `TS shouldPromptDangerousCommand for: ${tc.command}`).toBe(tc.expectedPrompt);
      expect(piPrompt, `Pi isDangerousBashCommand for: ${tc.command}`).toBe(tc.expectedPrompt);
    });
  });

  describe('3. prePushInlineMutationCases (TS pre-push-guard & Pi beacon)', () => {
    it.each(fixture.prePushInlineMutationCases)('$id', (tc) => {
      const tsHit = matchPrePushInlineMutationCommand(tc.command);
      const piHit = matchPiPrePushInlineMutationCommand(tc.command);

      expect(tsHit !== undefined, `TS pre-push guard for: ${tc.command}`).toBe(tc.expectedMatch);
      expect(piHit !== undefined, `Pi pre-push guard for: ${tc.command}`).toBe(tc.expectedMatch);
    });
  });

  describe('4. highlightAndBriefCases (TS approval-brief)', () => {
    it.each(fixture.highlightAndBriefCases.highlightCases)('$id', (tc) => {
      const spans = computeApprovalCommandHighlightSpans(tc.command, {
        ...(tc.rulePattern !== null ? { rulePattern: tc.rulePattern } : {}),
        kind: tc.kind,
      });
      const highlightedTexts = spans.map((s) => tc.command.slice(s.start, s.end));
      for (const forbidden of tc.forbiddenSubstrings) {
        expect(
          highlightedTexts.some((txt) => txt.includes(forbidden)),
          `highlight spans ${JSON.stringify(highlightedTexts)} must not include "${forbidden}"`,
        ).toBe(false);
      }
    });

    it.each(fixture.highlightAndBriefCases.briefRiskCases)('$id', (tc) => {
      const brief = analyzeApprovalRequest({
        toolName: tc.toolName,
        command: tc.command,
      });
      expect(brief.riskLevel, `riskLevel for: ${tc.command}`).toBe(tc.expectedRiskLevel);
    });
  });

  describe('6. policyAndSecretCases (rules.json, policy evaluator, secret-guard, command-slo, quality-guard)', () => {
    const rawRules = readFileSync(path.join(REPO_ROOT, '.agentpulse', 'rules.json'), 'utf8');
    const repoPolicy = parsePolicyJson(rawRules);

    it('loads .agentpulse/rules.json with 0 parseWarnings and blocks pkill -9 / ad-hoc codesign', () => {
      expect(repoPolicy.parseWarnings ?? []).toEqual([]);
      for (const tc of fixture.policyAndSecretCases.commandGuardBlockCases) {
        const hit = evaluateCommandGuards(tc.command, repoPolicy);
        expect(hit?.rule.id, `commandGuard for: ${tc.command}`).toBe(tc.expectedRuleId);
        expect(hit?.rule.action).toBe('deny');
      }
    });

    it('blocks node:fs/promises in both domain-no-node-io and ports-pure-contract', () => {
      const mod = fixture.policyAndSecretCases.forbiddenNodeIoImport;
      const sampleCode = `import { readFile } from '${mod}';\nexport { readFile };\n`;

      const domainViolations = evaluateCodeRules(
        [{ path: 'src/domain/evil-io.ts', content: sampleCode }],
        repoPolicy,
      );
      expect(domainViolations.some((v) => v.ruleId === 'domain-no-node-io')).toBe(true);

      const portsViolations = evaluateCodeRules(
        [{ path: 'src/ports/evil-io.ts', content: sampleCode }],
        repoPolicy,
      );
      expect(portsViolations.some((v) => v.ruleId === 'ports-pure-contract')).toBe(true);
    });

    it('does not blame untouched logger.warn in multiline catch when only middle line changes', () => {
      const mc = fixture.policyAndSecretCases.multilineCatchCase;
      const policy = parsePolicyJson(
        JSON.stringify({
          version: 1,
          codeRules: [
            {
              id: 'no-catch-logger-warn',
              files: ['src/**/*.ts'],
              forbidPattern: mc.forbidPattern,
              severity: 'red',
              reason: 'multiline catch test rule',
            },
          ],
        }),
      );
      expect(policy.parseWarnings ?? []).toEqual([]);

      const violations = evaluateCodeRules(
        [
          {
            path: mc.filePath,
            beforeContent: mc.beforeContent,
            content: mc.afterContent,
            addedLineNumbers: new Set(mc.addedLineNumbers),
            restrictForbidToAddedLines: true,
          },
        ],
        policy,
      );
      expect(violations).toEqual([]);
    });

    it('does not flag benign slug token or $PAGE_TOKEN curl commands as secrets', () => {
      const { prefix, slug } = fixture.policyAndSecretCases.secretFalsePositiveParts;
      const benignToken = [prefix, ...slug.split('-')].join('-');
      const writeDecision = evaluateSecretWriteContent({
        filePath: 'src/app/tracker.ts',
        addedLines: [`export const TRACE_KEY = '${benignToken}';`],
      });
      expect(writeDecision.decision).toBe('allow');

      for (const cmd of fixture.policyAndSecretCases.secretExfilAllowCommands) {
        const exfilDecision = evaluateSecretExfilCommand(cmd, { isHeadless: false });
        expect(exfilDecision.decision, `secret_exfil_guard for: ${cmd}`).toBe('allow');
      }
    });

    it('classifies bash -c "mvn clean test" above T0_instant and allows timeout 15 curl', () => {
      const { nonInstantCommand, timeoutCurlCommand } = fixture.policyAndSecretCases.commandSloCases;
      const mvnSlo = evaluateCommandSlo(nonInstantCommand, '/Users/alice/work/repo');
      expect(mvnSlo.tier).not.toBe('T0_instant');

      const curlSlo = evaluateCommandSlo(timeoutCurlCommand, '/Users/alice/work/repo');
      expect(curlSlo.antiPatterns).not.toContain('curl_without_timeout');
    });

    it('does not mark piped swift test with 2 failures as verified_pass', () => {
      const qg = fixture.policyAndSecretCases.qualityGuardFailCase;
      const baseTs = 1_760_000_000_000;
      const facts: FactEvent[] = [
        {
          id: 'f1',
          parentId: null,
          kind: 'action_started',
          ts: baseTs,
          callId: 'c1',
          tool: 'edit_file',
          category: 'mutate',
          paths: ['macos/Sources/App.swift'],
        },
        {
          id: 'f2',
          parentId: null,
          kind: 'action_finished',
          ts: baseTs + 100,
          callId: 'c1',
          tool: 'edit_file',
          isError: false,
        },
        {
          id: 'f3',
          parentId: null,
          kind: 'action_started',
          ts: baseTs + 200,
          callId: 'c2',
          tool: 'bash',
          category: 'verify',
          command: qg.command,
        },
        {
          id: 'f4',
          parentId: null,
          kind: 'action_finished',
          ts: baseTs + 500,
          callId: 'c2',
          tool: 'bash',
          isError: true,
          errorSummary: qg.output,
        },
      ];
      const receipt = evaluateDeliveryReceipt({ facts, cwd: '/Users/alice/work/repo' });
      expect(receipt.verdict).not.toBe('verified_pass');
    });
  });
});
