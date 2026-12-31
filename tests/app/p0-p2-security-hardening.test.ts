import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import { UnixSocketServer } from '../../src/adapters/ipc/index.js';
import { upsertProjectFileHintSync } from '../../src/adapters/managed-artifacts/fs-file-hint-store.js';
import { handleAgyPreToolUse } from '../../src/app/agy-hook.js';
import { handleClaudeHook } from '../../src/app/claude-hook.js';
import { handleCodexHook } from '../../src/app/codex-hook.js';
import { handleCopilotHook } from '../../src/app/copilot-hook.js';
import { InteractionBroker } from '../../src/app/daemon/interaction-broker.js';
import { evaluateFileHintPreToolGuard } from '../../src/app/file-hint-runtime-guard.js';
import {
  evaluateCommandPreToolGuard,
  runUnifiedPreToolPipeline,
} from '../../src/app/hooks/unified-hook-pipeline.js';
import {
  recordCodeRedlineStopViolationSync,
  runImmuneShadowStopHook,
} from '../../src/app/immune-shadow-hook.js';
import {
  evaluateFileMutationPreToolGuard,
  extractShellWriteTargetsForProtectPath,
} from '../../src/app/policy-pretool-guard.js';
import type { InteractionRequest, InteractionResponse } from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-p0p2-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function createBroker() {
  return new InteractionBroker({
    findSession: () => undefined,
    getSessionByKey: () => undefined,
    onSessionUpdated: () => undefined,
    broadcast: () => undefined,
    now: () => 1_700_000_000_000,
    log: () => undefined,
  });
}

function makeGitRepoWithSkillAndRule(root: string, ruleId = 'rule-shared'): {
  homeDir: string;
  stateDir: string;
  repoDir: string;
  configPath: string;
} {
  const homeDir = path.join(root, 'home');
  const stateDir = path.join(homeDir, '.agentpulse', 'guard-state');
  const repoDir = path.join(root, 'repo');
  const configPath = path.join(homeDir, '.agentpulse', 'guard-config.json');
  mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  mkdirSync(path.join(repoDir, '.agentpulse'), { recursive: true });
  mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({
      runtimeGuardrailHintsEnabled: true,
      dangerousCommandGuardEnabled: true,
      gitPushAndReleaseGuardEnabled: true,
      headlessGitGuardEnabled: true,
      preventRunawayCommandEnabled: true,
      preventInteractiveHangEnabled: true,
      secretGuardEnabled: true,
    }),
    'utf8',
  );
  upsertProjectFileHintSync(
    repoDir,
    {
      id: ruleId,
      assetId: `asset-${ruleId}`,
      title: '共享提示',
      category: 'engineering_redline',
      files: ['src/**/*.ts'],
      reminder: '注意检查类型与测试',
      enabled: true,
      createdAt: 1000,
      updatedAt: 2000,
    },
    { homeDir },
  );
  return { homeDir, stateDir, repoDir, configPath };
}

