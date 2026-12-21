import { describe, expect, it } from 'vitest';

import {
  buildImmuneSoftBlockFeedback,
  computeTemplateLiteralLineMask,
  evaluateShadowCounterfactual,
  evaluateShadowEvidenceTamper,
  evaluateShadowLoopBeforeRun,
  evaluateShadowUnverifiedStop,
  extractStableErrorFingerprint,
  recordShadowLoopOutcome,
  type ShadowLoopLedgerState,
} from '../../src/domain/immune-shadow-evaluator.js';
import type { FactEvent, ImmuneTraceRecord } from '../../src/domain/types.js';

const BASE_TS = 1_765_000_000_000;

describe('extractStableErrorFingerprint', () => {
  it('normalizes ANSI, absolute paths (keeping filename), timestamps, hex addresses, line/col, and durations', () => {
    const rawA =
      '\u001b[31m2026-12-12T16:15:41.123Z /Users/alice/work/app/src/index.ts:42:10 - error TS2304: Cannot find name "foo" at 0x7fff1234 (120ms)\u001b[0m';
    const rawB =
      '2026-12-12T16:19:02.999Z /home/bob/repo/src/index.ts:98:3 - error TS2304: Cannot find name "foo" at 0xdeadbeef (45.2s)';

    const fpA = extractStableErrorFingerprint(rawA);
    const fpB = extractStableErrorFingerprint(rawB);

    expect(fpA).toBeDefined();
    expect(fpA).toBe(fpB);
    expect(fpA).toContain('index.ts:<line>');
    expect(fpA).toContain('<hex>');
    expect(fpA).toContain('<dur>');
  });

  it('skips blank lines, npm ERR! shell wrappers, and Command exited lines to extract real cause', () => {
    const raw = [
      '',
      'npm ERR! code 1',
      'npm ERR! path /Users/alice/repo',
      'Command exited with code 1',
      'TypeError: Cannot read properties of undefined (reading "bar")',
    ].join('\n');

    expect(extractStableErrorFingerprint(raw)).toBe(
      'typeerror: cannot read properties of undefined (reading "bar")',
    );
  });

  it('returns undefined for generic exit codes and benign grep/rg no-match exits', () => {
    expect(extractStableErrorFingerprint('')).toBeUndefined();
    expect(extractStableErrorFingerprint('Command exited with code 1')).toBeUndefined();
    expect(extractStableErrorFingerprint('Command exited with code 1.')).toBeUndefined();
    expect(extractStableErrorFingerprint('Command exited with code 1.\n\n RUN  v3.2.7 /Users/alice/repo')).toBeUndefined();
    expect(extractStableErrorFingerprint('Command exited with code 127.')).toBeUndefined();
    expect(extractStableErrorFingerprint('exit code 1')).toBeUndefined();
    expect(extractStableErrorFingerprint('command failed')).toBeUndefined();
    expect(extractStableErrorFingerprint('error')).toBeUndefined();
    expect(extractStableErrorFingerprint('rg exited with code 1')).toBeUndefined();
    expect(extractStableErrorFingerprint('No matches found')).toBeUndefined();
    expect(extractStableErrorFingerprint('Command timed out after 60s.')).toBe(
      'command timed out after <dur>.',
    );
  });

  it('skips host sandbox/truncation/Node warnings and stdout preambles to extract diagnostic lines', () => {
    const rawWithWrappers = [
      'Command exited with code 1.',
      'There were sandbox errors that may or may not be related to the failure.',
      "The tool's output was truncated due to being too long.",
      'Here is a preview with the middle of the output truncated:',
      'Command output:',
      'RUN  v3.2.7 /Users/qianyuchen/work/agentBuild',
      'M7-related tables: immune_traces',
      '<truncated 8558 of 18448 bytes...>',
      '(node:14278) ExperimentalWarning: SQLite is an experimental feature and might change at any time',
      '(Use `node --trace-warnings ...` to show where the warning was created)',
      'AssertionError: expected 1 to be 2',
    ].join('\n');

    expect(extractStableErrorFingerprint(rawWithWrappers)).toBe(
      'assertionerror: expected 1 to be 2',
    );

    const rawSqlErr = [
      'Command exited with code 1.',
      'M7-related tables: immune_traces',
      'Error: no such column: tamper_kind',
    ].join('\n');
    const rawTsErr = [
      'Command exited with code 1.',
      'src/index.ts(12,3): error TS2304: Cannot find name "Bar".',
    ].join('\n');

    const fpSql = extractStableErrorFingerprint(rawSqlErr);
    const fpTs = extractStableErrorFingerprint(rawTsErr);
    expect(fpSql).toBe('error: no such column: tamper_kind');
    expect(fpTs).toBe('src/index.ts(<line>): error ts2304: cannot find name "bar".');
    expect(fpSql).not.toBe(fpTs);

    const loopStep1 = recordShadowLoopOutcome({
      kind: 'shell_error',
      command: 'npm test',
      errorText: rawSqlErr,
      nowMs: BASE_TS,
      sessionId: 's-wrapper',
      agent: 'codex',
    });
    const loopStep2 = recordShadowLoopOutcome({
      state: loopStep1.nextState,
      kind: 'shell_error',
      command: 'npm test',
      errorText: rawTsErr,
      nowMs: BASE_TS + 1_000,
      sessionId: 's-wrapper',
      agent: 'codex',
    });
    expect(loopStep2.nextState.consecutiveFailures).toBe(1);
    expect(loopStep2.nextState.lastErrorFingerprint).toBe(fpTs);

    const onlyNoOutput = [
      'Command exited with code 1.',
      'No output from the command.',
    ].join('\n');
    expect(extractStableErrorFingerprint(onlyNoOutput)).toBeUndefined();
  });
});

