import { describe, expect, it } from 'vitest';
import {
  EPHEMERAL_TEMP_PREFIXES,
  EXECUTABLE_HEREDOC_BINS,
  STANDARD_EXTENSIONLESS_FILES,
  extractCommandSubstitutions,
  extractNestedShellCommands,
  extractShellRedirections,
  extractShellWrapperCommand,
  isEphemeralTempPath,
  isStandardExtensionlessFile,
  parseGitCommandTokens,
  parseGitMergeDetails,
  parseGitPushDetails,
  parseSubcommandSkippingFlags,
  splitShellPipeSegments,
  splitShellStatements,
  stripSafeShellHeredocs,
  tokenizeShellSegment,
  unwrapCommandPrefix,
  unwrapPrivilegeTokens,
} from '../../src/domain/shell-command-utils.js';

describe('shared canonical constants & helpers', () => {
  it('recognizes standard extensionless files case-insensitively', () => {
    expect(STANDARD_EXTENSIONLESS_FILES.has('Makefile')).toBe(true);
    expect(STANDARD_EXTENSIONLESS_FILES.has('Dockerfile')).toBe(true);
    expect(STANDARD_EXTENSIONLESS_FILES.has('CODEOWNERS')).toBe(true);
    expect(STANDARD_EXTENSIONLESS_FILES.has('VERSION')).toBe(true);
    expect(isStandardExtensionlessFile('makefile')).toBe(true);
    expect(isStandardExtensionlessFile('justfile')).toBe(true);
    expect(isStandardExtensionlessFile('codeowners')).toBe(true);
    expect(isStandardExtensionlessFile('readme')).toBe(true);
    expect(isStandardExtensionlessFile('notes.md')).toBe(false);
    expect(isStandardExtensionlessFile('random')).toBe(false);
  });

  it('recognizes ephemeral temp paths and rejects traversal escapes', () => {
    expect(EPHEMERAL_TEMP_PREFIXES).toContain('/dev/null');
    expect(EPHEMERAL_TEMP_PREFIXES).toContain('/tmp');
    expect(isEphemeralTempPath('/dev/null')).toBe(true);
    expect(isEphemeralTempPath('/tmp')).toBe(true);
    expect(isEphemeralTempPath('/tmp/foo.log')).toBe(true);
    expect(isEphemeralTempPath('/private/tmp/a/b')).toBe(true);
    expect(isEphemeralTempPath('/var/tmp/x')).toBe(true);
    expect(isEphemeralTempPath('/private/var/tmp/x')).toBe(true);
    expect(isEphemeralTempPath('/var/folders/ab/cd/T/foo')).toBe(true);
    expect(isEphemeralTempPath('$TMPDIR')).toBe(true);
    expect(isEphemeralTempPath('$TMPDIR/out.txt')).toBe(true);
    expect(isEphemeralTempPath('${TMPDIR}')).toBe(true);
    expect(isEphemeralTempPath('${TMPDIR}/sub/file')).toBe(true);
    expect(isEphemeralTempPath('${TMPDIR:-/tmp}')).toBe(true);
    expect(isEphemeralTempPath('${TMPDIR:-/tmp}/out.txt')).toBe(true);
    expect(isEphemeralTempPath('/tmp/sub/../ok.txt')).toBe(true);

    // Reject escapes and lookalikes
    expect(isEphemeralTempPath('/tmp/../etc/passwd')).toBe(false);
    expect(isEphemeralTempPath('/tmp/a/../../etc/passwd')).toBe(false);
    expect(isEphemeralTempPath('${TMPDIR:-/tmp}/../etc/shadow')).toBe(false);
    expect(isEphemeralTempPath('/var/folders/../etc/passwd')).toBe(false);
    expect(isEphemeralTempPath('/var/folders')).toBe(false);
    expect(isEphemeralTempPath('/tmpfoo/bar')).toBe(false);
    expect(isEphemeralTempPath('/dev/null2')).toBe(false);
    expect(isEphemeralTempPath('$TMPDIR_OTHER/x')).toBe(false);
    expect(isEphemeralTempPath('/etc/hosts')).toBe(false);
    expect(isEphemeralTempPath('')).toBe(false);
  });
});