describe('1. IPC Contract: matchedCommandSpans, prePushInlineMutation, policyRuleSources', () => {
  it('preserves valid fields and strips malformed values on interaction_request', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'ipc.sock');
    const captured: InteractionRequest[] = [];
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onInteractionRequest: async (req): Promise<InteractionResponse> => {
        captured.push(req);
        return { requestId: req.requestId, action: 'allow' };
      },
    });
    cleanups.push(() => server.stop());

    const sendRaw = (request: Record<string, unknown>) =>
      new Promise<void>((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        socket.on('connect', () => {
          socket.write(`${JSON.stringify({ type: 'interaction_request', request })}\n`);
        });
        socket.on('data', () => {
          socket.end();
          resolve();
        });
        socket.on('error', reject);
      });

    await sendRaw({
      requestId: 'req-valid',
      kind: 'permission',
      toolName: 'Bash',
      command: 'echo x > a.ts && git push origin feat/x',
      matchedCommandSpans: [
        { start: 0, end: 14 },
        { start: 20, end: 10 }, // invalid: end <= start
        { start: -1, end: 5 }, // invalid: negative
      ],
      prePushInlineMutation: {
        matched: true,
        kind: 'shell_redirect_write',
        summary: 'echo x > a.ts',
      },
      policyRuleSources: ['security_guard', 'command_guard', '', 'command_guard'],
    });

    await sendRaw({
      requestId: 'req-malformed',
      kind: 'permission',
      toolName: 'Bash',
      matchedCommandSpans: 'nope',
      prePushInlineMutation: { matched: 'yes', kind: '' },
      policyRuleSources: [123, '   '],
    });

    expect(captured).toHaveLength(2);
    expect(captured[0]?.matchedCommandSpans).toEqual([{ start: 0, end: 14 }]);
    expect(captured[0]?.prePushInlineMutation).toEqual({
      matched: true,
      kind: 'shell_redirect_write',
      summary: 'echo x > a.ts',
    });
    expect(captured[0]?.policyRuleSources).toEqual(['security_guard', 'command_guard']);

    expect(captured[1]?.matchedCommandSpans).toBeUndefined();
    expect(captured[1]?.prePushInlineMutation).toBeUndefined();
    expect(captured[1]?.policyRuleSources).toBeUndefined();
  });
});

