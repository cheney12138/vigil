import { describe, expect, it } from 'vitest';

import {
  classifyBlockingKind,
  MacOsProcessProbeAdapter,
  parseLsofCwdOutput,
  parseLsofInspectOutput,
  parsePsCpuTimeMs,
  parsePsOutput,
  probeEntriesForCommand,
  type PsProcessEntry,
} from '../../src/adapters/process-probe/index.js';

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

  it('cd macos && mcak dev 在存在 /bin/bash /opt/homebrew/bin/mcak dev（及子进程 xcodegen/rsync）时准确命中且绝不返回 not_found', () => {
    const withBuildChild: PsProcessEntry[] = [
      {
        pid: 3001,
        ppid: 1,
        cpuPercent: 0.0,
        state: 'S',
        command: '/bin/bash -l',
      },
      {
        pid: 3002,
        ppid: 3001,
        cpuPercent: 0.8,
        state: 'S',
        command: '/bin/bash /opt/homebrew/bin/mcak dev',
      },
      {
        pid: 3003,
        ppid: 3002,
        cpuPercent: 12.0,
        state: 'R',
        command: 'xcodegen generate',
      },
    ];

    const buildTreeResult = probeEntriesForCommand(withBuildChild, {
      command: 'cd macos && mcak dev',
      commandKey: 'cd macos',
      cwd: '/Users/dev/agentBuild',
    });
    expect(buildTreeResult.verdict).toBe('active_build_tree');
    expect(buildTreeResult.pid).toBe(3003);

    const withoutBuildChild: PsProcessEntry[] = [
      {
        pid: 3001,
        ppid: 1,
        cpuPercent: 0.0,
        state: 'S',
        command: '/bin/bash -l',
      },
      {
        pid: 3002,
        ppid: 3001,
        cpuPercent: 12.0,
        state: 'R',
        command: '/bin/bash /opt/homebrew/bin/mcak dev',
      },
      {
        pid: 3004,
        ppid: 3002,
        cpuPercent: 4.5,
        state: 'S',
        command: 'rsync -a build/ /Applications/Vigil.app/',
      },
    ];

    const runningResult = probeEntriesForCommand(withoutBuildChild, {
      command: 'cd macos && mcak dev',
      commandKey: 'mcak dev',
      cwd: '/Users/dev/agentBuild',
    });
    expect(runningResult.verdict).toBe('active_build_tree');
    expect(runningResult.pid).toBe(3002);
  });

  it('工作区编译兜底与 shell wrapper 识别：/bin/bash /opt/homebrew/bin/mcak dev 命中，bash -c "echo mcak" 不误判', () => {
    const repoCwd = '/Users/dev/repo';
    const cwdByPid = parseLsofCwdOutput(['p9101', 'fcwd', `n${repoCwd}/macos`].join('\n'));
    const mcakBuildEntries: PsProcessEntry[] = [
      {
        pid: 9101,
        ppid: 1,
        cpuPercent: 8.5,
        state: 'R',
        command: '/bin/bash /opt/homebrew/bin/mcak dev',
      },
    ];

    const matchedTree = probeEntriesForCommand(mcakBuildEntries, {
      command: 'cd /Users/dev/repo/macos && mcak dev',
      commandKey: 'mcak dev',
      cwd: repoCwd,
      cwdByPid,
    });
    expect(matchedTree.verdict).toBe('active_build_tree');
    expect(matchedTree.pid).toBe(9101);

    const mcakLowCpuEntries: PsProcessEntry[] = [
      {
        pid: 9101,
        ppid: 1,
        cpuPercent: 0.5,
        state: 'R',
        command: '/bin/bash /opt/homebrew/bin/mcak dev',
      },
    ];
    const matchedRunning = probeEntriesForCommand(mcakLowCpuEntries, {
      command: 'cd /Users/dev/repo/macos && mcak dev',
      commandKey: 'mcak dev',
      cwd: repoCwd,
      cwdByPid,
    });
    expect(matchedRunning.verdict).toBe('running');
    expect(matchedRunning.pid).toBe(9101);

    const inlineEchoEntries: PsProcessEntry[] = [
      {
        pid: 9102,
        ppid: 1,
        cpuPercent: 12.0,
        state: 'R',
        command: 'bash -c "echo mcak"',
      },
      {
        pid: 9103,
        ppid: 1,
        cpuPercent: 10.0,
        state: 'R',
        command: 'bash -lc "mcak dev"',
      },
    ];
    const falseMatch = probeEntriesForCommand(inlineEchoEntries, {
      command: 'npm run build',
      commandKey: 'npm run build',
      cwd: repoCwd,
      cwdByPid: parseLsofCwdOutput(
        ['p9102', 'fcwd', `n${repoCwd}/macos`, 'p9103', 'fcwd', `n${repoCwd}/macos`].join('\n'),
      ),
    });
    expect(falseMatch.verdict).toBe('not_found');
  });

  it('已匹配进程处于中等 CPU（例如 10% / state R）时返回 running，绝不误报 not_found', () => {
    const entries: PsProcessEntry[] = [
      {
        pid: 4001,
        ppid: 1,
        cpuPercent: 10.0,
        state: 'R',
        command: 'node scripts/migrate.js --dry-run',
      },
    ];

    const result = probeEntriesForCommand(entries, {
      command: 'node scripts/migrate.js --dry-run',
      commandKey: 'node',
      cwd,
    });

    expect(result.verdict).toBe('running');
    expect(result.pid).toBe(4001);
    expect(result.cpuPercent).toBe(10.0);
  });

  it('cd macos && mcak dev 在仅存在无关 bash -l 与 mcp-server 时仍返回 not_found', () => {
    const entries: PsProcessEntry[] = [
      {
        pid: 5001,
        ppid: 1,
        cpuPercent: 0.0,
        state: 'S',
        command: '/bin/bash -l',
      },
      {
        pid: 5002,
        ppid: 1,
        cpuPercent: 0.2,
        state: 'S',
        command: 'node /Users/dev/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs',
      },
    ];

    const result = probeEntriesForCommand(entries, {
      command: 'cd macos && mcak dev',
      commandKey: 'mcak dev',
      cwd: '/Users/dev/agentBuild',
    });

    expect(result.verdict).toBe('not_found');
  });

  it('外层封装命令（如 mcak）exec 替换为 dev.sh -> xcodebuild 且命令行含当前 cwd 时，通过工作区编译兜底识别为活跃进程', () => {
    const entries: PsProcessEntry[] = [
      {
        pid: 6001,
        ppid: 1,
        cpuPercent: 0.1,
        state: 'S',
        command: '/bin/bash /Users/dev/macos-app-kit/commands/dev.sh',
      },
      {
        pid: 6002,
        ppid: 6001,
        cpuPercent: 28.5,
        state: 'R',
        command: 'xcodebuild -project /Users/dev/agentBuild/macos/Vigil.xcodeproj -scheme Vigil build',
      },
      {
        pid: 6003,
        ppid: 1,
        cpuPercent: 18.0,
        state: 'R',
        command: 'xcodebuild -project /Users/dev/other-repo/macos/Other.xcodeproj -scheme Other build',
      },
    ];

    const matched = probeEntriesForCommand(entries, {
      command: 'cd macos && mcak dev',
      commandKey: 'mcak dev',
      cwd: '/Users/dev/agentBuild',
    });
    expect(matched.verdict).toBe('active_build_tree');
    expect(matched.pid).toBe(6002);

    const unrelated = probeEntriesForCommand(
      entries.filter((e) => e.pid !== 6002),
      {
        command: 'cd macos && mcak dev',
        commandKey: 'mcak dev',
        cwd: '/Users/dev/agentBuild',
      },
    );
    expect(unrelated.verdict).toBe('not_found');
  });

  it('相对路径编译命令（如 dev.sh -> xcodebuild -project Vigil.xcodeproj）命令行不含 cwd 时，通过真实进程 OS cwd 命中子目录', () => {
    const cwdByPid = parseLsofCwdOutput(
      [
        'p7001',
        'fcwd',
        'n/Users/dev/agentBuild/macos',
        'p7002',
        'fcwd',
        'n/Users/dev/agentBuild/macos',
        'p7003',
        'fcwd',
        'n/Users/dev/other-repo/macos',
      ].join('\n'),
    );
    expect(cwdByPid.get(7002)).toBe('/Users/dev/agentBuild/macos');

    const entries: PsProcessEntry[] = [
      {
        pid: 7001,
        ppid: 1,
        cpuPercent: 0.2,
        state: 'S',
        command: '/bin/bash /Users/dev/macos-app-kit/commands/dev.sh',
      },
      {
        pid: 7002,
        ppid: 7001,
        cpuPercent: 34.0,
        state: 'R',
        command: 'xcodebuild -project Vigil.xcodeproj -scheme Vigil -configuration Debug build',
      },
      {
        pid: 7003,
        ppid: 1,
        cpuPercent: 25.0,
        state: 'R',
        command: 'xcodebuild -project Other.xcodeproj -scheme Other build',
      },
    ];

    const matched = probeEntriesForCommand(entries, {
      command: 'cd macos && mcak dev',
      commandKey: 'mcak dev',
      cwd: '/Users/dev/agentBuild',
      cwdByPid,
    });
    expect(matched.verdict).toBe('active_build_tree');
    expect(matched.pid).toBe(7002);

    const devScriptOnly = probeEntriesForCommand([entries[0]!], {
      command: 'cd macos && mcak dev',
      commandKey: 'mcak dev',
      cwd: '/Users/dev/agentBuild',
      cwdByPid,
    });
    expect(devScriptOnly.verdict).toBe('waiting_io_or_input');
    expect(devScriptOnly.pid).toBe(7001);

    const otherRepoOnly = probeEntriesForCommand([entries[2]!], {
      command: 'cd macos && mcak dev',
      commandKey: 'mcak dev',
      cwd: '/Users/dev/agentBuild',
      cwdByPid,
    });
    expect(otherRepoOnly.verdict).toBe('not_found');
  });
});

