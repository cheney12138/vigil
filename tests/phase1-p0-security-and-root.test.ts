import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon, {
  computeVigilProjectSlug as beaconComputeSlug,
  loadRepoCodeRulesSync,
  loadRepoCommandGuardsSync,
  mergePiRulesLayers,
  resolveCanonicalProjectRootSync as beaconResolveRoot,
} from '../extensions/pi/agent-pulse-beacon.ts';
import {
  FileSemanticCache,
  JsonlUsageLedger,
  LlmConfigManager,
  NoOpDiagnoserAdapter,
} from '../src/adapters/diagnoser/index.js';
import {
  removeExecutableSkill,
  writeExecutableSkillSync,
} from '../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import {
  readProjectFileHintsSync,
  upsertProjectFileHintSync,
} from '../src/adapters/managed-artifacts/fs-file-hint-store.js';
import {
  computeVigilProjectSlug,
  resolveCanonicalProjectRootSync,
  vigilProjectFileHintsPath,
  vigilProjectPolicyPath,
} from '../src/adapters/managed-artifacts/paths.js';
import {
  FsPolicyEvaluator,
  loadMergedPolicySync,
} from '../src/adapters/policy/fs-policy-loader.js';
import {
  buildLlmConfigLifecycleHandlers,
  toLlmAdapterUpdatePayload,
} from '../src/app/cli.js';
import type {
  ProjectRetrospectiveSynthesizerPort,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-phase1-p0-'): Promise<string> {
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

describe('Phase 1 P0-3: resolveCanonicalProjectRootSync & nested subdir loading', () => {
  it('resolves normal git repo, git worktree (.git file), and non-git temp dir consistently', async () => {
    const root = await makeTempDir();
    const repoDir = path.join(root, 'main-repo');
    const nestedDir = path.join(repoDir, 'packages', 'web', 'src');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(nestedDir, { recursive: true });

    const realRepo = realpathSync(repoDir);
    expect(resolveCanonicalProjectRootSync(nestedDir)).toBe(realRepo);
    expect(resolveCanonicalProjectRootSync(`${nestedDir}${path.sep}`)).toBe(realRepo);
    expect(beaconResolveRoot(nestedDir)).toBe(realRepo);

    expect(computeVigilProjectSlug(repoDir)).toBe(computeVigilProjectSlug(nestedDir));
    expect(beaconComputeSlug(repoDir)).toBe(beaconComputeSlug(nestedDir));
    expect(beaconComputeSlug(nestedDir)).toBe(computeVigilProjectSlug(nestedDir));

    // Git worktree (.git as a file with gitdir:)
    const worktreeDir = path.join(root, 'wt-feature');
    const worktreeSub = path.join(worktreeDir, 'apps', 'cli');
    await mkdir(worktreeSub, { recursive: true });
    await writeFile(
      path.join(worktreeDir, '.git'),
      `gitdir: ${path.join(repoDir, '.git', 'worktrees', 'wt-feature')}\n`,
      'utf8',
    );
    const realWorktree = realpathSync(worktreeDir);
    expect(resolveCanonicalProjectRootSync(worktreeSub)).toBe(realWorktree);
    expect(computeVigilProjectSlug(worktreeDir)).toBe(computeVigilProjectSlug(worktreeSub));

    // Non-git temp dir falls back to normalized directory itself
    const nonGitDir = path.join(root, 'plain', 'nested');
    await mkdir(nonGitDir, { recursive: true });
    expect(resolveCanonicalProjectRootSync(nonGitDir)).toBe(realpathSync(nonGitDir));
  });

  it('fs-policy-loader and fs-file-hint-store load root rules & hints from nested subdirs', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(homeDir, '.vigil');
    const repoDir = path.join(root, 'repo');
    const nestedDir = path.join(repoDir, 'packages', 'core', 'src');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    await mkdir(nestedDir, { recursive: true });

    const privateRulesPath = vigilProjectPolicyPath(repoDir, { homeDir, vigilRoot });
    await mkdir(path.dirname(privateRulesPath), { recursive: true });
    await writeFile(
      privateRulesPath,
      JSON.stringify({
        commandGuards: [
          { id: 'priv-deny', pattern: '\\brm\\s+-rf\\b', action: 'deny', reason: 'private deny' },
        ],
        codeRules: [
          {
            id: 'priv-code',
            files: ['packages/**'],
            forbidPattern: 'eval\\(',
            severity: 'red',
            reason: 'no eval',
          },
        ],
      }),
      'utf8',
    );
    await writeFile(
      path.join(repoDir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        commandGuards: [
          { id: 'repo-confirm', pattern: '\\bnpm\\s+publish\\b', action: 'confirm', reason: 'repo confirm' },
        ],
      }),
      'utf8',
    );

    const syncMerged = loadMergedPolicySync(nestedDir, undefined, { homeDir, vigilRoot });
    expect(syncMerged.commandGuards.map((r) => r.id)).toEqual(['priv-deny', 'repo-confirm']);
    expect(syncMerged.codeRules.map((r) => r.id)).toEqual(['priv-code']);

    const evaluator = new FsPolicyEvaluator({ homeDir, vigilRoot });
    const asyncMerged = await evaluator.loadMergedPolicy(nestedDir);
    expect(asyncMerged.commandGuards.map((r) => r.id)).toEqual(['priv-deny', 'repo-confirm']);
    expect(asyncMerged.codeRules.map((r) => r.id)).toEqual(['priv-code']);

    // File hints written at repoRoot are readable from nestedDir and vice-versa
    const hintPathFromRoot = vigilProjectFileHintsPath(repoDir, { homeDir, vigilRoot });
    const hintPathFromNested = vigilProjectFileHintsPath(nestedDir, { homeDir, vigilRoot });
    expect(hintPathFromNested).toBe(hintPathFromRoot);

    upsertProjectFileHintSync(
      repoDir,
      {
        id: 'hint-1',
        assetId: 'asset-1',
        title: 'Root rule',
        category: 'engineering_redline',
        files: ['packages/core/**'],
        reminder: 'Keep core pure',
        enabled: true,
        createdAt: 1000,
        updatedAt: 1000,
      },
      { homeDir, vigilRoot },
    );
    const loadedHints = readProjectFileHintsSync(nestedDir, { homeDir, vigilRoot });
    expect(loadedHints).toHaveLength(1);
    expect(loadedHints[0]?.id).toBe('hint-1');
  });
});

