import { describe, expect, it } from 'vitest';

import { probeEntriesForCommand, type PsProcessEntry } from '../../src/adapters/process-probe/index.js';

describe('probeEntriesForCommand · 通用脚本宿主防误匹配', () => {
  const cwd = '/Users/dev/service-alpha';

  it('系统常驻无关 node mcp-server 时，待授权的 node scripts/deploy.js 不会被误判为 alive', () => {
    const entries: PsProcessEntry[] = [
      {
        pid: 1001,
        ppid: 1,
        cpuPercent: 0.2,
        state: 'S',
        command: 'node /Users/dev/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs',
      },
    ];

    const result = probeEntriesForCommand(entries, {
      command: 'node scripts/deploy.js',
      commandKey: 'node',
      cwd,
    });

    expect(result.verdict).toBe('not_found');
  });

  it('系统常驻无关 python3 / bash 进程时，带脚本或引号参数的 python3 / bash 命令不会误判为 alive', () => {
    const entries: PsProcessEntry[] = [
      {
        pid: 2001,
        ppid: 1,
        cpuPercent: 0.1,
        state: 'S',
        command: 'python3 /opt/helper/background-agent.py',
      },
      {
        pid: 2002,
        ppid: 1,
        cpuPercent: 0.0,
        state: 'S',
        command: '/bin/bash -l',
      },
    ];

    expect(
      probeEntriesForCommand(entries, {
        command: 'python3 scripts/fix_data.py',
        commandKey: 'python3',
        cwd,
      }).verdict,
    ).toBe('not_found');

    expect(
      probeEntriesForCommand(entries, {
        command: 'bash -c "sleep 30"',
        commandKey: 'bash',
        cwd,
      }).verdict,
    ).toBe('not_found');
  });

  it('真实对应的脚本进程存在时仍能准确命中并返回对应 pid', () => {
    const entries: PsProcessEntry[] = [
      {
        pid: 1001,
        ppid: 1,
        cpuPercent: 0.2,
        state: 'S',
        command: 'node /Users/dev/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs',
      },
      {
        pid: 1002,
        ppid: 100,
        cpuPercent: 0.5,
        state: 'S',
        command: 'node scripts/deploy.js --env staging',
      },
    ];

    const result = probeEntriesForCommand(entries, {
      command: 'node scripts/deploy.js',
      commandKey: 'node',
      cwd,
    });

    expect(result.verdict).toBe('waiting_io_or_input');
    expect(result.pid).toBe(1002);
  });
});
