import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  inspectThirdPartyHooksSync,
  removeThirdPartyHookFromConfig,
} from '../../src/app/daemon/hook-health.js';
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
    const expectedEntry = {
      matcher: '.*',
      hooks: [
        {
          type: 'command',
          command: '/Users/test/.codeisland/codeisland-bridge --source antigravity',
        },
      ],
    };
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
            PreToolUse: [expectedEntry],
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
      displayConfigPath: '~/.gemini/config/hooks.json',
      homeDir: '/Users/test',
      existsFn: (target) => target === '/usr/local/bin/node' || target === '/Users/test/agentBuild/dist/cli.js',
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toEqual({
      kind: 'broken_binary',
      name: 'codeisland',
      missingPath: '/Users/test/.codeisland/codeisland-bridge',
      events: ['PreToolUse'],
      configPath: '~/.gemini/config/hooks.json',
      entries: [
        {
          eventName: 'PreToolUse',
          providerKey: 'codeisland',
          jsonPath: 'codeisland.PreToolUse[0]',
          matcher: '.*',
          command: '/Users/test/.codeisland/codeisland-bridge --source antigravity',
          line: 17,
          endLine: 25,
          snippet: JSON.stringify(expectedEntry, null, 2),
          missingPath: '/Users/test/.codeisland/codeisland-bridge',
        },
      ],
      message: '第三方 Hook（codeisland）目标程序已不存在，会阻断 Agent 工具调用',
    });
  });

  it('detects coexisting active third-party PreToolUse hook in Claude settings.json while ignoring Vigil', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const existingThirdPartyBin = path.join(dir, 'third-party-guard.sh');
    await writeFile(existingThirdPartyBin, '#!/bin/sh\nexit 0\n', 'utf8');

    const expectedEntry = {
      matcher: 'Bash',
      hooks: [
        {
          type: 'command',
          command: `${existingThirdPartyBin} --check`,
        },
      ],
    };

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
            expectedEntry,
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
        entries: [
          {
            eventName: 'PreToolUse',
            jsonPath: 'hooks.PreToolUse[1]',
            matcher: 'Bash',
            command: `${existingThirdPartyBin} --check`,
            line: 1,
            endLine: 1,
            snippet: JSON.stringify(expectedEntry, null, 2),
          },
        ],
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
        entries: [
          {
            eventName: 'PreToolUse',
            jsonPath: 'hooks.PreToolUse[0]',
            matcher: 'Bash',
            command: 'node /missing/third-party.js --strict',
            line: 5,
            endLine: 13,
            snippet: JSON.stringify(
              {
                matcher: 'Bash',
                hooks: [
                  {
                    type: 'command',
                    command: 'node /missing/third-party.js --strict',
                  },
                ],
              },
              null,
              2,
            ),
            missingPath: '/missing/third-party.js',
          },
        ],
        message: '第三方 Hook（third-party.js）目标程序已不存在，会阻断 Agent 工具调用',
      },
    ]);
  });

  it('locates exact nested hook line range and snippet when multiple hooks share a matcher block', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    await writeFile(
      settingsPath,
      [
        '{',
        '  "hooks": {',
        '    "PreToolUse": [',
        '      {',
        '        "matcher": "Bash",',
        '        "hooks": [',
        '          {',
        '            "type": "command",',
        '            "command": "/usr/local/bin/node /opt/vigil/dist/cli.js hook claude"',
        '          },',
        '          {',
        '            "type": "command",',
        '            "command": "/Users/test/.codeisland/codeisland-bridge --nested"',
        '          }',
        '        ]',
        '      }',
        '    ]',
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    );

    const issues = inspectThirdPartyHooksSync({
      sourceId: 'claude-code',
      configPath: settingsPath,
      homeDir: '/Users/test',
      existsFn: () => false,
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]?.entries).toEqual([
      {
        eventName: 'PreToolUse',
        jsonPath: 'hooks.PreToolUse[0].hooks[1]',
        matcher: 'Bash',
        command: '/Users/test/.codeisland/codeisland-bridge --nested',
        line: 11,
        endLine: 14,
        snippet: JSON.stringify(
          {
            type: 'command',
            command: '/Users/test/.codeisland/codeisland-bridge --nested',
          },
          null,
          2,
        ),
        missingPath: '/Users/test/.codeisland/codeisland-bridge',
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
    const permEntry = {
      hooks: [
        {
          type: 'command',
          command: '/Users/test/.codeisland/codeisland-bridge --perm',
        },
      ],
    };
    await writeFile(
      hooksPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            'FOO=1 sh -c "~/.codeisland/codeisland-bridge --source dsh"',
            'npx -y @acme/interactive-guard',
          ],
          PermissionRequest: [permEntry],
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
        entries: [
          {
            eventName: 'PreToolUse',
            jsonPath: 'hooks.PreToolUse[0]',
            command: 'FOO=1 sh -c "~/.codeisland/codeisland-bridge --source dsh"',
            line: 1,
            endLine: 1,
            snippet: JSON.stringify('FOO=1 sh -c "~/.codeisland/codeisland-bridge --source dsh"', null, 2),
            missingPath: '/Users/test/.codeisland/codeisland-bridge',
          },
          {
            eventName: 'PermissionRequest',
            jsonPath: 'hooks.PermissionRequest[0]',
            command: '/Users/test/.codeisland/codeisland-bridge --perm',
            line: 1,
            endLine: 1,
            snippet: JSON.stringify(permEntry, null, 2),
            missingPath: '/Users/test/.codeisland/codeisland-bridge',
          },
        ],
        message: '第三方 Hook（codeisland）目标程序已不存在，会阻断 Agent 工具调用',
      },
      {
        kind: 'coexisting_hook',
        name: '@acme/interactive-guard',
        events: ['PreToolUse'],
        entries: [
          {
            eventName: 'PreToolUse',
            jsonPath: 'hooks.PreToolUse[1]',
            command: 'npx -y @acme/interactive-guard',
            line: 1,
            endLine: 1,
            snippet: JSON.stringify('npx -y @acme/interactive-guard', null, 2),
          },
        ],
        message: '同宿主还挂载了第三方 Hook（@acme/interactive-guard），可能出现重复弹窗或串行拦截',
      },
    ]);
  });

  it('surfaces hookIssues in SourceRegistry.getStatuses() only when issues exist', async () => {
    const homeDir = await makeTempDir();
    const stateDir = path.join(homeDir, '.agentpulse');
    const agyConfigDir = path.join(homeDir, '.gemini', 'config');
    await mkdir(agyConfigDir, { recursive: true });
    const entry = {
      hooks: [{ type: 'command', command: '/missing/codeisland-bridge' }],
    };
    await writeFile(
      path.join(agyConfigDir, 'hooks.json'),
      JSON.stringify({
        codeisland: {
          PreToolUse: [entry],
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
        configPath: '~/.gemini/config/hooks.json',
        entries: [
          {
            eventName: 'PreToolUse',
            providerKey: 'codeisland',
            jsonPath: 'codeisland.PreToolUse[0]',
            command: '/missing/codeisland-bridge',
            line: 1,
            endLine: 1,
            snippet: JSON.stringify(entry, null, 2),
            missingPath: '/missing/codeisland-bridge',
          },
        ],
        message: '第三方 Hook（codeisland）目标程序已不存在，会阻断 Agent 工具调用',
      },
    ]);
    expect(claudeStatus?.hookIssues).toBeUndefined();
    expect('hookIssues' in (claudeStatus ?? {})).toBe(false);
  });
});