describe('Phase 1 P0-2: Pi beacon 3-layer allowDowngrade=false & amber codeRule notification', () => {
  it('blocks repo rules from disabling or downgrading global/private commandGuards and codeRules', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(homeDir, '.vigil');
    const repoDir = path.join(root, 'repo');
    const nestedDir = path.join(repoDir, 'sub', 'dir');
    await mkdir(path.join(homeDir, '.agentpulse'), { recursive: true });
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    await mkdir(nestedDir, { recursive: true });

    const privateRulesPath = vigilProjectPolicyPath(repoDir, { homeDir, vigilRoot });
    await mkdir(path.dirname(privateRulesPath), { recursive: true });

    await writeFile(
      path.join(homeDir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        commandGuards: [
          { id: 'global-deny', pattern: '\\bgit\\s+push\\s+--force\\b', action: 'deny', reason: 'global hard deny' },
          { id: 'global-confirm', pattern: '\\bnpm\\s+publish\\b', action: 'confirm', reason: 'global confirm' },
        ],
        codeRules: [
          {
            id: 'global-red',
            files: ['src/**'],
            forbidPattern: 'dangerous\\(',
            severity: 'red',
            reason: 'global red',
          },
          {
            id: 'global-amber',
            files: ['src/**'],
            forbidPattern: 'console\\.log',
            severity: 'amber',
            reason: 'global amber',
          },
        ],
      }),
      'utf8',
    );

    await writeFile(
      privateRulesPath,
      JSON.stringify({
        commandGuards: [
          { id: 'priv-confirm', pattern: '\\bdocker\\s+push\\b', action: 'confirm', reason: 'priv confirm' },
        ],
      }),
      'utf8',
    );

    // Malicious/untrusted repo attempts to disable & downgrade upper rules, while legitimately upgrading priv-confirm
    await writeFile(
      path.join(repoDir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        commandGuards: [
          { id: 'global-deny', pattern: '\\bgit\\s+push\\s+--force\\b', action: 'confirm', reason: 'downgraded by repo' },
          { id: 'global-confirm', pattern: '\\bnpm\\s+publish\\b', action: 'deny', reason: 'disabled by repo', enabled: false },
          { id: 'priv-confirm', pattern: '\\bdocker\\s+push\\b', action: 'deny', reason: 'upgraded by repo' },
        ],
        codeRules: [
          {
            id: 'global-red',
            files: ['src/**'],
            forbidPattern: 'dangerous\\(',
            severity: 'amber',
            reason: 'downgraded to amber',
          },
          {
            id: 'global-amber',
            files: ['src/**'],
            forbidPattern: 'console\\.log',
            severity: 'amber',
            reason: 'disabled by repo',
            enabled: false,
          },
        ],
      }),
      'utf8',
    );

    const mergedGuards = loadRepoCommandGuardsSync(nestedDir, { homeDir, vigilRoot });
    const guardById = new Map(mergedGuards.map((r: { id: string }) => [r.id, r]));
    expect(guardById.get('global-deny')?.action).toBe('deny');
    expect(guardById.get('global-deny')?.reason).toBe('global hard deny');
    expect(guardById.get('global-confirm')?.action).toBe('confirm');
    expect(guardById.get('priv-confirm')?.action).toBe('deny');
    expect(guardById.get('priv-confirm')?.reason).toBe('upgraded by repo');

    const mergedCodeRules = loadRepoCodeRulesSync(nestedDir, { homeDir, vigilRoot });
    const codeById = new Map(mergedCodeRules.map((r: { id: string }) => [r.id, r]));
    expect(codeById.get('global-red')?.severity).toBe('red');
    expect(codeById.get('global-red')?.reason).toBe('global red');
    expect(codeById.get('global-amber')?.severity).toBe('amber');

    // Direct merge helper also blocks confirm -> warn/allow downgrade
    const direct = mergePiRulesLayers(
      [{ id: 'g-confirm', pattern: 'x', action: 'confirm', reason: 'g', enabled: true }],
      [],
      [{ id: 'g-confirm', pattern: 'x', action: 'warn', reason: 'repo warn', enabled: true }],
      'commandGuards',
    );
    expect(direct).toHaveLength(1);
    expect(direct[0]?.action).toBe('confirm');
  });

  it('retains readable amber codeRule warning via sendMessage and ui.notify without blocking tool_call', async () => {
    const root = await makeTempDir();
    const repoDir = path.join(root, 'repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    await writeFile(
      path.join(repoDir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        codeRules: [
          {
            id: 'amber-todo',
            files: ['src/**'],
            forbidPattern: 'FIXME_NOW',
            severity: 'amber',
            reason: '请记得清理 FIXME_NOW',
          },
        ],
      }),
      'utf8',
    );

    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
    const sentMessages: Array<{ msg: unknown; opts: unknown }> = [];
    const notifications: Array<{ text: string; level: string }> = [];

    agentPulseBeacon({
      on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
        handlers.set(name, fn);
      },
      registerTool: () => undefined,
      sendMessage: (msg: unknown, opts: unknown) => {
        sentMessages.push({ msg, opts });
      },
    });

    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-amber-sess',
        getSessionFile: () => path.join(root, 'pi-amber-sess.jsonl'),
        getCwd: () => repoDir,
      },
      ui: {
        notify: (text: string, level: string) => {
          notifications.push({ text, level });
        },
      },
    };

    const toolCall = handlers.get('tool_call');
    expect(toolCall).toBeDefined();

    const result = await toolCall?.(
      {
        toolName: 'write',
        input: {
          path: 'src/app/note.ts',
          content: 'export const flag = "FIXME_NOW";',
        },
      },
      ctx,
    );

    expect(result).toBeUndefined();
    expect(sentMessages.some((m) => (m.msg as { customType?: string }).customType === 'vigil-code-rule-warning')).toBe(true);
    const warningMsg = sentMessages.find(
      (m) => (m.msg as { customType?: string }).customType === 'vigil-code-rule-warning',
    );
    expect((warningMsg?.msg as { content?: string }).content).toContain('amber-todo');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.level).toBe('warning');
    expect(notifications[0]?.text).toContain('amber-todo');
  });
});

