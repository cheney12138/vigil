import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  PRE_PUSH_INLINE_MUTATION_RULE_ID,
  matchPrePushInlineMutationCommand,
} from '../src/domain/index.js';
import { runUnifiedPreToolPipeline } from '../src/app/hooks/unified-hook-pipeline.js';
import agentPulseBeacon, {
  PRE_PUSH_INLINE_MUTATION_RULE_ID as PI_PRE_PUSH_INLINE_MUTATION_RULE_ID,
  matchPrePushInlineMutationCommand as piMatchPrePushInlineMutationCommand,
} from '../extensions/pi/agent-pulse-beacon.ts';

const HONOUR_TAXI_COMMAND = `cd /Users/qianyuchen/work/project/honour-taxi-entrance && python3 - <<'EOF'
p='src/main/java/com/kuxun/train/honour/service/orderdetail/DacheEntranceService.java'; s=open(p).read()
o="""    /**
     * poi：始发站站名和车站坐标
     */
    /**
     * poi：始发站站名和车站坐标
     */"""
n="""    /**
     * poi：始发站站名和车站坐标
     */"""
assert s.count(o)==1; open(p,'w').write(s.replace(o,n))
EOF
JAVA_HOME=/Users/qianyuchen/Library/Java/JavaVirtualMachines/corretto-1.8.0_472/Contents/Home mvn -B -q -Dmaven.gitcommitid.skip=true compile -DskipTests 2>&1 | grep -E 'ERROR.*DacheEntrance' | head -2; git add src/main/java/com/kuxun/train/honour/service/orderdetail/DacheEntranceService.java && git commit -q -m "chore(orderdetail): 去掉打车入口重复的注释" && git push origin HEAD:feature/UFIIP-2025-97063133/add-taxi-coupon-location 2>&1 | grep -E '\\->|rejected'; git log --oneline -1`;

