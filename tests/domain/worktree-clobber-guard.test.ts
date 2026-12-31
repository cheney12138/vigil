import { describe, expect, it } from 'vitest';

import {
  evaluateWorktreeClobberCommand,
  extractAllGitWorktreeRestores,
  extractBlindGitAddCommand,
  extractGitWorktreeRestorePaths,
  isBulkDestructiveGitRestore,
  isSensitiveUntrackedFilePath,
} from '../../src/domain/worktree-clobber-guard.js';

describe('extractBlindGitAddCommand', () => {
  it('detects blind git add variants including git -C and chained commands', () => {
    expect(extractBlindGitAddCommand('git add -A')?.matched).toBe(true);
    expect(extractBlindGitAddCommand('git add --all')?.matched).toBe(true);
    expect(extractBlindGitAddCommand('git add .')?.matched).toBe(true);
    expect(extractBlindGitAddCommand('git add ./')?.matched).toBe(true);
    expect(extractBlindGitAddCommand('git add *')?.matched).toBe(true);

    const withC = extractBlindGitAddCommand('git status && git -C macos add .');
    expect(withC?.matched).toBe(true);
    expect(withC?.gitCwdArg).toBe('macos');
  });

  it('ignores dry-run and explicit file git add', () => {
    expect(extractBlindGitAddCommand('git add -n .')).toBeUndefined();
    expect(extractBlindGitAddCommand('git add --dry-run -A')).toBeUndefined();
    expect(extractBlindGitAddCommand('git add -An')).toBeUndefined();
    expect(extractBlindGitAddCommand('git add src/domain/foo.ts')).toBeUndefined();
    expect(extractBlindGitAddCommand('git add src/domain/')).toBeUndefined();
  });
});

describe('extractGitWorktreeRestorePaths', () => {
  it('extracts checkout -- paths and restore paths while excluding --staged/-S and branch checkout', () => {
    expect(extractGitWorktreeRestorePaths('git checkout -- src/a.ts src/b.ts')).toEqual({
      kind: 'checkout',
      paths: ['src/a.ts', 'src/b.ts'],
      isWildcard: false,
    });
    expect(extractGitWorktreeRestorePaths('git checkout -- .')).toEqual({
      kind: 'checkout',
      paths: ['.'],
      isWildcard: true,
    });
    expect(extractGitWorktreeRestorePaths('git -C macos restore Sources/App.swift')).toEqual({
      kind: 'restore',
      paths: ['Sources/App.swift'],
      isWildcard: false,
      gitCwdArg: 'macos',
    });
    expect(extractGitWorktreeRestorePaths('git restore --source=HEAD .')).toEqual({
      kind: 'restore',
      paths: ['.'],
      isWildcard: true,
    });

    expect(extractGitWorktreeRestorePaths('git restore --staged src/a.ts')).toBeUndefined();
    expect(extractGitWorktreeRestorePaths('git restore -S .')).toBeUndefined();
    expect(extractGitWorktreeRestorePaths('git checkout main')).toBeUndefined();
    expect(extractGitWorktreeRestorePaths('git checkout -b feat/new')).toBeUndefined();
  });
});

describe('isBulkDestructiveGitRestore', () => {
  it('flags whole-repo, directory, wildcard, dynamic, pathspec magic, extensionless unknown, and multi-stage bulk targets', () => {
    const bulk = [
      'git checkout -- .',
      'git checkout -- ./',
      'git checkout -- ..',
      'git checkout -- ../other.ts',
      'git checkout -- /',
      'git checkout -- :/',
      'git checkout -- :(top)',
      'git checkout -- :(glob)src/**/*.ts',
      'git checkout -- src/',
      'git checkout -- macos/',
      'git checkout -- src',
      "git checkout -- '*.java'",
      'git checkout -- src/?oo.ts',
      'git checkout -- src/[ab].ts',
      'git checkout -- $FILE',
      'git checkout -- `cat list`',
      'git checkout -- a.ts && git checkout -- .',
      'git restore .',
      'git restore src/',
      'git restore src',
      'git restore :/',
      'git restore --staged --worktree .',
      'git restore -SW src/',
      'git restore --staged . && git restore src/',
      'git checkout -- src/.',
      'git checkout -- src/..',
    ];
    for (const cmd of bulk) {
      expect(isBulkDestructiveGitRestore(cmd), cmd).toBe(true);
    }
  });

  it('allows explicit concrete single-file targets, dotfiles, standard extensionless files, and staged-only restores', () => {
    const singleFile = [
      'git checkout origin/master -- pom.xml',
      'git checkout -- src/foo.ts',
      'git checkout -- src/a.ts src/b.ts',
      'git -C macos checkout -- Sources/App.swift',
      'git checkout -- .gitignore',
      'git checkout -- .env',
      'git checkout -- Makefile',
      'git checkout -- macos/Dockerfile',
      'git checkout -- LICENSE',
      'git checkout -- README',
      'git restore src/foo.ts',
      'git restore --staged --worktree src/foo.ts',
      'git restore --staged .',
      'git restore -S .',
      'git checkout main',
      'git checkout -b feat/new',
    ];
    for (const cmd of singleFile) {
      expect(isBulkDestructiveGitRestore(cmd), cmd).toBe(false);
    }
  });
});

