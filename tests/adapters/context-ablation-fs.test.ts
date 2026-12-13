import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  archiveContextAssetSafe,
  countTranscriptAssetOpens,
  estimateContextTokens,
  restoreContextAssetSafe,
  scanRawContextAssets,
  type FsScannedContextAsset,
} from '../../src/adapters/managed-artifacts/context-ablation-fs.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-ablation-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('context-ablation-fs', () => {
  it('estimates mixed CJK and English tokens deterministically', () => {
    expect(estimateContextTokens('')).toBe(0);
    expect(estimateContextTokens('   \n  ')).toBe(0);
    // 4 CJK chars * 1.6 = 6.4 -> ceil 7
    expect(estimateContextTokens('测试中文')).toBe(7);
    // 8 ASCII chars / 4 = 2
    expect(estimateContextTokens('abcdefgh')).toBe(2);
    // Mixed: 2 CJK (3.2) + 4 ASCII (1.0) = 4.2 -> ceil 5
    expect(estimateContextTokens('测试abcd')).toBe(5);
  });

  it('scans 5 global host skills, global instruction docs, and project rules/docs with symlink deduplication', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil');
    const projectDir = path.join(root, 'repo-alpha');

    // 5 global host skills
    await writeText(
      path.join(homeDir, '.gemini', 'config', 'skills', 'agy-skill', 'SKILL.md'),
      '---\nname: agy-skill\ndescription: Antigravity helper skill\n---\n# Body\nDo X.\n',
    );
    const sharedSkillDir = path.join(homeDir, '.agents', 'skills', 'shared-skill');
    await writeText(
      path.join(sharedSkillDir, 'SKILL.md'),
      '---\nname: shared-skill\ndescription: Shared skill across agents\n---\nFull instructions here.\n',
    );
    await writeText(
      path.join(homeDir, '.claude', 'skills', 'claude-skill', 'SKILL.md'),
      '---\nname: claude-skill\ndescription: Claude skill\n---\nDetails\n',
    );
    await writeText(
      path.join(homeDir, '.codex', 'skills', 'codex-skill', 'SKILL.md'),
      '---\nname: codex-skill\ndescription: Codex skill\n---\nDetails\n',
    );
    await writeText(
      path.join(homeDir, '.pi', 'agent', 'skills', 'pi-skill', 'SKILL.md'),
      '---\nname: pi-skill\ndescription: Pi skill\n---\nDetails\n',
    );

    // Symlink in ~/.claude/skills pointing to shared-skill (must deduplicate via realpath!)
    await symlink(
      sharedSkillDir,
      path.join(homeDir, '.claude', 'skills', 'shared-skill-link'),
      'dir',
    );

    // Global instruction docs (canArchive: false)
    await writeText(path.join(homeDir, '.gemini', 'config', 'AGENTS.md'), '# AGY Global Rules');
    await writeText(path.join(homeDir, '.claude', 'CLAUDE.md'), '# Claude Global Rules');
    await writeText(path.join(homeDir, '.codex', 'AGENTS.md'), '# Codex Global Rules');

    // Project docs, cursor rules & project skills
    await writeText(path.join(projectDir, 'AGENTS.md'), '# Repo Alpha AGENTS');
    await writeText(path.join(projectDir, 'CLAUDE.md'), '# Repo Alpha CLAUDE');
    await writeText(
      path.join(projectDir, '.cursor', 'rules', 'ts-strict.mdc'),
      '---\ndescription: Strict TS\n---\nAlways use strict mode.\n',
    );
    await writeText(
      path.join(projectDir, '.agents', 'skills', 'repo-deploy', 'SKILL.md'),
      '---\nname: repo-deploy\ndescription: Deploy helper\n---\nSteps\n',
    );

    const scan1 = await scanRawContextAssets({
      homeDir,
      vigilRoot,
      projectDirs: [projectDir],
    });
    const scan2 = await scanRawContextAssets({
      homeDir,
      vigilRoot,
      projectDirs: [projectDir],
    });

    // Deterministic IDs across repeated scans
    expect(scan1.assets.map((a) => a.id)).toEqual(scan2.assets.map((a) => a.id));

    const skillNames = scan1.assets
      .filter((a) => a.kind === 'skill')
      .map((a) => a.name);
    expect(skillNames).toContain('agy-skill');
    expect(skillNames).toContain('shared-skill');
    expect(skillNames).toContain('claude-skill');
    expect(skillNames).toContain('codex-skill');
    expect(skillNames).toContain('pi-skill');
    expect(skillNames).toContain('repo-deploy');

    // Deduped: shared-skill only appears once
    expect(skillNames.filter((n) => n === 'shared-skill')).toHaveLength(1);

    const agyDoc = scan1.assets.find(
      (a) => a.kind === 'instruction_doc' && a.scope === 'global' && a.hostSource === 'antigravity',
    );
    expect(agyDoc?.canArchive).toBe(false);
    expect(agyDoc?.alwaysInPrompt).toBe(true);
    expect(agyDoc?.indexEstimatedTokens).toBe(agyDoc?.estimatedTokens);

    const agySkill = scan1.assets.find((a) => a.name === 'agy-skill');
    expect(agySkill?.canArchive).toBe(true);
    expect(agySkill?.alwaysInPrompt).toBe(false);
    expect(agySkill?.isDirectory).toBe(true);
    expect(agySkill?.indexEstimatedTokens).toBeGreaterThanOrEqual(15);

    const cursorRule = scan1.assets.find(
      (a) => a.kind === 'rule_file' && a.name === 'ts-strict.mdc',
    );
    expect(cursorRule?.scope).toBe('project');
    expect(cursorRule?.canArchive).toBe(true);
    expect(cursorRule?.isDirectory).toBe(false);
    expect(cursorRule?.alwaysInPrompt).toBe(true);
  });

  it('explicitly skips antigravity/builtin/skills and /builtin/skills/ directories', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil');

    // Forbidden builtin paths even if symlinked or nested under scanned roots
    await writeText(
      path.join(homeDir, '.gemini', 'antigravity', 'builtin', 'skills', 'sys-skill', 'SKILL.md'),
      '---\nname: sys-skill\n---\nBuiltin\n',
    );
    await writeText(
      path.join(homeDir, '.gemini', 'config', 'skills', 'antigravity', 'builtin', 'skills', 'nested-sys', 'SKILL.md'),
      '---\nname: nested-sys\n---\nNested Builtin\n',
    );
    await writeText(
      path.join(homeDir, '.agents', 'skills', 'builtin', 'skills', 'another-sys', 'SKILL.md'),
      '---\nname: another-sys\n---\nBuiltin\n',
    );
    // Valid user skill
    await writeText(
      path.join(homeDir, '.gemini', 'config', 'skills', 'user-skill', 'SKILL.md'),
      '---\nname: user-skill\n---\nUser\n',
    );

    const scan = await scanRawContextAssets({ homeDir, vigilRoot });
    const names = scan.assets.map((a) => a.name);
    expect(names).toEqual(['user-skill']);
  });

  it('counts genuine tool reads & explicit skill loads while ignoring system prompt skill listings', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil');

    const fooSkillMd = path.join(homeDir, '.agents', 'skills', 'foo', 'SKILL.md');
    const barSkillMd = path.join(homeDir, '.claude', 'skills', 'bar', 'SKILL.md');
    const bazSkillMd = path.join(homeDir, '.codex', 'skills', 'baz', 'SKILL.md');

    await writeText(fooSkillMd, '---\nname: foo\ndescription: Foo skill\n---\nFoo body');
    await writeText(barSkillMd, '---\nname: bar\ndescription: Bar skill\n---\nBar body');
    await writeText(bazSkillMd, '---\nname: baz\ndescription: Baz skill\n---\nBaz body');

    const scan = await scanRawContextAssets({ homeDir, vigilRoot });
    const fooAsset = scan.assets.find((a) => a.name === 'foo')!;
    const barAsset = scan.assets.find((a) => a.name === 'bar')!;
    const bazAsset = scan.assets.find((a) => a.name === 'baz')!;

    const nowMs = Date.parse('2026-12-10T12:00:00Z');
    const t1 = Date.parse('2026-12-09T10:00:00Z');
    const t2 = Date.parse('2026-12-09T11:00:00Z');
    const t3 = Date.parse('2026-12-10T09:30:00Z');

    // 1. AGY transcript: system prompt lists all skills (MUST NOT count!) + real read_file(foo)
    const agyTranscript = path.join(
      homeDir,
      '.gemini',
      'antigravity',
      'brain',
      'conv-1',
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    await writeText(
      agyTranscript,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(t1).toISOString(),
          content: `Available skills:\n- foo (${fooSkillMd}): Foo skill\n- bar (${barSkillMd}): Bar skill\n- baz (${bazSkillMd}): Baz skill\n<skills><skill name="baz">Baz</skill></skills>`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(t1).toISOString(),
          content: 'Reading foo skill now.',
          tool_calls: [
            {
              name: 'read_file',
              args: {
                Path: JSON.stringify(fooSkillMd),
              },
            },
          ],
        }),
        'not-valid-json-line',
      ].join('\n'),
    );

    // 2. Claude transcript: tool_use Read(foo) + Read(bar)
    const claudeTranscript = path.join(
      homeDir,
      '.claude',
      'projects',
      'demo-proj',
      'session-1.jsonl',
    );
    await writeText(
      claudeTranscript,
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(t2).toISOString(),
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: fooSkillMd } },
              { type: 'tool_use', id: 'tu2', name: 'Read', input: { file_path: barSkillMd } },
            ],
          },
        }),
      ].join('\n'),
    );

    // 3. Codex transcript: function_call bash `cat <barSkillMd>`
    const codexTranscript = path.join(
      homeDir,
      '.codex',
      'sessions',
      '2026',
      '12',
      'rollout-1.jsonl',
    );
    await writeText(
      codexTranscript,
      [
        JSON.stringify({
          type: 'response_item',
          timestamp: new Date(t3).toISOString(),
          payload: {
            type: 'function_call',
            name: 'bash',
            arguments: JSON.stringify({ command: `cat "${barSkillMd}"` }),
          },
        }),
      ].join('\n'),
    );

    const result = await countTranscriptAssetOpens(scan.assets, {
      homeDir,
      windowDays: 30,
      nowMs,
    });

    expect(result.scannedSessionsCount).toBe(3);
    expect(result.counts.get(fooAsset.id)?.openCount30d).toBe(2);
    expect(result.counts.get(fooAsset.id)?.lastOpenedAt).toBe(t2);
    expect(result.counts.get(barAsset.id)?.openCount30d).toBe(2);
    expect(result.counts.get(barAsset.id)?.lastOpenedAt).toBe(t3);
    // baz was only mentioned in Available skills & <skills> catalog -> MUST BE 0
    expect(result.counts.get(bazAsset.id)?.openCount30d).toBe(0);
    expect(result.counts.get(bazAsset.id)?.lastOpenedAt).toBeUndefined();
  });

  it('ignores transcript files older than windowDays', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil');

    const skillMd = path.join(homeDir, '.agents', 'skills', 'old-skill', 'SKILL.md');
    await writeText(skillMd, '---\nname: old-skill\n---\nBody');

    const scan = await scanRawContextAssets({ homeDir, vigilRoot });
    const asset = scan.assets[0]!;

    const nowMs = Date.parse('2026-12-10T12:00:00Z');
    const oldMs = nowMs - 45 * 24 * 60 * 60 * 1000;

    const piTranscript = path.join(
      homeDir,
      '.pi',
      'agent',
      'sessions',
      'old-session.jsonl',
    );
    await writeText(
      piTranscript,
      JSON.stringify({
        type: 'message',
        timestamp: new Date(oldMs).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', name: 'read_file', arguments: { path: skillMd } }],
        },
      }),
    );
    await utimes(piTranscript, new Date(oldMs), new Date(oldMs));

    const result = await countTranscriptAssetOpens(scan.assets, {
      homeDir,
      windowDays: 30,
      nowMs,
    });

    expect(result.scannedSessionsCount).toBe(0);
    expect(result.counts.get(asset.id)?.openCount30d).toBe(0);
  });

  it('archives a skill directory with manifest.json and restores it losslessly', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil');

    const skillDir = path.join(homeDir, '.agents', 'skills', 'my-skill');
    const skillMd = path.join(skillDir, 'SKILL.md');
    const helperScript = path.join(skillDir, 'scripts', 'check.sh');

    await writeText(skillMd, '---\nname: my-skill\ndescription: Test\n---\n# Instructions\nKeep me');
    await writeText(helperScript, '#!/bin/sh\necho ok\n');

    const scanBefore = await scanRawContextAssets({ homeDir, vigilRoot });
    const skillAsset = scanBefore.assets.find((a) => a.name === 'my-skill')!;

    const archiveRes = await archiveContextAssetSafe(skillAsset.id, scanBefore.assetMap, {
      homeDir,
      vigilRoot,
      nowMs: 1700000000000,
    });

    expect(archiveRes.ok).toBe(true);
    expect(archiveRes.action).toBe('archive');
    expect(archiveRes.archivePath).toBeDefined();
    expect(existsSync(skillDir)).toBe(false);
    expect(existsSync(archiveRes.archivePath!)).toBe(true);

    const scanArchived = await scanRawContextAssets({ homeDir, vigilRoot });
    expect(scanArchived.assets.find((a) => a.id === skillAsset.id)).toBeUndefined();
    expect(scanArchived.archivedAssets).toHaveLength(1);
    expect(scanArchived.archivedAssets[0]?.id).toBe(skillAsset.id);

    const restoreRes = await restoreContextAssetSafe(skillAsset.id, {
      homeDir,
      vigilRoot,
    });

    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.action).toBe('restore');
    expect(restoreRes.restoredPath).toBe(skillAsset.archiveTargetPath);
    expect(existsSync(skillMd)).toBe(true);
    expect(await readFile(skillMd, 'utf8')).toContain('Keep me');
    expect(await readFile(helperScript, 'utf8')).toContain('echo ok');

    const scanAfterRestore = await scanRawContextAssets({ homeDir, vigilRoot });
    expect(scanAfterRestore.archivedAssets).toHaveLength(0);
    expect(scanAfterRestore.assets.find((a) => a.id === skillAsset.id)).toBeDefined();
  });

  it('refuses restore when originalPath already exists without overwriting or destroying archive', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil');

    const skillDir = path.join(homeDir, '.agents', 'skills', 'conflict-skill');
    const skillMd = path.join(skillDir, 'SKILL.md');
    await writeText(skillMd, '---\nname: conflict-skill\n---\nOriginal content');

    const scan = await scanRawContextAssets({ homeDir, vigilRoot });
    const asset = scan.assets[0]!;

    const archiveRes = await archiveContextAssetSafe(asset.id, scan.assetMap, {
      homeDir,
      vigilRoot,
      nowMs: 1700000001000,
    });
    expect(archiveRes.ok).toBe(true);

    // User creates a brand-new file at the original path
    await writeText(skillMd, 'New content written by user');

    const restoreRes = await restoreContextAssetSafe(asset.id, {
      homeDir,
      vigilRoot,
    });

    expect(restoreRes.ok).toBe(false);
    expect(restoreRes.error).toContain('已存在');
    // New file untouched and archive payload preserved
    expect(await readFile(skillMd, 'utf8')).toBe('New content written by user');
    expect(existsSync(archiveRes.archivePath!)).toBe(true);
  });

  it('refuses archiving project AGENTS.md and blocks path traversal / non-whitelisted paths', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil');
    const projectDir = path.join(root, 'repo');

    await writeText(path.join(projectDir, 'AGENTS.md'), '# Project Core Rules');
    await writeText(path.join(root, 'outside-secret.md'), 'secret');

    const scan = await scanRawContextAssets({
      homeDir,
      vigilRoot,
      projectDirs: [projectDir],
    });
    const agentsDoc = scan.assets.find(
      (a) => a.kind === 'instruction_doc' && a.scope === 'project',
    )!;

    // 1. Refuse archiving AGENTS.md (canArchive: false)
    const docRes = await archiveContextAssetSafe(agentsDoc.id, scan.assetMap, {
      homeDir,
      vigilRoot,
      projectDirs: [projectDir],
    });
    expect(docRes.ok).toBe(false);
    expect(docRes.error).toContain('不可自动归档');
    expect(existsSync(path.join(projectDir, 'AGENTS.md'))).toBe(true);

    // 2. Refuse path traversal (`..`)
    const traversalRawPath = `${homeDir}/.agents/skills/../../../outside-secret.md`;
    const traversalAsset: FsScannedContextAsset = {
      ...agentsDoc,
      id: 'evil-traversal',
      canArchive: true,
      archiveTargetPath: traversalRawPath,
      path: traversalRawPath,
    };
    const fakeMap = new Map<string, FsScannedContextAsset>([
      [traversalAsset.id, traversalAsset],
    ]);
    const travRes = await archiveContextAssetSafe(traversalAsset.id, fakeMap, {
      homeDir,
      vigilRoot,
    });
    expect(travRes.ok).toBe(false);
    expect(travRes.error).toContain('路径穿越');
    expect(existsSync(path.join(root, 'outside-secret.md'))).toBe(true);

    // 3. Refuse non-whitelisted target even with canArchive: true
    const outsideAsset: FsScannedContextAsset = {
      ...agentsDoc,
      id: 'evil-outside',
      canArchive: true,
      archiveTargetPath: path.join(root, 'outside-secret.md'),
      path: path.join(root, 'outside-secret.md'),
    };
    const fakeMap2 = new Map<string, FsScannedContextAsset>([
      [outsideAsset.id, outsideAsset],
    ]);
    const outRes = await archiveContextAssetSafe(outsideAsset.id, fakeMap2, {
      homeDir,
      vigilRoot,
    });
    expect(outRes.ok).toBe(false);
    expect(outRes.error).toContain('白名单');
    expect(existsSync(path.join(root, 'outside-secret.md'))).toBe(true);
  });

  it('skips hidden dot directories under skill roots such as .system and .trash-*', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil');

    await writeText(
      path.join(homeDir, '.codex', 'skills', '.system', 'foo', 'SKILL.md'),
      '---\nname: system-foo\n---\nSystem internal\n',
    );
    await writeText(
      path.join(homeDir, '.pi', 'agent', 'skills', '.trash-20261105', 'bar', 'SKILL.md'),
      '---\nname: trash-bar\n---\nTrashed skill\n',
    );
    await writeText(
      path.join(homeDir, '.codex', 'skills', 'real-skill', 'SKILL.md'),
      '---\nname: real-skill\n---\nActive skill\n',
    );

    const scan = await scanRawContextAssets({ homeDir, vigilRoot });
    expect(scan.assets.map((a) => a.name)).toEqual(['real-skill']);
  });

  it('merges multi-host CC Switch symlinks into one asset, counts opens from secondary host, and archives/restores without touching canonical source', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil');

    const ccSwitchSkillDir = path.join(homeDir, '.cc-switch', 'skills', 'rkm');
    const ccSwitchSkillMd = path.join(ccSwitchSkillDir, 'SKILL.md');
    await writeText(
      ccSwitchSkillMd,
      '---\nname: rkm\ndescription: Read and edit KM docs\n---\n# RKM\nCanonical content\n',
    );

    const agyMount = path.join(homeDir, '.gemini', 'config', 'skills', 'rkm');
    const piMount = path.join(homeDir, '.pi', 'agent', 'skills', 'rkm');
    await mkdir(path.dirname(agyMount), { recursive: true });
    await mkdir(path.dirname(piMount), { recursive: true });
    await symlink(ccSwitchSkillDir, agyMount, 'dir');
    await symlink(ccSwitchSkillDir, piMount, 'dir');

    const scan = await scanRawContextAssets({ homeDir, vigilRoot });
    const rkmAssets = scan.assets.filter((a) => a.name === 'rkm');
    expect(rkmAssets).toHaveLength(1);

    const rkm = rkmAssets[0]!;
    expect(rkm.isSymlink).toBe(true);
    expect(rkm.mountCount).toBe(2);
    expect(rkm.hostSource).toBe('antigravity · pi');
    expect(rkm.mountedPaths).toEqual([agyMount, piMount]);
    expect(rkm.canonicalSourcePath).toBe(await realpath(ccSwitchSkillMd));

    // Log reads via the second host's symlink path must increment the unified asset's openCount30d
    const nowMs = Date.parse('2026-12-10T12:00:00Z');
    const piReadPath = path.join(piMount, 'SKILL.md');
    const piTranscript = path.join(homeDir, '.pi', 'agent', 'sessions', 'rkm-sess.jsonl');
    await writeText(
      piTranscript,
      JSON.stringify({
        type: 'message',
        timestamp: new Date(nowMs - 60_000).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', name: 'read_file', arguments: { path: piReadPath } }],
        },
      }),
    );

    const opens = await countTranscriptAssetOpens(scan.assets, {
      homeDir,
      windowDays: 30,
      nowMs,
    });
    expect(opens.counts.get(rkm.id)?.openCount30d).toBe(1);

    // Archive: both host symlinks are unlinked, canonical source remains untouched
    const archiveRes = await archiveContextAssetSafe(rkm.id, scan.assetMap, {
      homeDir,
      vigilRoot,
      nowMs,
    });
    expect(archiveRes.ok).toBe(true);
    expect(existsSync(agyMount)).toBe(false);
    expect(existsSync(piMount)).toBe(false);
    expect(existsSync(ccSwitchSkillMd)).toBe(true);
    expect(await readFile(ccSwitchSkillMd, 'utf8')).toContain('Canonical content');

    const scanAfterArchive = await scanRawContextAssets({ homeDir, vigilRoot });
    expect(scanAfterArchive.assets.find((a) => a.id === rkm.id)).toBeUndefined();
    expect(scanAfterArchive.archivedAssets).toHaveLength(1);
    expect(scanAfterArchive.archivedAssets[0]?.isSymlink).toBe(true);
    expect(scanAfterArchive.archivedAssets[0]?.mountCount).toBe(2);

    // Restore: both host symlinks are recreated pointing to original targets
    const restoreRes = await restoreContextAssetSafe(rkm.id, {
      homeDir,
      vigilRoot,
    });
    expect(restoreRes.ok).toBe(true);
    expect((await lstat(agyMount)).isSymbolicLink()).toBe(true);
    expect((await lstat(piMount)).isSymbolicLink()).toBe(true);
    expect(await readlink(agyMount)).toBe(ccSwitchSkillDir);
    expect(await readlink(piMount)).toBe(ccSwitchSkillDir);
    expect(existsSync(ccSwitchSkillMd)).toBe(true);

    const scanAfterRestore = await scanRawContextAssets({ homeDir, vigilRoot });
    expect(scanAfterRestore.archivedAssets).toHaveLength(0);
    expect(scanAfterRestore.assets.find((a) => a.id === rkm.id)?.mountCount).toBe(2);
  });

  it('merges global skills strictly by Skill name across symlink and physical copies, and archives/restores mixed mounts losslessly', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil');

    const sameContent =
      '---\nname: ai-coding-usage\ndescription: Usage stats\n---\n# AI Coding Usage\nIdentical body\n';
    const olderContent =
      '---\nname: ai-coding-usage\ndescription: Usage stats v1\n---\n# AI Coding Usage\nOlder divergent body\n';

    const ccSkillDir = path.join(homeDir, '.cc-switch', 'skills', 'ai-coding-usage');
    const ccSkillMd = path.join(ccSkillDir, 'SKILL.md');
    await writeText(ccSkillMd, sameContent);

    const agyMount = path.join(homeDir, '.gemini', 'config', 'skills', 'ai-coding-usage');
    await mkdir(path.dirname(agyMount), { recursive: true });
    await symlink(ccSkillDir, agyMount, 'dir');

    const claudeDir = path.join(homeDir, '.claude', 'skills', 'ai-coding-usage');
    const claudeSkillMd = path.join(claudeDir, 'SKILL.md');
    await writeText(claudeSkillMd, sameContent);

    const codexDir = path.join(homeDir, '.codex', 'skills', 'ai-coding-usage');
    const codexSkillMd = path.join(codexDir, 'SKILL.md');
    await writeText(codexSkillMd, olderContent);

    const scan = await scanRawContextAssets({ homeDir, vigilRoot });
    const matched = scan.assets.filter((a) => a.name === 'ai-coding-usage');
    expect(matched).toHaveLength(1);

    const merged = matched[0]!;
    expect(merged.mountCount).toBe(3);
    expect(merged.hostSource).toBe('antigravity · claude · codex');
    expect(merged.isSymlink).toBe(true);
    expect(merged.mountedPaths).toEqual([agyMount, claudeDir, codexDir]);
    expect(merged.canonicalSourcePath).toBe(await realpath(ccSkillMd));

    // Mixed archive (1 symlink + 2 physical directories) and lossless restore
    const archRes = await archiveContextAssetSafe(merged.id, scan.assetMap, {
      homeDir,
      vigilRoot,
      nowMs: 1700000005000,
    });
    expect(archRes.ok).toBe(true);
    expect(existsSync(agyMount)).toBe(false);
    expect(existsSync(claudeDir)).toBe(false);
    expect(existsSync(codexDir)).toBe(false);
    expect(existsSync(ccSkillMd)).toBe(true);

    const restRes = await restoreContextAssetSafe(merged.id, {
      homeDir,
      vigilRoot,
    });
    expect(restRes.ok).toBe(true);
    expect((await lstat(agyMount)).isSymbolicLink()).toBe(true);
    expect((await lstat(claudeDir)).isSymbolicLink()).toBe(false);
    expect((await lstat(codexDir)).isSymbolicLink()).toBe(false);
    expect(await readFile(claudeSkillMd, 'utf8')).toBe(sameContent);
    expect(await readFile(codexSkillMd, 'utf8')).toBe(olderContent);
    expect(await readlink(agyMount)).toBe(ccSkillDir);
  });
});
