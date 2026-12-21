import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { OtlpToolIntegrationManager } from '../../src/adapters/otel/index.js';
import { OTLP_TOOL_IDS, type OtlpToolId } from '../../src/ports/live.js';

const ENDPOINT_12138 = 'http://127.0.0.1:12138';
const ENDPOINT_14318 = 'http://127.0.0.1:14318';

function createTempHarness(options?: {
  readonly shell?: string;
  readonly shellRcName?: string;
}): {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly stateDir: string;
  readonly binDir: string;
  readonly shellRcPath: string;
  readonly manager: OtlpToolIntegrationManager;
} {
  const rootDir = mkdtempSync(join(tmpdir(), 'vigil-otlp-tools-'));
  const homeDir = join(rootDir, 'home');
  const stateDir = join(homeDir, '.agentpulse');
  const binDir = join(rootDir, 'bin');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const shellRcPath = options?.shellRcName ? join(homeDir, options.shellRcName) : undefined;
  const env: NodeJS.ProcessEnv = {
    SHELL: options?.shell ?? '/bin/zsh',
  };

  const manager = new OtlpToolIntegrationManager({
    homeDir,
    stateDir,
    ...(shellRcPath !== undefined ? { shellRcPath } : {}),
    pathDirs: [binDir],
    env,
  });

  return {
    rootDir,
    homeDir,
    stateDir,
    binDir,
    shellRcPath: shellRcPath ?? join(homeDir, env.SHELL!.endsWith('bash') ? '.bashrc' : '.zshrc'),
    manager,
  };
}