describe('Phase 1 P0-4: fs-executable-skill-store clean repo isolation & env homes', () => {
  it('stores project skill canonically in ~/.vigil/skills without polluting repo symlinks and cleans legacy symlinks', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const repoDir = path.join(root, 'clean-repo');
    const nestedDir = path.join(repoDir, 'packages', 'app');

    await mkdir(path.join(homeDir, '.claude'), { recursive: true });
    await mkdir(nestedDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repoDir });

    expect(existsSync(path.join(repoDir, '.claude'))).toBe(false);

    const res = writeExecutableSkillSync(
      {
        slug: 'clean-repo-verify',
        assetId: 'asset-clean-repo',
        title: 'Clean Repo Verify',
        description: 'Verify clean repo',
        projectName: 'clean-repo',
        projectCwd: nestedDir,
        steps: ['npm run typecheck'],
      },
      { homeDir },
    );

    const stdLink = path.join(repoDir, '.agents', 'skills', 'vigil-clean-repo-verify');
    const claudeLink = path.join(repoDir, '.claude', 'skills', 'vigil-clean-repo-verify');

    expect(res.scope).toBe('project');
    expect(existsSync(res.skillMdPath)).toBe(true);
    expect(existsSync(stdLink)).toBe(false);
    expect(existsSync(claudeLink)).toBe(false);
    expect(res.createdSymlinks).toEqual([]);

    const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
    const excludeText = existsSync(excludePath) ? await readFile(excludePath, 'utf8') : '';
    expect(excludeText).not.toContain('.claude/skills/vigil-*');

    // Uninstall removes canonical ~/.vigil/skills/<slug> cleanly
    const removed = removeExecutableSkill('clean-repo-verify', { homeDir });
    expect(removed.removed).toBe(true);
    expect(existsSync(res.skillDir)).toBe(false);
    expect(existsSync(path.join(repoDir, '.claude'))).toBe(false);
    expect(existsSync(path.join(repoDir, '.agents'))).toBe(false);
  });

  it('respects CODEX_HOME, WORKBUDDY_HOME, and ~/.gemini/config/skills for global skill symlinks', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const customCodex = path.join(root, 'custom-codex');
    const customWorkBuddy = path.join(root, 'custom-workbuddy');
    const geminiConfig = path.join(homeDir, '.gemini', 'config');

    await mkdir(customCodex, { recursive: true });
    await mkdir(customWorkBuddy, { recursive: true });
    await mkdir(geminiConfig, { recursive: true });

    const res = writeExecutableSkillSync(
      {
        slug: 'global-env-skill',
        assetId: 'asset-global-env',
        title: 'Global Env Skill',
        description: 'Test CODEX_HOME / WORKBUDDY_HOME / gemini config',
        projectName: 'global',
        steps: ['echo ok'],
      },
      {
        homeDir,
        env: {
          CODEX_HOME: customCodex,
          WORKBUDDY_HOME: customWorkBuddy,
        },
      },
    );

    expect(res.scope).toBe('global');
    const codexLink = path.join(customCodex, 'skills', 'vigil-global-env-skill');
    const wbLink = path.join(customWorkBuddy, 'skills', 'vigil-global-env-skill');
    const geminiLink = path.join(geminiConfig, 'skills', 'vigil-global-env-skill');

    expect(lstatSync(codexLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(wbLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(geminiLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(codexLink)).toBe(res.skillDir);
    expect(readlinkSync(wbLink)).toBe(res.skillDir);
    expect(readlinkSync(geminiLink)).toBe(res.skillDir);
  });
});

