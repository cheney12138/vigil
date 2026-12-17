// ============================================================================
// Vigil Manifest Store & Pre-Mutation Backup Utility (`~/.vigil/manifest.json`)
//
// Maintains the cross-project external-artifact ledger and writes atomic
// pre-modification backups into `~/.vigil/backups/<timestamp>/`.
// ============================================================================

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import type { ManagedArtifactCategory } from '../../domain/managed-artifacts.js';

export interface VigilManifestEntry {
  readonly id: string;
  readonly category: ManagedArtifactCategory;
  readonly targetPath: string;
  readonly origin: string;
  readonly projectName?: string;
  readonly projectCwd?: string;
  readonly preExisted?: boolean;
  readonly preExistingState?: Readonly<Record<string, unknown>>;
  readonly recordedAt: number;
}

export interface VigilManifestFile {
  readonly schemaVersion: 1;
  readonly updatedAt: number;
  readonly entries: Readonly<Record<string, VigilManifestEntry>>;
}

const VALID_CATEGORIES: ReadonlySet<ManagedArtifactCategory> = new Set([
  'hook',
  'efficiency_fence',
  'handbook_skill',
  'handbook_rule',
  'policy_guard',
  'launch_agent',
  'legacy_rule',
  'context_policy',
]);

export function createEmptyManifest(updatedAt = 0): VigilManifestFile {
  return {
    schemaVersion: 1,
    updatedAt,
    entries: {},
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function sanitizeManifestEntry(rawKey: string, rawValue: unknown): VigilManifestEntry | undefined {
  const rec = asRecord(rawValue);
  if (rec === undefined) return undefined;

  const id = typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id : rawKey;
  const category =
    typeof rec.category === 'string' && VALID_CATEGORIES.has(rec.category as ManagedArtifactCategory)
      ? (rec.category as ManagedArtifactCategory)
      : undefined;
  const targetPath = typeof rec.targetPath === 'string' ? rec.targetPath : undefined;
  const origin = typeof rec.origin === 'string' ? rec.origin : undefined;
  const recordedAt =
    typeof rec.recordedAt === 'number' && Number.isFinite(rec.recordedAt) ? rec.recordedAt : 0;

  if (category === undefined || targetPath === undefined || targetPath.length === 0 || origin === undefined) {
    return undefined;
  }

  const preExistingState = asRecord(rec.preExistingState);

  return {
    id,
    category,
    targetPath,
    origin,
    ...(typeof rec.projectName === 'string' && rec.projectName.length > 0
      ? { projectName: rec.projectName }
      : {}),
    ...(typeof rec.projectCwd === 'string' && rec.projectCwd.length > 0
      ? { projectCwd: rec.projectCwd }
      : {}),
    ...(typeof rec.preExisted === 'boolean' ? { preExisted: rec.preExisted } : {}),
    ...(preExistingState !== undefined ? { preExistingState } : {}),
    recordedAt,
  };
}

export function parseManifestSafe(raw: string): VigilManifestFile {
  if (raw.trim().length === 0) {
    return createEmptyManifest();
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const rec = asRecord(parsed);
    if (rec === undefined || rec.schemaVersion !== 1) {
      return createEmptyManifest();
    }
    const rawEntries = asRecord(rec.entries);
    if (rawEntries === undefined) {
      return createEmptyManifest();
    }
    const entries: Record<string, VigilManifestEntry> = {};
    for (const [key, val] of Object.entries(rawEntries)) {
      const sanitized = sanitizeManifestEntry(key, val);
      if (sanitized !== undefined) {
        entries[sanitized.id] = sanitized;
      }
    }
    const updatedAt =
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
    return {
      schemaVersion: 1,
      updatedAt,
      entries,
    };
  } catch {
    return createEmptyManifest();
  }
}

export function readManifestSync(manifestPath: string): VigilManifestFile {
  try {
    const raw = readFileSync(manifestPath, 'utf8');
    return parseManifestSafe(raw);
  } catch {
    return createEmptyManifest();
  }
}

export async function readManifest(manifestPath: string): Promise<VigilManifestFile> {
  try {
    const raw = await readFile(manifestPath, 'utf8');
    return parseManifestSafe(raw);
  } catch {
    return createEmptyManifest();
  }
}

export async function writeManifestAtomically(
  manifestPath: string,
  manifest: VigilManifestFile,
): Promise<void> {
  await mkdir(dirname(manifestPath), { recursive: true });
  const payload = `${JSON.stringify(
    {
      schemaVersion: 1,
      updatedAt: manifest.updatedAt,
      entries: manifest.entries,
    },
    null,
    2,
  )}\n`;

  const tmpPath = `${manifestPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, payload, 'utf8');
    await rename(tmpPath, manifestPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export async function upsertManifestEntry(
  manifestPath: string,
  entry: VigilManifestEntry,
): Promise<VigilManifestFile> {
  const current = await readManifest(manifestPath);
  const next: VigilManifestFile = {
    schemaVersion: 1,
    updatedAt: Date.now(),
    entries: {
      ...current.entries,
      [entry.id]: entry,
    },
  };
  await writeManifestAtomically(manifestPath, next);
  return next;
}

export async function removeManifestEntry(
  manifestPath: string,
  id: string,
): Promise<{ readonly removed: boolean; readonly manifest: VigilManifestFile }> {
  const current = await readManifest(manifestPath);
  if (!(id in current.entries)) {
    return { removed: false, manifest: current };
  }
  const nextEntries: Record<string, VigilManifestEntry> = { ...current.entries };
  delete nextEntries[id];
  const next: VigilManifestFile = {
    schemaVersion: 1,
    updatedAt: Date.now(),
    entries: nextEntries,
  };
  await writeManifestAtomically(manifestPath, next);
  return { removed: true, manifest: next };
}

export async function removeManifestEntries(
  manifestPath: string,
  ids: ReadonlySet<string>,
): Promise<{ readonly removedCount: number; readonly manifest: VigilManifestFile }> {
  if (ids.size === 0) {
    const current = await readManifest(manifestPath);
    return { removedCount: 0, manifest: current };
  }
  const current = await readManifest(manifestPath);
  const nextEntries: Record<string, VigilManifestEntry> = {};
  let removedCount = 0;
  for (const [key, entry] of Object.entries(current.entries)) {
    if (ids.has(key) || ids.has(entry.id)) {
      removedCount += 1;
    } else {
      nextEntries[key] = entry;
    }
  }
  if (removedCount === 0) {
    return { removedCount: 0, manifest: current };
  }
  const next: VigilManifestFile = {
    schemaVersion: 1,
    updatedAt: Date.now(),
    entries: nextEntries,
  };
  await writeManifestAtomically(manifestPath, next);
  return { removedCount, manifest: next };
}

export function createBackupBatchLabel(now = new Date()): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
  return `${datePart}-${timePart}`;
}

function sanitizeBackupFileName(filePath: string): string {
  const normalized = resolve(filePath);
  const base = basename(normalized) || 'file';
  const parent = basename(dirname(normalized));
  const rawName = parent.length > 0 && parent !== '.' ? `${parent}__${base}` : base;
  const sanitized = rawName.replace(/[^a-zA-Z0-9._-]+/gu, '_').replace(/^_+|_+$/gu, '');
  return sanitized.length > 0 ? sanitized : 'backup-file';
}

/**
 * Copies `filePath` into `<backupsDir>/<batchLabel>/<sanitized-name>` before
 * external mutations or uninstalls. Skips and returns `undefined` if the file
 * does not exist or is not a regular file.
 */
export async function backupFileToVigilBackups(
  filePath: string,
  backupsDir: string,
  batchLabel?: string,
): Promise<string | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  const label =
    batchLabel !== undefined && batchLabel.trim().length > 0
      ? batchLabel.trim().replace(/[^a-zA-Z0-9._-]+/gu, '_')
      : createBackupBatchLabel();
  const batchDir = join(backupsDir, label);
  await mkdir(batchDir, { recursive: true });

  const baseName = sanitizeBackupFileName(filePath);
  let destPath = join(batchDir, baseName);
  if (existsSync(destPath)) {
    const hash6 = createHash('sha1').update(resolve(filePath)).digest('hex').slice(0, 6);
    destPath = join(batchDir, `${hash6}__${baseName}`);
  }

  await copyFile(filePath, destPath);
  return batchDir;
}
