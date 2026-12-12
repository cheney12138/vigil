import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import { FsArtifactRegistry } from '../src/adapters/managed-artifacts/fs-artifact-registry.js';
import { writeExecutableSkillSync } from '../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import { FsHandbookStore } from '../src/adapters/managed-artifacts/fs-handbook-store.js';
import { vigilProjectPolicyPath } from '../src/adapters/managed-artifacts/paths.js';
import {
  COPILOT_HOOK_AGENT_TYPE,
  defaultCopilotHookPath,
  defaultCopilotRootDir,
  handleCopilotHook,
  installCopilotHook,
  isCopilotHookInstalled,
  runCopilotHookFromStdin,
} from '../src/app/copilot-hook.js';
import { MANAGED_SOURCE_IDS, SourceRegistry } from '../src/app/daemon/source-registry.js';
import { installHarnessPack, isHarnessPackInstalledSync } from '../src/app/harness-pack.js';
import type { BeaconEvent } from '../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-copilot-hook-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('copilot hook installer & uninstaller', () => {
  it('installCopilotHook 幂等写入 ~/.copilot/hooks/vigil.json，绝不覆盖第三方 codeisland.json，且可无痕卸载', async () => {
    const dir = await makeTempDir();
    const copilotRoot = path.join(dir, '.copilot');
    const hooksDir = path.join(copilotRoot, 'hooks');
    await mkdir(hooksDir, { recursive: true });

    const siblingHookPath = path.join(hooksDir, 'codeisland.json');
    const siblingRaw = JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: 'command', bash: 'codeisland-bridge' }] } }, null, 2);
    await writeFile(siblingHookPath, siblingRaw, 'utf8');

    const prevEnv = process.env['COPILOT_HOME'];
    process.env['COPILOT_HOME'] = copilotRoot;
    try {
      expect(defaultCopilotRootDir('/ignored')).toBe(copilotRoot);
      const expectedHookPath = path.join(hooksDir, 'vigil.json');
      expect(defaultCopilotHookPath()).toBe(expectedHookPath);
      expect(isCopilotHookInstalled()).toBe(false);

      const customNode = '/opt/homebrew/bin/node';
      const cliDistPath = '/opt/vigil/dist/app/cli.js';
      const installed = await installCopilotHook({
        cliDistPath,
        nodeExecutable: customNode,
      });

      expect(installed.installed).toBe(true);
      expect(installed.changed).toBe(true);
      expect(installed.hookPath).toBe(expectedHookPath);
      expect(isCopilotHookInstalled()).toBe(true);

      const parsed = JSON.parse(await readFile(expectedHookPath, 'utf8')) as {
        version: number;
        hooks: Record<string, Array<{ type: string; timeoutSec: number; bash: string }>>;
      };
      expect(parsed.version).toBe(1);
      expect(Object.keys(parsed.hooks)).toEqual([
        'sessionStart',
        'userPromptSubmitted',
        'preToolUse',
        'postToolUse',
        'errorOccurred',
        'sessionEnd',
      ]);
      expect(parsed.hooks.preToolUse?.[0]).toEqual({
        type: 'command',
        timeoutSec: 5,
        bash: `${customNode} ${cliDistPath} copilot-hook --event preToolUse`,
      });

      // Sibling third-party hook file remains untouched
      expect(await readFile(siblingHookPath, 'utf8')).toBe(siblingRaw);

      // Idempotent re-install
      const second = await installCopilotHook({
        cliDistPath,
        nodeExecutable: customNode,
      });
      expect(second.installed).toBe(true);
      expect(second.changed).toBe(false);

      // Uninstall cleanly removes vigil.json without touching codeisland.json
      const removed = await installCopilotHook({
        cliDistPath,
        nodeExecutable: customNode,
        uninstall: true,
      });
      expect(removed.installed).toBe(false);
      expect(removed.changed).toBe(true);
      expect(existsSync(expectedHookPath)).toBe(false);
      expect(isCopilotHookInstalled()).toBe(false);
      expect(await readFile(siblingHookPath, 'utf8')).toBe(siblingRaw);

      // Idempotent re-uninstall
      const removedAgain = await installCopilotHook({ uninstall: true });
      expect(removedAgain.installed).toBe(false);
      expect(removedAgain.changed).toBe(false);
    } finally {
      if (prevEnv === undefined) delete process.env['COPILOT_HOME'];
      else process.env['COPILOT_HOME'] = prevEnv;
    }
  });
});