describe('probeEntriesForCommand · macOS .app CLI 防串台普通桌面应用', () => {
  const chromeCliCommand =
    '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --disable-gpu --user-data-dir=/tmp/chrome-svg-render --screenshot=/Users/dev/vigil_logo_final_1024.png file:///Users/dev/vigil_final_1024.html';
  const desktopChromeEntries: PsProcessEntry[] = [
    {
      pid: 8001,
      ppid: 1,
      cpuPercent: 0.0,
      state: 'S',
      command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    },
    {
      pid: 8002,
      ppid: 8001,
      cpuPercent: 0.0,
      state: 'S',
      command:
        '/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/131.0.6778.205/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer) --type=renderer --user-data-dir=/Users/dev/Library/Application Support/Google/Chrome',
    },
  ];

  it('尚未启动的 headless Chrome CLI 不会被后台普通桌面 Google Chrome 误命中', () => {
    for (const commandKey of ['google chrome', 'Google Chrome']) {
      const result = probeEntriesForCommand(desktopChromeEntries, {
        command: chromeCliCommand,
        commandKey,
        cwd: '/Users/dev/agentBuild',
      });
      expect(result.verdict).toBe('not_found');
    }
  });

  it('同时存在桌面 Chrome 与真实运行的 headless Chrome 时，精确命中 headless 进程', () => {
    const entries: PsProcessEntry[] = [
      ...desktopChromeEntries,
      {
        pid: 8099,
        ppid: 1,
        cpuPercent: 14.5,
        state: 'R',
        command:
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --disable-gpu --user-data-dir=/tmp/chrome-svg-render --screenshot=/Users/dev/vigil_logo_final_1024.png file:///Users/dev/vigil_final_1024.html',
      },
    ];

    const result = probeEntriesForCommand(entries, {
      command: chromeCliCommand,
      commandKey: 'google chrome',
      cwd: '/Users/dev/agentBuild',
    });

    expect(result.verdict).toBe('running');
    expect(result.pid).toBe(8099);
  });
});