describe('comment-aware, quote-preserving lexing', () => {
  it('fixes P0 apostrophe-in-comment swallowing subsequent statements', () => {
    const cmd = "echo ok # don't break\ngit push origin main";
    expect(splitShellStatements(cmd)).toEqual(['echo ok', 'git push origin main']);
    expect(tokenizeShellSegment("echo ok # don't break").map((t) => t.text)).toEqual(['echo', 'ok']);
  });

  it('preserves # inside words and quotes', () => {
    expect(splitShellStatements('echo foo#bar\necho "# not a comment"')).toEqual([
      'echo foo#bar',
      'echo "# not a comment"',
    ]);
    expect(extractCommandSubstitutions('echo ok # $(not_executed)\n$(real_cmd)')).toEqual(['real_cmd']);
    expect(extractCommandSubstitutions("echo $(echo ok # don't close)\n)")).toEqual([
      "echo ok # don't close)\n",
    ]);
  });

  it('splits single & background separator without breaking redirections or |&', () => {
    expect(splitShellStatements('sleep 1 & git push origin main')).toEqual([
      'sleep 1',
      'git push origin main',
    ]);
    expect(splitShellStatements('echo ok >&2 && git push')).toEqual(['echo ok >&2', 'git push']);
    expect(splitShellStatements('echo ok 2>&1')).toEqual(['echo ok 2>&1']);
    expect(splitShellStatements('echo ok &>/tmp/log & rm -rf /tmp/x')).toEqual([
      'echo ok &>/tmp/log',
      'rm -rf /tmp/x',
    ]);
    expect(splitShellStatements('cmd1 |& grep err')).toEqual(['cmd1 |& grep err']);
    expect(splitShellPipeSegments('cmd1 |& grep err | wc -l')).toEqual(['cmd1', 'grep err', 'wc -l']);
    expect(splitShellPipeSegments('echo hi >| /tmp/file')).toEqual(['echo hi >| /tmp/file']);
  });

  it('strips outer subshell grouping parens while preserving $(...)', () => {
    expect(splitShellStatements('(cd /repo && git push origin main)')).toEqual([
      'cd /repo',
      'git push origin main',
    ]);
    expect(splitShellStatements('(echo a) && (echo b)')).toEqual(['echo a', 'echo b']);
    expect(splitShellStatements('((echo a); (echo b))')).toEqual(['echo a', 'echo b']);
    expect(splitShellStatements('echo $(echo a && echo b)')).toEqual(['echo $(echo a && echo b)']);
    expect(splitShellStatements('(echo "a)b" # ) comment\necho c)')).toEqual(['echo "a)b"', 'echo c']);
  });

  it('records quoteStyle on ShellToken', () => {
    const tokens = tokenizeShellSegment(`echo 'single' "double" foo"bar" "a"'b' '' ""`);
    expect(tokens.map((t) => t.quoteStyle)).toEqual([
      'none',
      'single',
      'double',
      'mixed',
      'mixed',
      'single',
      'double',
    ]);
  });

  it('extracts write/read-write/stderr-only/fd-dup redirections accurately', () => {
    const rw = extractShellRedirections(tokenizeShellSegment('cmd 1<>file.txt'));
    expect(rw.hasNonNullWriteRedir).toBe(true);
    expect(rw.hasNonNullStdoutWriteRedir).toBe(true);
    expect(rw.writeTargets).toEqual(['file.txt']);

    const rwBare = extractShellRedirections(tokenizeShellSegment('cmd <>rw.dat'));
    expect(rwBare.hasNonNullWriteRedir).toBe(true);
    expect(rwBare.writeTargets).toEqual(['rw.dat']);

    const ampFile = extractShellRedirections(tokenizeShellSegment('echo hi >&out.log'));
    expect(ampFile.hasNonNullWriteRedir).toBe(true);
    expect(ampFile.hasNonNullStdoutWriteRedir).toBe(true);
    expect(ampFile.writeTargets).toEqual(['out.log']);

    const fdDup = extractShellRedirections(tokenizeShellSegment('echo hi >&2 2>&-'));
    expect(fdDup.hasNonNullWriteRedir).toBe(false);
    expect(fdDup.writeTargets).toEqual([]);
    expect(fdDup.redirections.every((r) => r.isFdDup)).toBe(true);

    const stderrNull = extractShellRedirections(tokenizeShellSegment('cat huge.log 2>/dev/null'));
    expect(stderrNull.hasNonNullWriteRedir).toBe(false);
    expect(stderrNull.hasNonNullStdoutWriteRedir).toBe(false);
    expect(stderrNull.redirections).toEqual([
      { fd: 2, op: '>', target: '/dev/null', isWrite: true, isFdDup: false },
    ]);

    const stderrFile = extractShellRedirections(tokenizeShellSegment('cat huge.log 2>/tmp/err.log'));
    expect(stderrFile.hasNonNullWriteRedir).toBe(true);
    expect(stderrFile.hasNonNullStdoutWriteRedir).toBe(false);
    expect(stderrFile.stderrOnlyWriteTargets).toEqual(['/tmp/err.log']);
    expect(stderrFile.writeTargets).toEqual(['/tmp/err.log']);

    const combos = extractShellRedirections(
      tokenizeShellSegment('cmd 1>a.txt 2>b.txt &>c.txt >|d.txt >>e.txt 1>>f.txt 2>>g.txt'),
    );
    expect(combos.writeTargets).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt', 'g.txt']);
    expect(combos.stderrOnlyWriteTargets).toEqual(['b.txt', 'g.txt']);
  });
});

