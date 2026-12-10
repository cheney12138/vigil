import { describe, expect, it } from 'vitest';

import {
  analyzeRunawayShellCommand,
  evaluateErrorLoopBeforeRun,
  evaluateRepeatLargeReadLedger,
  extractUnboundedCatTarget,
  normalizeShellCommandForLoop,
  recordErrorLoopOutcome,
  type ErrorLoopLedgerState,
  type LargeReadLedgerEntry,
} from '../../src/domain/index.js';

const BASE_TS = 1_765_000_000_000;
const BANNED_JARGON = [
  'Hook',
  'PreToolUse',
  'TTL',
  'Cache Cliff',
  '熔断器',
  'Playbook',
  'Harness',
  'burn',
];

function expectNoBannedJargon(text: string | undefined): void {
  expect(text).toBeDefined();
  for (const term of BANNED_JARGON) {
    expect(text!.toLowerCase()).not.toContain(term.toLowerCase());
  }
}

describe('extractUnboundedCatTarget', () => {
  it('extracts simple and quoted targets, including leading cd prefix', () => {
    expect(extractUnboundedCatTarget('cat big.log')).toBe('big.log');
    expect(extractUnboundedCatTarget('cat "logs/my app.log"')).toBe('logs/my app.log');
    expect(extractUnboundedCatTarget("cat 'logs/trace.txt'")).toBe('logs/trace.txt');
    expect(extractUnboundedCatTarget('cd /Users/dev/repo && cat -n build.log')).toBe('build.log');
  });

  it('ignores cat with narrowing pipes, redirects, heredocs, or non-cat commands', () => {
    const narrowingCmds = [
      'cat big.log | head -n 50',
      'cat big.log | tail -n 20',
      'cat big.log | sed -n "1,50p"',
      'cat big.log | awk "{print $1}"',
      'cat big.log | grep ERROR',
      'cat big.log | rg ERROR',
      'cat big.log | wc -l',
      'cat big.json | jq .items',
      'cat big.log | cut -d: -f1',
      'cat big.log | less',
      'cat big.log | more',
      'cat big.log > copy.log',
      'cat big.log >> copy.log',
      'cat <<EOF\nhello\nEOF',
      'echo "cat big.log"',
      'cat -',
      'cat',
      'cat a.log b.log',
    ];
    for (const cmd of narrowingCmds) {
      expect(extractUnboundedCatTarget(cmd)).toBeUndefined();
    }
  });
});

describe('analyzeRunawayShellCommand', () => {
  it('flags recursive grep without --exclude-dir on directories or omitted targets', () => {
    const f1 = analyzeRunawayShellCommand('grep -rn foo .');
    expect(f1).toBeDefined();
    expect(f1?.kind).toBe('runaway_grep');
    expect(f1?.ruleId).toBe('efficiency_runaway_search');
    expect(f1?.targetEncoded).toBe('grep|grep -rn foo .');
    expectNoBannedJargon(f1?.reason);

    expect(analyzeRunawayShellCommand('grep -R foo src')?.kind).toBe('runaway_grep');
    expect(analyzeRunawayShellCommand('grep --recursive foo')?.kind).toBe('runaway_grep');
    expect(analyzeRunawayShellCommand('egrep -rnI "bar" packages/')?.kind).toBe('runaway_grep');
    expect(analyzeRunawayShellCommand('env FOO=1 grep -rn foo .')?.kind).toBe('runaway_grep');
  });

  it('allows safe grep, rg, git grep, single-file grep, and quoted text', () => {
    const safeCmds = [
      'rg -n foo .',
      'git grep foo',
      'grep -n foo src/index.ts',
      'grep -rn foo src/domain/efficiency-guard.ts',
      'grep -rn --exclude-dir=.git --exclude-dir=node_modules foo .',
      'grep -rn --exclude-dir=node_modules foo .',
      'echo "grep -rn foo ."',
      'printf "%s" "find . -name *.ts"',
    ];
    for (const cmd of safeCmds) {
      expect(analyzeRunawayShellCommand(cmd)).toBeUndefined();
    }
  });

  it('flags unbounded find when hasLargeDirs is not false and allows bounded/excluded find', () => {
    const finding = analyzeRunawayShellCommand('find . -name "*.ts"');
    expect(finding).toBeDefined();
    expect(finding?.kind).toBe('runaway_find');
    expect(finding?.ruleId).toBe('efficiency_runaway_search');
    expect(finding?.targetEncoded).toBe('find|find . -name "*.ts"');
    expectNoBannedJargon(finding?.reason);

    expect(
      analyzeRunawayShellCommand('find . -name "*.ts"', { hasLargeDirs: false }),
    ).toBeUndefined();
    expect(analyzeRunawayShellCommand('find . -maxdepth 3 -name "*.ts"')).toBeUndefined();
    expect(
      analyzeRunawayShellCommand("find . -path '*/node_modules' -prune -o -name '*.ts' -print"),
    ).toBeUndefined();
    expect(
      analyzeRunawayShellCommand("find . -not -path '*/.git/*' -not -path '*/node_modules/*'"),
    ).toBeUndefined();
    expect(
      analyzeRunawayShellCommand("find . ! -path '*/node_modules/*' -name '*.ts'"),
    ).toBeUndefined();
    expect(analyzeRunawayShellCommand('rg --files')).toBeUndefined();
  });

  it('flags giant unbounded cat when targetFileSizeBytes >= 64 KB', () => {
    const finding = analyzeRunawayShellCommand('cd /repo && cat big.log', {
      targetFileSizeBytes: 148_000,
    });
    expect(finding).toBeDefined();
    expect(finding?.kind).toBe('giant_cat');
    expect(finding?.ruleId).toBe('efficiency_runaway_search');
    expect(finding?.targetEncoded).toBe('cat|big.log|148000');
    expect(finding?.savedBytes).toBe(148_000);
    expectNoBannedJargon(finding?.reason);

    expect(
      analyzeRunawayShellCommand('cat big.log', { targetFileSizeBytes: 65_535 }),
    ).toBeUndefined();
    expect(analyzeRunawayShellCommand('cat big.log')).toBeUndefined();
    expect(
      analyzeRunawayShellCommand('cat big.log | head -n 120', { targetFileSizeBytes: 500_000 }),
    ).toBeUndefined();
  });
});