describe('probeEntriesForCommand · P1-12 工作区构建兜底不得劫持非构建审批命令', () => {
  const workspaceCwd = '/Users/dev/agentBuild';
  const tscWatchEntries: PsProcessEntry[] = [
    {
      pid: 9001,
      ppid: 1,
      cpuPercent: 3.2,
      state: 'S',
      command: `node ${workspaceCwd}/node_modules/.bin/tsc --watch --noEmit`,
    },
    {
      pid: 9002,
      ppid: 1,
      cpuPercent: 1.8,
      state: 'S',
      command: `tsc --watch -p ${workspaceCwd}/tsconfig.json`,
    },
    {
      pid: 9003,
      ppid: 1,
      cpuPercent: 4.1,
      state: 'R',
      command: 'vite --port 5173',
    },
  ];
  const cwdByPid = parseLsofCwdOutput(
    [
      'p9001',
      'fcwd',
      `n${workspaceCwd}`,
      'p9002',
      'fcwd',
      `n${workspaceCwd}`,
      'p9003',
      'fcwd',
      `n${workspaceCwd}`,
    ].join('\n'),
  );

  it('工作区运行 tsc --watch / vite 时，rm -rf / git push 等待授权命令绝不被误判为活跃进程', () => {
    const blockedApprovalCommands = [
      { command: 'rm -rf /tmp/x', commandKey: 'rm' },
      { command: 'git push origin main', commandKey: 'git push' },
      { command: 'git commit -m "wip"', commandKey: 'git commit' },
      { command: 'git reset --hard HEAD~1', commandKey: 'git reset' },
      { command: 'chmod +x scripts/deploy.sh', commandKey: 'chmod' },
      { command: 'mv dist/a.js dist/b.js', commandKey: 'mv' },
      { command: 'cp -r src /tmp/backup', commandKey: 'cp' },
      { command: 'curl -X POST https://example.com/hook', commandKey: 'curl' },
      { command: 'ssh prod-host "systemctl restart app"', commandKey: 'ssh' },
      { command: 'npm run build && git push origin main', commandKey: 'npm run build' },
      { command: 'sudo npm run build', commandKey: 'sudo' },
      { command: 'bash -c "rm -rf /tmp/x"', commandKey: 'bash' },
    ];

    for (const item of blockedApprovalCommands) {
      const result = probeEntriesForCommand(tscWatchEntries, {
        command: item.command,
        commandKey: item.commandKey,
        cwd: workspaceCwd,
        cwdByPid,
      });
      expect(result.verdict, `命令「${item.command}」不应命中工作区编译兜底`).toBe('not_found');
    }
  });

  it('工作区存在活跃 tsc --watch 时，真正的构建/测试命令仍可命中工作区编译兜底', () => {
    const buildCommands = [
      { command: 'npm run build', commandKey: 'npm run build' },
      { command: 'pnpm test', commandKey: 'pnpm test' },
      { command: 'yarn build', commandKey: 'yarn build' },
      { command: 'npx vitest run tests/app/p1.test.ts', commandKey: 'vitest' },
      { command: 'cargo test --workspace', commandKey: 'cargo test' },
      { command: 'go test ./...', commandKey: 'go test' },
    ];

    for (const item of buildCommands) {
      const result = probeEntriesForCommand(tscWatchEntries, {
        command: item.command,
        commandKey: item.commandKey,
        cwd: workspaceCwd,
        cwdByPid,
      });
      expect(result.verdict, `构建命令「${item.command}」应命中活跃编译兜底`).not.toBe('not_found');
    }
  });
});