describe('2. InteractionBroker: always_allow security & scoped command_guard keys', () => {
  it('refuses always_allow for security_guard, immune_guard (even in policyRuleSources), and prePushInlineMutation', async () => {
    const broker = createBroker();

    const cases: InteractionRequest[] = [
      {
        requestId: 'sec-primary',
        kind: 'permission',
        origin: 'vigil_policy_hook',
        policyRuleSource: 'security_guard',
        policyRuleLabel: 'secret_exfil_guard',
        agentType: 'claude-code',
        sessionId: 's-deny-always',
        cwd: '/work/repo',
        projectName: 'repo',
        toolName: 'Bash',
        command: 'cat .env',
        brief: {
          riskLevel: 'medium',
          headline: '读取环境变量',
          factors: [],
          targets: ['.env'],
          riskHighlights: [],
          reversibility: 'read_only',
          reversibilityReason: '',
        },
        createdAt: 1,
        expiresAt: 0,
      },
      {
        requestId: 'immune-secondary',
        kind: 'permission',
        origin: 'vigil_policy_hook',
        policyRuleSource: 'command_guard',
        policyRuleSources: ['command_guard', 'immune_guard'],
        policyRuleLabel: 'confirm-edit',
        agentType: 'claude-code',
        sessionId: 's-deny-always',
        cwd: '/work/repo',
        projectName: 'repo',
        toolName: 'Bash',
        command: 'node script.js',
        brief: {
          riskLevel: 'medium',
          headline: '运行脚本',
          factors: [],
          targets: [],
          riskHighlights: [],
          reversibility: 'reversible',
          reversibilityReason: '',
        },
        createdAt: 2,
        expiresAt: 0,
      },
      {
        requestId: 'pre-push-mut',
        kind: 'permission',
        origin: 'vigil_policy_hook',
        policyRuleSource: 'headless_git',
        policyRuleLabel: '无窗防乱推护栏',
        prePushInlineMutation: {
          matched: true,
          kind: 'shell_redirect_write',
          summary: 'echo x > a.ts',
        },
        agentType: 'claude-code',
        sessionId: 's-deny-always',
        cwd: '/work/repo',
        projectName: 'repo',
        toolName: 'Bash',
        command: 'git push origin feat/ok',
        brief: {
          riskLevel: 'medium',
          headline: '推送代码',
          factors: [],
          targets: [],
          riskHighlights: [],
          reversibility: 'remote_write',
          reversibilityReason: '',
        },
        createdAt: 3,
        expiresAt: 0,
      },
    ];

    for (const req of cases) {
      const p = broker.enqueue(req);
      broker.handleResponse({ requestId: req.requestId, action: 'always_allow' });
      const res = await p;
      expect(res.action).toBe('allow');
    }
    expect(broker.getApprovalAuditSnapshot().activeRules).toHaveLength(0);
  });

  it('never lets policy_gate:git_push always_allow auto-allow main, --delete, :ref, --force, or --mirror', async () => {
    const broker = createBroker();
    const baseReq: Omit<InteractionRequest, 'requestId' | 'command'> = {
      kind: 'permission',
      origin: 'vigil_policy_hook',
      policyRuleSource: 'headless_git',
      policyRuleLabel: '无窗防乱推护栏',
      agentType: 'claude-code',
      sessionId: 's-git-push',
      cwd: '/work/repo',
      projectName: 'repo',
      toolName: 'Bash',
      createdAt: 1,
      expiresAt: 0,
    };

    const safeP = broker.enqueue({
      ...baseReq,
      requestId: 'push-safe',
      command: 'git push origin feat/safe',
    });
    broker.handleResponse({ requestId: 'push-safe', action: 'always_allow' });
    expect((await safeP).action).toBe('always_allow');

    // Same safe push SHOULD auto-allow
    const safeAgain = await broker.handleRequest(
      { ...baseReq, requestId: 'push-safe-2', command: 'git push origin feat/other' },
      { hasSubscribers: true },
    );
    expect(safeAgain.action).toBe('allow');
    expect(safeAgain.reason).toContain('始终允许');

    const riskyCommands = [
      'git push origin main',
      'git push --delete origin release',
      'git push origin :release',
      'git push --force origin feat/safe',
      'git push --mirror origin',
    ];
    for (let i = 0; i < riskyCommands.length; i += 1) {
      const cmd = riskyCommands[i]!;
      let settled = false;
      const p = broker
        .handleRequest(
          {
            ...baseReq,
            requestId: `push-risky-${i}`,
            command: cmd,
            brief: {
              riskLevel: 'medium', // even if caller supplies stale medium brief!
              headline: '推送代码',
              factors: [],
              targets: [],
              riskHighlights: [],
              reversibility: 'remote_write',
              reversibilityReason: '',
            },
          },
          { hasSubscribers: true },
        )
        .then((res) => {
          settled = true;
          return res;
        });
      await Promise.resolve();
      expect(settled, `Expected ${cmd} NOT to be auto-allowed`).toBe(false);
      broker.handleResponse({ requestId: `push-risky-${i}`, action: 'deny', reason: 'blocked' });
      expect((await p).action).toBe('deny');
    }
  });

  it('scopes policy_gate:command_guard keys by originScope + ruleId + reason/cwd hash', async () => {
    const broker = createBroker();
    const globalReq: InteractionRequest = {
      requestId: 'cg-global',
      kind: 'permission',
      origin: 'vigil_policy_hook',
      policyRuleSource: 'command_guard',
      policyRuleOriginScope: 'global',
      policyRuleLabel: 'confirm-deploy',
      reason: '全局部署审批',
      agentType: 'claude-code',
      sessionId: 's-cg-scope',
      cwd: '/work/repo-a',
      projectName: 'repo-a',
      toolName: 'Bash',
      command: 'deploy staging',
      createdAt: 1,
      expiresAt: 0,
    };
    const p1 = broker.enqueue(globalReq);
    broker.handleResponse({ requestId: 'cg-global', action: 'always_allow' });
    await p1;

    const rules = broker.getApprovalAuditSnapshot().activeRules;
    expect(rules).toHaveLength(1);
    expect(rules[0]?.pattern).toMatch(/^policy_gate:command_guard:global:confirm-deploy:[0-9a-f]{8}$/);

    // Different scope with the SAME rule label must NOT auto-allow!
    let repoSettled = false;
    const repoReq: InteractionRequest = {
      ...globalReq,
      requestId: 'cg-repo',
      policyRuleOriginScope: 'repo',
      reason: '仓库部署审批',
    };
    const p2 = broker.handleRequest(repoReq, { hasSubscribers: true }).then((res) => {
      repoSettled = true;
      return res;
    });
    await Promise.resolve();
    expect(repoSettled).toBe(false);
    broker.handleResponse({ requestId: 'cg-repo', action: 'deny' });
    await p2;
  });
});

