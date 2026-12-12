// ============================================================================
// Vigil Managed Artifacts Path Specification (`~/.vigil/`)
//
// Authoritative path resolution for Vigil-managed handbook, agent packs,
// private per-project policies/metadata, and backups.
// All functions accept optional `{ homeDir?, vigilRoot?, env? }` for isolated tests.
// ============================================================================

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export interface VigilPathOptions {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves the `~/.vigil` root directory.
 * Precedence: `options.vigilRoot` -> `env.VIGIL_HOME` (only reads `process.env`
 * when `options.homeDir === undefined`) -> `join(homeDir, '.vigil')`.
 */
export function resolveVigilRoot(options?: VigilPathOptions): string {
  const explicitRoot = nonEmptyTrimmed(options?.vigilRoot);
  if (explicitRoot !== undefined) {
    return explicitRoot;
  }

  const envSource =
    options?.env ?? (options?.homeDir === undefined ? process.env : undefined);
  const fromEnv = nonEmptyTrimmed(envSource?.['VIGIL_HOME']);
  if (fromEnv !== undefined) {
    return fromEnv;
  }

  const homeDir = nonEmptyTrimmed(options?.homeDir) ?? homedir();
  return join(homeDir, '.vigil');
}

/**
 * Best-effort ensures the `~/.vigil/` directory exists with owner-only `0o700` permissions.
 * Strictly fail-safe so sandboxed or restricted environments never fail.
 */
export function ensurePrivateVigilDir(vigilRoot?: string): void {
  const dir = nonEmptyTrimmed(vigilRoot) ?? resolveVigilRoot();
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return;
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Fail-safe: ignore permission hardening failures in sandboxed/read-only environments.
  }
}

export function vigilManifestPath(options?: VigilPathOptions): string {
  return join(resolveVigilRoot(options), 'manifest.json');
}

export function vigilHandbookDir(options?: VigilPathOptions): string {
  return join(resolveVigilRoot(options), 'handbook');
}

export function vigilHandbookSkillPath(options?: VigilPathOptions): string {
  return join(vigilHandbookDir(options), 'SKILL.md');
}

export function vigilHandbookRulesDir(options?: VigilPathOptions): string {
  return join(vigilHandbookDir(options), 'rules');
}

export function vigilHandbookProjectsDir(options?: VigilPathOptions): string {
  return join(vigilHandbookDir(options), 'projects');
}

export function vigilAgentsDir(options?: VigilPathOptions): string {
  return join(resolveVigilRoot(options), 'agents');
}

export function vigilProjectsDir(options?: VigilPathOptions): string {
  return join(resolveVigilRoot(options), 'projects');
}

export function vigilBackupsDir(options?: VigilPathOptions): string {
  return join(resolveVigilRoot(options), 'backups');
}

export function vigilSkillsDir(options?: VigilPathOptions): string {
  return join(resolveVigilRoot(options), 'skills');
}

export function vigilManagedSkillDir(slug: string, options?: VigilPathOptions): string {
  return join(vigilSkillsDir(options), slug);
}

export function vigilManagedSkillMdPath(slug: string, options?: VigilPathOptions): string {
  return join(vigilManagedSkillDir(slug, options), 'SKILL.md');
}

export function vigilManagedSkillScriptPath(slug: string, options?: VigilPathOptions): string {
  return join(vigilManagedSkillDir(slug, options), 'scripts', 'run.sh');
}

/**
 * Synchronously resolves the canonical Git repository root for `cwd` (<1ms, pure fs stat).
 * Normalizes symlinks via `realpathSync` (falling back to `resolve`) and strips trailing slashes,
 * then walks upward checking `existsSync(join(dir, '.git'))` (supports both `.git` directories
 * and worktree/submodule `.git` files). Falls back to the normalized `cwd` if no `.git` is found.
 */
export function resolveCanonicalProjectRootSync(cwd: string): string {
  const trimmed = cwd.trim();
  const target = trimmed.length > 0 ? trimmed : cwd;
  let canonical: string;
  try {
    canonical = realpathSync(target);
  } catch {
    canonical = resolve(target);
  }
  canonical = canonical.replace(/[\\/]+$/u, '') || canonical;

  let dir = canonical;
  while (true) {
    if (existsSync(join(dir, '.git'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return canonical;
    }
    dir = parent;
  }
}

/**
 * Computes a stable, filesystem-safe `<base>-<hash8>` slug for a repository path.
 * Resolves the canonical Git root via `resolveCanonicalProjectRootSync` before hashing.
 */
export function computeVigilProjectSlug(repoRoot: string): string {
  const canonical = resolveCanonicalProjectRootSync(repoRoot);

  const cleaned = basename(canonical)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
    .replace(/-+$/gu, '');
  const base = cleaned.length > 0 ? cleaned : 'project';
  const hash8 = createHash('sha1').update(canonical).digest('hex').slice(0, 8);
  return `${base}-${hash8}`;
}

export function vigilProjectDir(repoRoot: string, options?: VigilPathOptions): string {
  return join(vigilProjectsDir(options), computeVigilProjectSlug(repoRoot));
}

export function vigilProjectMetaPath(repoRoot: string, options?: VigilPathOptions): string {
  return join(vigilProjectDir(repoRoot, options), 'meta.json');
}

export function vigilProjectPolicyPath(repoRoot: string, options?: VigilPathOptions): string {
  return join(vigilProjectDir(repoRoot, options), 'rules.json');
}

export function vigilProjectFileHintsPath(repoRoot: string, options?: VigilPathOptions): string {
  return join(vigilProjectDir(repoRoot, options), 'file-hints.json');
}

export function vigilProjectHandbookPath(repoRoot: string, options?: VigilPathOptions): string {
  return join(vigilHandbookProjectsDir(options), `${computeVigilProjectSlug(repoRoot)}.md`);
}

/**
 * Formats an absolute path for display by replacing a leading `homeDir` prefix with `~`.
 */
export function formatDisplayPath(absPath: string, homeDir = homedir()): string {
  const normHome = homeDir.replace(/[\\/]+$/u, '');
  if (normHome.length === 0) return absPath;
  if (absPath === normHome) return '~';
  if (absPath.startsWith(`${normHome}/`) || absPath.startsWith(`${normHome}\\`)) {
    return `~${absPath.slice(normHome.length)}`;
  }
  return absPath;
}
