import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_LAUNCH_AGENT_LOG_PATH,
  LAUNCH_AGENT_LABEL,
  defaultLaunchAgentPlistPath,
  installLaunchAgent,
  renderLaunchAgentPlist,
} from '../../src/app/launch-agent.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentpulse-launch-agent-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('defaultLaunchAgentPlistPath', () => {
  it('resolves to ~/Library/LaunchAgents/com.agentpulse.daemon.plist', () => {
    expect(defaultLaunchAgentPlistPath('/Users/tester')).toBe(
      path.join('/Users/tester', 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`),
    );
  });

  it('defaults daemon log path to ~/Library/Logs/Vigil/daemon.log', () => {
    expect(DEFAULT_LAUNCH_AGENT_LOG_PATH).toBe(
      path.join(os.homedir(), 'Library', 'Logs', 'Vigil', 'daemon.log'),
    );
  });
});

describe('renderLaunchAgentPlist', () => {
  it('renders valid launchd plist XML with Interactive ProcessType and KeepAlive', () => {
    const xml = renderLaunchAgentPlist({
      nodePath: '/opt/homebrew/opt/node/bin/node',
      cliPath: '/work/agentBuild/dist/app/cli.js',
      workingDirectory: '/work/agentBuild',
      homeDir: '/Users/tester',
    });

    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain(`<string>${LAUNCH_AGENT_LABEL}</string>`);
    expect(xml).toContain('<string>/opt/homebrew/opt/node/bin/node</string>');
    expect(xml).toContain('<string>--max-old-space-size=384</string>');
    expect(xml).toContain('<string>--max-semi-space-size=8</string>');
    expect(xml).toContain('<string>--expose-gc</string>');
    expect(xml.indexOf('--max-old-space-size=384')).toBeLessThan(
      xml.indexOf('--max-semi-space-size=8'),
    );
    expect(xml.indexOf('--max-semi-space-size=8')).toBeLessThan(xml.indexOf('--expose-gc'));
    expect(xml).toContain('<string>/work/agentBuild/dist/app/cli.js</string>');
    expect(xml).toContain('<string>daemon</string>');
    expect(xml).toContain('<string>--llm</string>');
    expect(xml).toContain('<string>auto</string>');
    expect(xml).toContain('<key>WorkingDirectory</key>\n    <string>/work/agentBuild</string>');
    expect(xml).toContain('<key>RunAtLoad</key>\n    <true/>');
    expect(xml).toContain('<key>KeepAlive</key>\n    <true/>');
    expect(xml).toContain('<key>ThrottleInterval</key>\n    <integer>3</integer>');
    expect(xml).toContain('<key>ProcessType</key>\n    <string>Interactive</string>');
    expect(xml).toContain(
      `<key>StandardOutPath</key>\n    <string>${DEFAULT_LAUNCH_AGENT_LOG_PATH}</string>`,
    );
    expect(xml).toContain(
      `<key>StandardErrorPath</key>\n    <string>${DEFAULT_LAUNCH_AGENT_LOG_PATH}</string>`,
    );
    expect(xml).toContain('<key>HOME</key>\n      <string>/Users/tester</string>');
    expect(xml).toContain(
      '/opt/homebrew/opt/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    );
  });

  it('escapes XML special characters in all interpolated values', () => {
    const xml = renderLaunchAgentPlist({
      nodePath: '/tmp/a&b<c>/node',
      cliPath: '/tmp/"quoted"/\'single\'/cli.js',
      workingDirectory: '/tmp/dir&1>2',
      logPath: '/tmp/log<&>"\'.log',
      homeDir: '/Users/a&b',
      pathEnv: '/bin:/usr/bin?a=1&b=2',
    });

    expect(xml).toContain('<string>/tmp/a&amp;b&lt;c&gt;/node</string>');
    expect(xml).toContain('<string>/tmp/&quot;quoted&quot;/&apos;single&apos;/cli.js</string>');
    expect(xml).toContain('<string>/tmp/dir&amp;1&gt;2</string>');
    expect(xml).toContain('<string>/tmp/log&lt;&amp;&gt;&quot;&apos;.log</string>');
    expect(xml).toContain('<string>/Users/a&amp;b</string>');
    expect(xml).toContain('<string>/bin:/usr/bin?a=1&amp;b=2</string>');
  });
});

describe('installLaunchAgent', () => {
  it('writes plist cleanly with load: false and removes it on uninstall', async () => {
    const dir = await makeTempDir();
    const plistPath = path.join(dir, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
    const logPath = path.join(dir, 'Library', 'Logs', 'AgentPulse', 'daemon.log');
    const nodePath = '/usr/local/bin/node';
    const cliPath = path.join(dir, 'repo', 'dist', 'app', 'cli.js');

    const installed = await installLaunchAgent({
      plistPath,
      nodePath,
      cliPath,
      workingDirectory: path.join(dir, 'repo'),
      logPath,
      load: false,
    });

    expect(installed).toEqual({
      action: 'installed',
      plistPath,
      nodePath,
      cliPath,
      loaded: false,
    });
    expect(existsSync(plistPath)).toBe(true);
    expect(existsSync(path.dirname(logPath))).toBe(true);

    const written = await readFile(plistPath, 'utf8');
    expect(written).toContain(LAUNCH_AGENT_LABEL);
    expect(written).toContain(cliPath);
    expect(written).toContain(logPath);

    const uninstalled = await installLaunchAgent({
      uninstall: true,
      plistPath,
      load: false,
    });
    expect(uninstalled).toEqual({
      action: 'uninstalled',
      plistPath,
      loaded: false,
    });
    expect(existsSync(plistPath)).toBe(false);

    // 幂等卸载：文件已不存在也不报错
    const uninstalledAgain = await installLaunchAgent({
      uninstall: true,
      plistPath,
      load: false,
    });
    expect(uninstalledAgain).toEqual({
      action: 'uninstalled',
      plistPath,
      loaded: false,
    });
  });
});