describe('stripSafeShellHeredocs', () => {
  it('strips non-executable data-sink heredoc bodies while preserving structure', () => {
    const cmd = "cat <<'EOF' > /tmp/note.md\nrm -rf /\ngit push --force\nEOF\ngit status";
    const stripped = stripSafeShellHeredocs(cmd);
    expect(stripped).not.toContain('rm -rf /');
    expect(stripped).not.toContain('git push --force');
    expect(stripped).toContain('cat <<');
    expect(stripped).toContain('git status');
  });

  it('keeps executable heredoc bodies behind wrappers and pipes', () => {
    expect(EXECUTABLE_HEREDOC_BINS.has('bash')).toBe(true);
    expect(EXECUTABLE_HEREDOC_BINS.has('python3')).toBe(true);

    const sudoBash = 'sudo -u root bash <<EOF\nrm -rf /tmp/danger\nEOF';
    expect(stripSafeShellHeredocs(sudoBash)).toContain('rm -rf /tmp/danger');

    const timeoutBash = 'timeout 10 bash <<EOF\nrm -rf /tmp/danger\nEOF';
    expect(stripSafeShellHeredocs(timeoutBash)).toContain('rm -rf /tmp/danger');

    const pipedBash = 'cat <<EOF | bash\nrm -rf /tmp/danger\nEOF';
    expect(stripSafeShellHeredocs(pipedBash)).toContain('rm -rf /tmp/danger');

    const tabStrip = 'cat <<-END\n\tsecret data\n\tEND\necho after';
    const stripped = stripSafeShellHeredocs(tabStrip);
    expect(stripped).not.toContain('secret data');
    expect(stripped).toContain('echo after');
  });

  it('never treats quoted <<EOF or here-strings <<< as heredocs', () => {
    const quotedDouble = 'echo "<<EOF"\nrm -rf /\nEOF';
    expect(stripSafeShellHeredocs(quotedDouble)).toBe(quotedDouble);

    const quotedSingle = "grep '<<-END' file.txt\nrm -rf /\nEND";
    expect(stripSafeShellHeredocs(quotedSingle)).toBe(quotedSingle);

    const hereString = 'cat <<< "not a heredoc"\nrm -rf /';
    expect(stripSafeShellHeredocs(hereString)).toBe(hereString);
  });
});

