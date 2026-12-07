import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { shouldTriggerColdStartSmartFlowSync } from '../../src/app/cli.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vigil-cold-start-sync-'));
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

describe('shouldTriggerColdStartSmartFlowSync', () => {
  it('returns true when trace.db does not exist on disk', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, '.smartflow', 'trace.db');

    expect(shouldTriggerColdStartSmartFlowSync(dbPath)).toBe(true);
    expect(shouldTriggerColdStartSmartFlowSync(dbPath, () => false)).toBe(true);
  });

  it('returns false when trace.db already exists on disk', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'trace.db');
    await writeFile(dbPath, '');

    expect(shouldTriggerColdStartSmartFlowSync(dbPath)).toBe(false);
    expect(shouldTriggerColdStartSmartFlowSync(dbPath, () => true)).toBe(false);
  });
});
