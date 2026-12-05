import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildVigilHookCommand,
  parseJsoncObject,
  resolveNodeExecutable,
  stripJsoncCommentsAndTrailingCommas,
  updateTopLevelJsoncProperty,
  writeTextFilePreservingSymlink,
} from '../src/app/config-file-editor.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'vigil-config-editor-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('config-file-editor', () => {
  it('resolves absolute node executable and safely quotes paths with spaces', () => {
    expect(resolveNodeExecutable('/opt/homebrew/bin/node')).toBe('/opt/homebrew/bin/node');
    expect(resolveNodeExecutable()).toBe(process.execPath);

    const cmd = buildVigilHookCommand(
      '/Users/dev/My Apps/dist/app/cli.js',
      'hook claude',
      '/opt/homebrew/bin/node',
    );
    expect(cmd).toBe('/opt/homebrew/bin/node "/Users/dev/My Apps/dist/app/cli.js" hook claude');
  });

  it('parses JSONC with line comments, block comments, URLs, and trailing commas', () => {
    const raw = `{
      // 保留注释
      "url": "https://example.com//not-a-comment",
      /* 块注释 */
      "items": [1, 2,],
    }`;
    const cleaned = stripJsoncCommentsAndTrailingCommas(raw);
    expect(JSON.parse(cleaned)).toEqual({
      url: 'https://example.com//not-a-comment',
      items: [1, 2],
    });
    expect(parseJsoncObject(raw)).toEqual({
      url: 'https://example.com//not-a-comment',
      items: [1, 2],
    });
  });

  it('replaces, inserts, and deletes top-level properties while preserving other comments and key order', () => {
    const original = `{
  // 用户手写注释
  "theme": "dark",
  /* 另一段注释 */
  "hooks": {
    "Stop": []
  },
  "model": "sonnet"
}
`;
    const replaced = updateTopLevelJsoncProperty(original, 'hooks', {
      Stop: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo ok' }] }],
    });
    expect(replaced).toContain('// 用户手写注释');
    expect(replaced).toContain('/* 另一段注释 */');
    expect(replaced.indexOf('"theme"')).toBeLessThan(replaced.indexOf('"hooks"'));
    expect(replaced.indexOf('"hooks"')).toBeLessThan(replaced.indexOf('"model"'));
    expect(parseJsoncObject(replaced).hooks).toEqual({
      Stop: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo ok' }] }],
    });

    const inserted = updateTopLevelJsoncProperty(original, 'extra', { enabled: true });
    expect(inserted).toContain('// 用户手写注释');
    expect(parseJsoncObject(inserted).extra).toEqual({ enabled: true });

    const deleted = updateTopLevelJsoncProperty(original, 'hooks', undefined);
    expect(deleted).toContain('// 用户手写注释');
    expect(deleted).toContain('/* 另一段注释 */');
    expect(parseJsoncObject(deleted)).toEqual({ theme: 'dark', model: 'sonnet' });
  });

  it('writes through symlinks without replacing the symlink with a regular file', async () => {
    const dir = await makeTempDir();
    const realFile = join(dir, 'dotfiles-settings.json');
    const linkFile = join(dir, 'settings.json');
    await writeFile(realFile, '{"theme":"dark"}\n', 'utf8');
    await symlink(realFile, linkFile);

    await writeTextFilePreservingSymlink(linkFile, '{"theme":"light"}\n');

    const linkStat = await lstat(linkFile);
    expect(linkStat.isSymbolicLink()).toBe(true);
    expect(await readFile(realFile, 'utf8')).toBe('{"theme":"light"}\n');
    expect(await readFile(linkFile, 'utf8')).toBe('{"theme":"light"}\n');
  });
});