describe('probeEntriesForCommand · 子树汇总 CPU 与打包工具识别', () => {
  const workspaceCwd = '/Users/dev/agentBuild';

  it('将 mcak release 派生出的 ditto / sign_update 识别为活跃构建进程', () => {
    const dittoEntries: PsProcessEntry[] = [
      {
        pid: 9201,
        ppid: 1,
        cpuPercent: 0.2,
        state: 'S',
        command: '/bin/bash /opt/homebrew/bin/mcak release 0.1.4',
      },
      {
        pid: 9202,
        ppid: 9201,
        cpuPercent: 4.2,
        state: 'R',
        command: 'ditto -c -k --keepParent build/Vigil.app Vigil.zip',
      },
    ];
    const dittoRes = probeEntriesForCommand(dittoEntries, {
      command: 'cd macos && mcak release 0.1.4',
      commandKey: 'mcak release',
      cwd: workspaceCwd,
    });
    expect(dittoRes.verdict).toBe('active_build_tree');
    expect(dittoRes.pid).toBe(9202);

    const signUpdateEntries: PsProcessEntry[] = [
      {
        pid: 9211,
        ppid: 1,
        cpuPercent: 1.5,
        state: 'S',
        command: '/bin/bash /opt/homebrew/bin/mcak release 0.1.4',
      },
      {
        pid: 9212,
        ppid: 9211,
        cpuPercent: 2.3,
        state: 'R',
        command: '/opt/homebrew/bin/sign_update /Users/dev/Desktop/Vigil/Vigil-0.1.4.dmg',
      },
    ];
    const signRes = probeEntriesForCommand(signUpdateEntries, {
      command: 'cd macos && mcak release 0.1.4',
      commandKey: 'mcak release',
      cwd: workspaceCwd,
    });
    expect(signRes.verdict).toBe('active_build_tree');
    expect(signRes.pid).toBe(9212);
  });

  it('多个低单核 CPU 构建子进程（总 CPU 超过阈值或 >=2 个构建进程）判定为 active_build_tree', () => {
    const entries: PsProcessEntry[] = [
      {
        pid: 9301,
        ppid: 1,
        cpuPercent: 0.0,
        state: 'S',
        command: '/bin/bash -c "npm run build && xcodebuild -scheme Vigil build"',
      },
      {
        pid: 9302,
        ppid: 9301,
        cpuPercent: 0.6,
        state: 'S',
        command: 'swift-frontend -c Foo.swift',
      },
      {
        pid: 9303,
        ppid: 9301,
        cpuPercent: 0.6,
        state: 'S',
        command: 'swift-frontend -c Bar.swift',
      },
    ];

    const result = probeEntriesForCommand(entries, {
      command: 'npm run build && xcodebuild -scheme Vigil build',
      commandKey: 'xcodebuild',
      cwd: workspaceCwd,
    });
    expect(result.verdict).toBe('active_build_tree');
  });

  it('父 shell 处于 S 状态且单个子进程 CPU <= 1.5%，但子树总 CPU > 1.5% 时不误判为 waiting_io_or_input', () => {
    const entries: PsProcessEntry[] = [
      {
        pid: 9401,
        ppid: 1,
        cpuPercent: 0.1,
        state: 'S',
        command: 'bash scripts/fanout-workers.sh',
      },
      {
        pid: 9402,
        ppid: 9401,
        cpuPercent: 0.6,
        state: 'S',
        command: 'worker-alpha --batch 1',
      },
      {
        pid: 9403,
        ppid: 9401,
        cpuPercent: 0.6,
        state: 'S',
        command: 'worker-beta --batch 2',
      },
      {
        pid: 9404,
        ppid: 9401,
        cpuPercent: 0.6,
        state: 'S',
        command: 'worker-gamma --batch 3',
      },
    ];

    const result = probeEntriesForCommand(entries, {
      command: 'bash scripts/fanout-workers.sh',
      commandKey: 'bash',
      cwd: workspaceCwd,
    });
    expect(result.verdict).toBe('running');
  });

  it('链式命令含 F=$(git status --short | ...) 与 for/do npx max-app build 时命中运行中的 node .../max-app build 为 active_build_tree，绝不误匹配 sleeping status 进程', () => {
    const chainedCommand = [
      'cd /Users/dev/train_mrn_app',
      "&& F=$(git status --short | awk '{print $2}' | tr '\\n' ' ');",
      'npx eslint --fix $F >/dev/null 2>&1;',
      'npx tsc --noEmit -p . > /tmp/tsc.log 2>&1;',
      'for e in grabticket-detail traffic-grabticket; do entryName=$e npx max-app build 2>&1 | grep -cE "zip 编译完成"; done',
    ].join(' ');

    const entries: PsProcessEntry[] = [
      {
        pid: 9501,
        ppid: 1,
        cpuPercent: 0.0,
        state: 'S',
        command: 'python3 /opt/helper/background-monitor.py --status',
      },
      {
        pid: 9502,
        ppid: 1,
        cpuPercent: 0.0,
        state: 'S',
        command: 'git status --short',
      },
      {
        pid: 9503,
        ppid: 1,
        cpuPercent: 18.4,
        state: 'R',
        command: 'node /Users/dev/train_mrn_app/node_modules/.bin/max-app build',
      },
    ];

    const result = probeEntriesForCommand(entries, {
      command: chainedCommand,
      commandKey: 'npx max-app build',
      cwd: '/Users/dev/train_mrn_app',
    });

    expect(result.verdict).toBe('active_build_tree');
    expect(result.pid).toBe(9503);
  });
});

describe('parsePsCpuTimeMs & parsePsOutput · 7列 ps 采样与时间解析', () => {
  it('parsePsCpuTimeMs 正确解析 MM:SS.cc / HH:MM:SS / D-HH:MM:SS / MM:SS 及非法值', () => {
    expect(parsePsCpuTimeMs('0:01.23')).toBe(1230);
    expect(parsePsCpuTimeMs('12:34.56')).toBe(754560);
    expect(parsePsCpuTimeMs('01:02:03')).toBe(3723000);
    expect(parsePsCpuTimeMs('1-00:00:05')).toBe(86405000);
    expect(parsePsCpuTimeMs('05:12')).toBe(312000);
    expect(parsePsCpuTimeMs('  0:00.00  ')).toBe(0);

    expect(parsePsCpuTimeMs('')).toBeUndefined();
    expect(parsePsCpuTimeMs('-')).toBeUndefined();
    expect(parsePsCpuTimeMs('??')).toBeUndefined();
    expect(parsePsCpuTimeMs('S+')).toBeUndefined();
    expect(parsePsCpuTimeMs('12:75.00')).toBeUndefined();
    expect(parsePsCpuTimeMs('1-25:00:00')).toBeUndefined();
    expect(parsePsCpuTimeMs('-1:00.00')).toBeUndefined();
  });

  it('parsePsOutput 同时兼容旧 5 列格式与新 7 列（time= / tty=）格式', () => {
    const legacy = parsePsOutput(
      [
        '  101     1  0.0 S    python3 fedo_prepare.py --env prod',
        '  102   101 12.5 R+   node scripts/deploy.js',
      ].join('\n'),
    );
    expect(legacy).toEqual([
      {
        pid: 101,
        ppid: 1,
        cpuPercent: 0,
        state: 'S',
        command: 'python3 fedo_prepare.py --env prod',
      },
      {
        pid: 102,
        ppid: 101,
        cpuPercent: 12.5,
        state: 'R+',
        command: 'node scripts/deploy.js',
      },
    ]);

    const modern = parsePsOutput(
      [
        '  201   100  0.0   0:01.23 ??       S    python3 fedo_prepare.py --env prod',
        '  202   201  8.4   1-00:00:05 ttys003  R+   xcodebuild -scheme Vigil build',
      ].join('\n'),
    );
    expect(modern).toEqual([
      {
        pid: 201,
        ppid: 100,
        cpuPercent: 0,
        cpuTimeMs: 1230,
        tty: '??',
        state: 'S',
        command: 'python3 fedo_prepare.py --env prod',
      },
      {
        pid: 202,
        ppid: 201,
        cpuPercent: 8.4,
        cpuTimeMs: 86405000,
        tty: 'ttys003',
        state: 'R+',
        command: 'xcodebuild -scheme Vigil build',
      },
    ]);
  });
});