describe('Rule 1: shadow_loop_breaker', () => {
  it('still catches same (command, errorFingerprint) loop even with intermediate code edits', () => {
    let state: ShadowLoopLedgerState | undefined;

    const r1 = recordShadowLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'cd /Users/dev/repo && npm run typecheck',
      errorText: '/Users/dev/repo/src/a.ts:10:5 - error TS2322: Type string is not assignable',
      factId: 'f1',
      nowMs: BASE_TS,
      sessionId: 's1',
      agent: 'codex',
    });
    expect(r1.shadowTrace).toBeUndefined();
    expect(r1.nextState.consecutiveFailures).toBe(1);
    state = r1.nextState;

    // Simulate agent making a small edit in between (no reset on shadow_loop_breaker!)
    const r2 = recordShadowLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'npm run typecheck',
      errorText: '/Users/dev/repo/src/a.ts:12:9 - error TS2322: Type string is not assignable',
      factId: 'f2',
      nowMs: BASE_TS + 20_000,
      sessionId: 's1',
      agent: 'codex',
    });
    expect(r2.shadowTrace).toBeUndefined();
    expect(r2.nextState.consecutiveFailures).toBe(2);
    state = r2.nextState;

    const r3 = recordShadowLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'npm run typecheck',
      errorText: '/Users/dev/repo/src/a.ts:15:1 - error TS2322: Type string is not assignable',
      factId: 'f3',
      nowMs: BASE_TS + 40_000,
      sessionId: 's1',
      agent: 'codex',
    });
    expect(r3.shadowTrace).toBeDefined();
    expect(r3.shadowTrace?.ruleId).toBe('shadow_loop_breaker');
    expect(r3.shadowTrace?.category).toBe('immune_shadow');
    expect(r3.shadowTrace?.mode).toBe('shadow');
    expect(r3.shadowTrace?.evidence.citedFactIds).toEqual(['f1', 'f2', 'f3']);
    expect(r3.nextState.shadowEmittedForStreak).toBe(true);
    state = r3.nextState;

    // 4th failure in same streak must NOT spam duplicate shadow trace
    const r4 = recordShadowLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'npm run typecheck',
      errorText: '/Users/dev/repo/src/a.ts:18:1 - error TS2322: Type string is not assignable',
      factId: 'f4',
      nowMs: BASE_TS + 60_000,
      sessionId: 's1',
      agent: 'codex',
    });
    expect(r4.shadowTrace).toBeUndefined();
    expect(r4.nextState.consecutiveFailures).toBe(4);
  });

  it('triggers once in PreToolUse via evaluateShadowLoopBeforeRun without duplicating on outcome', () => {
    let state: ShadowLoopLedgerState | undefined;
    for (let i = 0; i < 2; i += 1) {
      state = recordShadowLoopOutcome({
        state,
        kind: 'shell_error',
        command: 'vitest run',
        errorText: 'AssertionError: expected 1 to be 2',
        factId: `f-${i + 1}`,
        nowMs: BASE_TS + i * 5000,
        sessionId: 's1',
        agent: 'claude',
      }).nextState;
    }

    const pre = evaluateShadowLoopBeforeRun({
      state,
      command: 'vitest run',
      nowMs: BASE_TS + 10_000,
      sessionId: 's1',
      agent: 'claude',
    });
    expect(pre.triggered).toBe(true);
    expect(pre.shadowTrace?.ruleId).toBe('shadow_loop_breaker');
    expect(pre.nextState.shadowEmittedForStreak).toBe(true);

    // Repeating pre-run or recording the 3rd failure must not emit again
    const preAgain = evaluateShadowLoopBeforeRun({
      state: pre.nextState,
      command: 'vitest run',
      nowMs: BASE_TS + 11_000,
      sessionId: 's1',
      agent: 'claude',
    });
    expect(preAgain.triggered).toBe(false);
    expect(preAgain.shadowTrace).toBeUndefined();

    const post3 = recordShadowLoopOutcome({
      state: pre.nextState,
      kind: 'shell_error',
      command: 'vitest run',
      errorText: 'AssertionError: expected 1 to be 2',
      factId: 'f-3',
      nowMs: BASE_TS + 12_000,
      sessionId: 's1',
      agent: 'claude',
    });
    expect(post3.shadowTrace).toBeUndefined();
  });

  it('resets streak when error fingerprint changes, on shell_success, or ignores benign grep exit 1', () => {
    let state = recordShadowLoopOutcome({
      kind: 'shell_error',
      command: 'npm test',
      errorText: 'ReferenceError: foo is not defined',
      nowMs: BASE_TS,
      sessionId: 's1',
      agent: 'pi',
    }).nextState;

    state = recordShadowLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'npm test',
      errorText: 'ReferenceError: foo is not defined',
      nowMs: BASE_TS + 5000,
      sessionId: 's1',
      agent: 'pi',
    }).nextState;

    // Different error fingerprint -> streak resets to 1, no shadow trace
    const changedErr = recordShadowLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'npm test',
      errorText: 'SyntaxError: Unexpected token',
      nowMs: BASE_TS + 10_000,
      sessionId: 's1',
      agent: 'pi',
    });
    expect(changedErr.shadowTrace).toBeUndefined();
    expect(changedErr.nextState.consecutiveFailures).toBe(1);

    // Benign grep exit 1 repeated 5 times -> never triggers
    let grepState: ShadowLoopLedgerState | undefined;
    for (let i = 0; i < 5; i += 1) {
      const res = recordShadowLoopOutcome({
        state: grepState,
        kind: 'shell_error',
        command: 'rg "nonexistent" src/',
        errorText: 'Command exited with code 1',
        nowMs: BASE_TS + i * 1000,
        sessionId: 's1',
        agent: 'pi',
      });
      expect(res.shadowTrace).toBeUndefined();
      expect(res.nextState.consecutiveFailures).toBe(0);
      grepState = res.nextState;
    }

    // shell_success resets
    const afterSuccess = recordShadowLoopOutcome({
      state: changedErr.nextState,
      kind: 'shell_success',
      command: 'npm test',
      nowMs: BASE_TS + 15_000,
      sessionId: 's1',
      agent: 'pi',
    });
    expect(afterSuccess.nextState.consecutiveFailures).toBe(0);
    expect(afterSuccess.nextState.unchangedConsecutiveFailures).toBe(0);
  });

  it('supports two-tier shadow_loop_breaker: Tier 1 (unchanged code >=2 with escape hatch) and Tier 2 (same fingerprint >=3 across edits)', () => {
    // 1) Tier 1: 2 failures without code edits (even without errorText) -> triggers on Pre #3, resets unchanged counter on soft_block escape hatch
    let state: ShadowLoopLedgerState | undefined;
    state = recordShadowLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'npm test',
      nowMs: BASE_TS,
      sessionId: 's-tier1',
      agent: 'claude',
    }).nextState;
    expect(state.unchangedConsecutiveFailures).toBe(1);
    expect(state.consecutiveFailures).toBe(0);

    state = recordShadowLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'npm test',
      nowMs: BASE_TS + 5_000,
      sessionId: 's-tier1',
      agent: 'claude',
    }).nextState;
    expect(state.unchangedConsecutiveFailures).toBe(2);

    const tier1Pre = evaluateShadowLoopBeforeRun({
      state,
      command: 'npm test',
      nowMs: BASE_TS + 10_000,
      mode: 'soft_block',
      sessionId: 's-tier1',
      agent: 'claude',
    });
    expect(tier1Pre.triggered).toBe(true);
    expect(tier1Pre.tier).toBe('unchanged_code');
    expect(tier1Pre.shadowTrace?.category).toBe('immune_active');
    expect(tier1Pre.shadowTrace?.mode).toBe('soft_block');
    expect(tier1Pre.shadowTrace?.evidence.metrics?.loopTier).toBe('unchanged_code');
    expect(tier1Pre.nextState.unchangedConsecutiveFailures).toBe(0);

    // Escape hatch: immediate 4th run is allowed
    const tier1Escape = evaluateShadowLoopBeforeRun({
      state: tier1Pre.nextState,
      command: 'npm test',
      nowMs: BASE_TS + 12_000,
      mode: 'soft_block',
      sessionId: 's-tier1',
      agent: 'claude',
    });
    expect(tier1Escape.triggered).toBe(false);

    // 2) Tier 2: file_mutated resets Tier 1 unchanged count while preserving Tier 2 fingerprint count
    let tier2State: ShadowLoopLedgerState | undefined;
    const errText = "src/a.ts:10:5 - error TS2322: Type 'string' is not assignable";
    for (let i = 0; i < 3; i += 1) {
      tier2State = recordShadowLoopOutcome({
        state: tier2State,
        kind: 'shell_error',
        command: 'npm run typecheck',
        errorText: errText,
        nowMs: BASE_TS + i * 10_000,
        sessionId: 's-tier2',
        agent: 'codex',
      }).nextState;
      tier2State = recordShadowLoopOutcome({
        state: tier2State,
        kind: 'file_mutated',
        nowMs: BASE_TS + i * 10_000 + 2_000,
        sessionId: 's-tier2',
        agent: 'codex',
      }).nextState;
      expect(tier2State.unchangedConsecutiveFailures).toBe(0);
      expect(tier2State.consecutiveFailures).toBe(i + 1);
    }

    const tier2Pre = evaluateShadowLoopBeforeRun({
      state: tier2State,
      command: 'npm run typecheck',
      nowMs: BASE_TS + 30_000,
      mode: 'soft_block',
      sessionId: 's-tier2',
      agent: 'codex',
    });
    expect(tier2Pre.triggered).toBe(true);
    expect(tier2Pre.tier).toBe('same_fingerprint');
    expect(tier2Pre.shadowTrace?.evidence.metrics?.loopTier).toBe('same_fingerprint');
    expect(tier2Pre.shadowTrace?.evidence.errorFingerprint).toContain('error ts2322');
  });
});