describe('normalizeShellCommandForLoop', () => {
  it('strips leading cd prefix, collapses spaces, and caps length at 240 chars', () => {
    expect(normalizeShellCommandForLoop('  cd /repo/sub   &&   npm   run  test  ')).toBe(
      'npm run test',
    );
    expect(normalizeShellCommandForLoop('cd "/repo/my dir" && npx vitest run')).toBe(
      'npx vitest run',
    );
    const longCmd = `npm test ${'a'.repeat(300)}`;
    expect(normalizeShellCommandForLoop(longCmd).length).toBe(240);
  });
});

describe('evaluateRepeatLargeReadLedger', () => {
  it('allows first read, sliced read, and small file read', () => {
    const small = evaluateRepeatLargeReadLedger({
      entries: [],
      filePath: '/repo/small.ts',
      displayName: 'small.ts',
      mtimeMs: 100,
      sizeBytes: 4_000,
      isSlicedRead: false,
      nowMs: BASE_TS,
    });
    expect(small.decision).toBe('allow');
    expect(small.nextEntries).toHaveLength(0);

    const first = evaluateRepeatLargeReadLedger({
      entries: [],
      filePath: '/repo/large.ts',
      displayName: 'src/large.ts',
      mtimeMs: 100,
      sizeBytes: 24_576,
      isSlicedRead: false,
      nowMs: BASE_TS,
    });
    expect(first.decision).toBe('allow');
    expect(first.nextEntries).toHaveLength(1);

    const sliced = evaluateRepeatLargeReadLedger({
      entries: first.nextEntries,
      filePath: '/repo/large.ts',
      displayName: 'src/large.ts',
      mtimeMs: 100,
      sizeBytes: 24_576,
      isSlicedRead: true,
      nowMs: BASE_TS + 10_000,
    });
    expect(sliced.decision).toBe('allow');
    expect(sliced.nextEntries).toEqual(first.nextEntries);
  });

  it('denies repeat full read of unmodified large file and supports 60s escape hatch and file edit invalidation', () => {
    const first = evaluateRepeatLargeReadLedger({
      entries: [],
      filePath: '/repo/src/daemon.ts',
      displayName: 'src/daemon.ts',
      mtimeMs: 1_000,
      sizeBytes: 40_960,
      isSlicedRead: false,
      nowMs: BASE_TS,
    });

    const repeatDeny = evaluateRepeatLargeReadLedger({
      entries: first.nextEntries,
      filePath: '/repo/src/daemon.ts',
      displayName: 'src/daemon.ts',
      mtimeMs: 1_000,
      sizeBytes: 40_960,
      isSlicedRead: false,
      nowMs: BASE_TS + 120_000,
    });
    expect(repeatDeny.decision).toBe('deny');
    expect(repeatDeny.ruleId).toBe('efficiency_repeat_large_read');
    expect(repeatDeny.targetEncoded).toBe('daemon.ts|40960');
    expectNoBannedJargon(repeatDeny.reason);

    // Escape hatch: immediate retry within 60s is allowed and clears blockedOnceAt
    const escapeAllow = evaluateRepeatLargeReadLedger({
      entries: repeatDeny.nextEntries,
      filePath: '/repo/src/daemon.ts',
      displayName: 'src/daemon.ts',
      mtimeMs: 1_000,
      sizeBytes: 40_960,
      isSlicedRead: false,
      nowMs: BASE_TS + 140_000,
    });
    expect(escapeAllow.decision).toBe('allow');
    expect(escapeAllow.nextEntries[0]?.blockedOnceAt).toBeUndefined();

    // Modified file mtime invalidates cache and allows immediately
    const editedAllow = evaluateRepeatLargeReadLedger({
      entries: repeatDeny.nextEntries,
      filePath: '/repo/src/daemon.ts',
      displayName: 'src/daemon.ts',
      mtimeMs: 2_000,
      sizeBytes: 41_200,
      isSlicedRead: false,
      nowMs: BASE_TS + 200_000,
    });
    expect(editedAllow.decision).toBe('allow');
  });

  it('prunes expired entries after windowMs and caps ledger at 40 entries', () => {
    const entries: LargeReadLedgerEntry[] = [];
    let current = entries as readonly LargeReadLedgerEntry[];
    for (let i = 0; i < 45; i += 1) {
      const res = evaluateRepeatLargeReadLedger({
        entries: current,
        filePath: `/repo/file-${i}.ts`,
        displayName: `file-${i}.ts`,
        mtimeMs: i + 1,
        sizeBytes: 20_000,
        isSlicedRead: false,
        nowMs: BASE_TS + i * 1_000,
      });
      current = res.nextEntries;
    }
    expect(current).toHaveLength(40);
    expect(current[0]?.filePath).toBe('/repo/file-5.ts');

    const afterWindow = evaluateRepeatLargeReadLedger({
      entries: current,
      filePath: '/repo/file-44.ts',
      displayName: 'file-44.ts',
      mtimeMs: 45,
      sizeBytes: 20_000,
      isSlicedRead: false,
      nowMs: BASE_TS + 20 * 60_000,
    });
    expect(afterWindow.decision).toBe('allow');
    expect(afterWindow.nextEntries).toHaveLength(1);
  });
});