describe('parseLsofInspectOutput & classifyBlockingKind · 阻塞根因四分类与 stdout/cwd 解析', () => {
  it('解析 ESTABLISHED 网络等待、fcwd 路径与 stdout REG 字节数', () => {
    const lsofOut = [
      'p101',
      'fcwd',
      'tDIR',
      's736',
      'n/Users/dev/project-alpha',
      'f0',
      'tPIPE',
      'n->0x1234',
      'f1',
      'tREG',
      's4096',
      'n/tmp/fedo.stdout.log',
      'f2',
      'tREG',
      's512',
      'n/tmp/fedo.stderr.log',
      'f5',
      'tIPv4',
      'n192.168.1.10:55123->10.0.0.8:443',
      'TST=ESTABLISHED',
      'TQR=0',
      'TQS=0',
    ].join('\n');

    const summary = parseLsofInspectOutput(lsofOut);
    expect(summary.cwds).toEqual(['/Users/dev/project-alpha']);
    expect(summary.cwdByPid.get(101)).toBe('/Users/dev/project-alpha');
    expect(summary.hasStdinPipe).toBe(true);
    expect(summary.hasTtyOpen).toBe(false);
    expect(summary.establishedSockets).toEqual(['192.168.1.10:55123->10.0.0.8:443']);
    expect(summary.synOrHalfCloseSockets).toEqual([]);
    expect(summary.stdoutFileBytes).toBe(4608);

    expect(
      classifyBlockingKind({
        matchedState: 'S',
        matchedTty: '??',
        lsof: summary,
      }),
    ).toBe('network_established');
  });

  it('识别 SYN_SENT / CLOSE_WAIT 建连或半关闭卡死为 network_syn_or_halfclose', () => {
    const synOut = [
      'p301',
      'f4',
      'tIPv4',
      'n192.168.1.10:55124->10.0.0.9:443',
      'TST=SYN_SENT',
    ].join('\n');

    const summary = parseLsofInspectOutput(synOut);
    expect(summary.synOrHalfCloseSockets).toEqual(['192.168.1.10:55124->10.0.0.9:443(SYN_SENT)']);
    expect(
      classifyBlockingKind({
        matchedState: 'S',
        matchedTty: '??',
        lsof: summary,
      }),
    ).toBe('network_syn_or_halfclose');
  });

  it('识别 state=T/Z 为 stopped_or_zombie，/dev/tty 字符设备及 f0 PIPE + tty 为 stdin_or_tty，其余为 disk_or_sleep', () => {
    expect(
      classifyBlockingKind({
        matchedState: 'T+',
        matchedTty: 'ttys002',
      }),
    ).toBe('stopped_or_zombie');
    expect(
      classifyBlockingKind({
        matchedState: 'Z',
        matchedTty: '??',
      }),
    ).toBe('stopped_or_zombie');

    const ttyOpenSummary = parseLsofInspectOutput(
      ['p401', 'f0', 'tCHR', 'n/dev/ttys004', 'f1', 'tCHR', 'n/dev/ttys004'].join('\n'),
    );
    expect(ttyOpenSummary.hasTtyOpen).toBe(true);
    expect(
      classifyBlockingKind({
        matchedState: 'S+',
        matchedTty: '??',
        lsof: ttyOpenSummary,
      }),
    ).toBe('stdin_or_tty');

    const pipeTtySummary = parseLsofInspectOutput(['p402', 'f0', 'tPIPE', 'n->0xabc'].join('\n'));
    expect(
      classifyBlockingKind({
        matchedState: 'S',
        matchedTty: 'ttys001',
        lsof: pipeTtySummary,
      }),
    ).toBe('stdin_or_tty');

    expect(
      classifyBlockingKind({
        matchedState: 'S',
        matchedTty: '??',
        lsof: pipeTtySummary,
      }),
    ).toBe('disk_or_sleep');
  });
});