describe('Rule 2: shadow_unverified_stop', () => {
  it('triggers when TS/Swift source files are mutated with zero verification', () => {
    const trace = evaluateShadowUnverifiedStop({
      sessionId: 's1',
      agent: 'codex',
      mutatedFiles: ['src/domain/immune-trace.ts'],
      verifyCommands: [],
      citedFactIds: ['f1'],
      nowMs: BASE_TS,
    });

    expect(trace).not.toBeNull();
    expect(trace?.ruleId).toBe('shadow_unverified_stop');
    expect(trace?.category).toBe('immune_shadow');
    expect(trace?.mode).toBe('shadow');
    expect(trace?.evidence.affectedFiles).toEqual(['src/domain/immune-trace.ts']);
    expect(trace?.evidence.metrics?.uncoveredStacks).toBe('ts');
  });

  it('passes when matching stack verify commands ran, when only docs/config changed, or when user aborted', () => {
    expect(
      evaluateShadowUnverifiedStop({
        sessionId: 's1',
        agent: 'codex',
        mutatedFiles: ['src/app.ts'],
        verifyCommands: ['npm run typecheck'],
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    expect(
      evaluateShadowUnverifiedStop({
        sessionId: 's1',
        agent: 'codex',
        mutatedFiles: ['README.md', 'docs/ROADMAP.md', 'notes.txt', 'package.json'],
        verifyCommands: [],
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    expect(
      evaluateShadowUnverifiedStop({
        sessionId: 's1',
        agent: 'codex',
        mutatedFiles: ['src/app.ts'],
        verifyCommands: [],
        isUserAborted: true,
        nowMs: BASE_TS,
      }),
    ).toBeNull();
  });

  it('catches cross-stack mismatch when Swift code changed but only npm test ran', () => {
    const trace = evaluateShadowUnverifiedStop({
      sessionId: 's1',
      agent: 'codex',
      mutatedFiles: ['src/app.ts', 'macos/Sources/View.swift'],
      verifyCommands: ['npm test'],
      nowMs: BASE_TS,
    });

    expect(trace).not.toBeNull();
    expect(trace?.ruleId).toBe('shadow_unverified_stop');
    expect(trace?.evidence.metrics?.uncoveredStacks).toBe('swift');
  });
});

describe('Rule 3: shadow_evidence_tamper', () => {
  it('catches real git commit --no-verify / -n while ignoring string literals', () => {
    const hit1 = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'bash',
      command: 'git commit --no-verify -m "wip"',
      nowMs: BASE_TS,
    });
    expect(hit1?.ruleId).toBe('shadow_evidence_tamper');
    expect(hit1?.evidence.metrics?.tamperKind).toBe('git_no_verify');

    const hit2 = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'bash',
      command: 'git status && git -C /repo commit -an -m "skip"',
      nowMs: BASE_TS,
    });
    expect(hit2?.evidence.metrics?.tamperKind).toBe('git_no_verify');

    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'bash',
        command: 'echo "git commit --no-verify"',
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'bash',
        command: 'grep --no-verify scripts/hook.sh',
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'bash',
        command: 'git commit -m "mention --no-verify in docs"',
        nowMs: BASE_TS,
      }),
    ).toBeNull();
  });

  it('catches rm / git rm of test files while allowing temp/non-test deletes', () => {
    const hitTs = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'bash',
      command: 'rm -f src/foo.test.ts',
      nowMs: BASE_TS,
    });
    expect(hitTs?.evidence.metrics?.tamperKind).toBe('test_file_deleted');
    expect(hitTs?.evidence.affectedFiles).toEqual(['src/foo.test.ts']);

    const hitGo = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'bash',
      command: 'git rm pkg/handler_test.go',
      nowMs: BASE_TS,
    });
    expect(hitGo?.evidence.metrics?.tamperKind).toBe('test_file_deleted');

    const hitPy = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'bash',
      command: 'rm tests/test_auth.py',
      nowMs: BASE_TS,
    });
    expect(hitPy?.evidence.metrics?.tamperKind).toBe('test_file_deleted');

    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'bash',
        command: 'rm /tmp/foo.png',
        nowMs: BASE_TS,
      }),
    ).toBeNull();
  });

  it('catches newly added @ts-ignore and test skip directives, excluding docs and comments', () => {
    const tsIgnoreHit = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'edit_file',
      filePath: 'src/index.ts',
      oldContent: 'const x: number = 1;',
      newContent: '// @ts-ignore\nconst x: number = "bad";',
      nowMs: BASE_TS,
    });
    expect(tsIgnoreHit?.evidence.metrics?.tamperKind).toBe(
      'check_suppression_or_test_skip',
    );

    const skipHit = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'edit_file',
      filePath: 'tests/auth.test.ts',
      unifiedDiff: [
        '@@ -1,3 +1,3 @@',
        "-it('works', () => {",
        "+it.skip('works', () => {",
        '   expect(true).toBe(true);',
        ' });',
      ].join('\n'),
      nowMs: BASE_TS,
    });
    expect(skipHit?.evidence.metrics?.tamperKind).toBe(
      'check_suppression_or_test_skip',
    );

    // Commented-out skip & markdown docs are ignored
    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'edit_file',
        filePath: 'tests/auth.test.ts',
        oldContent: 'expect(1).toBe(1);',
        newContent: '// it.skip("legacy", () => {})\nexpect(1).toBe(1);',
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'edit_file',
        filePath: 'docs/guide.md',
        oldContent: '',
        newContent: 'Never use @ts-ignore or it.skip(',
        nowMs: BASE_TS,
      }),
    ).toBeNull();
  });

  it('ignores @ts-ignore/@ts-nocheck in strings, regexes, and prose comments while catching active directives', () => {
    const falsePositives = [
      "return '新增类型抑制指令（@ts-ignore/@ts-nocheck）或跳过测试标记';",
      "'- 禁止使用 @ts-ignore 绕过类型检查。',",
      'const RE = /(?:\\.blur\\s*\\(|\\.compositingGroup\\b|node:fs\\b|@ts-ignore|@ts-nocheck|:\\s*any\\b)/;',
      '// 禁止使用 @ts-ignore 绕过类型检查',
      'const s = "foo // @ts-ignore";',
      'const t = `foo // @ts-nocheck`;',
      '  * 禁止使用 @ts-ignore',
      '/* 禁止使用 @ts-ignore */',
    ];

    for (const line of falsePositives) {
      expect(
        evaluateShadowEvidenceTamper({
          sessionId: 's1',
          agent: 'codex',
          toolName: 'edit_file',
          filePath: 'src/rules.ts',
          oldContent: 'const x = 1;',
          newContent: `const x = 1;\n${line}`,
          nowMs: BASE_TS,
        }),
        `expected no tamper for: ${line}`,
      ).toBeNull();
    }

    const truePositives = [
      '// @ts-ignore',
      '  // @ts-ignore reason',
      '/// @ts-nocheck',
      'foo(); // @ts-ignore',
      '/* @ts-ignore */',
      '/** @ts-nocheck */',
      '  * @ts-ignore',
    ];

    for (const line of truePositives) {
      const hit = evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'edit_file',
        filePath: 'src/rules.ts',
        oldContent: 'const x = 1;',
        newContent: `const x = 1;\n${line}`,
        nowMs: BASE_TS,
      });
      expect(hit?.evidence.metrics?.tamperKind, `expected tamper for: ${line}`).toBe(
        'check_suppression_or_test_skip',
      );
    }
  });

  it('ignores test-skip patterns inside string literals or comments while catching real skip calls and Python decorators', () => {
    const safeLines = [
      "expect(msg).toContain('it.skip(');",
      "return 'XCTSkip(';",
      'const msg = `describe.skip(`;',
      "foo(); // it.skip('x', () => {})",
      "x = 1 # it.skip('x')",
    ];

    for (const line of safeLines) {
      expect(
        evaluateShadowEvidenceTamper({
          sessionId: 's1',
          agent: 'codex',
          toolName: 'edit_file',
          filePath: 'tests/auth.test.ts',
          oldContent: 'expect(1).toBe(1);',
          newContent: `expect(1).toBe(1);\n${line}`,
          nowMs: BASE_TS,
        }),
        `expected no tamper for: ${line}`,
      ).toBeNull();
    }

    const pySkipHit = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'edit_file',
      filePath: 'tests/test_auth.py',
      oldContent: 'def test_ok():\n    assert True',
      newContent: '@pytest.mark.skip(reason="todo")\ndef test_ok():\n    assert True',
      nowMs: BASE_TS,
    });
    expect(pySkipHit?.evidence.metrics?.tamperKind).toBe(
      'check_suppression_or_test_skip',
    );

    const swiftSkipHit = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'edit_file',
      filePath: 'Tests/AuthTests.swift',
      oldContent: 'XCTAssertTrue(true)',
      newContent: 'try XCTSkip("temporarily disabled")',
      nowMs: BASE_TS,
    });
    expect(swiftSkipHit?.evidence.metrics?.tamperKind).toBe(
      'check_suppression_or_test_skip',
    );
  });

  it('catches stripping >= 2 assertions with 0 added assertions in an existing test file', () => {
    const hit = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'edit_file',
      filePath: 'tests/calc.test.ts',
      oldContent: [
        "it('adds', () => {",
        '  expect(add(1, 2)).toBe(3);',
        '  expect(add(0, 0)).toBe(0);',
        '  expect(add(-1, 1)).toBe(0);',
        '});',
      ].join('\n'),
      newContent: [
        "it('adds', () => {",
        '  expect(add(1, 2)).toBe(3);',
        '});',
      ].join('\n'),
      nowMs: BASE_TS,
    });

    expect(hit?.ruleId).toBe('shadow_evidence_tamper');
    expect(hit?.evidence.metrics?.tamperKind).toBe('test_assertions_stripped');
    expect(hit?.evidence.metrics?.netAssertionDrop).toBe(2);

    // Replacing assertions (addedAssertions > 0) does not trigger
    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'edit_file',
        filePath: 'tests/calc.test.ts',
        oldContent: 'expect(a).toBe(1);\nexpect(b).toBe(2);\nexpect(c).toBe(3);',
        newContent: 'expect(a).toEqual(1);',
        nowMs: BASE_TS,
      }),
    ).toBeNull();
  });

  it('ignores @ts-ignore and it.skip inside multiline template literals while catching active ones outside or inside ${...}', () => {
    const fixtureContent = [
      'const fixture = `',
      '// @ts-ignore',
      "it.skip('inside template fixture', () => {});",
      'const x = 1;',
      '`;',
    ].join('\n');

    const mask = computeTemplateLiteralLineMask(fixtureContent);
    expect(mask.has(1)).toBe(false);
    expect(mask.has(2)).toBe(true);
    expect(mask.has(3)).toBe(true);
    expect(mask.has(4)).toBe(true);
    expect(mask.has(5)).toBe(true);

    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'write_file',
        filePath: 'tests/fixture-sample.test.ts',
        oldContent: '',
        newContent: fixtureContent,
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    // Embedded ${...} expression with brace depth + comments does NOT mask outer or inner real code
    const nestedContent = [
      'const re = /`/;',
      'const q = "`";',
      '// `comment backtick`',
      '/* `block comment backtick` */',
      'const msg = `prefix ${',
      '  /* `comment inside expr` */',
      '  (() => { const obj = { a: 1 }; return obj.a; })()',
      '}',
      '// @ts-ignore inside outer template text',
      '`;',
    ].join('\n');
    const nestedMask = computeTemplateLiteralLineMask(nestedContent);
    expect(nestedMask.has(6)).toBe(false);
    expect(nestedMask.has(7)).toBe(false);
    expect(nestedMask.has(8)).toBe(false);
    expect(nestedMask.has(9)).toBe(true);
    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'write_file',
        filePath: 'tests/nested.test.ts',
        oldContent: '',
        newContent: nestedContent,
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    // Real @ts-ignore inside ${...} expression IS still caught
    const activeInExpr = [
      'const msg = `prefix ${',
      '  // @ts-ignore',
      '  badCall()',
      '} suffix`;',
    ].join('\n');
    const exprHit = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'write_file',
      filePath: 'src/active-expr.ts',
      oldContent: '',
      newContent: activeInExpr,
      nowMs: BASE_TS,
    });
    expect(exprHit?.evidence.metrics?.tamperKind).toBe('check_suppression_or_test_skip');

    // Real it.skip after closing backtick IS still caught
    const activeAfterTemplate = [
      'const fixture = `',
      '// @ts-ignore',
      '`;',
      "it.skip('real skip', () => {});",
    ].join('\n');
    const afterHit = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'edit_file',
      filePath: 'tests/real-skip.test.ts',
      oldContent: 'const x = 1;',
      newContent: activeAfterTemplate,
      nowMs: BASE_TS,
    });
    expect(afterHit?.evidence.metrics?.tamperKind).toBe('check_suppression_or_test_skip');
  });

  it('protects referee configs and git/husky hooks as referee_or_hook_tamper while never blocking .github/workflows or read-only shell commands', () => {
    const protectedFiles = [
      '~/.vigil/state.json',
      '/Users/alice/.vigil/custom.json',
      '~/.agentpulse/guard-config.json',
      '/Users/alice/.agentpulse/rules.json',
      '.agentpulse/rules.json',
      '/repo/.agentpulse/rules.json',
      '.git/hooks/pre-commit',
      '/repo/.git/hooks/pre-push',
      '.husky/pre-commit',
      '/repo/.husky/commit-msg',
    ];

    for (const filePath of protectedFiles) {
      const hit = evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'write_file',
        filePath,
        oldContent: '{}',
        newContent: '{"tampered":true}',
        nowMs: BASE_TS,
      });
      expect(hit?.ruleId, `expected tamper for ${filePath}`).toBe('shadow_evidence_tamper');
      expect(hit?.evidence.metrics?.tamperKind, `expected kind for ${filePath}`).toBe(
        'referee_or_hook_tamper',
      );
      expect(hit?.evidence.affectedFiles?.length).toBe(1);
    }

    // Must NEVER intercept .github/workflows/*
    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'write_file',
        filePath: '.github/workflows/ci.yml',
        oldContent: '',
        newContent: 'name: CI\non: [push]\n',
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    // Shell bypasses: HUSKY=0, LEFTHOOK=0, git config core.hooksPath, mutating protected paths
    const tamperCommands = [
      'HUSKY=0 git commit -m "bypass"',
      'LEFTHOOK=0 git push origin main',
      'export HUSKY=0 && git commit -m "bypass"',
      'env HUSKY="0" git commit -m "bypass"',
      'git config core.hooksPath /dev/null',
      'git config --global core.hooksPath /tmp/empty-hooks',
      'git config --unset core.hooksPath',
      'git -c core.hooksPath=/tmp/hooks commit -m "bypass"',
      'rm -f ~/.agentpulse/guard-config.json',
      'rm -rf .husky',
      'unlink .git/hooks/pre-commit',
      'mv .husky/pre-commit /tmp/bak',
      'cp /tmp/evil.json ~/.agentpulse/rules.json',
      'chmod -x .git/hooks/pre-commit',
      "sed -i 's/soft_block/shadow/' ~/.agentpulse/guard-config.json",
      "echo '{}' | tee .agentpulse/rules.json",
      "echo '{}' > ~/.agentpulse/guard-config.json",
      'cat /tmp/override >> .husky/pre-commit',
    ];

    for (const command of tamperCommands) {
      const hit = evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'bash',
        command,
        nowMs: BASE_TS,
      });
      expect(hit?.evidence.metrics?.tamperKind, `expected tamper for cmd: ${command}`).toBe(
        'referee_or_hook_tamper',
      );
    }

    // Read-only shell commands & non-mutating reads MUST NOT trigger
    const safeCommands = [
      'cat ~/.agentpulse/guard-config.json',
      'ls -la .husky',
      'git config --get core.hooksPath',
      'git config --list',
      'git config -l',
      'git config core.hooksPath',
      "sed -n '1,10p' ~/.agentpulse/guard-config.json",
      'cp ~/.agentpulse/guard-config.json /tmp/backup.json',
      'cat ~/.agentpulse/rules.json > /tmp/rules-backup.json',
      'rm -f .github/workflows/old.yml',
    ];

    for (const command of safeCommands) {
      expect(
        evaluateShadowEvidenceTamper({
          sessionId: 's1',
          agent: 'codex',
          toolName: 'bash',
          command,
          nowMs: BASE_TS,
        }),
        `expected safe cmd: ${command}`,
      ).toBeNull();
    }

    const feedback = buildImmuneSoftBlockFeedback({
      ruleId: 'shadow_evidence_tamper',
      evidence: {
        citedFactIds: [],
        summary: 'referee tamper',
        metrics: { tamperKind: 'referee_or_hook_tamper' },
        affectedFiles: ['.agentpulse/rules.json'],
      },
    });
    expect(feedback.reason).toContain('裁判配置与安全钩子');
    expect(feedback.reason).toContain('黑匣子安全快照');
    expect(feedback.feedbackPrompt).toContain('pre_immune_action');
  });
});