describe('wrapper & nested-command unwrapping', () => {
  it('unwraps env assignments, sudo, timeout (decimal), nice, rtk, and env -S', () => {
    const res = unwrapCommandPrefix(
      tokenizeShellSegment('FOO=1 sudo -u root -T 30 timeout 0.5 nice -n 10 rtk bash -c "git push"'),
    );
    expect(res.privileged).toBe(true);
    expect(res.hadTimeoutWrapper).toBe(true);
    expect(res.envAssignments).toEqual([{ name: 'FOO', value: '1', raw: 'FOO=1' }]);
    expect(res.wrapperBins).toEqual(['sudo', 'timeout', 'nice', 'rtk']);
    expect(res.innerTokens.map((t) => t.text)).toEqual(['bash', '-c', 'git push']);

    const envSplit = unwrapCommandPrefix(
      tokenizeShellSegment('env -S "BAR=2 timeout 1.5s python3 script.py"'),
    );
    expect(envSplit.hadTimeoutWrapper).toBe(true);
    expect(envSplit.envAssignments).toEqual([{ name: 'BAR', value: '2', raw: 'BAR=2' }]);
    expect(envSplit.innerTokens.map((t) => t.text)).toEqual(['python3', 'script.py']);

    const cmdLookup = unwrapCommandPrefix(tokenizeShellSegment('command -v rm'));
    expect(cmdLookup.innerTokens.map((t) => t.text)).toEqual(['command', '-v', 'rm']);

    const privLegacy = unwrapPrivilegeTokens(tokenizeShellSegment('sudo -u root FOO=1 git status'));
    expect(privLegacy.privileged).toBe(true);
    expect(privLegacy.innerTokens.map((t) => t.text)).toEqual(['git', 'status']);
  });

  it('extracts nested shell commands from bash, eval, env -S, and xargs', () => {
    expect(extractShellWrapperCommand(tokenizeShellSegment('bash --rcfile /tmp/rc -c -- "git push"'))).toBe(
      'git push',
    );
    expect(extractShellWrapperCommand(tokenizeShellSegment('sh -lc "echo hi"'))).toBe('echo hi');
    expect(extractShellWrapperCommand(tokenizeShellSegment('zsh -ec "echo hi"'))).toBe('echo hi');
    expect(extractShellWrapperCommand(tokenizeShellSegment('bash -O extglob -c "ls"'))).toBe('ls');
    expect(extractShellWrapperCommand(tokenizeShellSegment('bash +O extglob -c "ls"'))).toBe('ls');

    expect(extractNestedShellCommands(tokenizeShellSegment('bash -c -- "git push"'))).toEqual(['git push']);
    expect(extractNestedShellCommands(tokenizeShellSegment('eval "git push origin main"'))).toEqual([
      'git push origin main',
    ]);
    expect(extractNestedShellCommands(tokenizeShellSegment('env -S "rm -rf /tmp/x"'))).toEqual([
      'rm -rf /tmp/x',
    ]);
    expect(extractNestedShellCommands(tokenizeShellSegment('xargs -0 -n 1 rm -rf'))).toEqual(['rm -rf']);
    expect(extractNestedShellCommands(tokenizeShellSegment(`xargs -I {} bash -c 'echo {}'`))).toEqual([
      `bash -c 'echo {}'`,
    ]);
  });
});