describe('copilot hook handler & fail-open guarantees', () => {
  const samplePolicy: AgentPulsePolicy = {
    version: 1,
    commandGuards: [
      {
        id: 'forbid-force-push',
        pattern: '\\bgit\\s+push\\b.*(?:--force|-f)\\b',
        action: 'deny',
        reason: '禁止强推主干分支',
      },
      {
        id: 'confirm-rm',
        pattern: '\\brm\\s+-rf\\b',
        action: 'confirm',
        reason: '高危删除',
      },
    ],
    codeRules: [
      {
        id: 'protect-env',
        files: ['.env', '.env.*'],
        protectPath: true,
        severity: 'red',
        reason: '禁止改写环境密钥文件',
        fixHint: '请通过本地安全模板配置环境变量',
      },
      {
        id: 'forbid-eval',
        files: ['src/**'],
        forbidPattern: '\\beval\\(',
        severity: 'red',
        reason: '禁止动态执行 eval',
        fixHint: '请改用显式解析逻辑',
      },
    ],
    deliveryContracts: [],
  };

  it('preToolUse 命中 commandGuards (deny) 返回 permissionDecision: deny', async () => {
    const beacons: BeaconEvent[] = [];
    const res = await handleCopilotHook(
      {
        sessionId: 'cp-1',
        cwd: '/work/repo',
        toolName: 'bash',
        toolArgs: JSON.stringify({ command: 'git push origin main --force' }),
      },
      {
        eventName: 'preToolUse',
        policy: samplePolicy,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
      },
    );

    expect(beacons).toHaveLength(1);
    expect(beacons[0]?.agentType).toBe(COPILOT_HOOK_AGENT_TYPE);
    expect(beacons[0]?.kind).toBe('tool_start');
    expect(beacons[0]?.commandSnippet).toBe('git push origin main --force');

    expect(res.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
    });
    expect(String(res.stdoutJson?.permissionDecisionReason)).toBe('【仓库安全拦截】禁止强推主干分支');
    expect(String(res.stdoutJson?.permissionDecisionReason)).not.toContain('forbid-force-push');
  });

  it('preToolUse 命中 file-mutation codeRules (create / replace / edit) 返回 permissionDecision: deny', async () => {
    const envBlock = await handleCopilotHook(
      {
        sessionId: 'cp-2',
        cwd: '/work/repo',
        toolName: 'create',
        toolArgs: { path: '/work/repo/.env.local', file_text: 'SECRET=123' },
      },
      {
        eventName: 'preToolUse',
        policy: samplePolicy,
        sendBeacon: () => undefined,
      },
    );
    expect(envBlock.stdoutJson).toMatchObject({ permissionDecision: 'deny' });
    expect(String(envBlock.stdoutJson?.permissionDecisionReason)).toContain('安全规则拦截：');
    expect(String(envBlock.stdoutJson?.permissionDecisionReason)).not.toContain('protect-env');

    const patternBlock = await handleCopilotHook(
      {
        sessionId: 'cp-2',
        cwd: '/work/repo',
        toolName: 'replace',
        toolArgs: { path: 'src/app.ts', new_str: 'const x = eval(userInput);' },
      },
      {
        eventName: 'preToolUse',
        policy: samplePolicy,
        sendBeacon: () => undefined,
      },
    );
    expect(patternBlock.stdoutJson).toMatchObject({ permissionDecision: 'deny' });
    expect(String(patternBlock.stdoutJson?.permissionDecisionReason)).toContain('安全规则拦截：');
    expect(String(patternBlock.stdoutJson?.permissionDecisionReason)).not.toContain('forbid-eval');
  });

  it('preToolUse 未命中红线返回 permissionDecision: allow；命中 confirm 规则安全阻断返回 deny 并附带指引', async () => {
    const clean = await handleCopilotHook(
      {
        session_id: 'cp-3',
        cwd: '/work/repo',
        tool_name: 'bash',
        tool_args: { command: 'npm run typecheck' },
      },
      {
        eventName: 'preToolUse',
        policy: samplePolicy,
        sendBeacon: () => undefined,
      },
    );
    expect(clean.stdoutJson).toEqual({ permissionDecision: 'allow' });

    // Copilot CLI has no interactive confirm prompt; confirm rules safely block with deny + guidance
    const confirmRule = await handleCopilotHook(
      {
        sessionId: 'cp-3',
        cwd: '/work/repo',
        toolName: 'powershell',
        toolArgs: { command: 'rm -rf dist' },
      },
      {
        eventName: 'preToolUse',
        policy: samplePolicy,
        sendBeacon: () => undefined,
      },
    );
    expect(confirmRule.stdoutJson).toEqual({
      permissionDecision: 'deny',
      permissionDecisionReason:
        '【仓库安全确认】高危删除（Copilot CLI 无交互确认弹窗，已按安全策略拦截）',
    });
  });

  it('VIGIL_INTERNAL_CALL=1 防递归放行，且异常/非法 JSON 严格 fail-open 返回 allow', async () => {
    const beacons: BeaconEvent[] = [];

    const internalRes = await handleCopilotHook(
      {
        sessionId: 'cp-4',
        cwd: '/work/repo',
        toolName: 'bash',
        toolArgs: { command: 'git push --force' },
      },
      {
        eventName: 'preToolUse',
        policy: samplePolicy,
        env: { VIGIL_INTERNAL_CALL: '1' },
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
      },
    );
    expect(internalRes.stdoutJson).toEqual({ permissionDecision: 'allow' });
    expect(beacons).toHaveLength(0);

    // Invalid JSON on stdin must fail-open with allow!
    const badJsonRes = await runCopilotHookFromStdin('{broken-json', {
      eventName: 'preToolUse',
      sendBeacon: () => {
        throw new Error('socket exploded');
      },
    });
    expect(badJsonRes.stdoutJson).toEqual({ permissionDecision: 'allow' });

    // Throwing beacon sender & throwing policy getter must still fail-open with allow!
    const throwingPayload = Object.defineProperty(
      { sessionId: 'cp-4', toolName: 'bash' },
      'toolArgs',
      {
        get() {
          throw new Error('unexpected getter crash');
        },
      },
    );
    const crashRes = await handleCopilotHook(throwingPayload, {
      eventName: 'preToolUse',
      sendBeacon: () => {
        throw new Error('ipc timeout');
      },
    });
    expect(crashRes.stdoutJson).toEqual({ permissionDecision: 'allow' });

    // Non-preToolUse invalid JSON must also never throw
    const badSessionEnd = await runCopilotHookFromStdin('{bad', { eventName: 'sessionEnd' });
    expect(badSessionEnd.stdoutJson).toBeUndefined();
  });

  it('sessionStart 附带项目手册/规则轻量 additionalContext，其余生命周期事件上报正确 Beacon', async () => {
    const home = await makeTempDir();
    const repoDir = path.join(home, 'demo-repo');
    await mkdir(repoDir, { recursive: true });

    const handbookStore = new FsHandbookStore({ homeDir: home });
    await handbookStore.upsertRule({
      id: 'rule-copilot-1',
      title: '严禁跳过测试',
      body: '交付前运行 vitest',
      scope: 'project',
      topic: 'workflow',
      origin: 'test',
      projectName: 'demo-repo',
      projectCwd: repoDir,
    });

    const policyPath = vigilProjectPolicyPath(repoDir, { homeDir: home });
    await mkdir(path.dirname(policyPath), { recursive: true });
    await writeFile(
      policyPath,
      JSON.stringify({ version: 1, commandGuards: [{ id: 'g1', pattern: 'rm', action: 'deny', reason: 'r' }], codeRules: [] }),
      'utf8',
    );

    const beacons: BeaconEvent[] = [];
    const startRes = await handleCopilotHook(
      { sessionId: 'cp-5', cwd: repoDir, timestamp: '2026-12-04T12:00:00.000Z' },
      {
        eventName: 'sessionStart',
        homeDir: home,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
      },
    );
    expect(String(startRes.stdoutJson?.additionalContext)).toContain('[Vigil 项目手册]');
    expect(String(startRes.stdoutJson?.additionalContext)).toContain('[Vigil 安全门禁]');

    await handleCopilotHook(
      { sessionId: 'cp-5', cwd: repoDir, prompt: 'hello' },
      { eventName: 'userPromptSubmitted', sendBeacon: (ev) => { beacons.push(ev); } },
    );
    await handleCopilotHook(
      { sessionId: 'cp-5', cwd: repoDir, toolName: 'bash', toolResult: { resultType: 'failure' } },
      { eventName: 'postToolUse', sendBeacon: (ev) => { beacons.push(ev); } },
    );
    await handleCopilotHook(
      { sessionId: 'cp-5', cwd: repoDir, error: { message: 'boom' } },
      { eventName: 'errorOccurred', sendBeacon: (ev) => { beacons.push(ev); } },
    );
    await handleCopilotHook(
      { sessionId: 'cp-5', cwd: repoDir, reason: 'complete' },
      { eventName: 'sessionEnd', sendBeacon: (ev) => { beacons.push(ev); } },
    );

    expect(beacons.map((b) => b.kind)).toEqual([
      'session_start',
      'user_prompt_submit',
      'tool_end',
      'agent_settled',
      'session_end',
    ]);
    expect(beacons[2]?.isError).toBe(true);
    expect(beacons[3]?.isError).toBe(true);
    expect(beacons[3]?.stopReason).toBe('error');
  });
});