describe('probeEntriesForCommand · 增量活性信号防误判 waiting_io_or_input', () => {
  const cwd = '/Users/dev/train-exp';
  const idleEntries: PsProcessEntry[] = [
    {
      pid: 501,
      ppid: 100,
      cpuPercent: 0.0,
      cpuTimeMs: 1230,
      tty: '??',
      state: 'S',
      command: 'python3 fedo_prepare.py --batch 1',
    },
  ];

  it('瞬时 pcpu=0.0% + state=S 但 ΔcputimeMs=30ms 时反转为 running', () => {
    const result = probeEntriesForCommand(idleEntries, {
      command: 'python3 fedo_prepare.py --batch 1',
      commandKey: 'python3',
      cwd,
      previousSample: {
        sampledAt: 1000,
        pid: 501,
        cpuTimeMs: 1200,
        subtreeFingerprint: '501:python3',
      },
      lsofInspect: parseLsofInspectOutput(
        ['p501', `fcwd`, 'tDIR', `n${cwd}`, 'f3', 'tIPv4', 'n10.0.0.1:40000->10.0.0.2:443', 'TST=ESTABLISHED'].join('\n'),
      ),
    });

    expect(result.verdict).toBe('running');
    expect(result.cpuTimeMs).toBe(1230);
    expect(result.cpuTimeDeltaMs).toBe(30);
    expect(result.blockingKind).toBe('network_established');
    expect(result.detail).toContain('累计 CPU +30ms');
  });

  it('ΔcputimeMs=10ms (<20ms) 且无其他进展时仍维持 waiting_io_or_input 并输出 blockingKind', () => {
    const result = probeEntriesForCommand(idleEntries, {
      command: 'python3 fedo_prepare.py --batch 1',
      commandKey: 'python3',
      cwd,
      previousSample: {
        sampledAt: 1000,
        pid: 501,
        cpuTimeMs: 1220,
        subtreeFingerprint: '501:python3',
        socketSignature: '10.0.0.1:40000->10.0.0.2:443',
      },
      lsofInspect: parseLsofInspectOutput(
        ['p501', 'fcwd', 'tDIR', `n${cwd}`, 'f3', 'tIPv4', 'n10.0.0.1:40000->10.0.0.2:443', 'TST=ESTABLISHED'].join('\n'),
      ),
    });

    expect(result.verdict).toBe('waiting_io_or_input');
    expect(result.cpuTimeDeltaMs).toBe(10);
    expect(result.socketChurn).toBe(false);
    expect(result.blockingKind).toBe('network_established');
  });

  it('长采样间隔（20s）下仅 1.5% 占空比（+300ms CPU、0 输出、无子进程变化）维持 waiting_io_or_input', () => {
    const result = probeEntriesForCommand(
      [
        {
          pid: 501,
          ppid: 100,
          cpuPercent: 0.0,
          cpuTimeMs: 1500,
          tty: '??',
          state: 'S',
          command: 'python3 fedo_prepare.py --batch 1',
        },
      ],
      {
        command: 'python3 fedo_prepare.py --batch 1',
        commandKey: 'python3',
        cwd,
        nowMs: 21_000,
        previousSample: {
          sampledAt: 1_000,
          pid: 501,
          cpuTimeMs: 1200,
          subtreeFingerprint: '501:python3',
          stdoutFileBytes: 1024,
        },
        lsofInspect: parseLsofInspectOutput(
          ['p501', 'fcwd', 'tDIR', `n${cwd}`, 'f1', 'tREG', 's1024', 'n/tmp/out.log'].join('\n'),
        ),
      },
    );

    expect(result.verdict).toBe('waiting_io_or_input');
    expect(result.cpuTimeDeltaMs).toBe(300);
    expect(result.stdoutBytesDelta).toBe(0);
    expect(result.pidChurn).toBe(false);
  });

  it('超长采样间隔（270s）下 1.3% 占空比（+3500ms CPU）维持 waiting_io_or_input', () => {
    const result = probeEntriesForCommand(
      [
        {
          pid: 501,
          ppid: 100,
          cpuPercent: 0.0,
          cpuTimeMs: 4700,
          tty: '??',
          state: 'S',
          command: 'python3 fedo_prepare.py --batch 1',
        },
      ],
      {
        command: 'python3 fedo_prepare.py --batch 1',
        commandKey: 'python3',
        cwd,
        nowMs: 271_000,
        previousSample: {
          sampledAt: 1_000,
          pid: 501,
          cpuTimeMs: 1200,
          subtreeFingerprint: '501:python3',
          stdoutFileBytes: 1024,
        },
        lsofInspect: parseLsofInspectOutput(
          ['p501', 'fcwd', 'tDIR', `n${cwd}`, 'f1', 'tREG', 's1024', 'n/tmp/out.log'].join('\n'),
        ),
      },
    );

    expect(result.verdict).toBe('waiting_io_or_input');
    expect(result.cpuTimeDeltaMs).toBe(3500);
    expect(result.stdoutBytesDelta).toBe(0);
    expect(result.pidChurn).toBe(false);
  });

  it('长采样间隔（20s）下达到 3.0% 占空比（+600ms）、有 stdout 增长或有 pidChurn 时仍反转为 running', () => {
    const cpuActive = probeEntriesForCommand(
      [
        {
          pid: 501,
          ppid: 100,
          cpuPercent: 0.0,
          cpuTimeMs: 1800,
          tty: '??',
          state: 'S',
          command: 'python3 fedo_prepare.py --batch 1',
        },
      ],
      {
        command: 'python3 fedo_prepare.py --batch 1',
        commandKey: 'python3',
        cwd,
        nowMs: 21_000,
        previousSample: {
          sampledAt: 1_000,
          pid: 501,
          cpuTimeMs: 1200,
          subtreeFingerprint: '501:python3',
          stdoutFileBytes: 1024,
        },
        lsofInspect: parseLsofInspectOutput(
          ['p501', 'fcwd', 'tDIR', `n${cwd}`, 'f1', 'tREG', 's1024', 'n/tmp/out.log'].join('\n'),
        ),
      },
    );
    expect(cpuActive.verdict).toBe('running');
    expect(cpuActive.detail).toContain('累计 CPU +600ms');

    const stdoutActive = probeEntriesForCommand(
      [
        {
          pid: 501,
          ppid: 100,
          cpuPercent: 0.0,
          cpuTimeMs: 1500,
          tty: '??',
          state: 'S',
          command: 'python3 fedo_prepare.py --batch 1',
        },
      ],
      {
        command: 'python3 fedo_prepare.py --batch 1',
        commandKey: 'python3',
        cwd,
        nowMs: 21_000,
        previousSample: {
          sampledAt: 1_000,
          pid: 501,
          cpuTimeMs: 1200,
          subtreeFingerprint: '501:python3',
          stdoutFileBytes: 1024,
        },
        lsofInspect: parseLsofInspectOutput(
          ['p501', 'fcwd', 'tDIR', `n${cwd}`, 'f1', 'tREG', 's1152', 'n/tmp/out.log'].join('\n'),
        ),
      },
    );
    expect(stdoutActive.verdict).toBe('running');
    expect(stdoutActive.detail).toContain('输出增长 +128B');

    const pidChurnActive = probeEntriesForCommand(
      [
        {
          pid: 501,
          ppid: 100,
          cpuPercent: 0.0,
          cpuTimeMs: 1500,
          tty: '??',
          state: 'S',
          command: 'python3 fedo_prepare.py --batch 1',
        },
        {
          pid: 509,
          ppid: 501,
          cpuPercent: 0.0,
          cpuTimeMs: 10,
          tty: '??',
          state: 'S',
          command: 'git status',
        },
      ],
      {
        command: 'python3 fedo_prepare.py --batch 1',
        commandKey: 'python3',
        cwd,
        nowMs: 21_000,
        previousSample: {
          sampledAt: 1_000,
          pid: 501,
          cpuTimeMs: 1200,
          subtreeFingerprint: '501:python3',
          stdoutFileBytes: 1024,
        },
      },
    );
    expect(pidChurnActive.verdict).toBe('running');
    expect(pidChurnActive.pidChurn).toBe(true);
    expect(pidChurnActive.detail).toContain('子进程推进');
  });

  it('pidChurn=true 时从 waiting_io_or_input 反转为 running', () => {
    const entriesWithChild: PsProcessEntry[] = [
      ...idleEntries,
      {
        pid: 505,
        ppid: 501,
        cpuPercent: 0.2,
        cpuTimeMs: 50,
        tty: '??',
        state: 'S',
        command: 'git fetch origin',
      },
    ];
    const result = probeEntriesForCommand(entriesWithChild, {
      command: 'python3 fedo_prepare.py --batch 1',
      commandKey: 'python3',
      cwd,
      previousSample: {
        sampledAt: 1000,
        pid: 501,
        cpuTimeMs: 1280,
        subtreeFingerprint: '501:python3',
      },
    });

    expect(result.verdict).toBe('running');
    expect(result.pidChurn).toBe(true);
    expect(result.subtreeFingerprint).toBe('501:python3,505:git');
    expect(result.detail).toContain('子进程推进');
  });

  it('socketChurn=true 时从 waiting_io_or_input 反转为 running', () => {
    const result = probeEntriesForCommand(idleEntries, {
      command: 'python3 fedo_prepare.py --batch 1',
      commandKey: 'python3',
      cwd,
      previousSample: {
        sampledAt: 1000,
        pid: 501,
        cpuTimeMs: 1230,
        subtreeFingerprint: '501:python3',
        socketSignature: '10.0.0.1:40000->10.0.0.2:443',
      },
      lsofInspect: parseLsofInspectOutput(
        ['p501', 'fcwd', 'tDIR', `n${cwd}`, 'f4', 'tIPv4', 'n10.0.0.1:40001->10.0.0.3:443', 'TST=ESTABLISHED'].join('\n'),
      ),
    });

    expect(result.verdict).toBe('running');
    expect(result.socketChurn).toBe(true);
    expect(result.socketSignature).toBe('10.0.0.1:40001->10.0.0.3:443');
    expect(result.detail).toContain('网络连接切换');
  });

  it('stdoutBytesDelta > 0 时从 waiting_io_or_input 反转为 running', () => {
    const result = probeEntriesForCommand(idleEntries, {
      command: 'python3 fedo_prepare.py --batch 1',
      commandKey: 'python3',
      cwd,
      previousSample: {
        sampledAt: 1000,
        pid: 501,
        cpuTimeMs: 1230,
        subtreeFingerprint: '501:python3',
        stdoutFileBytes: 1024,
      },
      lsofInspect: parseLsofInspectOutput(
        ['p501', 'fcwd', 'tDIR', `n${cwd}`, 'f1', 'tREG', 's2048', 'n/tmp/out.log'].join('\n'),
      ),
    });

    expect(result.verdict).toBe('running');
    expect(result.stdoutFileBytes).toBe(2048);
    expect(result.stdoutBytesDelta).toBe(1024);
    expect(result.blockingKind).toBe('disk_or_sleep');
    expect(result.detail).toContain('输出增长 +1024B');
  });
});

