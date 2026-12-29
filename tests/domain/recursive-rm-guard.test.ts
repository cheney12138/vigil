import { describe, expect, it } from 'vitest';

import {
  isSafeRecursiveRmCommand,
  isSafeTempCleanupCommand,
} from '../../src/domain/recursive-rm-guard.js';
import { shouldPromptDangerousCommand } from '../../src/app/guard-config.js';

describe('recursive-rm-guard', () => {
  const cwd = '/work/repo';

  describe('real-world mktemp & heredoc commands', () => {
    it('allows mktemp + python heredoc + rm -rf "$(dirname "$T")"', () => {
      const cmd = `T=$(mktemp -d)/tok.txt
python3 - "$T" <<'EOF'
import sys
# don't trip on quotes or parens()
open(sys.argv[1], "w").write("abc")
EOF
rm -rf "$(dirname "$T")"`;

      expect(isSafeTempCleanupCommand(cmd)).toBe(true);
      expect(isSafeRecursiveRmCommand(cmd, cwd)).toBe(true);
      expect(shouldPromptDangerousCommand(cmd, cwd)).toBe(false);
    });

    it('allows mktemp + mtcurl + rm -rf "$(dirname "$T")" + python3 -c', () => {
      const cmd =
        'T=$(mktemp -d)/tok.txt; TOK=$(cat "$T"); mtcurl "https://example.sankuai.com/api?token=$TOK" 2>mtcurl.err; rm -rf "$(dirname "$T")"; python3 -c "import json; print(json.dumps({\'ok\': True}))"';

      expect(isSafeTempCleanupCommand(cmd)).toBe(true);
      expect(isSafeRecursiveRmCommand(cmd, cwd)).toBe(true);
      expect(shouldPromptDangerousCommand(cmd, cwd)).toBe(false);
    });
  });

  describe('mktemp variants and escapes', () => {
    it('allows safe mktemp variants, parameter expansion, backticks, and trap cleanup', () => {
      const safeCommands = [
        'D=$(mktemp -d) && rm -rf "$D"',
        'D=$(mktemp -dt prefix) && rm -rf "$D"',
        'D=$(mktemp -d /tmp/a.XXXXXX) && rm -rf "$D"',
        'D=$(mktemp -d "${TMPDIR:-/tmp}/a.XXXXXX") && rm -rf "$D"',
        'D=`mktemp -d` && rm -rf "$D"',
        'T=$(mktemp -d)/tok.txt && rm -rf "${T%/*}"',
        "D=$(mktemp -d) && trap 'rm -rf \"$D\"' EXIT && echo ok",
        'F=$(mktemp) && rm -rf "$F"',
      ];

      for (const cmd of safeCommands) {
        expect(isSafeTempCleanupCommand(cmd), cmd).toBe(true);
        expect(isSafeRecursiveRmCommand(cmd, cwd), cmd).toBe(true);
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(false);
      }
    });

    it('rejects mktemp escape and abuse attempts', () => {
      const unsafeCommands = [
        'D=$(mktemp -d -p /etc) && rm -rf "$D"',
        'D=$(mktemp -d ./local.XXXXXX) && rm -rf "$D"',
        'rm -rf "$(dirname "$(mktemp -d)")"',
        'T=$(mktemp -d)/.. && rm -rf "$(dirname "$T")"',
        'D=$(mktemp local.XXXXXX) && rm -rf "$D"',
        'T=$(mktemp -d)/a/../../etc && rm -rf "$(dirname "$T")"',
      ];

      for (const cmd of unsafeCommands) {
        expect(isSafeTempCleanupCommand(cmd), cmd).toBe(false);
        expect(isSafeRecursiveRmCommand(cmd, cwd), cmd).toBe(false);
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(true);
      }
    });
  });

  describe('temp paths vs temp roots', () => {
    it('allows strictly nested temp subdirectories', () => {
      const safePaths = [
        'rm -rf /tmp/a',
        'rm -rf /private/tmp/a',
        'rm -rf /var/tmp/a',
        'rm -rf /var/folders/ab/cd/T/tmp.123',
        'rm -rf "$TMPDIR/a"',
        'rm -rf "${TMPDIR:-/tmp}/a"',
        'rm -rf "${TMPDIR%/}/a"',
      ];

      for (const cmd of safePaths) {
        expect(isSafeTempCleanupCommand(cmd), cmd).toBe(true);
        expect(isSafeRecursiveRmCommand(cmd, cwd), cmd).toBe(true);
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(false);
      }
    });

    it('blocks temp roots and root globs', () => {
      const rootTargets = [
        'rm -rf /tmp',
        'rm -rf /tmp/',
        'rm -rf /tmp/*',
        'rm -rf /var/tmp/',
        'rm -rf /var/folders/ab/cd/T/',
        'rm -rf "$TMPDIR"',
        'rm -rf "$TMPDIR/*"',
        'rm -rf "${TMPDIR:-/tmp}"',
        'rm -rf "${TMPDIR:-/tmp}/"',
      ];

      for (const cmd of rootTargets) {
        expect(isSafeTempCleanupCommand(cmd), cmd).toBe(false);
        expect(isSafeRecursiveRmCommand(cmd, cwd), cmd).toBe(false);
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(true);
      }
    });
  });

  describe('reproducible build and cache directories', () => {
    it('allows build/cache dirs strictly inside cwd', () => {
      const allowed = [
        'rm -rf dist',
        'rm -rf ./dist',
        'rm -rf active-biz/target',
        'rm -rf macos/.build/debug',
        'rm -rf node_modules/.cache',
        'rm -rf node_modules/@types/minimatch',
        'rm -rf __pycache__',
        'rm -rf /work/repo/dist',
      ];

      for (const cmd of allowed) {
        expect(isSafeTempCleanupCommand(cmd), cmd).toBe(false);
        expect(isSafeRecursiveRmCommand(cmd, cwd), cmd).toBe(true);
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(false);
      }
    });

    it('blocks build/cache dirs outside cwd or without cwd when absolute', () => {
      const blocked: Array<{ cmd: string; dir: string | undefined }> = [
        { cmd: 'rm -rf /work/other/dist', dir: cwd },
        { cmd: 'cd / && rm -rf dist', dir: cwd },
        { cmd: 'cd /etc && rm -rf dist', dir: cwd },
        { cmd: 'rm -rf /work/repo/dist', dir: undefined },
      ];

      for (const { cmd, dir } of blocked) {
        expect(isSafeRecursiveRmCommand(cmd, dir), cmd).toBe(false);
        expect(shouldPromptDangerousCommand(cmd, dir), cmd).toBe(true);
      }
    });
  });

  describe('single regular files inside cwd', () => {
    it('allows non-sensitive single regular files inside cwd', () => {
      const allowed = [
        'rm -rf lane_resp.json',
        'rm -rf ./mtcurl.err',
        'rm -rf src/Foo.java',
        'rm -rf /work/repo/lane_resp.json',
      ];

      for (const cmd of allowed) {
        expect(isSafeTempCleanupCommand(cmd), cmd).toBe(false);
        expect(isSafeRecursiveRmCommand(cmd, cwd), cmd).toBe(true);
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(false);
      }
    });

    it('blocks dotfiles, sensitive files, bundles, and out-of-cwd files', () => {
      const blocked = [
        'rm -rf .env',
        'rm -rf server.pem',
        'rm -rf app.sqlite',
        'rm -rf Vigil.app',
        'rm -rf secret.json',
        'rm -rf /etc/hosts.conf',
      ];

      for (const cmd of blocked) {
        expect(isSafeRecursiveRmCommand(cmd, cwd), cmd).toBe(false);
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(true);
      }
    });
  });

  describe('catastrophic targets and dangerous combinations', () => {
    it('always prompts on catastrophic targets, indirect exec, traps, and chained git resets', () => {
      const mustPrompt = [
        'rm -rf /',
        'rm -rf /*',
        'rm -rf /etc',
        'rm -rf /usr/local',
        'rm -rf /var/log/app',
        'rm -rf ~',
        'rm -rf ~/work',
        'rm -rf $HOME',
        'rm -rf ~/.ssh',
        'rm -rf .',
        'rm -rf ./',
        'rm -rf ./*',
        'rm -rf *',
        'rm -rf ..',
        'rm -rf ../other',
        'rm -rf /tmp/../etc',
        'rm -rf $PWD',
        'rm -rf .git',
        'rm -rf ./.git',
        'rm -rf sub/.git',
        'rm -rf ./src',
        'rm -rf src/domain',
        'rm -rf prisma/migrations',
        'rm -rf /work/repo',
        'rm -rf /work',
        'rm -rf /other/dir',
        'rm -rf $UNSET',
        'rm -rf $UNSET/',
        'rm -rf "$(whoami)"',
        'rm -f -r /',
        'rm --force --recursive /',
        'bash -c "rm -rf /"',
        "bash <<'EOF'\nrm -rf /var/tmp/x\nEOF",
        "trap 'rm -rf /' EXIT",
        'rm -rf /tmp/foo && git reset --hard',
        'rm -rf /tmp/foo && git restore .',
        'rm -rf /tmp/foo && git checkout -- src/',
      ];

      for (const cmd of mustPrompt) {
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(true);
      }

      expect(shouldPromptDangerousCommand('rm -rf /tmp/foo && git checkout origin/master -- pom.xml', cwd)).toBe(false);
      expect(shouldPromptDangerousCommand('rm -rf /tmp/foo && git restore file.ts', cwd)).toBe(false);
    });
  });

  describe('subshell isolation', () => {
    it('isolates cd inside subshells cleanly', () => {
      expect(shouldPromptDangerousCommand('(cd /tmp && rm -rf foo)', cwd)).toBe(false);
      expect(shouldPromptDangerousCommand('(cd /tmp && echo ok) && rm -rf src', cwd)).toBe(true);
      expect(shouldPromptDangerousCommand('(cd / && rm -rf dist)', cwd)).toBe(true);
    });
  });

  describe('P0/P1 token, mktemp dirname, branch taint, and build-dir hardening', () => {
    it('preserves concrete temp dir for mktemp /tmp/sub/f.XXXXXX and allows rm -rf "$D"/*', () => {
      expect(isSafeTempCleanupCommand('T=$(mktemp /tmp/sub/f.XXXXXX) && rm -rf "$(dirname "$T")"')).toBe(true);
      expect(isSafeTempCleanupCommand('T=$(mktemp /tmp/a/b/file.XXXXXX) && rm -rf "$(dirname "$T")"')).toBe(true);
      expect(isSafeTempCleanupCommand('D=$(mktemp -d) && rm -rf "$D"/*')).toBe(true);
      // Top-level /tmp/file.XXXXXX dirname resolves to /tmp -> MUST block
      expect(isSafeTempCleanupCommand('T=$(mktemp /tmp/file.XXXXXX) && rm -rf "$(dirname "$T")"')).toBe(false);
      expect(shouldPromptDangerousCommand('T=$(mktemp /tmp/file.XXXXXX) && rm -rf "$(dirname "$T")"', cwd)).toBe(true);
    });

    it('strips trailing comments and handles quoted fake heredoc markers', () => {
      expect(shouldPromptDangerousCommand('rm -rf /tmp/foo # cleanup', cwd)).toBe(false);
      expect(shouldPromptDangerousCommand('rm -rf /tmp/foo # sudo reboot', cwd)).toBe(false);
      expect(shouldPromptDangerousCommand('echo "<<EOF" && rm -rf /tmp/foo', cwd)).toBe(false);
      expect(shouldPromptDangerousCommand('rm -rf /tmp/foo && echo "sudo reboot"', cwd)).toBe(false);
    });

    it('catches rm flags after path, preserve-root=all, find -delete, and global-flagged git ops', () => {
      const mustPrompt = [
        'rm --preserve-root=all -rf /',
        'rm /etc/foo -rf',
        'find . -delete',
        'rm -rf /tmp/foo && find . -delete',
        'rm -rf /tmp/foo && git -C "my repo" reset --hard',
        'rm -rf /tmp/foo && git --no-pager push origin +main',
        'rm -rf /tmp/foo && git push origin :main',
      ];
      for (const cmd of mustPrompt) {
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(true);
      }
    });

    it('taints conditionally assigned variables and cd so branches cannot mask unsafe targets', () => {
      const branchAttacks = [
        'D=/etc; false && D=/tmp/foo; rm -rf "$D"',
        'D=/etc; true || D=/tmp/foo; rm -rf "$D"',
        'D=/etc; if false; then D=/tmp/foo; fi; rm -rf "$D"',
        'D=/etc; if true; then D=/tmp/foo; else D=/etc; fi; rm -rf "$D"',
      ];
      for (const cmd of branchAttacks) {
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(true);
      }
      // Unconditional assignment before if-check remains safe
      expect(shouldPromptDangerousCommand('D=$(mktemp -d); if [ -d "$D" ]; then rm -rf "$D"; fi', cwd)).toBe(false);
    });

    it('does not exempt build/cache dir names nested under source dirs or monorepo root directly', () => {
      const unsafeBuildPaths = [
        'rm -rf src/build',
        'rm -rf src/out/data',
        'rm -rf lib/dist',
        'rm -rf app/out',
        'rm -rf apps/out/data',
        'rm -rf packages/foo/src/build',
      ];
      for (const cmd of unsafeBuildPaths) {
        expect(isSafeRecursiveRmCommand(cmd, cwd), cmd).toBe(false);
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(true);
      }

      const safeBuildPaths = [
        'rm -rf packages/core/dist',
        'rm -rf apps/web/.next',
        'rm -rf macos/.build',
        'rm -rf active-biz/target',
      ];
      for (const cmd of safeBuildPaths) {
        expect(isSafeRecursiveRmCommand(cmd, cwd), cmd).toBe(true);
        expect(shouldPromptDangerousCommand(cmd, cwd), cmd).toBe(false);
      }
    });
  });
});