describe('copilot source-registry, harness-pack, skills & artifact-registry', () => {
  it('SourceRegistry + HarnessPack + SkillStore + FsArtifactRegistry 完整支持 copilot 并无痕卸载', async () => {
    const home = await makeTempDir();
    const copilotRoot = path.join(home, '.copilot');
    await mkdir(copilotRoot, { recursive: true });

    expect(MANAGED_SOURCE_IDS).toContain('copilot');

    const registry = new SourceRegistry({
      tailers: {},
      homeDir: home,
      stateDir: path.join(home, '.agentpulse'),
      copilotRoot,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
    });

    const installHookRes = await registry.applyControl({ sourceId: 'copilot', op: 'install_hook' });
    expect(installHookRes.ok).toBe(true);
    expect(isCopilotHookInstalled({ copilotRoot })).toBe(true);

    const status = registry.getStatuses().find((s) => s.id === 'copilot');
    expect(status?.detectedOnDisk).toBe(true);
    expect(status?.hookInstalled).toBe(true);
    expect(status?.hookConfigPath).toBe('~/.copilot/hooks/vigil.json');
    expect(status?.harnessPackSupported).toBe(true);
    expect(status?.harnessPackPath).toBe('~/.copilot/copilot-instructions.md');

    const packRes = await installHarnessPack({
      sourceId: 'copilot',
      homeDir: home,
      copilotRoot,
    });
    expect(packRes.installed).toBe(true);
    expect(packRes.targetPath).toBe(path.join(copilotRoot, 'copilot-instructions.md'));
    expect(isHarnessPackInstalledSync(packRes.targetPath)).toBe(true);

    // Handbook & Executable skill symlinks distribute into ~/.copilot/skills/
    const handbookStore = new FsHandbookStore({ homeDir: home });
    await handbookStore.upsertRule({
      id: 'rule-global-cp',
      title: '测试规范',
      body: '先跑测试',
      scope: 'global',
      topic: 'workflow',
      origin: 'test',
    });
    const links = handbookStore.inspectSkillSymlinksSync();
    expect(links.find((l) => l.hostId === 'copilot')?.linked).toBe(true);

    const writtenSkill = writeExecutableSkillSync(
      {
        slug: 'cp-check',
        assetId: 'asset-cp-check',
        title: 'Copilot Check',
        description: 'Run check',
        projectName: 'demo',
        projectCwd: home,
        steps: ['npm run typecheck'],
      },
      { homeDir: home },
    );
    expect(
      writtenSkill.createdSymlinks.includes(path.join(copilotRoot, 'skills', 'vigil-cp-check')),
    ).toBe(true);

    // FsArtifactRegistry scans hook:copilot, fence:copilot, and skill-link:copilot, and uninstalls cleanly
    const artifactRegistry = new FsArtifactRegistry({
      homeDir: home,
      copilotRoot,
      handbookStore,
    });
    const snap = await artifactRegistry.inspectSnapshot();
    const ids = new Set(snap.items.map((i) => i.id));
    expect(ids.has('hook:copilot')).toBe(true);
    expect(ids.has('fence:copilot')).toBe(true);
    expect(ids.has('skill-link:copilot')).toBe(true);

    const uninstallRes = await artifactRegistry.uninstallAll('external_only');
    expect(uninstallRes.ok).toBe(true);
    expect(existsSync(path.join(copilotRoot, 'hooks', 'vigil.json'))).toBe(false);
    expect(existsSync(path.join(copilotRoot, 'copilot-instructions.md'))).toBe(false);
    expect(existsSync(path.join(copilotRoot, 'skills', 'vigil-handbook'))).toBe(false);
    expect(existsSync(path.join(copilotRoot, 'skills', 'vigil-cp-check'))).toBe(false);
  });
});