describe('3. unified-hook-pipeline: pre-push deny priority, highlights, efficiency, sandbox escape', () => {
  it('hard-denies pre_push_inline_mutation_split BEFORE commandGuards confirm and dangerous_command confirm', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-git-push',
          pattern: '\\bgit\\s+push\\b',
          action: 'confirm',
          reason: '推送前人工确认',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };
    const result = evaluateCommandPreToolGuard(
      {
        agent: 'claude-code',
        rawCwd: env.repoDir,
        canonicalProjectRoot: env.repoDir,
        sessionId: 's-inline',
        toolName: 'Bash',
        toolInput: {},
        command: 'echo "oops" > src/a.ts && git push origin feat/x',
        homeDir: env.homeDir,
        guardConfigPath: env.configPath,
        policy,
        nowMs: 1_000,
        isHeadless: true,
        dangerousCommandGuardEnabled: true,
        gitPushAndReleaseGuardEnabled: true,
      },
      { checkHeadlessGit: true, checkDangerousCommand: true },
    );
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('pre_push_inline_mutation_split');
    expect(result.prePushInlineMutation?.matched).toBe(true);
  });

  it('hard-denies pre_push_inline_mutation_split when git_push_release hits merge_master (direct push to master/main)', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    const cmd =
      'git checkout -q -b test/hook-verify && echo "hook test $(date +%s)" >> README.md && git add README.md && git commit -q -m "chore: hook verify test" && git fetch -q origin master && git rebase -q origin/master && git push origin test/hook-verify:master 2>&1';
    const res = runUnifiedPreToolPipeline(
      {
        agent: 'codex',
        cwd: env.repoDir,
        sessionId: 's-codex-merge-master',
        toolName: 'Bash',
        toolInput: { command: cmd },
        command: cmd,
        homeDir: env.homeDir,
        guardConfigPath: env.configPath,
        nowMs: 1_500,
        isHeadless: false,
        dangerousCommandGuardEnabled: true,
        gitPushAndReleaseGuardEnabled: true,
      },
      {
        fileHintsMode: 'sync',
        checkHeadlessGit: false,
        checkDangerousCommand: true,
        evaluateEfficiency: true,
      },
    );
    expect(res.decision).toBe('deny');
    expect(res.denyRuleId).toBe('pre_push_inline_mutation_split');
    expect(res.pendingConfirmations).toEqual([]);
  });

  it('collects all policyRuleSources by priority and emits matchedCommandSpans + prePushInlineMutation', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-force-push',
          pattern: 'git\\s+push\\s+--force',
          action: 'confirm',
          reason: '确认强推',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };
    const res = runUnifiedPreToolPipeline(
      {
        agent: 'claude-code',
        cwd: env.repoDir,
        sessionId: 's-prio',
        toolName: 'Bash',
        toolInput: { command: 'git push --force origin feat/x' },
        command: 'git push --force origin feat/x',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        guardConfigPath: env.configPath,
        policy,
        isHeadless: true,
      },
      { checkHeadlessGit: true, checkDangerousCommand: true },
    );
    expect(res.decision).toBe('confirm');
    const confirm = res.pendingConfirmations[0]!;
    expect(confirm.kind).toBe('dangerous_command');
    expect('policyRuleSources' in confirm && confirm.policyRuleSources).toEqual([
      'dangerous_command',
      'command_guard',
      'git_push_release',
      'headless_git',
    ]);
    expect(
      'matchedCommandSpans' in confirm && (confirm.matchedCommandSpans?.length ?? 0) > 0,
    ).toBe(true);
    expect('prePushInlineMutation' in confirm && confirm.prePushInlineMutation?.matched).toBe(false);
  });

  it('still runs efficiencyGuard hard-deny even when commandGuards decision is confirm', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-tail',
          pattern: '\\btail\\b',
          action: 'confirm',
          reason: '确认执行',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };
    const res = runUnifiedPreToolPipeline(
      {
        agent: 'claude-code',
        cwd: env.repoDir,
        sessionId: 's-eff',
        toolName: 'Bash',
        toolInput: { command: 'tail -f app.log' },
        command: 'tail -f app.log',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        guardConfigPath: env.configPath,
        policy,
        preventInteractiveHangEnabled: true,
        isHeadless: false,
      },
      { checkDangerousCommand: false, evaluateEfficiency: true },
    );
    expect(res.decision).toBe('deny');
    expect(res.denySource).toBe('efficiency_guard');
  });

  it('enqueues confirmation for interactive sandboxEscapeRequested when dangerous guard is enabled', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    const emptyPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      codeRules: [],
      deliveryContracts: [],
    };
    const res = runUnifiedPreToolPipeline(
      {
        agent: 'claude-code',
        cwd: env.repoDir,
        sessionId: 's-esc',
        toolName: 'Bash',
        toolInput: { command: 'echo hello', dangerouslyDisableSandbox: true },
        command: 'echo hello',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        guardConfigPath: env.configPath,
        policy: emptyPolicy,
        dangerousCommandGuardEnabled: true,
        isHeadless: false,
      },
      { checkDangerousCommand: true },
    );
    expect(res.decision).toBe('confirm');
    expect(res.sandboxEscapeRequested).toBe(true);
    expect(res.requiresSafetyCheckpoint).toBe(true);
  });

  it('defers file-hint delivery marking when pipeline denies or confirms', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    const protectPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      codeRules: [
        {
          id: 'protect-src',
          files: ['src/blocked.ts'],
          protectPath: true,
          severity: 'red',
          reason: '受保护文件',
        },
      ],
      deliveryContracts: [],
    };
    const confirmPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-echo',
          pattern: 'echo',
          action: 'confirm',
          reason: 'confirm',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };

    // Denied call must not mark hint delivered
    const denied = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 's-hint-defer',
      toolName: 'edit_file',
      toolInput: { file_path: 'src/blocked.ts', content: 'x' },
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      guardConfigPath: env.configPath,
      policy: protectPolicy,
      isHeadless: false,
    });
    expect(denied.decision).toBe('deny');

    // Confirmed call must not mark hint delivered
    const confirmed = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 's-hint-defer',
      toolName: 'Bash',
      toolInput: { command: 'echo src/app.ts' },
      command: 'echo src/app.ts',
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      guardConfigPath: env.configPath,
      policy: confirmPolicy,
      isHeadless: false,
    });
    expect(confirmed.decision).toBe('confirm');

    // Subsequent allowed read MUST still match the hint!
    const hint = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 's-hint-defer',
      cwd: env.repoDir,
      toolName: 'read_file',
      toolInput: { file_path: 'src/app.ts' },
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      guardConfigPath: env.configPath,
    });
    expect(hint.matched).toBe(true);
  });
});

