import { describe, expect, it } from 'vitest';

import {
  isDangerousCommand,
  isDestructiveGitWorktreeCommand,
  isSafeTempCleanupCommand,
  matchGitPushOrReleaseCommand,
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

  it('仅拦截批量/目录/通配符 git checkout -- / git restore 与 git reset --hard / git clean -f，放行显式单文件与 --staged/-S', () => {
    const destructiveGit = [
      'git reset --hard',
      'git -C macos reset --hard HEAD~1',
      'git checkout -- .',
      'git checkout HEAD -- .',
      'git checkout -- ./',
      'git checkout -- src/',
      'git checkout -- src',
      "git checkout -- '*.java'",
      'git checkout -- :/',
      'git checkout -- :(top)',
      'git checkout -- a.ts && git checkout -- .',
      'git restore .',
      'git restore src/',
      'git restore src',
      'git restore :/',
      'git restore --staged --worktree .',
      'git restore -SW src/',
      'git -C macos restore Sources/',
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
      'git checkout origin/master -- pom.xml',
      'git checkout -- src/foo.ts',
      'git checkout HEAD -- src/foo.ts',
      'git -C macos checkout -- Sources/App.swift',
      'git checkout -- .gitignore',
      'git checkout -- Makefile',
      'git restore src/foo.ts',
      'git -C macos restore Sources/App.swift',
      'git restore --staged --worktree src/foo.ts',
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

  it('拦截带全局标志与变体形态的危险 rm / find / git 强改强删命令', () => {
    const mustCatch = [
      'git -C "my repo" reset --hard',
      'git --git-dir=.git reset --hard HEAD~1',
      'git --no-pager clean -fd',
      'git --no-pager push origin +main',
      'git push origin :main',
      'git -c http.sslVerify=false push --force origin feat',
      'rm --preserve-root=all -rf /',
      'rm /etc/foo -rf',
      'find . -delete',
      'find src -type f -delete',
      'git checkout -f',
      'git checkout --force main',
      'git switch --discard-changes main',
      'git switch -f main',
      'git stash drop',
      'git stash drop stash@{0}',
      'git stash clear',
    ];
    for (const cmd of mustCatch) {
      expect(isDangerousCommand(cmd), `isDangerousCommand: ${cmd}`).toBe(true);
    }

    expect(isDangerousCommand('find . -name "-delete"')).toBe(false);
    expect(isDangerousCommand('git stash list')).toBe(false);
    expect(isDangerousCommand('git stash pop')).toBe(false);
    expect(isDangerousCommand('git checkout origin/master -- pom.xml')).toBe(false);
    expect(isDangerousCommand('git restore src/foo.ts')).toBe(false);
  });

  it('修复 git merge --ff-only FETCH_HEAD 误报与 -opushoption / release_deploy 绕过', () => {
    const safeMergesAndDryRuns = [
      'git merge -q --ff-only FETCH_HEAD',
      'git merge --ff-only feature/branch',
      'git merge --abort',
      'git merge --continue',
      'git merge -S -m "merge main" origin/main',
      'git merge @{u}',
      'git merge @{upstream}',
      'git merge origin/master',
      'git push --dry-run origin main',
      'git push -n origin main',
      'npm --workspace pkg publish --dry-run',
      'pnpm --filter pkg publish --dry-run',
      'kubectl -n prod apply --dry-run=client -f x.yaml',
      'vercel dev',
    ];
    for (const cmd of safeMergesAndDryRuns) {
      expect(matchGitPushOrReleaseCommand(cmd), cmd).toBeUndefined();
    }

    expect(matchGitPushOrReleaseCommand('git merge -S -m "msg" feature/x')).toMatchObject({
      kind: 'merge_master',
      reason: '执行分支合并前需人工确认',
    });
    expect(matchGitPushOrReleaseCommand('git push origin feat:master')).toMatchObject({
      kind: 'merge_master',
      reason: '非主干合入 master / PR 合并前需人工确认',
    });
    expect(matchGitPushOrReleaseCommand('git push origin +HEAD:main')).toMatchObject({
      kind: 'merge_master',
      reason: '非主干合入 master / PR 合并前需人工确认',
    });
    expect(matchGitPushOrReleaseCommand('gh pr -R owner/repo merge 42')).toMatchObject({
      kind: 'merge_master',
      reason: '非主干合入 master / PR 合并前需人工确认',
    });
    expect(matchGitPushOrReleaseCommand('glab mr merge 7')).toMatchObject({
      kind: 'merge_master',
      reason: '非主干合入 master / PR 合并前需人工确认',
    });

    const mustCatchPush = [
      'git push -opushoption origin main',
      'git push -onone origin main',
      'git -c http.sslVerify=false push origin main',
      'git --git-dir=.git push --force',
      'git --no-pager push origin +main',
      'git -C "my repo" push -f',
      'git push origin :main',
    ];
    for (const cmd of mustCatchPush) {
      expect(matchGitPushOrReleaseCommand(cmd)?.kind, cmd).toBe('git_push');
    }

    const mustCatchDeploy = [
      'kubectl -n prod apply -f x.yaml',
      'kubectl --context prod delete pod api',
      'terraform -chdir=infra apply',
      'npm --workspace pkg publish',
      'pnpm --filter pkg publish',
      'yarn --cwd pkg publish',
      'vercel deploy --prod',
      'vercel --prod',
      'mcak release 1.2.3',
    ];
    for (const cmd of mustCatchDeploy) {
      expect(matchGitPushOrReleaseCommand(cmd)?.kind, cmd).toBe('release_deploy');
    }
  });
});