const tempDirs: string[] = [];
const prevHomeEnv = process.env.HOME;
const prevSocketEnv = process.env.AGENT_PULSE_SOCKET_PATH;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevHomeEnv === undefined) delete process.env.HOME;
  else process.env.HOME = prevHomeEnv;

  if (prevSocketEnv === undefined) delete process.env.AGENT_PULSE_SOCKET_PATH;
  else process.env.AGENT_PULSE_SOCKET_PATH = prevSocketEnv;

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('matchPrePushInlineMutationCommand (pure domain)', () => {
  it('blocks the production honour-taxi-entrance python3 heredoc + git push command', () => {
    const hit = matchPrePushInlineMutationCommand(HONOUR_TAXI_COMMAND);
    expect(hit).toBeDefined();
    expect(hit?.ruleId).toBe(PRE_PUSH_INLINE_MUTATION_RULE_ID);
    expect(hit?.matchedKind).toBe('inline_script_write');
    expect(hit?.reason).toContain('【Vigil 防盲批拆步】');
  });

  it('blocks in-place edits, inline node/ruby writes, redirects, tee, and patch before git push', () => {
    const cases: Array<{ cmd: string; kind: string }> = [
      {
        cmd: "sed -i '' 's/a/b/g' src/a.ts && git add . && git commit -m fix && git push",
        kind: 'in_place_edit',
      },
      {
        cmd: "sed -i.bak -e 's/a/b/' src/a.ts && git push origin feat",
        kind: 'in_place_edit',
      },
      {
        cmd: "perl -pi -e 's/foo/bar/g' src/a.ts && git push",
        kind: 'in_place_edit',
      },
      {
        cmd: "perl -pie 's/foo/bar/' src/a.ts && git push origin main",
        kind: 'in_place_edit',
      },
      {
        cmd: `node -e "const fs = require('fs'); fs.writeFileSync('src/a.ts', 'x')" && git push`,
        kind: 'inline_script_write',
      },
      {
        cmd: `python3 -c "from pathlib import Path; Path('src/a.py').write_text('x')" && git push`,
        kind: 'inline_script_write',
      },
      {
        cmd: `ruby -e "File.write('src/a.rb', 'x')" && git push`,
        kind: 'inline_script_write',
      },
      {
        cmd: `cat <<'EOF' > src/a.ts\nexport const x = 1;\nEOF\ngit add src/a.ts && git commit -m add && git push`,
        kind: 'shell_redirect_write',
      },
      {
        cmd: `echo "export const x = 1;" >> src/a.ts && git push`,
        kind: 'shell_redirect_write',
      },
      {
        cmd: `printf 'hello\\n' | tee src/a.ts && git push`,
        kind: 'shell_redirect_write',
      },
      {
        cmd: 'patch -p1 < changes.patch && git add . && git commit -m patch && git push',
        kind: 'patch_apply',
      },
      {
        cmd: 'apply_patch changes.patch && git push origin feat',
        kind: 'patch_apply',
      },
      {
        cmd: `git -C /repo push origin feat`,
        kind: 'NONE',
      },
    ];

    for (const c of cases) {
      const hit = matchPrePushInlineMutationCommand(c.cmd);
      if (c.kind === 'NONE') {
        expect(hit, c.cmd).toBeUndefined();
      } else {
        expect(hit, c.cmd).toBeDefined();
        expect(hit?.ruleId, c.cmd).toBe(PRE_PUSH_INLINE_MUTATION_RULE_ID);
        expect(hit?.matchedKind, c.cmd).toBe(c.kind);
      }
    }
  });

  it('allows zero-FP negative cases', () => {
    const safeCommands = [
      'git add src/A.java && git commit -m "fix" && git push origin feat',
      'python3 scripts/verify.py && git push',
      `python3 -c "print(123)" && git push`,
      `node -e "console.log(1)" && git push`,
      'echo ok > /tmp/flag.txt && git push',
      'cat <<\'EOF\' > /tmp/msg.txt\ncommit msg\nEOF\ngit commit -F /tmp/msg.txt && git push',
      `python3 -c "open('/tmp/check.txt', 'w').write('ok')" && git push`,
      `python3 -c "open('/var/folders/ab/cd/check.txt', 'w').write('ok')" && git push`,
      'mvn compile 2>compile.err && git push',
      'echo warn 1>&2 && git push',
      'echo "a > b" && git push',
      'git merge origin/main && git push',
      "sed -i '' 's/a/b/' src/a.ts && git push --dry-run",
      "sed -i '' 's/a/b/' src/a.ts && git push -n origin feat",
      `git push && python3 -c "open('a','w').write('x')"`,
      'git push origin feat && echo done > src/note.txt',
      "sed -n '1,5p' src/a.ts && git push",
      'echo ok | tee /tmp/out.log && git push',
      'patch --dry-run -p1 < a.patch && git push',
      "sed -i '' 's/a/b/' /tmp/scratch.txt && git push",
      "perl -pe 's/a/b/ig' src/a.ts && git push",
    ];

    for (const cmd of safeCommands) {
      expect(matchPrePushInlineMutationCommand(cmd), cmd).toBeUndefined();
    }
  });

  it('catches multi-push, bare/fd redirections, awk/dd/cp/mv/install/rsync/tar/unzip/truncate, wrappers, and nested open()', () => {
    const mustBlock: Array<{ cmd: string; kind: string }> = [
      {
        cmd: "git push origin main && sed -i '' 's/a/b/' x.ts && git push origin feat",
        kind: 'in_place_edit',
      },
      {
        cmd: '> src/empty.ts && git push',
        kind: 'shell_redirect_write',
      },
      {
        cmd: `jq '.v="2"' package.json > package.json && git push`,
        kind: 'shell_redirect_write',
      },
      {
        cmd: 'echo hi >&out.txt && git push',
        kind: 'shell_redirect_write',
      },
      {
        cmd: 'echo hi 1<>file && git push',
        kind: 'shell_redirect_write',
      },
      {
        cmd: `awk -i inplace '{gsub(/a/,"b")}1' src/a.ts && git push`,
        kind: 'in_place_edit',
      },
      {
        cmd: 'dd if=/dev/zero of=src/blob bs=1 count=1 && git push',
        kind: 'in_place_edit',
      },
      {
        cmd: 'cp /tmp/patch.ts src/a.ts && git push',
        kind: 'in_place_edit',
      },
      {
        cmd: 'mv /tmp/patch.ts src/a.ts && git push',
        kind: 'in_place_edit',
      },
      {
        cmd: 'install -m 644 /tmp/patch.ts src/a.ts && git push',
        kind: 'in_place_edit',
      },
      {
        cmd: 'rsync -a /tmp/out/ src/ && git push',
        kind: 'in_place_edit',
      },
      {
        cmd: 'tar -xzf bundle.tar.gz && git push',
        kind: 'patch_apply',
      },
      {
        cmd: 'unzip bundle.zip && git push',
        kind: 'patch_apply',
      },
      {
        cmd: 'truncate -s 0 src/a.ts && git push',
        kind: 'in_place_edit',
      },
      {
        cmd: "timeout 10 sed -i '' 's/a/b/' src/a.ts && git push",
        kind: 'in_place_edit',
      },
      {
        cmd: `bash -c "echo x > src/a.ts" && git push`,
        kind: 'shell_redirect_write',
      },
      {
        cmd: `sh -c "sed -i '' 's/a/b/' src/a.ts" && git push`,
        kind: 'in_place_edit',
      },
      {
        cmd: `eval "echo x > src/a.ts" && git push`,
        kind: 'shell_redirect_write',
      },
      {
        cmd: `echo "$(sed -i '' 's/a/b/' src/a.ts)" && git push`,
        kind: 'in_place_edit',
      },
      {
        cmd: `python3 -c "open(str(p), 'w').write('x')" && git push`,
        kind: 'inline_script_write',
      },
    ];

    for (const c of mustBlock) {
      const hit = matchPrePushInlineMutationCommand(c.cmd);
      expect(hit, c.cmd).toBeDefined();
      expect(hit?.matchedKind, c.cmd).toBe(c.kind);
    }

    const mustAllow = [
      'echo ok > /var/tmp/log.txt && git push',
      'echo ok > ${TMPDIR:-/tmp}/log.txt && git push',
      'echo ok > /dev/null && git push',
      'T=$(mktemp) && echo ok > "$T" && git push',
      'D=$(mktemp -d) && echo ok > "$D/out.txt" && git push',
      'rsync -an /tmp/out/ src/ && git push',
      'unzip -l bundle.zip && git push',
      'tar -xzf bundle.tar.gz -C /tmp/extract && git push',
      'cp src/a.ts /tmp/a.ts && git push',
      `python3 -c "print('open(\\"x\\",\\"w\\")')" && git push`,
      `node -e "console.log('writeFileSync()')" && git push`,
      `python3 -c "open(a, 'r', 'alpha')" && git push`,
    ];

    for (const cmd of mustAllow) {
      expect(matchPrePushInlineMutationCommand(cmd), cmd).toBeUndefined();
    }
  });
});