describe('4. Per-agent hooks: fallback_native safety, codex persistence, copilot & agy', () => {
  it('claude-hook unwraps array commands / CommandLine and never returns allow after fallback_native', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    mkdirSync(path.join(env.repoDir, '.agentpulse', 'skills', 'verify'), { recursive: true });
    writeFileSync(
      path.join(env.repoDir, '.agentpulse', 'skills', 'verify', 'SKILL.md'),
      [
        '---',
        'slug: verify',
        'title: Verify',
        'deliveryGateEnabled: true',
        'matchFiles:',
        '  - "src/**/*.ts"',
        '---',
        'run verify',
      ].join('\n'),
      'utf8',
    );
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-commit',
          pattern: 'git\\s+commit',
          action: 'confirm',
          reason: '提交需确认',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };
    const seen: InteractionRequest[] = [];
    const res = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-fallback-1',
        cwd: env.repoDir,
        tool_name: 'Bash',
        tool_input: { CommandLine: ['zsh', '-lc', 'git commit -m "test"'] },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        guardConfigPath: env.configPath,
        policy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          seen.push(req);
          if (req.policyRuleSource === 'command_guard') {
            return { requestId: req.requestId, action: 'fallback_native' };
          }
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[0]?.command).toBe('git commit -m "test"');
    expect(seen[0]?.policyRuleSources).toContain('command_guard');
    expect(seen[0]?.matchedCommandSpans?.length ?? 0).toBeGreaterThan(0);
    expect(
      (res.stdoutJson as { hookSpecificOutput?: { permissionDecision?: string } } | undefined)
        ?.hookSpecificOutput?.permissionDecision,
    ).toBeUndefined();
  });

  it('codex-hook does NOT persist permanent prefix rule on Vigil command_guard always_allow', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    const rulesPath = path.join(dir, 'codex-default.rules');
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-deploy',
          pattern: '\\bdeploy\\b',
          action: 'confirm',
          reason: '部署需审批',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };
    const res = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-no-persist',
        cwd: env.repoDir,
        tool_name: 'shell_command',
        tool_input: { command: 'deploy staging' },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        guardConfigPath: env.configPath,
        rulesPath,
        policy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );
    expect(res.stdoutJson).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'allow' },
    });
    expect(existsSync(rulesPath)).toBe(false);
  });

  it('copilot-hook enables checkDangerousCommand and runs immune stop hook on stop event', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    const emptyPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      codeRules: [],
      deliveryContracts: [],
    };
    const dangerousRes = await handleCopilotHook(
      {
        toolName: 'bash',
        toolArgs: { command: 'rm -rf /tmp/nonexistent-test-dir && git push --force origin main' },
        cwd: env.repoDir,
        sessionId: 'cp-danger',
      },
      {
        eventName: 'preToolUse',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        guardConfigPath: env.configPath,
        policy: emptyPolicy,
        dangerousCommandGuardEnabled: true,
        sendBeacon: () => undefined,
      },
    );
    expect(dangerousRes.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
    });

    const stopRes = await handleCopilotHook(
      { cwd: env.repoDir, sessionId: 'cp-stop' },
      {
        eventName: 'stop',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        guardConfigPath: env.configPath,
        sendBeacon: () => undefined,
      },
    );
    expect(stopRes).toBeDefined();
  });

  it('agy-hook matches Bash/Shell case-insensitively', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'deny-echo',
          pattern: 'secret-cmd',
          action: 'deny',
          reason: '禁止',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };
    for (const toolName of ['Bash', 'bash', 'Shell', 'shell']) {
      const res = await handleAgyPreToolUse(
        {
          tool_call: {
            name: toolName,
            args: { command: 'secret-cmd' },
          },
          cwd: env.repoDir,
        },
        {
          homeDir: env.homeDir,
          guardStateDir: env.stateDir,
          guardConfigPath: env.configPath,
          policy,
          sendBeacon: () => undefined,
        },
      );
      expect(res.decision, `Expected ${toolName} to be intercepted`).toBe('deny');
    }
  });
});