describe('isSensitiveUntrackedFilePath', () => {
  it('identifies sensitive env/key/credential files and exempts template examples', () => {
    expect(isSensitiveUntrackedFilePath('.env')).toBe(true);
    expect(isSensitiveUntrackedFilePath('apps/web/.env.local')).toBe(true);
    expect(isSensitiveUntrackedFilePath('.env.production')).toBe(true);
    expect(isSensitiveUntrackedFilePath('certs/server.pem')).toBe(true);
    expect(isSensitiveUntrackedFilePath('keys/private.key')).toBe(true);
    expect(isSensitiveUntrackedFilePath('cert.p12')).toBe(true);
    expect(isSensitiveUntrackedFilePath('cert.pfx')).toBe(true);
    expect(isSensitiveUntrackedFilePath('.ssh/id_rsa')).toBe(true);
    expect(isSensitiveUntrackedFilePath('.ssh/id_ed25519')).toBe(true);
    expect(isSensitiveUntrackedFilePath('credentials.json')).toBe(true);

    expect(isSensitiveUntrackedFilePath('.env.example')).toBe(false);
    expect(isSensitiveUntrackedFilePath('.env.sample')).toBe(false);
    expect(isSensitiveUntrackedFilePath('.env.template')).toBe(false);
    expect(isSensitiveUntrackedFilePath('id_ed25519.pub')).toBe(false);
    expect(isSensitiveUntrackedFilePath('src/index.ts')).toBe(false);
  });
});

