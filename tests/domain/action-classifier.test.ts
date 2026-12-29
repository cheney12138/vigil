import { describe, expect, it } from 'vitest';

import { classifyAction } from '../../src/domain/action-classifier.js';

describe('classifyAction (shell-command-utils hardened)', () => {
  it('classifies git -C, sudo -u, and env -C wrapped commands accurately', () => {
    expect(classifyAction('bash', { command: 'git -C repo push' })).toBe('mutate');
    expect(classifyAction('bash', { command: 'git -C repo diff' })).toBe('inspect');
    expect(classifyAction('bash', { command: 'sudo -u root rm -rf /var/tmp/x' })).toBe('mutate');
    expect(classifyAction('bash', { command: 'env -C /tmp git status' })).toBe('inspect');
  });

  it('does not classify read-only archive, dry-run, stash list/show, or read-only python as mutate', () => {
    const nonMutate = [
      'tar -tzf archive.tar.gz',
      'tar -tf archive.tar',
      'tar --list -f archive.tar',
      'unzip -l bundle.zip',
      'rsync --dry-run -av src/ dest/',
      'rsync -n -av src/ dest/',
      'git stash list',
      'git stash show',
      'git notes list',
      'git apply --check fix.patch',
      'git push --dry-run origin main',
      'git push -n origin main',
      'git add -n .',
      'git add --dry-run src/',
      'git clean -n',
      'git clean --dry-run -d',
      'python3 -c "print(open(\'a\').read())"',
    ];
    for (const cmd of nonMutate) {
      expect(classifyAction('bash', { command: cmd }), cmd).not.toBe('mutate');
    }

    // Mutating python inline write still classifies as mutate
    expect(
      classifyAction('bash', { command: 'python3 -c "open(\'a\', \'w\').write(\'hi\')"' }),
    ).toBe('mutate');
  });

  it('detects fd-prefixed file redirects while ignoring ephemeral temp paths', () => {
    expect(classifyAction('bash', { command: 'echo ok 1>src/a.ts' })).toBe('mutate');
    expect(classifyAction('bash', { command: 'echo err 2>err.log' })).toBe('mutate');
    expect(classifyAction('bash', { command: 'echo ok 2>/dev/null' })).toBe('inspect');
    expect(classifyAction('bash', { command: 'echo ok 1>/tmp/out.log' })).toBe('inspect');
    expect(classifyAction('bash', { command: 'echo ok 2>/var/tmp/err.log' })).toBe('inspect');
    expect(classifyAction('bash', { command: 'echo ok > $TMPDIR/out.log' })).toBe('inspect');
    expect(classifyAction('bash', { command: 'echo ok > /var/folders/ab/cd/T/out.log' })).toBe(
      'inspect',
    );
  });
});
