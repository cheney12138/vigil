import { describe, expect, it } from 'vitest';

import {
  HEAVY_DIR_NAMES,
  analyzeInteractiveHangCommand,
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

    expect(analyzeRunawayShellCommand('grep -R foo src')).toBeUndefined();
    expect(analyzeRunawayShellCommand('grep --recursive foo')?.kind).toBe('runaway_grep');
    expect(analyzeRunawayShellCommand('egrep -rnI "bar" packages/')).toBeUndefined();
    expect(analyzeRunawayShellCommand('env FOO=1 grep -rn foo .')?.kind).toBe('runaway_grep');
    expect(analyzeRunawayShellCommand('grep -rn foo ~')?.kind).toBe('runaway_grep');
    expect(analyzeRunawayShellCommand('grep -rn foo /')?.kind).toBe('runaway_grep');
    expect(analyzeRunawayShellCommand('grep -rn foo $HOME')?.kind).toBe('runaway_grep');
    expect(analyzeRunawayShellCommand('grep -rn --include=*.ts foo node_modules')?.kind).toBe('runaway_grep');
  });

  it('allows safe grep, rg, git grep, single-file grep, and quoted text', () => {
    const safeCmds = [
      'rg -n foo .',
      'git grep foo',
      'grep -n foo src/index.ts',
      'grep -rn foo src/domain/efficiency-guard.ts',
      'grep -rn --exclude-dir=.git --exclude-dir=node_modules foo .',
      'grep -rn --exclude-dir=node_modules foo .',
      'grep -rl "enum CommonOrderTaskTypeEnum" --include=*.java .',
      'grep -rn "struct CacheWarmth|enum State" macos/ src/',
      'echo "grep -rn foo ."',
      'printf "%s" "find . -name *.ts"',
    ];
    for (const cmd of safeCmds) {
      expect(analyzeRunawayShellCommand(cmd)).toBeUndefined();
    }
  });

  it('flags unbounded find when hasLargeDirs is not false and allows bounded/excluded find', () => {
    const finding = analyzeRunawayShellCommand('find . -type f');
    expect(finding).toBeDefined();
    expect(finding?.kind).toBe('runaway_find');
    expect(finding?.ruleId).toBe('efficiency_runaway_search');
    expect(finding?.targetEncoded).toBe('find|find . -type f');
    expectNoBannedJargon(finding?.reason);

    expect(
      analyzeRunawayShellCommand('find . -type f', { hasLargeDirs: false }),
    ).toBeUndefined();
    expect(analyzeRunawayShellCommand('find . -name "*.ts"')).toBeUndefined();
    expect(analyzeRunawayShellCommand('find . -maxdepth 3 -name "*.ts"')).toBeUndefined();
    expect(analyzeRunawayShellCommand("find src packages extensions -type f \\( -name '*.ts' \\)")).toBeUndefined();
    expect(analyzeRunawayShellCommand('find macos/Sources/AgentPulseNotch -type f')).toBeUndefined();
    expect(analyzeRunawayShellCommand('find Sources Packages/GlanceCore Tools docs/adr -type f')).toBeUndefined();
    expect(analyzeRunawayShellCommand("find target -name 'EntranceInfoV2.class'")).toBeUndefined();
    expect(analyzeRunawayShellCommand("find dist -name '*.js'")).toBeUndefined();
    expect(analyzeRunawayShellCommand('find ~ -name "*.ts"')?.kind).toBe('runaway_find');
    expect(analyzeRunawayShellCommand('find / -name "foo"')?.kind).toBe('runaway_find');
    expect(analyzeRunawayShellCommand('find $HOME -type f')?.kind).toBe('runaway_find');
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

describe('efficiency_runaway_search 校准（重目录精准判断与文案修正）', () => {
  it('导出完整 HEAVY_DIR_NAMES 且识别 target / .build / DerivedData / dist / vendor / .venv 等排除参数', () => {
    expect(HEAVY_DIR_NAMES).toEqual(
      expect.arrayContaining([
        'node_modules',
        '.git',
        'target',
        'DerivedData',
        '.build',
        'dist',
        'build',
        'vendor',
        '.venv',
        'venv',
        '__pycache__',
        '.next',
        'Pods',
      ]),
    );

    expect(analyzeRunawayShellCommand("find . -not -path '*/target/*' -name '*.rs'")).toBeUndefined();
    expect(analyzeRunawayShellCommand("find . ! -path '*/.build/*' -name '*.swift'")).toBeUndefined();
    expect(analyzeRunawayShellCommand("find . -not -path '*/DerivedData/*'")).toBeUndefined();
    expect(analyzeRunawayShellCommand('grep -rn --exclude-dir=.git foo .')).toBeUndefined();
    expect(analyzeRunawayShellCommand('grep -rn --exclude-dir=node_modules foo .')).toBeUndefined();
    expect(analyzeRunawayShellCommand('grep -rn --exclude-dir=target foo .')?.kind).toBe('runaway_grep');
    expect(analyzeRunawayShellCommand('grep -rn --exclude-dir=.build foo .')?.kind).toBe('runaway_grep');
    expect(analyzeRunawayShellCommand('grep -rn foo .', { hasLargeDirs: false })).toBeUndefined();
  });

  it('放行单文件、浅层单层通配符与单包 node_modules 定向路径，仍拦顶层重目录并给出 rg -u 提示', () => {
    expect(analyzeRunawayShellCommand('find macos/Sources/foo.swift')).toBeUndefined();
    expect(analyzeRunawayShellCommand('grep -rn foo src/*.ts')).toBeUndefined();
    expect(analyzeRunawayShellCommand('find macos/Sources/*.swift')).toBeUndefined();
    expect(analyzeRunawayShellCommand('find node_modules/vitest -name "*.js"')).toBeUndefined();
    expect(analyzeRunawayShellCommand('grep -rn foo node_modules/@agentpulse/policy/src')).toBeUndefined();

    const nmFinding = analyzeRunawayShellCommand('find node_modules -name "*.js"');
    expect(nmFinding?.kind).toBe('runaway_find');
    expect(nmFinding?.reason).toContain('rg -u');
    expectNoBannedJargon(nmFinding?.reason);

    const buildFinding = analyzeRunawayShellCommand('grep -rn foo .build');
    expect(buildFinding?.kind).toBe('runaway_grep');
    expect(buildFinding?.reason).toContain('rg -u');
    expectNoBannedJargon(buildFinding?.reason);

    // node_modules/@types 仍是整个 scope 目录，不算单包
    expect(analyzeRunawayShellCommand('find node_modules/@types -name "*.d.ts"')?.kind).toBe('runaway_find');
  });

  it('支持 hasHeavyDirInTarget 逐目标物理校验与 cd <dir> effectiveRelativeCwd 追踪', () => {
    const sawCalls: Array<{ targetRoot: string; effectiveRelativeCwd: string | undefined }> = [];
    const hasHeavyDirInTarget = (targetRoot: string, effectiveRelativeCwd?: string): boolean => {
      sawCalls.push({ targetRoot, effectiveRelativeCwd });
      if (targetRoot === '.' && effectiveRelativeCwd === undefined) return true;
      return false;
    };

    expect(analyzeRunawayShellCommand('find src -type f', { hasHeavyDirInTarget })).toBeUndefined();
    expect(analyzeRunawayShellCommand('grep -rn foo macos/Sources', { hasHeavyDirInTarget })).toBeUndefined();
    expect(
      analyzeRunawayShellCommand('cd macos/Sources && find . -type f', { hasHeavyDirInTarget }),
    ).toBeUndefined();
    expect(sawCalls).toContainEqual({ targetRoot: '.', effectiveRelativeCwd: 'macos/Sources' });

    const rootFinding = analyzeRunawayShellCommand('find . -type f', { hasHeavyDirInTarget });
    expect(rootFinding?.kind).toBe('runaway_find');
  });
});

describe('analyzeInteractiveHangCommand（Watch / 流式日志 / 裸 REPL 防挂死）', () => {
  it('拦截默认 Watch 模式 vitest 与显式 --watch/--watchAll，放行单次运行与后台命令', () => {
    const blockedWatch = [
      'vitest',
      'npx vitest',
      'pnpm vitest',
      'pnpm exec vitest',
      'yarn vitest',
      'bunx vitest',
      'npm exec -- vitest',
      './node_modules/.bin/vitest',
      'npx vitest --watch',
      'jest --watch',
      'jest --watchAll',
      'tsc --watch',
      'tsc -w',
      'vite --watch',
      'webpack --watch',
      'esbuild src/index.ts --watch',
      'rollup -c -w',
      'nodemon server.js',
      'tsx watch src/index.ts',
      'cargo watch -x test',
    ];
    for (const cmd of blockedWatch) {
      const hit = analyzeInteractiveHangCommand(cmd);
      expect(hit, cmd).toBeDefined();
      expect(hit?.kind).toBe('interactive_hang');
      expect(hit?.ruleId).toBe('efficiency_interactive_hang');
      expectNoBannedJargon(hit?.reason);
    }

    const allowedWatch = [
      'npx vitest run',
      'vitest --run',
      'vitest bench',
      'vitest list',
      'vitest typecheck',
      'vitest related src/foo.ts',
      'vitest --version',
      'vitest -v',
      'vitest --help',
      'vitest -h',
      'CI=1 npx vitest',
      'CI=true pnpm vitest',
      'VITEST_RUN=1 yarn vitest',
      'npx vitest --watch=false',
      'npx vitest --no-watch',
      'jest --watch=false',
      'jest --watchAll=false',
      'jest -w 4',
      'npx vitest &',
      'nohup npx vitest',
      'timeout 30 npx vitest',
      'gtimeout 30s npx vitest',
      'tmux new-session -d "npx vitest"',
      'screen -dmS test npx vitest',
    ];
    for (const cmd of allowedWatch) {
      expect(analyzeInteractiveHangCommand(cmd), cmd).toBeUndefined();
    }

    expect(analyzeInteractiveHangCommand('npx vitest', { isBackground: true })).toBeUndefined();
  });

  it('hardens heredoc wrappers, comment apostrophes, wrapper/cmdsub recursion, excludes, maxdepth, npm/pnpm/yarn test --watch, stderr-only cat, and docker/kubectl flags', () => {
    // 1. Executable heredoc wrapper
    expect(
      analyzeRunawayShellCommand('timeout 10 bash <<EOF\ngrep -r foo .\nEOF')?.kind,
    ).toBe('runaway_grep');

    // 2. Comment apostrophe must not swallow following command
    expect(
      analyzeInteractiveHangCommand("echo ok # don't wait\ntail -f app.log")?.kind,
    ).toBe('interactive_hang');

    // 3. Wrapper / command substitution recursion
    expect(analyzeRunawayShellCommand("bash -c 'grep -r foo .'")).toMatchObject({
      kind: 'runaway_grep',
    });
    expect(analyzeRunawayShellCommand('echo "$(grep -r foo .)"')).toMatchObject({
      kind: 'runaway_grep',
    });

    // 4. grep --exclude-dir requires .git or node_modules (exact match, not dist/my_dist_backup)
    expect(analyzeRunawayShellCommand('grep -r TODO . --exclude-dir=dist')?.kind).toBe(
      'runaway_grep',
    );
    expect(analyzeRunawayShellCommand('grep -r TODO . --exclude-dir=my_dist_backup')?.kind).toBe(
      'runaway_grep',
    );
    expect(
      analyzeRunawayShellCommand('grep -r TODO . --exclude-dir={.git,node_modules}'),
    ).toBeUndefined();

    // 5. find requires bounded maxdepth (<= 6) or real heavy-dir exclusion (not just .git alone or maxdepth 99)
    expect(
      analyzeRunawayShellCommand("find . -not -path '*/.git/*' -name '*.ts'")?.kind,
    ).toBe('runaway_find');
    expect(analyzeRunawayShellCommand('find . -maxdepth 99 -name "*.ts"')?.kind).toBe(
      'runaway_find',
    );
    expect(analyzeRunawayShellCommand('find . -maxdepth 6 -name "*.ts"')).toBeUndefined();

    // 6. Package-manager `test` watch invocations
    expect(analyzeInteractiveHangCommand('npm test -- --watch')?.kind).toBe('interactive_hang');
    expect(analyzeInteractiveHangCommand('pnpm test --watch')?.kind).toBe('interactive_hang');
    expect(analyzeInteractiveHangCommand('yarn test --watch')?.kind).toBe('interactive_hang');
    expect(analyzeInteractiveHangCommand('npm test -- --watch=false')).toBeUndefined();

    // 7. Stderr-only redirect 2>/dev/null does NOT disqualify unbounded cat
    expect(extractUnboundedCatTarget('cat huge.log 2>/dev/null')).toBe('huge.log');
    expect(extractUnboundedCatTarget('cat huge.log > out.log')).toBeUndefined();

    // 8. docker/kubectl global value flags before `logs -f`
    expect(analyzeInteractiveHangCommand('docker -c prod logs -f app')?.kind).toBe(
      'interactive_hang',
    );
    expect(analyzeInteractiveHangCommand('docker --config /etc/docker logs -f app')?.kind).toBe(
      'interactive_hang',
    );
    expect(analyzeInteractiveHangCommand('kubectl --as admin logs -f pod-1')?.kind).toBe(
      'interactive_hang',
    );
  });

  it('拦截流式日志跟踪 tail -f / kubectl logs -f / docker logs -f / journalctl -f，放行一次性读取', () => {
    const blockedLogs = [
      'tail -f app.log',
      'tail -F app.log',
      'tail --follow app.log',
      'tail -fn 100 app.log',
      'tail -nf 50 app.log',
      'tail -f100 app.log',
      'kubectl logs -f my-pod',
      'kubectl -n default logs my-pod --follow',
      'docker logs -f my-container',
      'podman logs --follow my-container',
      'journalctl -f',
      'journalctl -u nginx --follow',
    ];
    for (const cmd of blockedLogs) {
      const hit = analyzeInteractiveHangCommand(cmd);
      expect(hit, cmd).toBeDefined();
      expect(hit?.kind).toBe('interactive_hang');
      expect(hit?.ruleId).toBe('efficiency_interactive_hang');
    }

    const allowedLogs = [
      'tail -n 100 app.log',
      'kubectl logs --tail=100 my-pod',
      'docker logs --tail 50 my-container',
      'journalctl -n 100 --no-pager',
      'tail -f app.log &',
      'timeout 5 tail -f app.log',
      'echo "tail -f app.log"',
    ];
    for (const cmd of allowedLogs) {
      expect(analyzeInteractiveHangCommand(cmd), cmd).toBeUndefined();
    }
  });

  it('拦截裸交互式 REPL，放行管道输入、重定向、执行参数与完整 sqlite3/redis-cli 命令', () => {
    const blockedRepls = [
      'python',
      'python3',
      'python3 2>/dev/null',
      'node',
      'irb',
      'psql',
      'psql mydb',
      'mysql -u root',
      'redis-cli',
      'redis-cli -h 127.0.0.1 -p 6379 -n 0 -a secret',
      'sqlite3',
      'sqlite3 dev.db',
      'mongo',
      'mongosh',
      'mongosh mongodb://localhost:27017/app',
    ];
    for (const cmd of blockedRepls) {
      const hit = analyzeInteractiveHangCommand(cmd);
      expect(hit, cmd).toBeDefined();
      expect(hit?.kind).toBe('interactive_hang');
      expect(hit?.ruleId).toBe('efficiency_interactive_hang');
    }

    const allowedRepls = [
      'echo "print(1)" | python3',
      'python3 < script.py',
      "python3 - <<'EOF'\nprint(1)\nEOF",
      'node <<< "console.log(1)"',
      'python3 -c "print(1)"',
      'python3 -m pytest',
      'python3 scripts/check.py',
      'node -e "console.log(1)"',
      'node -p "1+1"',
      'node dist/index.js',
      'irb -e "puts 1"',
      'irb script.rb',
      'sqlite3 dev.db "SELECT 1"',
      'sqlite3 dev.db < schema.sql',
      'redis-cli PING',
      'redis-cli -h 127.0.0.1 -p 6379 GET foo',
      'psql mydb -c "SELECT 1"',
      'psql -f init.sql',
      'mysql -u root -e "SHOW DATABASES;"',
      'mongosh --eval "db.runCommand({ ping: 1 })"',
      'mongosh seed.js',
    ];
    for (const cmd of allowedRepls) {
      expect(analyzeInteractiveHangCommand(cmd), cmd).toBeUndefined();
    }
  });
});