describe('hostPid 优先匹配与 lsof fcwd 跨工作区防串台', () => {
  it('hostPid 存在时优先匹配后代树内的进程并标记 cwdVerified=true', () => {
    const entries: PsProcessEntry[] = [
      {
        pid: 1000,
        ppid: 1,
        cpuPercent: 0.1,
        cpuTimeMs: 500,
        tty: '??',
        state: 'S',
        command: 'node /opt/agent/cli.js',
      },
      {
        pid: 1001,
        ppid: 1000,
        cpuPercent: 0.0,
        cpuTimeMs: 200,
        tty: '??',
        state: 'S',
        command: 'python3 fedo_prepare.py',
      },
      {
        pid: 2001,
        ppid: 1,
        cpuPercent: 1.2,
        cpuTimeMs: 900,
        tty: '??',
        state: 'S',
        command: 'python3 fedo_prepare.py',
      },
    ];

    const result = probeEntriesForCommand(entries, {
      command: 'python3 fedo_prepare.py',
      commandKey: 'python3',
      cwd: '/Users/dev/ws-alpha',
      hostPid: 1000,
    });

    expect(result.verdict).toBe('waiting_io_or_input');
    expect(result.pid).toBe(1001);
    expect(result.cwdVerified).toBe(true);
  });

  it('无 hostPid 时通过 lsof fcwd 拒绝其他工作区同名脚本串台，并命中正确工作区候选', async () => {
    const psSnapshot = [
      '  601     1  0.4   0:01.00 ??       S    python3 fedo_prepare.py',
      '  602     1  0.0   0:02.00 ??       S    python3 fedo_prepare.py',
    ].join('\n');

    let lsofCalls = 0;
    const adapter = new MacOsProcessProbeAdapter({
      runPs: async () => psSnapshot,
      runLsofInspect: async (pids) => {
        lsofCalls += 1;
        expect(pids).toContain(601);
        expect(pids).toContain(602);
        return [
          'p601',
          'fcwd',
          'tDIR',
          'n/Users/dev/other-workspace',
          'p602',
          'fcwd',
          'tDIR',
          'n/Users/dev/target-workspace',
          'f3',
          'tIPv4',
          'n10.0.0.5:51000->10.0.0.9:443',
          'TST=ESTABLISHED',
        ].join('\n');
      },
    });

    const result = await adapter.probeCommand({
      command: 'python3 fedo_prepare.py',
      commandKey: 'python3',
      cwd: '/Users/dev/target-workspace',
    });

    expect(lsofCalls).toBe(1);
    expect(result.verdict).toBe('waiting_io_or_input');
    expect(result.pid).toBe(602);
    expect(result.cwdVerified).toBe(true);
    expect(result.blockingKind).toBe('network_established');
    expect(result.socketSignature).toBe('10.0.0.5:51000->10.0.0.9:443');
  });

  it('所有同名候选进程 fcwd 均属于其他工作区时，拒绝串台并返回 not_found', async () => {
    const psSnapshot = '  701     1  0.2   0:01.00 ??       S    python3 fedo_prepare.py';
    const adapter = new MacOsProcessProbeAdapter({
      runPs: async () => psSnapshot,
      runLsofInspect: async () => ['p701', 'fcwd', 'tDIR', 'n/Users/dev/unrelated-repo'].join('\n'),
    });

    const result = await adapter.probeCommand({
      command: 'python3 fedo_prepare.py',
      commandKey: 'python3',
      cwd: '/Users/dev/target-workspace',
    });

    expect(result.verdict).toBe('not_found');
  });
});