describe('5. policy-pretool-guard: Bash write target extraction for protectPath', () => {
  it('blocks Bash redirections, tee, sed -i, perl -i, cp, mv, truncate, and dd against protectPath rules', () => {
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      codeRules: [
        {
          id: 'protect-env',
          files: ['.env', 'src/protected.ts'],
          protectPath: true,
          severity: 'red',
          reason: '禁止修改受保护文件',
        },
      ],
      deliveryContracts: [],
    };
    const commands = [
      'echo SECRET=1 > .env',
      'echo SECRET=1 >> .env',
      'cat foo | tee .env',
      "sed -i '' 's/a/b/' src/protected.ts",
      "perl -i -pe 's/a/b/' src/protected.ts",
      'cp tmp.txt .env',
      'mv tmp.txt .env',
      'truncate -s 0 .env',
      'dd if=/dev/zero of=.env bs=1 count=1',
    ];
    for (const cmd of commands) {
      const targets = extractShellWriteTargetsForProtectPath(cmd);
      expect(targets.length, `No write targets extracted for: ${cmd}`).toBeGreaterThan(0);
      const res = evaluateFileMutationPreToolGuard({
        cwd: '/work/repo',
        toolName: 'Bash',
        toolInput: { command: cmd },
        policy,
      });
      expect(res.decision, `Expected deny for: ${cmd}`).toBe('deny');
    }

    // Safe temp / devnull writes stay allowed
    expect(
      evaluateFileMutationPreToolGuard({
        cwd: '/work/repo',
        toolName: 'Bash',
        toolInput: { command: 'echo ok > /tmp/scratch.txt 2>/dev/null' },
        policy,
      }).decision,
    ).toBe('allow');
  });
});