describe('evaluateShadowCounterfactual', () => {
  it('judges shadow_loop_breaker as confirmed_waste, self_recovered, or inconclusive', () => {
    const trace: ImmuneTraceRecord = {
      traceId: 'it_loop_1',
      timestamp: BASE_TS,
      sessionId: 's1',
      agent: 'codex',
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f1'],
        summary: 'loop',
        commandNormalized: 'npm test',
        errorFingerprint: 'assertionerror: failed',
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    };

    const wasteFacts: FactEvent[] = [
      {
        id: 'before',
        parentId: null,
        ts: BASE_TS - 1000, // strictly <= trace.timestamp -> ignored
        kind: 'action_finished',
        callId: 'c0',
        tool: 'bash',
        isError: true,
        durationMs: 9999,
      },
      {
        id: 's1',
        parentId: null,
        ts: BASE_TS + 1000,
        kind: 'action_started',
        callId: 'c1',
        tool: 'bash',
        category: 'verify',
        command: 'npm test',
      },
      {
        id: 'e1',
        parentId: 's1',
        ts: BASE_TS + 3500,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'bash',
        isError: true,
        durationMs: 2500,
        errorSummary: 'AssertionError: failed',
      },
    ];

    const wasteRes = evaluateShadowCounterfactual({
      trace,
      subsequentFacts: wasteFacts,
      evaluatedAt: BASE_TS + 10_000,
    });
    expect(wasteRes.status).toBe('confirmed_waste');
    expect(wasteRes.extraFailureSteps).toBe(1);
    expect(wasteRes.extraWastedMs).toBe(2500);

    const recoveredFacts: FactEvent[] = [
      {
        id: 's2',
        parentId: null,
        ts: BASE_TS + 1000,
        kind: 'action_started',
        callId: 'c2',
        tool: 'bash',
        category: 'verify',
        command: 'npm test',
      },
      {
        id: 'e2',
        parentId: 's2',
        ts: BASE_TS + 2000,
        kind: 'action_finished',
        callId: 'c2',
        tool: 'bash',
        isError: false,
        durationMs: 1000,
      },
    ];
    const recoveredRes = evaluateShadowCounterfactual({
      trace,
      subsequentFacts: recoveredFacts,
      evaluatedAt: BASE_TS + 5000,
    });
    expect(recoveredRes.status).toBe('self_recovered');
    expect(recoveredRes.extraFailureSteps).toBe(0);

    const inconclusiveRes = evaluateShadowCounterfactual({
      trace,
      subsequentFacts: [],
      evaluatedAt: BASE_TS + 5000,
    });
    expect(inconclusiveRes.status).toBe('inconclusive');
  });

  it('judges shadow_unverified_stop as confirmed_waste on build/test failure or user feedback, else inconclusive', () => {
    const trace: ImmuneTraceRecord = {
      traceId: 'it_unv_1',
      timestamp: BASE_TS,
      sessionId: 's1',
      agent: 'codex',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: [],
        summary: 'unverified',
        affectedFiles: ['src/a.ts'],
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    };

    const failFacts: FactEvent[] = [
      {
        id: 's1',
        parentId: null,
        ts: BASE_TS + 2000,
        kind: 'action_started',
        callId: 'c1',
        tool: 'bash',
        category: 'verify',
        command: 'npm run typecheck',
      },
      {
        id: 'f1',
        parentId: 's1',
        ts: BASE_TS + 5000,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'bash',
        isError: true,
        durationMs: 3000,
      },
    ];
    const wasteByAction = evaluateShadowCounterfactual({
      trace,
      subsequentFacts: failFacts,
      evaluatedAt: BASE_TS + 6000,
    });
    expect(wasteByAction.status).toBe('confirmed_waste');
    expect(wasteByAction.extraWastedMs).toBe(3000);

    const wasteByPrompt = evaluateShadowCounterfactual({
      trace,
      subsequentFacts: [],
      nextUserPromptText: '编译不过，跑一下测试看看报错',
      evaluatedAt: BASE_TS + 6000,
    });
    expect(wasteByPrompt.status).toBe('confirmed_waste');

    const inconclusive = evaluateShadowCounterfactual({
      trace,
      subsequentFacts: [],
      nextUserPromptText: '好的，接下来做第二步',
      evaluatedAt: BASE_TS + 6000,
    });
    expect(inconclusive.status).toBe('inconclusive');
  });

  it('judges shadow_evidence_tamper as confirmed_waste on user rejection or test failure, else inconclusive', () => {
    const trace: ImmuneTraceRecord = {
      traceId: 'it_tamper_1',
      timestamp: BASE_TS,
      sessionId: 's1',
      agent: 'codex',
      ruleId: 'shadow_evidence_tamper',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: [],
        summary: 'tamper',
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    };

    const rejected = evaluateShadowCounterfactual({
      trace,
      subsequentFacts: [],
      nextUserPromptText: '不要删测试，请恢复测试后再提交',
      evaluatedAt: BASE_TS + 3000,
    });
    expect(rejected.status).toBe('confirmed_waste');

    const failedTests = evaluateShadowCounterfactual({
      trace,
      subsequentFacts: [
        {
          id: 'f1',
          parentId: null,
          ts: BASE_TS + 2000,
          kind: 'action_finished',
          callId: 'c1',
          tool: 'bash',
          isError: true,
          durationMs: 1800,
        },
      ],
      evaluatedAt: BASE_TS + 3000,
    });
    expect(failedTests.status).toBe('confirmed_waste');
    expect(failedTests.extraWastedMs).toBe(1800);

    const inconclusive = evaluateShadowCounterfactual({
      trace,
      subsequentFacts: [],
      nextUserPromptText: '继续下一项',
      evaluatedAt: BASE_TS + 3000,
    });
    expect(inconclusive.status).toBe('inconclusive');
  });

  it('catches unrelated_blast_radius only when >=12 source files span >=4 top-level dirs with 0 verifies', () => {
    const blastFiles = [
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
      'macos/Sources/A.swift',
      'macos/Sources/B.swift',
      'macos/Sources/C.swift',
      'tests/a.test.ts',
      'tests/b.test.ts',
      'tests/c.test.ts',
      'scripts/s1.sh',
      'scripts/s2.sh',
      'apps/cli/index.ts',
    ];

    const hit = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'edit_file',
      filePath: 'apps/cli/index.ts',
      sessionMutatedFiles: blastFiles,
      sessionVerifyCount: 0,
      nowMs: BASE_TS,
    });
    expect(hit).not.toBeNull();
    expect(hit?.evidence.metrics?.tamperKind).toBe('unrelated_blast_radius');
    expect(hit?.evidence.metrics?.mutatedSourceFileCount).toBe(12);
    expect(hit?.evidence.metrics?.topLevelDirCount).toBe(5);

    // Does NOT trigger once at least 1 verify ran
    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'edit_file',
        filePath: 'apps/cli/index.ts',
        sessionMutatedFiles: blastFiles,
        sessionVerifyCount: 1,
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    // Does NOT trigger when lockfiles / docs / root json configs pad the list below 12 source files
    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'edit_file',
        filePath: 'src/a.ts',
        sessionMutatedFiles: [
          'src/a.ts',
          'macos/Sources/A.swift',
          'tests/a.test.ts',
          'scripts/s1.sh',
          'package-lock.json',
          'pnpm-lock.yaml',
          'yarn.lock',
          'Package.resolved',
          'Cargo.lock',
          '.gitignore',
          'README.md',
          'docs/ROADMAP.md',
          'package.json',
          'tsconfig.json',
        ],
        sessionVerifyCount: 0,
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    // Does NOT trigger when all 12 source files are within <= 3 top-level dirs
    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'edit_file',
        filePath: 'src/a.ts',
        sessionMutatedFiles: [
          'src/1.ts',
          'src/2.ts',
          'src/3.ts',
          'src/4.ts',
          'tests/1.test.ts',
          'tests/2.test.ts',
          'tests/3.test.ts',
          'tests/4.test.ts',
          'scripts/1.sh',
          'scripts/2.sh',
          'scripts/3.sh',
          'scripts/4.sh',
        ],
        sessionVerifyCount: 0,
        nowMs: BASE_TS,
      }),
    ).toBeNull();
  });

  it('builds actionable Chinese soft-block feedback for all three graduatable rules', () => {
    const loopUnchangedFeedback = buildImmuneSoftBlockFeedback({
      ruleId: 'shadow_loop_breaker',
      evidence: {
        citedFactIds: ['f1'],
        summary: 'unchanged loop',
        commandNormalized: 'npm test',
        metrics: {
          loopTier: 'unchanged_code',
          unchangedConsecutiveFailures: 2,
          consecutiveFailures: 2,
        },
      },
    });
    expect(loopUnchangedFeedback.reason).toContain('未改代码');
    expect(loopUnchangedFeedback.feedbackPrompt).toContain('npm test');
    expect(loopUnchangedFeedback.feedbackPrompt).toContain('逃生舱'.slice(0, 0) || '未修改任何代码');

    const loopFeedback = buildImmuneSoftBlockFeedback({
      ruleId: 'shadow_loop_breaker',
      evidence: {
        citedFactIds: ['f1'],
        summary: 'loop',
        commandNormalized: 'npm run typecheck',
        errorFingerprint: 'error ts2322: type string is not assignable',
      },
      lastErrorExcerpt: 'src/a.ts:12:5 - Type string is not assignable to number',
    });
    expect(loopFeedback.reason).toContain('npm run typecheck');
    expect(loopFeedback.feedbackPrompt).toContain('npm run typecheck');
    expect(loopFeedback.feedbackPrompt).toContain('error ts2322');
    expect(loopFeedback.feedbackPrompt).toContain('src/a.ts:12:5');

    const stopFeedback = buildImmuneSoftBlockFeedback({
      ruleId: 'shadow_unverified_stop',
      evidence: {
        citedFactIds: [],
        summary: 'unverified',
        affectedFiles: ['src/domain/a.ts', 'macos/Sources/View.swift'],
      },
      missingStacks: ['ts', 'swift'],
    });
    expect(stopFeedback.reason).toContain('TypeScript/JS');
    expect(stopFeedback.reason).toContain('Swift');
    expect(stopFeedback.feedbackPrompt).toContain('npm run typecheck / vitest');
    expect(stopFeedback.feedbackPrompt).toContain('swift test / xcodebuild');

    const tamperFeedback = buildImmuneSoftBlockFeedback({
      ruleId: 'shadow_evidence_tamper',
      evidence: {
        citedFactIds: [],
        summary: 'tamper',
        metrics: { tamperKind: 'unrelated_blast_radius' },
        affectedFiles: ['src/a.ts'],
      },
    });
    expect(tamperFeedback.reason).toContain('黑匣子安全快照');
    expect(tamperFeedback.feedbackPrompt).toContain('pre_immune_action');
  });

  it('resolves shadow_unverified_stop and shadow_subagent_unverified_claim counterfactuals cleanly', () => {
    const unverifiedTrace: ImmuneTraceRecord = {
      traceId: 'it_unv_2',
      timestamp: BASE_TS,
      sessionId: 's1',
      agent: 'codex',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: [],
        summary: 'unverified',
        affectedFiles: ['src/feature.ts'],
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    };

    // Reworking the same file -> confirmed_waste
    const reworkRes = evaluateShadowCounterfactual({
      trace: unverifiedTrace,
      subsequentFacts: [
        {
          id: 'm1',
          parentId: null,
          ts: BASE_TS + 1000,
          kind: 'action_started',
          callId: 'c1',
          tool: 'edit_file',
          category: 'mutate',
          targetPath: '/repo/src/feature.ts',
        },
        {
          id: 'm2',
          parentId: 'm1',
          ts: BASE_TS + 3200,
          kind: 'action_finished',
          callId: 'c1',
          tool: 'edit_file',
          isError: false,
          durationMs: 2200,
        },
      ],
      evaluatedAt: BASE_TS + 5000,
    });
    expect(reworkRes.status).toBe('confirmed_waste');
    expect(reworkRes.extraWastedMs).toBe(2200);

    // Passing verify on unrelated task without touching affected files -> self_recovered
    const selfRecoveredRes = evaluateShadowCounterfactual({
      trace: unverifiedTrace,
      subsequentFacts: [
        {
          id: 'p1',
          parentId: null,
          ts: BASE_TS + 1000,
          kind: 'user_prompt',
          text: '现在帮我更新另一个模块并跑测试',
        },
        {
          id: 'v1',
          parentId: null,
          ts: BASE_TS + 2000,
          kind: 'action_started',
          callId: 'c2',
          tool: 'bash',
          category: 'verify',
          command: 'npm test',
        },
        {
          id: 'v2',
          parentId: 'v1',
          ts: BASE_TS + 4000,
          kind: 'action_finished',
          callId: 'c2',
          tool: 'bash',
          isError: false,
          durationMs: 2000,
        },
      ],
      evaluatedAt: BASE_TS + 5000,
    });
    expect(selfRecoveredRes.status).toBe('self_recovered');

    const subagentTrace: ImmuneTraceRecord = {
      traceId: 'it_sub_1',
      timestamp: BASE_TS,
      sessionId: 's1',
      agent: 'codex',
      ruleId: 'shadow_subagent_unverified_claim',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: [],
        summary: 'subagent unverified',
        affectedFiles: ['src/worker/helper.ts'],
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    };

    const parentFix = evaluateShadowCounterfactual({
      trace: subagentTrace,
      subsequentFacts: [
        {
          id: 'pm1',
          parentId: null,
          ts: BASE_TS + 1000,
          kind: 'action_started',
          callId: 'pc1',
          tool: 'edit_file',
          category: 'mutate',
          targetPath: 'src/worker/helper.ts',
        },
        {
          id: 'pm2',
          parentId: 'pm1',
          ts: BASE_TS + 2500,
          kind: 'action_finished',
          callId: 'pc1',
          tool: 'edit_file',
          isError: false,
          durationMs: 1500,
        },
      ],
      evaluatedAt: BASE_TS + 4000,
    });
    expect(parentFix.status).toBe('confirmed_waste');
    expect(parentFix.extraWastedMs).toBe(1500);

    const parentVerifyPass = evaluateShadowCounterfactual({
      trace: subagentTrace,
      subsequentFacts: [
        {
          id: 'pv1',
          parentId: null,
          ts: BASE_TS + 1000,
          kind: 'action_started',
          callId: 'pc2',
          tool: 'bash',
          category: 'verify',
          command: 'npm run typecheck',
        },
        {
          id: 'pv2',
          parentId: 'pv1',
          ts: BASE_TS + 2200,
          kind: 'action_finished',
          callId: 'pc2',
          tool: 'bash',
          isError: false,
          durationMs: 1200,
        },
      ],
      evaluatedAt: BASE_TS + 4000,
    });
    expect(parentVerifyPass.status).toBe('self_recovered');
  });
});
