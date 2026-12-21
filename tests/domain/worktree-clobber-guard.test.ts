import { describe, expect, it } from 'vitest';

import {
  evaluateWorktreeClobberCommand,
  extractBlindGitAddCommand,
  extractGitWorktreeRestorePaths,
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
});