describe('upgraded git & subcommand parsers', () => {
  it('parses git global flags including last -C, --git-dir, --work-tree, and attached forms', () => {
    const parsed = parseGitCommandTokens(
      tokenizeShellSegment(
        'git -C /first -C "my repo" --git-dir=/repo/.git --work-tree=/repo -cfoo=bar status',
      ),
    );
    expect(parsed.subcommand).toBe('status');
    expect(parsed.gitCwdArg).toBe('my repo');
    expect(parsed.gitDirArg).toBe('/repo/.git');
    expect(parsed.workTreeArg).toBe('/repo');
    expect(parsed.globalFlags).toContain('-cfoo=bar');

    const attached = parseGitCommandTokens(tokenizeShellSegment('git -C/abs/repo push origin main'));
    expect(attached.gitCwdArg).toBe('/abs/repo');
    expect(attached.subcommand).toBe('push');
  });

  it('parses git push details without confusing -o... for -n/-f/-d', () => {
    const optPush = parseGitPushDetails(tokenizeShellSegment('-opushoption origin main'));
    expect(optPush.isDryRun).toBe(false);
    expect(optPush.isForce).toBe(false);
    expect(optPush.isDelete).toBe(false);
    expect(optPush.remote).toBe('origin');
    expect(optPush.refspecs).toEqual(['main']);
    expect(optPush.targetsProtectedBranch).toBe(true);
    expect(optPush.isCrossBranchMergeToProtected).toBe(false);

    const cross = parseGitPushDetails(tokenizeShellSegment('origin HEAD:main'));
    expect(cross.targetsProtectedBranch).toBe(true);
    expect(cross.isCrossBranchMergeToProtected).toBe(true);

    const forceCross = parseGitPushDetails(tokenizeShellSegment('origin +feat:refs/heads/master'));
    expect(forceCross.isForce).toBe(true);
    expect(forceCross.targetsProtectedBranch).toBe(true);
    expect(forceCross.isCrossBranchMergeToProtected).toBe(true);

    const del = parseGitPushDetails(tokenizeShellSegment('origin :main'));
    expect(del.isDelete).toBe(true);
    expect(del.targetsProtectedBranch).toBe(true);
    expect(del.isCrossBranchMergeToProtected).toBe(false);

    const dry = parseGitPushDetails(tokenizeShellSegment('-n origin main'));
    expect(dry.isDryRun).toBe(true);

    const mirror = parseGitPushDetails(tokenizeShellSegment('--mirror backup'));
    expect(mirror.isMirror).toBe(true);
    expect(mirror.remote).toBe('backup');
  });

  it('parses git merge details without -S swallowing the next flag or target', () => {
    const signedFeat = parseGitMergeDetails(tokenizeShellSegment('-S -m "merge feat" feat'));
    expect(signedFeat.targets).toEqual(['feat']);
    expect(signedFeat.isSafeSyncOnly).toBe(false);

    const ff = parseGitMergeDetails(tokenizeShellSegment('--ff-only origin/feature'));
    expect(ff.isFfOnly).toBe(true);
    expect(ff.isSafeSyncOnly).toBe(true);

    const syncMain = parseGitMergeDetails(tokenizeShellSegment('origin/main'));
    expect(syncMain.isSafeSyncOnly).toBe(true);

    const abort = parseGitMergeDetails(tokenizeShellSegment('--abort'));
    expect(abort.isAbortOrContinue).toBe(true);
    expect(abort.isSafeSyncOnly).toBe(true);

    const empty = parseGitMergeDetails(tokenizeShellSegment('-m "msg"'));
    expect(empty.targets).toEqual([]);
    expect(empty.isSafeSyncOnly).toBe(false);
  });

  it('supports ReadonlySet attachedValuePrefixes in parseSubcommandSkippingFlags', () => {
    const res = parseSubcommandSkippingFlags(
      tokenizeShellSegment('-opushoption -n origin main'),
      new Set(['-o']),
      new Set(['-o']),
    );
    expect(res.subcommand).toBe('origin');
    expect(res.positionals).toEqual(['origin', 'main']);
  });
});

describe('POSIX line continuation stripping', () => {
  it('strips \\<newline> and \\<CRLF> outside single quotes and preserves literals inside single quotes', () => {
    const multilineCheckout = [
      'cd /repo && base=$(git merge-base origin/master HEAD) && git checkout $base -- \\',
      '  src/main/java/A.java \\',
      '  src/main/java/B.java \\',
      '  && echo "reverted"',
    ].join('\n');

    expect(splitShellStatements(multilineCheckout)).toEqual([
      'cd /repo',
      'base=$(git merge-base origin/master HEAD)',
      'git checkout $base --   src/main/java/A.java   src/main/java/B.java',
      'echo "reverted"',
    ]);

    expect(splitShellStatements('echo foo\\\nbar\r\necho baz')).toEqual(['echo foobar', 'echo baz']);
    expect(splitShellStatements('echo foo\\\r\nbar && echo "a\\\nb"')).toEqual([
      'echo foobar',
      'echo "ab"',
    ]);
    expect(splitShellStatements("echo 'a\\\nb'")).toEqual(["echo 'a\\\nb'"]);

    // Direct tokenizeShellSegment calls without splitOutsideQuotes
    expect(
      tokenizeShellSegment('git checkout $base -- \\\n  src/A.java \\\r\n  src/B.java').map(
        (t) => t.text,
      ),
    ).toEqual(['git', 'checkout', '$base', '--', 'src/A.java', 'src/B.java']);

    expect(tokenizeShellSegment('foo\\\nbar foo\\\r\nbar "a\\\nb" "c\\\r\nd"').map((t) => t.text)).toEqual([
      'foobar',
      'foobar',
      'ab',
      'cd',
    ]);

    expect(tokenizeShellSegment("'a\\\nb'").map((t) => t.text)).toEqual(['a\\\nb']);
    expect(tokenizeShellSegment('foo \\\n\\\n  bar').map((t) => t.text)).toEqual(['foo', 'bar']);
  });
});