describe('removeThirdPartyHookFromConfig', () => {
  it('removes dead codeisland hooks across events while preserving JSONC comments, top-level keys, Vigil and other third-party hooks, and creates exact backup', async () => {
    const homeDir = await makeTempDir();
    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    const backupDir = path.join(homeDir, '.agentpulse', 'backups');
    await mkdir(path.dirname(settingsPath), { recursive: true });

    const originalRaw = [
      '{',
      '  // keep user model preference',
      '  "model": "opus",',
      '  "hooks": {',
      '    "PreToolUse": [',
      '      {',
      '        "matcher": "*",',
      '        "hooks": [',
      '          {',
      '            "type": "command",',
      '            "command": "/usr/local/bin/node /opt/vigil/dist/cli.js hook claude"',
      '          }',
      '        ]',
      '      },',
      '      {',
      '        "matcher": ".*",',
      '        "hooks": [',
      '          {',
      '            "type": "command",',
      '            "command": "/Users/test/.codeisland/codeisland-bridge --source claude"',
      '          }',
      '        ]',
      '      },',
      '      {',
      '        "matcher": "Bash",',
      '        "hooks": [',
      '          {',
      '            "type": "command",',
      '            "command": "/opt/other/guard.sh --check"',
      '          }',
      '        ]',
      '      }',
      '    ],',
      '    "PostToolUse": [',
      '      {',
      '        "matcher": ".*",',
      '        "hooks": [',
      '          {',
      '            "type": "command",',
      '            "command": "/Users/test/.codeisland/codeisland-bridge --post"',
      '          }',
      '        ]',
      '      }',
      '    ]',
      '  },',
      '  // keep env block untouched',
      '  "env": {',
      '    "FOO": "bar"',
      '  }',
      '}',
      '',
    ].join('\n');
    await writeFile(settingsPath, originalRaw, 'utf8');

    const result = await removeThirdPartyHookFromConfig({
      sourceId: 'claude-code',
      configPath: settingsPath,
      hookName: 'codeisland',
      backupDir,
      homeDir,
    });

    expect(result.ok).toBe(true);
    expect(result.removedCount).toBe(2);
    expect(result.backupPath).toBeDefined();
    expect(result.message).toContain('已清理 2 处「codeisland」Hook');
    expect(result.message).toContain('~/.agentpulse/backups/');

    const backupRaw = await readFile(result.backupPath!, 'utf8');
    expect(backupRaw).toBe(originalRaw);

    const updatedRaw = await readFile(settingsPath, 'utf8');
    expect(updatedRaw).toContain('// keep user model preference');
    expect(updatedRaw).toContain('// keep env block untouched');
    expect(updatedRaw).toContain('"model": "opus"');
    expect(updatedRaw).toContain('"FOO": "bar"');
    expect(updatedRaw).toContain('/opt/vigil/dist/cli.js hook claude');
    expect(updatedRaw).toContain('/opt/other/guard.sh --check');
    expect(updatedRaw).not.toContain('codeisland');
    expect(updatedRaw).not.toContain('PostToolUse');
  });

  it('drops only the matching nested hook when sharing a matcher block, and drops empty AGY provider keys cleanly', async () => {
    const dir = await makeTempDir();
    const backupDir = path.join(dir, 'backups');

    // Case 1: shared matcher block in Claude settings.json
    const settingsPath = path.join(dir, 'settings.json');
    await writeFile(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [
                  {
                    type: 'command',
                    command: '/usr/local/bin/node /opt/vigil/dist/cli.js hook claude',
                  },
                  {
                    type: 'command',
                    command: '/missing/third-party-a.sh',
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

    const claudeRes = await removeThirdPartyHookFromConfig({
      sourceId: 'claude-code',
      configPath: settingsPath,
      hookName: 'third-party-a.sh',
      backupDir,
      homeDir: dir,
    });
    expect(claudeRes.ok).toBe(true);
    expect(claudeRes.removedCount).toBe(1);

    const claudeUpdated = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
    };
    expect(claudeUpdated.hooks.PreToolUse).toHaveLength(1);
    expect(claudeUpdated.hooks.PreToolUse[0]?.matcher).toBe('Bash');
    expect(claudeUpdated.hooks.PreToolUse[0]?.hooks).toEqual([
      {
        type: 'command',
        command: '/usr/local/bin/node /opt/vigil/dist/cli.js hook claude',
      },
    ]);

    // Case 2: AGY provider key removed completely when its last event becomes empty
    const agyHooksPath = path.join(dir, 'hooks.json');
    await writeFile(
      agyHooksPath,
      JSON.stringify(
        {
          'agent-pulse': {
            PreToolUse: [
              {
                matcher: 'run_command',
                hooks: [
                  {
                    type: 'command',
                    command: '/usr/local/bin/node /opt/vigil/dist/cli.js hook pre-tool',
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
                    command: '/missing/codeisland-bridge',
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

    const agyRes = await removeThirdPartyHookFromConfig({
      sourceId: 'antigravity',
      configPath: agyHooksPath,
      hookName: 'codeisland',
      backupDir,
      homeDir: dir,
    });
    expect(agyRes.ok).toBe(true);
    expect(agyRes.removedCount).toBe(1);

    const agyUpdated = JSON.parse(await readFile(agyHooksPath, 'utf8')) as Record<string, unknown>;
    expect('codeisland' in agyUpdated).toBe(false);
    expect('agent-pulse' in agyUpdated).toBe(true);
  });

  it('never deletes Vigil commands even if hookName or hookCommands targets Vigil', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const backupDir = path.join(dir, 'backups');
    const vigilCmd = '/usr/local/bin/node /opt/vigil/dist/cli.js hook claude';
    const raw = JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [{ type: 'command', command: vigilCmd }],
            },
          ],
        },
      },
      null,
      2,
    );
    await writeFile(settingsPath, raw, 'utf8');

    const res = await removeThirdPartyHookFromConfig({
      sourceId: 'claude-code',
      configPath: settingsPath,
      hookName: 'cli.js',
      hookCommands: [vigilCmd],
      backupDir,
      homeDir: dir,
    });

    expect(res.ok).toBe(false);
    expect(res.removedCount).toBe(0);
    expect(await readFile(settingsPath, 'utf8')).toBe(raw);
    await expect(readdir(backupDir)).rejects.toThrow();
  });

  it('returns ok: false with no backup for non-matching hook, pi source, or malformed JSON', async () => {
    const dir = await makeTempDir();
    const backupDir = path.join(dir, 'backups');
    const settingsPath = path.join(dir, 'settings.json');
    await writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [{ command: '/missing/other.sh' }],
        },
      }),
      'utf8',
    );

    const notFound = await removeThirdPartyHookFromConfig({
      sourceId: 'claude-code',
      configPath: settingsPath,
      hookName: 'codeisland',
      backupDir,
      homeDir: dir,
    });
    expect(notFound.ok).toBe(false);
    expect(notFound.removedCount).toBe(0);

    const piRes = await removeThirdPartyHookFromConfig({
      sourceId: 'pi',
      configPath: settingsPath,
      hookName: 'other.sh',
      backupDir,
      homeDir: dir,
    });
    expect(piRes.ok).toBe(false);
    expect(piRes.removedCount).toBe(0);

    const malformedPath = path.join(dir, 'broken.json');
    await writeFile(malformedPath, '{ broken json', 'utf8');
    const malformedRes = await removeThirdPartyHookFromConfig({
      sourceId: 'codex',
      configPath: malformedPath,
      hookName: 'other.sh',
      backupDir,
      homeDir: dir,
    });
    expect(malformedRes.ok).toBe(false);
    expect(malformedRes.removedCount).toBe(0);

    await expect(readdir(backupDir)).rejects.toThrow();
  });

  it('supports SourceRegistry.applyControl remove_third_party_hook end-to-end', async () => {
    const homeDir = await makeTempDir();
    const stateDir = path.join(homeDir, '.agentpulse');
    const agyConfigDir = path.join(homeDir, '.gemini', 'config');
    await mkdir(agyConfigDir, { recursive: true });
    const agyHooksPath = path.join(agyConfigDir, 'hooks.json');
    const targetCmd = '/missing/codeisland-bridge --source antigravity';

    await writeFile(
      agyHooksPath,
      JSON.stringify(
        {
          'agent-pulse': {
            PreToolUse: [
              {
                matcher: 'run_command',
                hooks: [
                  {
                    type: 'command',
                    command: '/usr/local/bin/node /opt/vigil/dist/cli.js hook pre-tool',
                  },
                ],
              },
            ],
          },
          codeisland: {
            PreToolUse: [
              {
                matcher: '.*',
                hooks: [{ type: 'command', command: targetCmd }],
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const registry = new SourceRegistry({
      tailers: {},
      homeDir,
      stateDir,
    });

    expect(
      registry.getStatuses().find((s) => s.id === 'antigravity')?.hookIssues,
    ).toHaveLength(1);

    const missingNameResult = await registry.applyControl({
      sourceId: 'antigravity',
      op: 'remove_third_party_hook',
      hookName: '   ',
    });
    expect(missingNameResult.ok).toBe(false);

    const controlResult = await registry.applyControl({
      sourceId: 'antigravity',
      op: 'remove_third_party_hook',
      hookName: 'codeisland',
      hookCommands: [targetCmd],
    });
    expect(controlResult.ok).toBe(true);
    expect(controlResult.op).toBe('remove_third_party_hook');
    expect(controlResult.message).toContain('已清理 1 处「codeisland」Hook');

    const backups = await readdir(path.join(stateDir, 'backups'));
    expect(backups.some((f) => f.startsWith('antigravity-hooks.json-') && f.endsWith('.bak'))).toBe(
      true,
    );

    const agyAfter = registry.getStatuses().find((s) => s.id === 'antigravity');
    expect(agyAfter?.hookIssues).toBeUndefined();
  });

  it('cleans all 6 events from Copilot sibling file codeisland.json (using bash field), backs up & removes empty sibling file, and clears inspectThirdPartyHooksSync', async () => {
    const homeDir = await makeTempDir();
    const stateDir = path.join(homeDir, '.agentpulse');
    const copilotHooksDir = path.join(homeDir, '.copilot', 'hooks');
    const backupDir = path.join(stateDir, 'backups');
    await mkdir(copilotHooksDir, { recursive: true });

    const vigilJsonPath = path.join(copilotHooksDir, 'vigil.json');
    const codeislandJsonPath = path.join(copilotHooksDir, 'codeisland.json');

    const vigilRaw = JSON.stringify(
      {
        version: 1,
        hooks: {
          preToolUse: [
            {
              type: 'command',
              bash: '/usr/local/bin/node /opt/vigil/dist/cli.js hook copilot',
            },
          ],
        },
      },
      null,
      2,
    );
    await writeFile(vigilJsonPath, vigilRaw, 'utf8');

    const events = [
      'sessionStart',
      'userPromptSubmitted',
      'postToolUse',
      'sessionEnd',
      'preToolUse',
      'errorOccurred',
    ] as const;
    const codeislandHooks: Record<string, unknown[]> = {};
    for (const ev of events) {
      codeislandHooks[ev] = [
        {
          type: 'command',
          bash: `${homeDir}/.codeisland/codeisland-bridge --source copilot --event ${ev}`,
        },
      ];
    }
    const codeislandRaw = JSON.stringify(
      {
        version: 1,
        hooks: codeislandHooks,
      },
      null,
      2,
    );
    await writeFile(codeislandJsonPath, codeislandRaw, 'utf8');

    // 1. 巡检能发现 codeisland.json 中的 6 处失效 Hook
    const issuesBefore = inspectThirdPartyHooksSync({
      sourceId: 'copilot',
      configPath: vigilJsonPath,
      displayConfigPath: '~/.copilot/hooks/vigil.json',
      homeDir,
      existsFn: () => false,
    });
    expect(issuesBefore).toHaveLength(1);
    expect(issuesBefore[0]?.name).toBe('codeisland');
    expect(issuesBefore[0]?.configPath).toBe('~/.copilot/hooks/codeisland.json');
    expect(issuesBefore[0]?.events).toEqual([...events]);
    expect(issuesBefore[0]?.entries).toHaveLength(6);

    // 2. 通过默认 configPath（vigil.json）一键清理 codeisland，自动定位并清理兄弟文件
    const cleanRes = await removeThirdPartyHookFromConfig({
      sourceId: 'copilot',
      configPath: vigilJsonPath,
      displayPath: '~/.copilot/hooks/vigil.json',
      hookName: 'codeisland',
      hookCommands: issuesBefore[0]!.entries!.map((e) => e.command),
      backupDir,
      homeDir,
    });

    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.removedCount).toBe(6);
    expect(cleanRes.backupPath).toBeDefined();
    expect(cleanRes.message).toContain(
      '已从 ~/.copilot/hooks/codeisland.json 清理「codeisland」的 6 处配置并移除空配置文件',
    );
    expect(await readFile(cleanRes.backupPath!, 'utf8')).toBe(codeislandRaw);

    // 3. 空残余兄弟文件 codeisland.json 已被删除，vigil.json 完好无损
    expect(existsSync(codeislandJsonPath)).toBe(false);
    expect(await readFile(vigilJsonPath, 'utf8')).toBe(vigilRaw);

    // 4. 再次巡检返回 []
    const issuesAfter = inspectThirdPartyHooksSync({
      sourceId: 'copilot',
      configPath: vigilJsonPath,
      displayConfigPath: '~/.copilot/hooks/vigil.json',
      homeDir,
      existsFn: () => false,
    });
    expect(issuesAfter).toEqual([]);
  });

  it('preserves Copilot sibling file when other third-party hooks remain after removing target hook', async () => {
    const homeDir = await makeTempDir();
    const copilotHooksDir = path.join(homeDir, '.copilot', 'hooks');
    const backupDir = path.join(homeDir, '.agentpulse', 'backups');
    await mkdir(copilotHooksDir, { recursive: true });

    const vigilJsonPath = path.join(copilotHooksDir, 'vigil.json');
    const mixedSiblingPath = path.join(copilotHooksDir, 'custom.json');
    await writeFile(vigilJsonPath, JSON.stringify({ version: 1, hooks: {} }), 'utf8');
    await writeFile(
      mixedSiblingPath,
      JSON.stringify(
        {
          version: 1,
          hooks: {
            preToolUse: [
              {
                type: 'command',
                bash: `${homeDir}/.codeisland/codeisland-bridge --source copilot --event preToolUse`,
              },
              {
                type: 'command',
                bash: '/opt/other-tool/guard.sh --copilot',
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const res = await removeThirdPartyHookFromConfig({
      sourceId: 'copilot',
      configPath: vigilJsonPath,
      displayPath: '~/.copilot/hooks/vigil.json',
      hookName: 'codeisland',
      backupDir,
      homeDir,
    });

    expect(res.ok).toBe(true);
    expect(res.removedCount).toBe(1);
    expect(existsSync(mixedSiblingPath)).toBe(true);
    const updated = JSON.parse(await readFile(mixedSiblingPath, 'utf8')) as {
      hooks: { preToolUse: Array<{ bash: string }> };
    };
    expect(updated.hooks.preToolUse).toEqual([
      {
        type: 'command',
        bash: '/opt/other-tool/guard.sh --copilot',
      },
    ]);
  });
});
