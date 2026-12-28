import { describe, expect, it } from 'vitest';

import {
  MacOsProcessProbeAdapter,
  classifyBlockingKind,
  parsePsOutput,
  probeEntriesForCommand,
} from '../../src/adapters/process-probe/index.js';

describe('process-probe multi-core physics, single_core_high_cpu, and stopped/zombie detection', () => {
  it('classifies multi-core process (>= 125% total subtree CPU) as multi_core_active with worker stats', () => {
    const entries = parsePsOutput([
      '5001 1 468.2 R python3 scripts/heavy_compute.py',
    ].join('\n'));

    const res = probeEntriesForCommand(entries, {
      command: 'python3 scripts/heavy_compute.py',
      commandKey: 'script:heavy_compute.py',
    });

    expect(res.verdict).toBe('multi_core_active');
    expect(res.totalSubtreeCpuPercent).toBe(468.2);
    expect(res.activeWorkersCount).toBe(1);
    expect(res.cpuPercent).toBe(468.2);
    expect(res.detail).toContain('多核并行计算中');
  });

  it('classifies subtree with >= 2 active worker processes (>=15% CPU each) as multi_core_active', () => {
    const entries = parsePsOutput([
      '6001 1 20.0 S python3 scripts/parallel.py',
      '6002 6001 40.0 R python3 -c worker1',
      '6003 6001 40.0 R python3 -c worker2',
    ].join('\n'));

    const res = probeEntriesForCommand(entries, {
      command: 'python3 scripts/parallel.py',
      commandKey: 'script:parallel.py',
    });

    expect(res.verdict).toBe('multi_core_active');
    expect(res.totalSubtreeCpuPercent).toBe(100);
    expect(res.activeWorkersCount).toBe(3);
  });

  it('classifies single-core 85%-120% CPU process as single_core_high_cpu and promotes to running on stdout/pid/socket progress', () => {
    const entries = parsePsOutput([
      '7001 1 98.5 01:12.00 ?? R python3 scripts/spin.py',
    ].join('\n'));

    const first = probeEntriesForCommand(entries, {
      command: 'python3 scripts/spin.py',
      commandKey: 'script:spin.py',
      lsofInspect: {
        cwds: ['/Users/dev/proj'],
        cwdByPid: new Map([[7001, '/Users/dev/proj']]),
        hasTtyOpen: false,
        hasStdinPipe: false,
        hasAnyIpSocket: false,
        establishedSockets: [],
        synOrHalfCloseSockets: [],
        stdoutFileBytes: 1024,
      },
    });

    expect(first.verdict).toBe('single_core_high_cpu');
    expect(first.totalSubtreeCpuPercent).toBe(98.5);
    expect(first.activeWorkersCount).toBe(1);
    expect(first.stdoutFileBytes).toBe(1024);

    // Growing stdout bytes promotes single_core_high_cpu -> running
    const progressed = probeEntriesForCommand(entries, {
      command: 'python3 scripts/spin.py',
      commandKey: 'script:spin.py',
      previousSample: {
        sampledAt: 1000,
        pid: 7001,
        stdoutFileBytes: 1024,
      },
      lsofInspect: {
        cwds: ['/Users/dev/proj'],
        cwdByPid: new Map([[7001, '/Users/dev/proj']]),
        hasTtyOpen: false,
        hasStdinPipe: false,
        hasAnyIpSocket: false,
        establishedSockets: [],
        synOrHalfCloseSockets: [],
        stdoutFileBytes: 2048,
      },
    });

    expect(progressed.verdict).toBe('running');
    expect(progressed.stdoutBytesDelta).toBe(1024);
    expect(progressed.detail).toContain('输出增长 +1024B');
  });

  it('collects lsof inspect telemetry for single_core_high_cpu in MacOsProcessProbeAdapter', async () => {
    let lsofCalledWith: readonly number[] | undefined;
    const adapter = new MacOsProcessProbeAdapter({
      runPs: async () => '7100 1 95.0 00:30.00 ?? R python3 scripts/single.py',
      runLsofInspect: async (pids) => {
        lsofCalledWith = pids;
        return ['p7100', 'f1', 'tREG', 's4096', 'n/tmp/out.log'].join('\n');
      },
    });

    const res = await adapter.probeCommand({
      command: 'python3 scripts/single.py',
      commandKey: 'script:single.py',
    });

    expect(lsofCalledWith).toEqual([7100]);
    expect(res.verdict).toBe('single_core_high_cpu');
    expect(res.stdoutFileBytes).toBe(4096);
  });

  it('detects direct shebang script build/check/sync subcommands as active_build_tree', () => {
    const entries = parsePsOutput([
      '8001 1 45.0 R /opt/plugins/my-tool.mjs build --all',
    ].join('\n'));

    const res = probeEntriesForCommand(entries, {
      command: '/opt/plugins/my-tool.mjs build --all',
      commandKey: 'my-tool.mjs',
    });

    expect(res.verdict).toBe('active_build_tree');
    expect(res.detail).toContain('my-tool');
  });

  it('detects stopped (T) and zombie (Z) processes as waiting_io_or_input with blockingKind stopped_or_zombie', () => {
    expect(classifyBlockingKind({ matchedState: 'T' })).toBe('stopped_or_zombie');
    expect(classifyBlockingKind({ matchedState: 'T+' })).toBe('stopped_or_zombie');
    expect(classifyBlockingKind({ matchedState: 'Z' })).toBe('stopped_or_zombie');
    expect(classifyBlockingKind({ matchedState: 'Z+' })).toBe('stopped_or_zombie');

    const entries = parsePsOutput([
      '9001 1 0.0 00:01.00 ttys001 Z python3 scripts/zombie.py',
    ].join('\n'));
    const res = probeEntriesForCommand(entries, {
      command: 'python3 scripts/zombie.py',
      commandKey: 'script:zombie.py',
    });
    expect(res.verdict).toBe('waiting_io_or_input');
    expect(res.blockingKind).toBe('stopped_or_zombie');
  });
});