describe('evaluateWorktreeClobberCommand', () => {
  it('blocks restore/checkout clobbering active peer files and allows disjoint files', () => {
    const clobberExact = evaluateWorktreeClobberCommand({
      command: 'git restore src/domain/foo.ts',
      activePeerMutatedFiles: ['src/domain/foo.ts'],
    });
    expect(clobberExact.decision).toBe('deny');
    expect(clobberExact.ruleId).toBe('worktree_clobber_guard');

    const clobberWildcard = evaluateWorktreeClobberCommand({
      command: 'git checkout -- .',
      activePeerMutatedFiles: ['src/app/bar.ts'],
    });
    expect(clobberWildcard.decision).toBe('deny');
    expect(clobberWildcard.ruleId).toBe('worktree_clobber_guard');

    const disjoint = evaluateWorktreeClobberCommand({
      command: 'git restore src/own.ts',
      activePeerMutatedFiles: ['src/peer.ts'],
    });
    expect(disjoint.decision).toBe('allow');
  });

  it('blocks blind git add when peer files or sensitive untracked files exist, and allows in clean solo worktree', () => {
    const peerBlock = evaluateWorktreeClobberCommand({
      command: 'git add -A',
      activePeerMutatedFiles: ['src/other.ts'],
    });
    expect(peerBlock.decision).toBe('deny');
    expect(peerBlock.ruleId).toBe('worktree_clobber_guard');

    const secretBlock = evaluateWorktreeClobberCommand({
      command: 'git add .',
      activePeerMutatedFiles: [],
      untrackedFiles: ['.env.local', 'src/new.ts'],
    });
    expect(secretBlock.decision).toBe('deny');
    expect(secretBlock.ruleId).toBe('worktree_clobber_guard');

    const soloSafe = evaluateWorktreeClobberCommand({
      command: 'git add .',
      activePeerMutatedFiles: [],
      untrackedFiles: ['.env.example', 'src/new.ts'],
    });
    expect(soloSafe.decision).toBe('allow');
  });

  it('catches wrapped/subshell/command-sub restores, multi-stage clobber, git add -u, and destructive git actions', () => {
    expect(
      evaluateWorktreeClobberCommand({
        command: "sudo -u root bash <<EOF\ngit checkout -- .\nEOF",
        activePeerMutatedFiles: ['src/peer.ts'],
      }).decision,
    ).toBe('deny');

    expect(
      evaluateWorktreeClobberCommand({
        command: 'echo "$(git checkout -- .)"',
        activePeerMutatedFiles: ['src/peer.ts'],
      }).decision,
    ).toBe('deny');

    expect(
      evaluateWorktreeClobberCommand({
        command: '(git checkout -- .)',
        activePeerMutatedFiles: ['src/peer.ts'],
      }).decision,
    ).toBe('deny');

    expect(
      evaluateWorktreeClobberCommand({
        command: 'git checkout -- . & echo done',
        activePeerMutatedFiles: ['src/peer.ts'],
      }).decision,
    ).toBe('deny');

    // Multi-stage: first stage safe, second stage clobbers peer file
    expect(
      evaluateWorktreeClobberCommand({
        command: 'git checkout -- safe.ts && git checkout -- peer-file.ts',
        activePeerMutatedFiles: ['peer-file.ts'],
      }).decision,
    ).toBe('deny');

    // Absolute git -C outside repoRoot does NOT falsely overlap repoRoot peer files
    expect(
      evaluateWorktreeClobberCommand({
        command: 'git -C /other-repo checkout -- .',
        activePeerMutatedFiles: ['src/peer.ts'],
        repoRoot: '/repo',
      }).decision,
    ).toBe('allow');

    // Absolute git -C inside repoRoot subdir normalizes cleanly
    expect(
      evaluateWorktreeClobberCommand({
        command: 'git -C /repo/sub checkout -- foo.ts',
        activePeerMutatedFiles: ['sub/foo.ts'],
        repoRoot: '/repo',
      }).decision,
    ).toBe('deny');
    expect(
      evaluateWorktreeClobberCommand({
        command: 'git -C /repo/sub checkout -- foo.ts',
        activePeerMutatedFiles: ['foo.ts'],
        repoRoot: '/repo',
      }).decision,
    ).toBe('allow');

    // git add -u / --update for peer clobber (ignores -un and explicit file)
    expect(extractBlindGitAddCommand('git add -u')?.matched).toBe(true);
    expect(extractBlindGitAddCommand('git add --update')?.matched).toBe(true);
    expect(extractBlindGitAddCommand('git add -un')).toBeUndefined();
    expect(extractBlindGitAddCommand('git add -u src/own.ts')).toBeUndefined();

    // Extended destructive git actions
    expect(isBulkDestructiveGitRestore('git checkout -f')).toBe(true);
    expect(isBulkDestructiveGitRestore('git checkout --force main')).toBe(true);
    expect(isBulkDestructiveGitRestore('git switch -f main')).toBe(true);
    expect(isBulkDestructiveGitRestore('git switch --discard-changes main')).toBe(true);
    expect(isBulkDestructiveGitRestore('git stash drop')).toBe(true);
    expect(isBulkDestructiveGitRestore('git stash clear')).toBe(true);
    expect(isBulkDestructiveGitRestore('git stash list')).toBe(false);

    // Exempt .env.local.example and .env.dist
    expect(isSensitiveUntrackedFilePath('.env.local.example')).toBe(false);
    expect(isSensitiveUntrackedFilePath('.env.dist')).toBe(false);
  });

  it('handles multiline POSIX backslash-continued git checkout without false root/backslash tokens', () => {
    const files = [
      'src/main/java/com/example/Foo.java',
      'src/main/java/com/example/Bar.java',
      'src/main/java/com/example/Baz.java',
      'src/main/java/com/example/Qux.java',
      'src/main/java/com/example/Alpha.java',
      'src/main/java/com/example/Beta.java',
      'src/main/java/com/example/Gamma.java',
      'src/main/java/com/example/Delta.java',
    ];
    const cmd = [
      'cd /repo && base=$(git merge-base origin/master HEAD) && git checkout $base -- \\',
      ...files.map((f) => `  ${f} \\`),
      '  && echo "reverted"',
    ].join('\n');

    const restores = extractAllGitWorktreeRestores(cmd);
    expect(restores).toHaveLength(1);
    expect(restores[0]).toEqual({
      kind: 'checkout',
      paths: files,
      isWildcard: false,
    });
    expect(isBulkDestructiveGitRestore(cmd)).toBe(false);

    // True bulk targets across line continuations must still be caught
    expect(isBulkDestructiveGitRestore('git checkout -- \\\n  .')).toBe(true);
    expect(isBulkDestructiveGitRestore('git checkout -- \\\r\n  src/')).toBe(true);
    expect(isBulkDestructiveGitRestore("git checkout -- \\\n  '*.java'")).toBe(true);
  });
});