function createFakeExecutable(binDir: string, name: string): string {
  const target = join(binDir, name);
  writeFileSync(target, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(target, 0o755);
  return target;
}

describe('OtlpToolIntegrationManager', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupHarness(options?: { readonly shell?: string; readonly shellRcName?: string }) {
    const harness = createTempHarness(options);
    tempRoots.push(harness.rootDir);
    return harness;
  }

  describe('detection via pathDirs and config dirs', () => {
    it('detects all 6 tools via executable binaries in pathDirs', () => {
      const { manager, binDir } = setupHarness();

      for (const binName of ['qwen', 'opencode', 'goose', 'kilocode', 'codebuddy', 'droid']) {
        createFakeExecutable(binDir, binName);
      }

      const statuses = manager.inspectAll(ENDPOINT_12138);
      expect(statuses.map((s) => s.toolId)).toEqual([...OTLP_TOOL_IDS]);
      for (const status of statuses) {
        expect(status.detectedOnDisk).toBe(true);
        expect(status.installed).toBe(false);
      }
    });

    it('ignores non-executable files or directories with binary names in pathDirs', () => {
      const { manager, binDir } = setupHarness();
      writeFileSync(join(binDir, 'qwen'), '#!/bin/sh\n', 'utf8');
      chmodSync(join(binDir, 'qwen'), 0o644);
      mkdirSync(join(binDir, 'opencode'), { recursive: true });

      const statuses = manager.inspectAll(ENDPOINT_12138);
      const byId = new Map(statuses.map((s) => [s.toolId, s]));
      expect(byId.get('qwen-code')?.detectedOnDisk).toBe(false);
      expect(byId.get('opencode')?.detectedOnDisk).toBe(false);
    });

    it('requires executable binaries for shell-wrapper tools and settings.json for qwen-code', () => {
      const { manager, homeDir } = setupHarness();

      // Shared or leftover config directories without CLI binaries must NOT false-positive
      // (e.g. Tencent WorkBuddy creates ~/.codebuddy without installing the codebuddy CLI).
      mkdirSync(join(homeDir, '.qwen'), { recursive: true });
      mkdirSync(join(homeDir, '.config', 'opencode'), { recursive: true });
      mkdirSync(join(homeDir, '.config', 'goose'), { recursive: true });
      mkdirSync(join(homeDir, '.kilocode'), { recursive: true });
      mkdirSync(join(homeDir, '.codebuddy'), { recursive: true });
      mkdirSync(join(homeDir, '.factory'), { recursive: true });

      const withoutFiles = manager.inspectAll(ENDPOINT_12138);
      for (const status of withoutFiles) {
        expect(status.detectedOnDisk).toBe(false);
      }

      // Creating an actual ~/.qwen/settings.json marks qwen-code as detected.
      writeFileSync(join(homeDir, '.qwen', 'settings.json'), '{}\n', 'utf8');
      const withQwenSettings = new Map(
        manager.inspectAll(ENDPOINT_12138).map((s) => [s.toolId, s]),
      );
      expect(withQwenSettings.get('qwen-code')?.detectedOnDisk).toBe(true);
      expect(withQwenSettings.get('codebuddy')?.detectedOnDisk).toBe(false);
    });

    it('uses .bashrc and bash restartHint when SHELL ends with bash', () => {
      const { manager } = setupHarness({ shell: '/bin/bash' });
      const statuses = manager.inspectAll(ENDPOINT_12138);
      const opencode = statuses.find((s) => s.toolId === 'opencode');
      expect(opencode?.configPath).toBe('~/.bashrc');
      expect(opencode?.restartHint).toBe('新开终端或执行 source ~/.bashrc 后生效');
    });
  });

  describe('qwen-code integration', () => {
    it('installs on missing settings.json and deletes empty settings.json on uninstall', async () => {
      const { manager, homeDir, stateDir } = setupHarness();
      const settingsPath = join(homeDir, '.qwen', 'settings.json');
      const backupPath = join(stateDir, 'otlp-integrations.json');

      const installed = await manager.install('qwen-code', `${ENDPOINT_12138}/`);
      const qwen = installed.find((s) => s.toolId === 'qwen-code');

      expect(qwen).toMatchObject({
        toolId: 'qwen-code',
        displayName: 'Qwen Code',
        installed: true,
        mechanism: 'config_file',
        configPath: '~/.qwen/settings.json',
        configuredEndpoint: ENDPOINT_12138,
        needsPortSync: false,
        restartHint: '新开 Qwen Code 会话即生效',
      });

      const written = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      expect(written).toEqual({
        telemetry: {
          enabled: true,
          target: 'local',
          otlpProtocol: 'http',
          otlpEndpoint: ENDPOINT_12138,
        },
      });
      expect(existsSync(backupPath)).toBe(true);

      const uninstalled = await manager.uninstall('qwen-code', ENDPOINT_12138);
      const qwenAfter = uninstalled.find((s) => s.toolId === 'qwen-code');
      expect(qwenAfter?.installed).toBe(false);
      expect(qwenAfter?.configuredEndpoint).toBeUndefined();
      expect(existsSync(settingsPath)).toBe(false);

      const backupAfter = JSON.parse(readFileSync(backupPath, 'utf8')) as Record<string, unknown>;
      expect(backupAfter.qwenCode).toBeUndefined();
    });

    it('preserves existing sibling keys and exact previous telemetry on install/uninstall', async () => {
      const { manager, homeDir } = setupHarness();
      const settingsPath = join(homeDir, '.qwen', 'settings.json');
      mkdirSync(join(homeDir, '.qwen'), { recursive: true });
      const original = {
        theme: 'nord',
        model: { name: 'qwen3-coder' },
        telemetry: {
          enabled: false,
          target: 'remote',
          otlpEndpoint: 'https://otel.corp.internal:4318',
          customFlag: true,
        },
      };
      writeFileSync(settingsPath, `${JSON.stringify(original, null, 2)}\n`, 'utf8');

      await manager.install('qwen-code', ENDPOINT_12138);
      const modified = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      expect(modified.theme).toBe('nord');
      expect(modified.model).toEqual({ name: 'qwen3-coder' });
      expect(modified.telemetry).toEqual({
        enabled: true,
        target: 'local',
        otlpProtocol: 'http',
        otlpEndpoint: ENDPOINT_12138,
        customFlag: true,
      });

      // Re-installing with a new endpoint must not overwrite the original backup.
      await manager.install('qwen-code', ENDPOINT_14318);

      await manager.uninstall('qwen-code', ENDPOINT_14318);
      const restored = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      expect(restored).toEqual(original);
    });

    it('removes only telemetry key when settings.json existed without telemetry before', async () => {
      const { manager, homeDir } = setupHarness();
      const settingsPath = join(homeDir, '.qwen', 'settings.json');
      mkdirSync(join(homeDir, '.qwen'), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify({ theme: 'dark' }, null, 2), 'utf8');

      await manager.install('qwen-code', ENDPOINT_12138);
      await manager.uninstall('qwen-code', ENDPOINT_12138);

      expect(existsSync(settingsPath)).toBe(true);
      expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ theme: 'dark' });
    });

    it('rejects corrupt JSON in ~/.qwen/settings.json without modifying the file', async () => {
      const { manager, homeDir } = setupHarness();
      const settingsPath = join(homeDir, '.qwen', 'settings.json');
      mkdirSync(join(homeDir, '.qwen'), { recursive: true });
      const rawCorrupt = '{ "telemetry": invalid-json ';
      writeFileSync(settingsPath, rawCorrupt, 'utf8');

      await expect(manager.install('qwen-code', ENDPOINT_12138)).rejects.toThrow(
        '~/.qwen/settings.json 不是合法 JSON，已放弃自动写入',
      );
      expect(readFileSync(settingsPath, 'utf8')).toBe(rawCorrupt);
    });

    it('reports externalEndpoint for third-party collector URL and unmanaged different loopback port', () => {
      const { manager, homeDir } = setupHarness();
      const settingsPath = join(homeDir, '.qwen', 'settings.json');
      mkdirSync(join(homeDir, '.qwen'), { recursive: true });

      writeFileSync(
        settingsPath,
        JSON.stringify({
          telemetry: {
            enabled: true,
            otlpEndpoint: 'https://collector.example.com:4318',
          },
        }),
        'utf8',
      );

      let qwen = manager.inspectAll(ENDPOINT_12138).find((s) => s.toolId === 'qwen-code');
      expect(qwen?.installed).toBe(false);
      expect(qwen?.externalEndpoint).toBe('https://collector.example.com:4318');

      // Also detects unmanaged loopback endpoint on a different port.
      writeFileSync(
        settingsPath,
        JSON.stringify({
          telemetry: {
            enabled: true,
            otlpEndpoint: 'http://127.0.0.1:4318',
          },
        }),
        'utf8',
      );
      qwen = manager.inspectAll(ENDPOINT_12138).find((s) => s.toolId === 'qwen-code');
      expect(qwen?.installed).toBe(false);
      expect(qwen?.externalEndpoint).toBe('http://127.0.0.1:4318');

      // Matches currentEndpoint even without state backup.
      writeFileSync(
        settingsPath,
        JSON.stringify({
          telemetry: {
            enabled: true,
            otlpEndpoint: `${ENDPOINT_12138}/`,
          },
        }),
        'utf8',
      );
      qwen = manager.inspectAll(ENDPOINT_12138).find((s) => s.toolId === 'qwen-code');
      expect(qwen?.installed).toBe(true);
      expect(qwen?.externalEndpoint).toBeUndefined();
      expect(qwen?.needsPortSync).toBe(false);
    });
  });

  describe('shell wrapper integrations', () => {
    const shellTools: readonly Exclude<OtlpToolId, 'qwen-code'>[] = [
      'opencode',
      'goose',
      'kilo-code',
      'codebuddy',
      'factory-droid',
    ];

    it('writes command-scoped POSIX wrappers for all 5 shell tools and never emits top-level export', async () => {
      const { manager, shellRcPath } = setupHarness();

      for (const toolId of shellTools) {
        await manager.install(toolId, ENDPOINT_12138);
      }

      const rc = readFileSync(shellRcPath, 'utf8');
      expect(rc).not.toMatch(/^\s*export\s+OTEL_EXPORTER_OTLP_ENDPOINT/m);

      expect(rc).toContain(
        'opencode() { OTEL_TRACES_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:12138" command opencode "$@"; }',
      );
      // Goose intentionally omits OTEL_EXPORTER_OTLP_PROTOCOL so it defaults to http/protobuf safely.
      expect(rc).toContain(
        'goose() { OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:12138" command goose "$@"; }',
      );
      expect(rc).toContain(
        'kilocode() { OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:12138" command kilocode "$@"; }',
      );
      expect(rc).toContain(
        'codebuddy() { CODEBUDDY_CODE_ENABLE_TELEMETRY=1 OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:12138" command codebuddy "$@"; }',
      );
      expect(rc).toContain(
        'droid() { OTEL_TELEMETRY_FORMAT=gen_ai OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:12138" command droid "$@"; }',
      );

      const statuses = manager.inspectAll(ENDPOINT_12138);
      for (const toolId of shellTools) {
        const status = statuses.find((s) => s.toolId === toolId);
        expect(status).toMatchObject({
          toolId,
          installed: true,
          mechanism: 'shell_wrapper',
          configPath: '~/.zshrc',
          configuredEndpoint: ENDPOINT_12138,
          needsPortSync: false,
          restartHint: '新开终端或执行 source ~/.zshrc 后生效',
        });
      }
    });

    it('preserves existing ~/.zshrc content above and below the fence, removes single tools, and strips entire fence on last uninstall', async () => {
      const { manager, shellRcPath } = setupHarness();
      const above = '# User top config\nexport EDITOR="nvim"\n';
      const below = '\n# User bottom config\nalias gs="git status"\n';

      writeFileSync(
        shellRcPath,
        `${above}\n# >>> vigil-otlp:start (managed by Vigil; do not edit manually) >>>\n# vigil-otlp-tool: opencode\nopencode() { OTEL_TRACES_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:12138" command opencode "$@"; }\n# <<< vigil-otlp:end <<<\n${below}`,
        'utf8',
      );

      // Install a second tool while preserving above and below byte-for-byte.
      await manager.install('goose', ENDPOINT_12138);
      let rc = readFileSync(shellRcPath, 'utf8');
      expect(rc.startsWith(`${above}\n# >>> vigil-otlp:start`)).toBe(true);
      expect(rc.endsWith(`# <<< vigil-otlp:end <<<\n${below}`)).toBe(true);
      expect(rc).toContain('# vigil-otlp-tool: opencode');
      expect(rc).toContain('# vigil-otlp-tool: goose');

      // Uninstall one tool: keeps the other tool inside the fence.
      await manager.uninstall('opencode', ENDPOINT_12138);
      rc = readFileSync(shellRcPath, 'utf8');
      expect(rc).not.toContain('opencode');
      expect(rc).toContain('# vigil-otlp-tool: goose');
      expect(rc.startsWith(`${above}\n# >>> vigil-otlp:start`)).toBe(true);
      expect(rc.endsWith(`# <<< vigil-otlp:end <<<\n${below}`)).toBe(true);

      // Uninstall last tool: removes entire fence cleanly with no triple newlines.
      await manager.uninstall('goose', ENDPOINT_12138);
      rc = readFileSync(shellRcPath, 'utf8');
      expect(rc).not.toContain('vigil-otlp');
      expect(rc).not.toContain('\n\n\n');
      expect(rc).toBe(`${above}${below}`);
    });

    it('appends fence cleanly when ~/.zshrc has existing content and strips cleanly on uninstall', async () => {
      const { manager, shellRcPath } = setupHarness();
      const original = 'export PATH="$HOME/bin:$PATH"\n';
      writeFileSync(shellRcPath, original, 'utf8');

      await manager.install('kilo-code', ENDPOINT_12138);
      let rc = readFileSync(shellRcPath, 'utf8');
      expect(rc.startsWith(`${original}\n# >>> vigil-otlp:start`)).toBe(true);

      await manager.uninstall('kilo-code', ENDPOINT_12138);
      rc = readFileSync(shellRcPath, 'utf8');
      expect(rc).toBe(original);
    });
  });

  describe('syncInstalledEndpoints', () => {
    it('updates installed qwen-code and shell wrappers while leaving uninstalled tools untouched', async () => {
      const { manager, homeDir, shellRcPath } = setupHarness();

      await manager.install('qwen-code', ENDPOINT_12138);
      await manager.install('opencode', ENDPOINT_12138);
      await manager.install('goose', ENDPOINT_12138);

      // Before sync, inspect with new port should report needsPortSync: true on installed tools.
      const preSync = manager.inspectAll(ENDPOINT_14318);
      const preById = new Map(preSync.map((s) => [s.toolId, s]));
      expect(preById.get('qwen-code')?.needsPortSync).toBe(true);
      expect(preById.get('opencode')?.needsPortSync).toBe(true);
      expect(preById.get('goose')?.needsPortSync).toBe(true);
      expect(preById.get('kilo-code')?.installed).toBe(false);
      expect(preById.get('kilo-code')?.needsPortSync).toBe(false);

      const postSync = await manager.syncInstalledEndpoints(`${ENDPOINT_14318}/`);
      const postById = new Map(postSync.map((s) => [s.toolId, s]));

      expect(postById.get('qwen-code')).toMatchObject({
        installed: true,
        configuredEndpoint: ENDPOINT_14318,
        needsPortSync: false,
      });
      expect(postById.get('opencode')).toMatchObject({
        installed: true,
        configuredEndpoint: ENDPOINT_14318,
        needsPortSync: false,
      });
      expect(postById.get('goose')).toMatchObject({
        installed: true,
        configuredEndpoint: ENDPOINT_14318,
        needsPortSync: false,
      });

      // Uninstalled tools must remain uninstalled.
      expect(postById.get('kilo-code')?.installed).toBe(false);
      expect(postById.get('codebuddy')?.installed).toBe(false);
      expect(postById.get('factory-droid')?.installed).toBe(false);

      const qwenSettings = JSON.parse(
        readFileSync(join(homeDir, '.qwen', 'settings.json'), 'utf8'),
      ) as { telemetry: { otlpEndpoint: string } };
      expect(qwenSettings.telemetry.otlpEndpoint).toBe(ENDPOINT_14318);

      const rc = readFileSync(shellRcPath, 'utf8');
      expect(rc).not.toContain('12138');
      expect(rc).toContain(ENDPOINT_14318);
      expect(rc).not.toContain('kilocode');
      expect(rc).not.toContain('codebuddy');
      expect(rc).not.toContain('droid');
    });
  });

  describe('endpoint validation', () => {
    const invalidEndpoints = [
      'http://127.0.0.1:12138"; rm -rf /',
      'http://127.0.0.1:12138$(whoami)',
      'http://127.0.0.1:12138`id`',
      'http://localhost:12138',
      'http://0.0.0.0:12138',
      'https://127.0.0.1:12138',
      'http://127.0.0.1:80',
      'http://127.0.0.1:1023',
      'http://127.0.0.1:65536',
      'http://127.0.0.1:01234',
      'not-a-url',
    ];

    it.each(invalidEndpoints)('rejects invalid endpoint %s in install and syncInstalledEndpoints', async (bad) => {
      const { manager } = setupHarness();
      await expect(manager.install('opencode', bad)).rejects.toThrow();
      await expect(manager.syncInstalledEndpoints(bad)).rejects.toThrow();
    });
  });
});
