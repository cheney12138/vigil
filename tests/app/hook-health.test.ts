import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { inspectThirdPartyHooksSync } from '../../src/app/daemon/hook-health.js';
import { SourceRegistry } from '../../src/app/daemon/source-registry.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-hook-health-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('inspectThirdPartyHooksSync', () => {
  it('detects broken third-party codeisland hook in AGY hooks.json and ignores agent-pulse', async () => {
    const dir = await makeTempDir();
    const hooksPath = path.join(dir, 'hooks.json');
    await writeFile(
      hooksPath,
      JSON.stringify(
        {
          'agent-pulse': {
            PreToolUse: [
              {
                matcher: 'ask_question|run_command',
                hooks: [
                  {
                    type: 'command',
                    command: '/usr/local/bin/node /Users/test/agentBuild/dist/cli.js hook pre-tool',
                  },
                ],
              },
            ],
          },
          codeisland: {
            PreToolUse: [
              {
                matcher: '.*',
                hooks: [
                  {
                    type: 'command',
                    command: '/Users/test/.codeisland/codeisland-bridge --source antigravity',
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const issues = inspectThirdPartyHooksSync({
      sourceId: 'antigravity',
      configPath: hooksPath,
      homeDir: '/Users/test',
      existsFn: (target) => target === '/usr/local/bin/node' || target === '/Users/test/agentBuild/dist/cli.js',
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toEqual({
      kind: 'broken_binary',
      name: 'codeisland',
      missingPath: '/Users/test/.codeisland/codeisland-bridge',
      events: ['PreToolUse'],
      message: '第三方 Hook（codeisland）目标程序已不存在，会阻断 Agent 工具调用',
    });
  });

  it('detects coexisting active third-party PreToolUse hook in Claude settings.json while ignoring Vigil', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const existingThirdPartyBin = path.join(dir, 'third-party-guard.sh');
    await writeFile(existingThirdPartyBin, '#!/bin/sh\nexit 0\n', 'utf8');

    await writeFile(
      settingsPath,
      JSON.stringify({
        model: 'sonnet',
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                {
                  type: 'command',
                  command: '/usr/local/bin/node /opt/vigil/dist/cli.js hook claude',
                },
              ],
            },
            {
              matcher: 'Bash',
              hooks: [
                {
                  type: 'command',
                  command: `${existingThirdPartyBin} --check`,
                },
              ],
            },
          ],
        },
      }),
      'utf8',
    );

    const issues = inspectThirdPartyHooksSync({
      sourceId: 'claude-code',
      configPath: settingsPath,
      homeDir: dir,
      existsFn: (target) => target === existingThirdPartyBin,
    });

    expect(issues).toEqual([
      {
        kind: 'coexisting_hook',
        name: 'third-party-guard.sh',
        events: ['PreToolUse'],
        message: '同宿主还挂载了第三方 Hook（third-party-guard.sh），可能出现重复弹窗或串行拦截',
      },
    ]);
  });

  it('parses Codex hooks.json with JSONC comments and detects broken node script path', async () => {
    const dir = await makeTempDir();
    const codexHooksPath = path.join(dir, 'hooks.json');
    await writeFile(
      codexHooksPath,
      `{
        // Codex third-party hooks
        "hooks": {
          "PreToolUse": [
            {
              "matcher": "Bash",
              "hooks": [
                {
                  "type": "command",
                  "command": "node /missing/third-party.js --strict", // trailing comment
                },
              ],
            },
          ],
        },
      }`,
      'utf8',
    );

    const issues = inspectThirdPartyHooksSync({
      sourceId: 'codex',
      configPath: codexHooksPath,
      homeDir: dir,
      existsFn: () => false,
    });

    expect(issues).toEqual([
      {
        kind: 'broken_binary',
        name: 'third-party.js',
        missingPath: '/missing/third-party.js',
        events: ['PreToolUse'],
        message: '第三方 Hook（third-party.js）目标程序已不存在，会阻断 Agent 工具调用',
      },
    ]);
  });

  it('returns empty array for active non-blocking Stop / Notification third-party hooks', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const notifyBin = path.join(dir, 'notify.sh');
    await writeFile(notifyBin, '#!/bin/sh\n', 'utf8');

    await writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          Stop: [{ command: notifyBin }],
          Notification: [{ hooks: [{ type: 'command', command: `bash ${notifyBin}` }] }],
        },
      }),
      'utf8',
    );

    const issues = inspectThirdPartyHooksSync({
      sourceId: 'claude-code',
      configPath: settingsPath,
      homeDir: dir,
      existsFn: (target) => target === notifyBin,
    });

    expect(issues).toEqual([]);
  });

  it('returns empty array without throwing when file is missing or JSON is malformed', async () => {
    const dir = await makeTempDir();
    const missingPath = path.join(dir, 'does-not-exist.json');
    const malformedPath = path.join(dir, 'broken.json');
    await writeFile(malformedPath, '{ not valid jsonc [', 'utf8');

    expect(
      inspectThirdPartyHooksSync({
        sourceId: 'antigravity',
        configPath: missingPath,
      }),
    ).toEqual([]);

    expect(
      inspectThirdPartyHooksSync({
        sourceId: 'claude-code',
        configPath: malformedPath,
      }),
    ).toEqual([]);

    expect(
      inspectThirdPartyHooksSync({
        sourceId: 'pi',
        configPath: malformedPath,
      }),
    ).toEqual([]);
  });

  it('handles sh -c inner paths, homeDir expansion, bare PATH commands, and broken_binary priority', async () => {
    const dir = await makeTempDir();
    const hooksPath = path.join(dir, 'hooks.json');
    await writeFile(
      hooksPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            'FOO=1 sh -c "~/.codeisland/codeisland-bridge --source dsh"',
            'npx -y @acme/interactive-guard',
          ],
          PermissionRequest: [
            {
              hooks: [
                {
                  type: 'command',
                  command: '/Users/test/.codeisland/codeisland-bridge --perm',
                },
              ],
            },
          ],
          PostToolUse: ['python3 -m some_logger'],
        },
      }),
      'utf8',
    );

    const issues = inspectThirdPartyHooksSync({
      sourceId: 'dsh',
      configPath: hooksPath,
      homeDir: '/Users/test',
      existsFn: () => false,
    });

    expect(issues).toEqual([
      {
        kind: 'broken_binary',
        name: 'codeisland',
        missingPath: '/Users/test/.codeisland/codeisland-bridge',
        events: ['PreToolUse', 'PermissionRequest'],
        message: '第三方 Hook（codeisland）目标程序已不存在，会阻断 Agent 工具调用',
      },
      {
        kind: 'coexisting_hook',
        name: '@acme/interactive-guard',
        events: ['PreToolUse'],
        message: '同宿主还挂载了第三方 Hook（@acme/interactive-guard），可能出现重复弹窗或串行拦截',
      },
    ]);
  });

  it('surfaces hookIssues in SourceRegistry.getStatuses() only when issues exist', async () => {
    const homeDir = await makeTempDir();
    const stateDir = path.join(homeDir, '.agentpulse');
    const agyConfigDir = path.join(homeDir, '.gemini', 'config');
    await mkdir(agyConfigDir, { recursive: true });
    await writeFile(
      path.join(agyConfigDir, 'hooks.json'),
      JSON.stringify({
        codeisland: {
          PreToolUse: [
            {
              hooks: [{ type: 'command', command: '/missing/codeisland-bridge' }],
            },
          ],
        },
      }),
      'utf8',
    );

    const registry = new SourceRegistry({
      tailers: {},
      homeDir,
      stateDir,
    });

    const statuses = registry.getStatuses();
    const agyStatus = statuses.find((s) => s.id === 'antigravity');
    const claudeStatus = statuses.find((s) => s.id === 'claude-code');

    expect(agyStatus?.hookIssues).toEqual([
      {
        kind: 'broken_binary',
        name: 'codeisland',
        missingPath: '/missing/codeisland-bridge',
        events: ['PreToolUse'],
        message: '第三方 Hook（codeisland）目标程序已不存在，会阻断 Agent 工具调用',
      },
    ]);
    expect(claudeStatus?.hookIssues).toBeUndefined();
    expect('hookIssues' in (claudeStatus ?? {})).toBe(false);
  });
});