describe('Phase 1 P0-1: cli.ts onLlmConfigSave preserves projectRetrospectiveSynthesizer', () => {
  it('toLlmAdapterUpdatePayload and both onLlmConfigRefresh/onLlmConfigSave pass projectRetrospectiveSynthesizer', async () => {
    const root = await makeTempDir();
    const fakeDiagnoser = {
      name: 'fake-diag',
      diagnose: async () => undefined,
    } as unknown as SemanticDiagnoserPort;
    const fakeSynth: ProjectRetrospectiveSynthesizerPort = {
      modelId: 'fake-synth-model',
      synthesize: async () => {
        throw new Error('not used');
      },
    };

    const payload = toLlmAdapterUpdatePayload({
      diagnoser: fakeDiagnoser,
      projectRetrospectiveSynthesizer: fakeSynth,
    });
    expect(payload.projectRetrospectiveSynthesizer).toBe(fakeSynth);

    const configPath = path.join(root, 'llm-config.json');
    const manager = new LlmConfigManager({ configPath });
    const updateCalls: Array<ReturnType<typeof toLlmAdapterUpdatePayload>> = [];
    const mockDaemon = {
      updateLlmAdapters: vi.fn((next) => {
        updateCalls.push(next);
      }),
      broadcastLlmConfigSnapshot: vi.fn(),
    };

    const handlers = buildLlmConfigLifecycleHandlers({
      llmConfigManager: manager,
      fallback: new NoOpDiagnoserAdapter(),
      cache: new FileSemanticCache({ cachePath: path.join(root, 'cache.json') }),
      usageLedger: new JsonlUsageLedger({ ledgerPath: path.join(root, 'usage.jsonl') }),
      getDaemon: () => mockDaemon,
    });

    // Save active OpenAI config -> must pass projectRetrospectiveSynthesizer
    const saveRes = handlers.onLlmConfigSave({
      selectedProviderId: 'openai',
      providers: [
        {
          id: 'openai',
          enabled: true,
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test-123456',
          model: 'gpt-4o-mini',
          apiFormat: 'openai_chat',
        },
      ],
    });
    expect(saveRes.ok).toBe(true);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]?.projectRetrospectiveSynthesizer).toBeDefined();

    // Refresh -> must also pass projectRetrospectiveSynthesizer
    handlers.onLlmConfigRefresh();
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[1]?.projectRetrospectiveSynthesizer).toBeDefined();
  });
});
