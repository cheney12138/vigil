import { describe, expect, it } from 'vitest';

import {
  isDangerousCommand,
  isDestructiveGitWorktreeCommand,
  isSafeTempCleanupCommand,
} from '../../src/app/guard-config.js';

describe('guard-config 高危进程强杀与 Git 工作区破坏性还原规则', () => {
  it('拦截 kill -9 / -KILL / -SIGKILL、pkill -9 / -KILL / --signal=KILL 与 killall，放行温和信号', () => {
    const dangerousKills = [
      'kill -9 1234',
      'kill -s 9 1234',
      'kill -s KILL 1234',
      'kill -s SIGKILL 1234',
      'kill -KILL 1234',
      'kill -SIGKILL 1234',
      'pkill -9 node',
      'pkill -KILL node',
      'pkill -SIGKILL node',
      'pkill --signal=9 node',
      'pkill --signal KILL node',
      'pkill --signal=SIGKILL node',
      'killall node',
      'killall -9 Vigil',
    ];
    for (const cmd of dangerousKills) {
      expect(isDangerousCommand(cmd), cmd).toBe(true);
      expect(isSafeTempCleanupCommand(`${cmd} && rm -rf /tmp/a`), cmd).toBe(false);
    }

    const gentleKills = [
      'kill -TERM 1234',
      'kill -15 1234',
      'pkill -TERM node',
      'pkill -f "node dev-server"',
      'echo "killall node"',
      'rg "pkill -9" src/',
    ];
    for (const cmd of gentleKills) {
      expect(isDangerousCommand(cmd), cmd).toBe(false);
    }
  });

  it('拦截破坏性 git checkout -- / git restore / git clean -f，放行分支切换与 --staged/-S', () => {
    const destructiveGit = [
      'git reset --hard',
      'git -C macos reset --hard HEAD~1',
      'git checkout -- src/foo.ts',
      'git checkout -- .',
      'git checkout HEAD -- src/foo.ts',
      'git -C macos checkout -- Sources/App.swift',
      'git restore src/foo.ts',
      'git restore .',
      'git -C macos restore Sources/App.swift',
      'git clean -f',
      'git clean -fd',
      'git -C macos clean --force -d',
    ];
    for (const cmd of destructiveGit) {
      expect(isDangerousCommand(cmd), `isDangerousCommand: ${cmd}`).toBe(true);
      expect(isDestructiveGitWorktreeCommand(cmd), `isDestructiveGitWorktreeCommand: ${cmd}`).toBe(true);
    }

    const safeGit = [
      'git checkout main',
      'git checkout -b feat/new-branch',
      'git restore --staged src/foo.ts',
      'git restore -S .',
      'git -C macos restore --staged Sources/App.swift',
      'git clean -nd',
      'git status',
      'echo "git reset --hard"',
      'rg "git restore" src/',
    ];
    for (const cmd of safeGit) {
      expect(isDangerousCommand(cmd), `isDangerousCommand: ${cmd}`).toBe(false);
      expect(isDestructiveGitWorktreeCommand(cmd), `isDestructiveGitWorktreeCommand: ${cmd}`).toBe(false);
    }
  });
});