describe('evaluateErrorLoopBeforeRun & recordErrorLoopOutcome', () => {
  it('brakes on 3rd identical failure without code mutation and resets once to prevent deadlock', () => {
    let state: ErrorLoopLedgerState | undefined;

    expect(
      evaluateErrorLoopBeforeRun({ state, command: 'npm test', nowMs: BASE_TS }).decision,
    ).toBe('allow');
    state = recordErrorLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'cd /repo && npm test',
      nowMs: BASE_TS + 5_000,
    });
    expect(state.consecutiveFailures).toBe(1);

    expect(
      evaluateErrorLoopBeforeRun({ state, command: 'npm test', nowMs: BASE_TS + 10_000 }).decision,
    ).toBe('allow');
    state = recordErrorLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'npm test',
      nowMs: BASE_TS + 15_000,
    });
    expect(state.consecutiveFailures).toBe(2);

    const thirdAttempt = evaluateErrorLoopBeforeRun({
      state,
      command: 'cd /other && npm   test',
      nowMs: BASE_TS + 20_000,
    });
    expect(thirdAttempt.decision).toBe('deny');
    expect(thirdAttempt.ruleId).toBe('efficiency_error_loop_brake');
    expect(thirdAttempt.nextState.consecutiveFailures).toBe(0);
    expectNoBannedJargon(thirdAttempt.reason);

    // 4th attempt is allowed by 1-time brake escape hatch
    const fourthAttempt = evaluateErrorLoopBeforeRun({
      state: thirdAttempt.nextState,
      command: 'npm test',
      nowMs: BASE_TS + 25_000,
    });
    expect(fourthAttempt.decision).toBe('allow');
  });

  it('resets failure streak on file_mutation, shell_success, different command, or window expiry', () => {
    let state = recordErrorLoopOutcome({
      state: undefined,
      kind: 'shell_error',
      command: 'npm test',
      nowMs: BASE_TS,
    });
    state = recordErrorLoopOutcome({
      state,
      kind: 'shell_error',
      command: 'npm test',
      nowMs: BASE_TS + 10_000,
    });
    expect(state.consecutiveFailures).toBe(2);

    const afterMutation = recordErrorLoopOutcome({
      state,
      kind: 'file_mutation',
      nowMs: BASE_TS + 20_000,
    });
    expect(
      evaluateErrorLoopBeforeRun({
        state: afterMutation,
        command: 'npm test',
        nowMs: BASE_TS + 25_000,
      }).decision,
    ).toBe('allow');

    const afterSuccess = recordErrorLoopOutcome({
      state,
      kind: 'shell_success',
      nowMs: BASE_TS + 20_000,
    });
    expect(
      evaluateErrorLoopBeforeRun({
        state: afterSuccess,
        command: 'npm test',
        nowMs: BASE_TS + 25_000,
      }).decision,
    ).toBe('allow');

    expect(
      evaluateErrorLoopBeforeRun({
        state,
        command: 'npm run lint',
        nowMs: BASE_TS + 25_000,
      }).decision,
    ).toBe('allow');

    expect(
      evaluateErrorLoopBeforeRun({
        state,
        command: 'npm test',
        nowMs: BASE_TS + 6 * 60_000,
      }).decision,
    ).toBe('allow');
  });
});