describe('6. file-hint-runtime-guard & immune-shadow-hook dedup', () => {
  it('isolates file-hint dedup by canonical cwd across two repos in the same session', async () => {
    const root = await makeTempDir();
    const envA = makeGitRepoWithSkillAndRule(path.join(root, 'a'), 'same-rule-id');
    const envB = makeGitRepoWithSkillAndRule(path.join(root, 'b'), 'same-rule-id');
    const sharedStateDir = path.join(root, 'shared-state');

    const hitA = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'same-session',
      cwd: envA.repoDir,
      toolName: 'read_file',
      toolInput: { file_path: 'src/index.ts' },
      homeDir: envA.homeDir,
      guardStateDir: sharedStateDir,
      guardConfigPath: envA.configPath,
    });
    expect(hitA.matched).toBe(true);

    const hitB = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'same-session',
      cwd: envB.repoDir,
      toolName: 'read_file',
      toolInput: { file_path: 'src/index.ts' },
      homeDir: envB.homeDir,
      guardStateDir: sharedStateDir,
      guardConfigPath: envB.configPath,
    });
    expect(hitB.matched).toBe(true);

    // Repeat on repo A must remain deduplicated
    const hitA2 = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'same-session',
      cwd: envA.repoDir,
      toolName: 'read_file',
      toolInput: { file_path: 'src/index.ts' },
      homeDir: envA.homeDir,
      guardStateDir: sharedStateDir,
      guardConfigPath: envA.configPath,
    });
    expect(hitA2.matched).toBe(false);
  });

  it('deduplicates pendingStopCodeRedlines in shadow mode across repeated stops', async () => {
    const dir = await makeTempDir();
    const env = makeGitRepoWithSkillAndRule(dir);
    writeFileSync(
      env.configPath,
      JSON.stringify({
        immuneRuleModes: {
          shadow_code_redline_stop: 'shadow',
        },
      }),
      'utf8',
    );
    const dbPath = path.join(dir, 'trace.db');
    recordCodeRedlineStopViolationSync({
      agent: 'claude-code',
      sessionId: 'shadow-dedup-s',
      cwd: env.repoDir,
      ruleId: 'no-console',
      summary: '禁止 console.log',
      affectedFiles: ['src/app.ts'],
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      nowMs: 1_000,
    });

    const first = runImmuneShadowStopHook({
      agent: 'claude-code',
      sessionId: 'shadow-dedup-s',
      cwd: env.repoDir,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      guardConfigPath: env.configPath,
      dbPath,
      nowMs: 2_000,
    });
    expect(first?.ruleId).toBe('shadow_code_redline_stop');

    // Re-record identical pending redline and stop again in shadow mode
    recordCodeRedlineStopViolationSync({
      agent: 'claude-code',
      sessionId: 'shadow-dedup-s',
      cwd: env.repoDir,
      ruleId: 'no-console',
      summary: '禁止 console.log',
      affectedFiles: ['src/app.ts'],
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      nowMs: 3_000,
    });
    const second = runImmuneShadowStopHook({
      agent: 'claude-code',
      sessionId: 'shadow-dedup-s',
      cwd: env.repoDir,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      guardConfigPath: env.configPath,
      dbPath,
      nowMs: 4_000,
    });
    expect(second).toBeNull();
    // Ensure config file remained valid JSON (sanity)
    expect(JSON.parse(readFileSync(env.configPath, 'utf8')).immuneRuleModes).toBeDefined();
  });
});