describe('runUnifiedPreToolPipeline integration', () => {
  it('denies inline pre-push mutation when gitPushAndReleaseGuardEnabled is true', () => {
    const home = makeTempDir('vigil-pp-home-');
    const repo = makeTempDir('vigil-pp-repo-');
    const guardConfigPath = join(home, 'guard-config.json');
    const dbPath = join(home, 'missing-dir', 'trace.db');
    writeFileSync(
      guardConfigPath,
      JSON.stringify({ gitPushAndReleaseGuardEnabled: true }),
      'utf8',
    );

    const res = runUnifiedPreToolPipeline(
      {
        agent: 'claude',
        cwd: repo,
        sessionId: 'pp-test-1',
        toolName: 'Bash',
        toolInput: { command: HONOUR_TAXI_COMMAND },
        command: HONOUR_TAXI_COMMAND,
        homeDir: home,
        guardConfigPath,
        dbPath,
        gitPushAndReleaseGuardEnabled: true,
        dangerousCommandGuardEnabled: false,
        isHeadless: false,
        trustedProjects: [],
        dangerousCommandExcludeProjects: [],
        gitPushAndReleaseExcludeProjects: [],
      },
      {
        checkDangerousCommand: true,
        checkHeadlessGit: false,
        evaluateEfficiency: false,
        fileHintsMode: 'skip',
      },
    );

    expect(res.decision).toBe('deny');
    expect(res.denyRuleId).toBe(PRE_PUSH_INLINE_MUTATION_RULE_ID);
    expect(res.denySource).toBe('security_guard');
    expect(res.blockReason).toContain('【Vigil 防盲批拆步】');
  });

  it('does NOT block when project is in gitPushAndReleaseExcludeProjects (non-headless)', () => {
    const home = makeTempDir('vigil-pp-home-');
    const repo = makeTempDir('vigil-pp-repo-');
    const guardConfigPath = join(home, 'guard-config.json');
    const dbPath = join(home, 'missing-dir', 'trace.db');
    writeFileSync(
      guardConfigPath,
      JSON.stringify({ gitPushAndReleaseGuardEnabled: true }),
      'utf8',
    );

    const res = runUnifiedPreToolPipeline(
      {
        agent: 'claude',
        cwd: repo,
        sessionId: 'pp-test-2',
        toolName: 'Bash',
        toolInput: { command: HONOUR_TAXI_COMMAND },
        command: HONOUR_TAXI_COMMAND,
        homeDir: home,
        guardConfigPath,
        dbPath,
        gitPushAndReleaseGuardEnabled: true,
        dangerousCommandGuardEnabled: false,
        isHeadless: false,
        trustedProjects: [],
        dangerousCommandExcludeProjects: [],
        gitPushAndReleaseExcludeProjects: [repo],
      },
      {
        checkDangerousCommand: true,
        checkHeadlessGit: false,
        evaluateEfficiency: false,
        fileHintsMode: 'skip',
      },
    );

    expect(res.decision).toBe('allow');
  });

  it('blocks in headless session with headlessGitGuardEnabled even when gitPushAndReleaseGuardEnabled is false', () => {
    const home = makeTempDir('vigil-pp-home-');
    const repo = makeTempDir('vigil-pp-repo-');
    const guardConfigPath = join(home, 'guard-config.json');
    const dbPath = join(home, 'missing-dir', 'trace.db');
    writeFileSync(
      guardConfigPath,
      JSON.stringify({
        headlessGitGuardEnabled: true,
        gitPushAndReleaseGuardEnabled: false,
      }),
      'utf8',
    );

    const res = runUnifiedPreToolPipeline(
      {
        agent: 'claude',
        cwd: repo,
        sessionId: 'pp-test-3',
        toolName: 'Bash',
        toolInput: { command: HONOUR_TAXI_COMMAND },
        command: HONOUR_TAXI_COMMAND,
        homeDir: home,
        guardConfigPath,
        dbPath,
        gitPushAndReleaseGuardEnabled: false,
        dangerousCommandGuardEnabled: false,
        isHeadless: true,
        trustedProjects: [],
        dangerousCommandExcludeProjects: [],
        gitPushAndReleaseExcludeProjects: [],
      },
      {
        checkDangerousCommand: true,
        checkHeadlessGit: true,
        evaluateEfficiency: false,
        fileHintsMode: 'skip',
      },
    );

    expect(res.decision).toBe('deny');
    expect(res.denyRuleId).toBe(PRE_PUSH_INLINE_MUTATION_RULE_ID);
    expect(res.denySource).toBe('security_guard');
    expect(res.blockReason).toContain('【Vigil 防盲批拆步】');
  });

  it('still allows normal git add && git commit && git push to proceed to confirm', () => {
    const home = makeTempDir('vigil-pp-home-');
    const repo = makeTempDir('vigil-pp-repo-');
    const guardConfigPath = join(home, 'guard-config.json');
    const dbPath = join(home, 'missing-dir', 'trace.db');
    writeFileSync(
      guardConfigPath,
      JSON.stringify({ gitPushAndReleaseGuardEnabled: true }),
      'utf8',
    );

    const cmd = 'git add src/A.java && git commit -m "fix" && git push origin feat';
    const res = runUnifiedPreToolPipeline(
      {
        agent: 'claude',
        cwd: repo,
        sessionId: 'pp-test-4',
        toolName: 'Bash',
        toolInput: { command: cmd },
        command: cmd,
        homeDir: home,
        guardConfigPath,
        dbPath,
        gitPushAndReleaseGuardEnabled: true,
        dangerousCommandGuardEnabled: false,
        isHeadless: false,
        trustedProjects: [],
        dangerousCommandExcludeProjects: [],
        gitPushAndReleaseExcludeProjects: [],
      },
      {
        checkDangerousCommand: true,
        checkHeadlessGit: false,
        evaluateEfficiency: false,
        fileHintsMode: 'skip',
      },
    );

    expect(res.decision).toBe('confirm');
    expect(res.pendingConfirmations[0]?.kind).toBe('git_push_release');
  });
});