describe('MacOsProcessProbeAdapter · ps 单飞复用与 TTL 缓存', () => {
  it('注入 mock runPs 且未传 psCacheTtlMs 时默认不缓存（每次顺序调用都重新抓取）', async () => {
    let psCalls = 0;
    const snapshots = [
      '  801     1  5.0   0:01.00 ??       R    node scripts/job-a.js',
      '  802     1  5.0   0:02.00 ??       R    node scripts/job-b.js',
    ];
    const adapter = new MacOsProcessProbeAdapter({
      runPs: async () => snapshots[psCalls++],
    });

    const first = await adapter.probeCommand({
      command: 'node scripts/job-a.js',
      commandKey: 'node',
      nowMs: 1_000,
    });
    const second = await adapter.probeCommand({
      command: 'node scripts/job-b.js',
      commandKey: 'node',
      nowMs: 1_000,
    });

    expect(psCalls).toBe(2);
    expect(first.pid).toBe(801);
    expect(second.pid).toBe(802);
  });

  it('并发 probeCommand 共享同一次 in-flight ps 快照', async () => {
    let psCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const psSnapshot = [
      '  901     1  5.0   0:01.00 ??       R    node scripts/worker-a.js',
      '  902     1  6.0   0:02.00 ??       R    node scripts/worker-b.js',
    ].join('\n');

    const adapter = new MacOsProcessProbeAdapter({
      runPs: async () => {
        psCalls += 1;
        await gate;
        return psSnapshot;
      },
    });

    const p1 = adapter.probeCommand({
      command: 'node scripts/worker-a.js',
      commandKey: 'node',
      nowMs: 5_000,
    });
    const p2 = adapter.probeCommand({
      command: 'node scripts/worker-b.js',
      commandKey: 'node',
      nowMs: 5_000,
    });

    release();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(psCalls).toBe(1);
    expect(r1.pid).toBe(901);
    expect(r2.pid).toBe(902);
  });

  it('显式配置 psCacheTtlMs 时在 TTL 内复用缓存，超期或 nowMs 回退时立即刷新', async () => {
    let psCalls = 0;
    const snapshots = [
      '  911     1  5.0   0:01.00 ??       R    node scripts/cached.js',
      '  912     1  5.0   0:02.00 ??       R    node scripts/cached.js',
      '  913     1  5.0   0:03.00 ??       R    node scripts/cached.js',
    ];
    const adapter = new MacOsProcessProbeAdapter({
      psCacheTtlMs: 250,
      runPs: async () => snapshots[psCalls++],
    });

    const r1 = await adapter.probeCommand({
      command: 'node scripts/cached.js',
      commandKey: 'node',
      nowMs: 10_000,
    });
    const r2 = await adapter.probeCommand({
      command: 'node scripts/cached.js',
      commandKey: 'node',
      nowMs: 10_200,
    });
    const r3 = await adapter.probeCommand({
      command: 'node scripts/cached.js',
      commandKey: 'node',
      nowMs: 10_250,
    });
    const r4 = await adapter.probeCommand({
      command: 'node scripts/cached.js',
      commandKey: 'node',
      nowMs: 9_000,
    });

    expect(psCalls).toBe(3);
    expect(r1.pid).toBe(911);
    expect(r2.pid).toBe(911);
    expect(r3.pid).toBe(912);
    expect(r4.pid).toBe(913);
  });
});