describe('Pi beacon parity', () => {
  it('mirrors matchPrePushInlineMutationCommand identically', () => {
    expect(PI_PRE_PUSH_INLINE_MUTATION_RULE_ID).toBe(PRE_PUSH_INLINE_MUTATION_RULE_ID);
    const hit = piMatchPrePushInlineMutationCommand(HONOUR_TAXI_COMMAND);
    expect(hit).toBeDefined();
    expect(hit?.ruleId).toBe(PRE_PUSH_INLINE_MUTATION_RULE_ID);
    expect(hit?.matchedKind).toBe('inline_script_write');
    expect(
      piMatchPrePushInlineMutationCommand(
        'git add src/A.java && git commit -m "fix" && git push origin feat',
      ),
    ).toBeUndefined();
  });

  it('blocks the 10:18 command in Pi tool_call handler without socket', async () => {
    const home = makeTempDir('vigil-pi-pp-home-');
    const repo = makeTempDir('vigil-pi-pp-repo-');
    const guardDir = join(home, '.agentpulse');
    process.env.HOME = home;
    process.env.AGENT_PULSE_SOCKET_PATH = join(home, 'nonexistent.sock');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(guardDir, { recursive: true });
    writeFileSync(
      join(guardDir, 'guard-config.json'),
      JSON.stringify({
        gitPushAndReleaseGuardEnabled: true,
        dangerousCommandGuardEnabled: false,
      }),
      'utf8',
    );

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    agentPulseBeacon(
      {
        on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
          handlers.set(name, handler);
        },
        registerTool: () => undefined,
      },
      { homeDir: home },
    );
    const toolCall = handlers.get('tool_call');
    expect(toolCall).toBeDefined();
    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-pp-test',
        getSessionFile: () => join(home, 'pi-pp-test.jsonl'),
        getCwd: () => repo,
      },
    };

    const blocked = (await toolCall!(
      { toolName: 'bash', input: { command: HONOUR_TAXI_COMMAND } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain('【Vigil 防盲批拆步】');

    const allowed = await toolCall!(
      {
        toolName: 'bash',
        input: {
          command: 'git add src/A.java && git commit -m "fix" && git push origin feat',
        },
      },
      ctx,
    );
    expect(allowed).toBeUndefined();
  });
});
