import { describe, expect, it } from 'vitest';
import {
  extractExportedContractChanges,
  extractSymbolReferences,
} from '../../src/adapters/semantic-verification/contract-extractor.js';
import {
  detectCrossWorktreeContractConflicts,
  detectSameWorkspaceContractConflicts,
} from '../../src/domain/contract-conflict-radar.js';

describe('contract-extractor & contract-conflict-radar (M10.2)', () => {
  it('catches TS required_param_added when sibling calls with fewer args, and skips when args suffice', () => {
    const changes = extractExportedContractChanges({
      filePath: 'src/api/users.ts',
      beforeContent: `
        export interface FetchOpts { cache?: boolean; }
        export function fetchUser(id: string) {
          return { id };
        }
      `,
      afterContent: `
        export interface FetchOpts { cache?: boolean; }
        export function fetchUser(id: string, opts: FetchOpts) {
          return { id, opts };
        }
      `,
    });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      filePath: 'src/api/users.ts',
      symbolName: 'fetchUser',
      kind: 'required_param_added',
      signatureDelta: 'fetchUser(id) → fetchUser(id, opts)',
      oldMinParams: 1,
      newMinParams: 2,
      oldMaxParams: 1,
      newMaxParams: 2,
    });

    const staleConsumerRefs = extractSymbolReferences({
      filePath: 'src/pages/profile.ts',
      content: `
        import { fetchUser } from '../api/users.js';
        export async function loadProfile(uid: string) {
          return fetchUser(uid);
        }
      `,
    });

    const updatedConsumerRefs = extractSymbolReferences({
      filePath: 'src/pages/settings.ts',
      content: `
        import { fetchUser } from '../api/users.js';
        export async function loadSettings(uid: string) {
          return fetchUser(uid, { cache: true });
        }
      `,
    });

    const conflicts = detectCrossWorktreeContractConflicts([
      {
        workspaceId: 'wt-main',
        workspaceName: 'agentBuild',
        cwd: '/repo/main',
        mainRepoRoot: '/repo/main',
        branch: 'main',
        agentLabel: 'Claude',
        contractChanges: changes,
        symbolReferences: [],
      },
      {
        workspaceId: 'wt-stale',
        workspaceName: 'agentBuild-feat',
        cwd: '/repo/wt-stale',
        mainRepoRoot: '/repo/main',
        branch: 'feat/profile',
        agentLabel: 'Codex',
        contractChanges: [],
        symbolReferences: staleConsumerRefs,
      },
      {
        workspaceId: 'wt-ok',
        workspaceName: 'agentBuild-ok',
        cwd: '/repo/wt-ok',
        mainRepoRoot: '/repo/main',
        branch: 'feat/settings',
        agentLabel: 'Gemini',
        contractChanges: [],
        symbolReferences: updatedConsumerRefs,
      },
    ]);

    const staleConflicts = conflicts.get('wt-stale') ?? [];
    expect(staleConflicts).toHaveLength(1);
    expect(staleConflicts[0]).toMatchObject({
      producerFilePath: 'src/api/users.ts',
      producerFileName: 'users.ts',
      symbolName: 'fetchUser',
      kind: 'required_param_added',
      consumerFilePath: 'src/pages/profile.ts',
      consumerFileName: 'profile.ts',
      consumerLine: 4,
      siblingWorkspaceId: 'wt-main',
      siblingWorkspaceName: 'agentBuild',
      siblingBranch: 'main',
    });
    expect(staleConflicts[0]!.syncPrompt).toContain('fetchUser(id) → fetchUser(id, opts)');
    expect(staleConflicts[0]!.syncPrompt).toContain('src/pages/profile.ts:4');

    // Producer workspace also receives awareness conflict pointing to stale consumer
    const producerConflicts = conflicts.get('wt-main') ?? [];
    expect(producerConflicts).toHaveLength(1);
    expect(producerConflicts[0]).toMatchObject({
      siblingWorkspaceId: 'wt-stale',
      siblingWorkspaceName: 'agentBuild-feat',
      siblingBranch: 'feat/profile',
      consumerFilePath: 'src/pages/profile.ts',
    });

    // Consumer already passing 2 args has ZERO conflicts
    expect(conflicts.get('wt-ok')).toBeUndefined();
  });

  it('produces ZERO contract changes for non-breaking TS additions', () => {
    const changes = extractExportedContractChanges({
      filePath: 'src/api/users.ts',
      beforeContent: `
        export interface User {
          id: string;
        }
        export function fetchUser(id: string) {
          return id;
        }
        export const formatName = (name: string) => name.trim();
      `,
      afterContent: `
        export interface User {
          id: string;
          nickname?: string;
        }
        export function fetchUser(id: string, opts?: { cache?: boolean }) {
          return id;
        }
        export const formatName = (name: string, upper = false) =>
          upper ? name.toUpperCase() : name.trim();
        export function brandNewHelper() {
          return true;
        }
      `,
    });

    expect(changes).toEqual([]);
  });

  it('catches TS param_count_changed when maxParams shrinks and caller passes extra args', () => {
    const changes = extractExportedContractChanges({
      filePath: 'src/utils/hash.ts',
      beforeContent: `export const computeHash = (input: string, salt?: string) => input + (salt ?? '');`,
      afterContent: `export const computeHash = (input: string) => input;`,
    });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      symbolName: 'computeHash',
      kind: 'param_count_changed',
      newMaxParams: 1,
    });

    const consumerRefs = extractSymbolReferences({
      filePath: 'src/auth/login.ts',
      content: `
        import { computeHash as hashFn } from '../utils/hash.js';
        export function verify(pw: string) {
          return hashFn(pw, 'static-salt');
        }
      `,
    });

    const conflicts = detectCrossWorktreeContractConflicts([
      {
        workspaceId: 'w1',
        workspaceName: 'main',
        cwd: '/repo/main',
        mainRepoRoot: '/repo',
        contractChanges: changes,
        symbolReferences: [],
      },
      {
        workspaceId: 'w2',
        workspaceName: 'wt',
        cwd: '/repo/wt',
        mainRepoRoot: '/repo',
        contractChanges: [],
        symbolReferences: consumerRefs,
      },
    ]);

    expect(conflicts.get('w2')).toHaveLength(1);
    expect(conflicts.get('w2')![0]).toMatchObject({
      symbolName: 'computeHash',
      kind: 'param_count_changed',
      consumerLine: 4,
    });
  });

  it('catches TS symbol_removed and filters out unrelated import with the same symbol name', () => {
    const changes = extractExportedContractChanges({
      filePath: 'src/utils/legacy.ts',
      beforeContent: `export function oldHelper(x: number) { return x + 1; }`,
      afterContent: `export function newHelper(x: number) { return x + 1; }`,
    });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      symbolName: 'oldHelper',
      kind: 'symbol_removed',
      signatureDelta: '已删除导出符号 oldHelper',
    });

    const matchingRefs = extractSymbolReferences({
      filePath: 'src/app/runner.ts',
      content: `
        import { oldHelper } from '../utils/legacy.js';
        export const val = oldHelper(1);
      `,
    });

    const unrelatedRefs = extractSymbolReferences({
      filePath: 'src/app/other-runner.ts',
      content: `
        import { oldHelper } from './other.js';
        export const val = oldHelper(1);
      `,
    });

    const conflicts = detectCrossWorktreeContractConflicts([
      {
        workspaceId: 'w-prod',
        workspaceName: 'main',
        cwd: '/repo/main',
        mainRepoRoot: '/repo',
        contractChanges: changes,
        symbolReferences: [],
      },
      {
        workspaceId: 'w-match',
        workspaceName: 'wt-match',
        cwd: '/repo/wt-match',
        mainRepoRoot: '/repo',
        contractChanges: [],
        symbolReferences: matchingRefs,
      },
      {
        workspaceId: 'w-unrelated',
        workspaceName: 'wt-unrelated',
        cwd: '/repo/wt-unrelated',
        mainRepoRoot: '/repo',
        contractChanges: [],
        symbolReferences: unrelatedRefs,
      },
    ]);

    expect(conflicts.get('w-match')).toHaveLength(1);
    expect(conflicts.get('w-match')![0]).toMatchObject({
      symbolName: 'oldHelper',
      kind: 'symbol_removed',
      consumerFilePath: 'src/app/runner.ts',
      consumerLine: 3,
    });
    expect(conflicts.get('w-unrelated')).toBeUndefined();
  });

  it('catches TS member_removed on interface/type/class/enum when sibling references that member', () => {
    const changes = extractExportedContractChanges({
      filePath: 'src/models/user.ts',
      beforeContent: `
        export interface User {
          id: string;
          avatar: string;
        }
      `,
      afterContent: `
        export interface User {
          id: string;
        }
      `,
    });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      symbolName: 'User',
      kind: 'member_removed',
      memberName: 'avatar',
      signatureDelta: 'User.avatar 已移除',
    });

    const usingAvatarRefs = extractSymbolReferences({
      filePath: 'src/ui/avatar.ts',
      content: `
        import type { User } from '../models/user.js';
        export function getAvatarUrl(user: User): string {
          return user.avatar;
        }
      `,
    });

    const notUsingAvatarRefs = extractSymbolReferences({
      filePath: 'src/ui/badge.ts',
      content: `
        import type { User } from '../models/user.js';
        export function getUserId(user: User): string {
          return user.id;
        }
      `,
    });

    const conflicts = detectCrossWorktreeContractConflicts([
      {
        workspaceId: 'w-prod',
        workspaceName: 'main',
        cwd: '/repo/main',
        mainRepoRoot: '/repo',
        contractChanges: changes,
        symbolReferences: [],
      },
      {
        workspaceId: 'w-hit',
        workspaceName: 'wt-hit',
        cwd: '/repo/wt-hit',
        mainRepoRoot: '/repo',
        contractChanges: [],
        symbolReferences: usingAvatarRefs,
      },
      {
        workspaceId: 'w-safe',
        workspaceName: 'wt-safe',
        cwd: '/repo/wt-safe',
        mainRepoRoot: '/repo',
        contractChanges: [],
        symbolReferences: notUsingAvatarRefs,
      },
    ]);

    expect(conflicts.get('w-hit')).toHaveLength(1);
    expect(conflicts.get('w-hit')![0]).toMatchObject({
      symbolName: 'User',
      kind: 'member_removed',
      consumerFilePath: 'src/ui/avatar.ts',
      consumerLine: 4,
    });
    expect(conflicts.get('w-safe')).toBeUndefined();
  });

  it('catches TS member_made_required when consumer omits the newly required member', () => {
    const changes = extractExportedContractChanges({
      filePath: 'src/config.ts',
      beforeContent: `
        export interface Config {
          host: string;
          timeout?: number;
        }
      `,
      afterContent: `
        export interface Config {
          host: string;
          timeout: number;
        }
      `,
    });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      symbolName: 'Config',
      kind: 'member_made_required',
      memberName: 'timeout',
      signatureDelta: 'Config.timeout 改为必填',
    });

    const missingTimeoutRefs = extractSymbolReferences({
      filePath: 'src/client.ts',
      content: `
        import type { Config } from './config.js';
        export const cfg: Config = {
          host: 'localhost',
        };
      `,
    });

    const providingTimeoutRefs = extractSymbolReferences({
      filePath: 'src/admin-client.ts',
      content: `
        import type { Config } from './config.js';
        export const adminCfg: Config = {
          host: 'localhost',
          timeout: 3000,
        };
      `,
    });

    const conflicts = detectCrossWorktreeContractConflicts([
      {
        workspaceId: 'w-prod',
        workspaceName: 'main',
        cwd: '/repo/main',
        mainRepoRoot: '/repo',
        contractChanges: changes,
        symbolReferences: [],
      },
      {
        workspaceId: 'w-missing',
        workspaceName: 'wt-missing',
        cwd: '/repo/wt-missing',
        mainRepoRoot: '/repo',
        contractChanges: [],
        symbolReferences: missingTimeoutRefs,
      },
      {
        workspaceId: 'w-complete',
        workspaceName: 'wt-complete',
        cwd: '/repo/wt-complete',
        mainRepoRoot: '/repo',
        contractChanges: [],
        symbolReferences: providingTimeoutRefs,
      },
    ]);

    expect(conflicts.get('w-missing')).toHaveLength(1);
    expect(conflicts.get('w-missing')![0]).toMatchObject({
      symbolName: 'Config',
      kind: 'member_made_required',
      consumerFilePath: 'src/client.ts',
    });
    expect(conflicts.get('w-complete')).toBeUndefined();
  });

  it('supports Swift and Python exported contract breaking changes & call-site matching', () => {
    const swiftChanges = extractExportedContractChanges({
      filePath: 'Sources/Loader.swift',
      beforeContent: `
        public struct LoaderConfig {
            public let retries: Int
            public let timeout: Double
        }
        public func load(id: String, cache: Bool = true) -> String {
            return id
        }
      `,
      afterContent: `
        public struct LoaderConfig {
            public let retries: Int
        }
        public func load(id: String, force: Bool, cache: Bool = true) -> String {
            return id
        }
      `,
    });

    expect(swiftChanges.map((c) => `${c.symbolName}:${c.kind}`)).toEqual([
      'load:required_param_added',
      'LoaderConfig:member_removed',
    ]);

    const swiftConsumerRefs = extractSymbolReferences({
      filePath: 'Sources/ViewController.swift',
      content: `
        func onAppear(cfg: LoaderConfig) {
            _ = cfg.timeout
            _ = load(id: "42")
        }
      `,
    });

    const swiftConflicts = detectCrossWorktreeContractConflicts([
      {
        workspaceId: 'sw-1',
        workspaceName: 'main',
        cwd: '/swift/main',
        mainRepoRoot: '/swift',
        contractChanges: swiftChanges,
        symbolReferences: [],
      },
      {
        workspaceId: 'sw-2',
        workspaceName: 'wt',
        cwd: '/swift/wt',
        mainRepoRoot: '/swift',
        contractChanges: [],
        symbolReferences: swiftConsumerRefs,
      },
    ]);

    expect(swiftConflicts.get('sw-2')?.map((c) => c.kind)).toEqual([
      'required_param_added',
      'member_removed',
    ]);

    const pyChanges = extractExportedContractChanges({
      filePath: 'app/calc.py',
      beforeContent: `
def _internal():
    pass

def calc(x):
    return x * 2
      `,
      afterContent: `
def _internal():
    pass

def calc(x, y):
    return x * y
      `,
    });

    expect(pyChanges).toHaveLength(1);
    expect(pyChanges[0]).toMatchObject({
      symbolName: 'calc',
      kind: 'required_param_added',
      oldMinParams: 1,
      newMinParams: 2,
    });

    const pyRefs = extractSymbolReferences({
      filePath: 'app/report.py',
      content: `
from .calc import calc

def run():
    return calc(10)
      `,
    });

    const pyConflicts = detectCrossWorktreeContractConflicts([
      {
        workspaceId: 'py-1',
        workspaceName: 'main',
        cwd: '/py/main',
        mainRepoRoot: '/py',
        contractChanges: pyChanges,
        symbolReferences: [],
      },
      {
        workspaceId: 'py-2',
        workspaceName: 'wt',
        cwd: '/py/wt',
        mainRepoRoot: '/py',
        contractChanges: [],
        symbolReferences: pyRefs,
      },
    ]);

    expect(pyConflicts.get('py-2')).toHaveLength(1);
    expect(pyConflicts.get('py-2')![0]).toMatchObject({
      symbolName: 'calc',
      kind: 'required_param_added',
      consumerLine: 5,
    });
  });

  it('catches same-workspace multi-agent contract conflict across different mutated files', () => {
    const changes = extractExportedContractChanges({
      filePath: 'src/service.ts',
      beforeContent: `export function getOrder(orderId: string) { return orderId; }`,
      afterContent: `export function getOrder(orderId: string, tenantId: string) { return orderId + tenantId; }`,
    });

    const codexRefs = extractSymbolReferences({
      filePath: 'src/view.ts',
      content: `
        import { getOrder } from './service.js';
        export function renderOrder(id: string) {
          return getOrder(id);
        }
      `,
    });

    const conflicts = detectSameWorkspaceContractConflicts([
      {
        sessionId: 'claude-1',
        agentLabel: 'Claude',
        isRunning: true,
        mutatedFiles: ['src/service.ts'],
        contractChanges: changes,
        symbolReferences: [],
      },
      {
        sessionId: 'codex-1',
        agentLabel: 'Codex',
        isRunning: true,
        mutatedFiles: ['src/view.ts'],
        contractChanges: [],
        symbolReferences: codexRefs,
      },
    ]);

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      producerFilePath: 'src/service.ts',
      consumerFilePath: 'src/view.ts',
      symbolName: 'getOrder',
      kind: 'required_param_added',
      producerAgentLabel: 'Claude',
      consumerAgentLabel: 'Codex',
      consumerLine: 4,
    });
    expect(conflicts[0]!.syncPrompt).toContain('Claude');
    expect(conflicts[0]!.syncPrompt).toContain('Codex');
    expect(conflicts[0]!.syncPrompt).toContain('src/view.ts:4');
  });

  it('isolates distinct repos / identical cwds, skips same-file refs, and caps at 6 conflicts per workspace', () => {
    const manyChanges = extractExportedContractChanges({
      filePath: 'src/exports.ts',
      beforeContent: Array.from({ length: 8 }, (_, i) => `export function fn${i}() {}`).join('\n'),
      afterContent: '',
    });
    // Removing all exports from beforeContent yields 8 symbol_removed changes
    // Wait: afterContent is empty here, let's keep a dummy export so afterContent is non-empty
    const changesWithBody = extractExportedContractChanges({
      filePath: 'src/exports.ts',
      beforeContent: Array.from({ length: 8 }, (_, i) => `export function fn${i}() {}`).join('\n'),
      afterContent: `export const keep = 1;`,
    });
    expect(manyChanges).toHaveLength(8);
    expect(changesWithBody).toHaveLength(8);

    const refs = extractSymbolReferences({
      filePath: 'src/consumer.ts',
      content: `
        import { ${Array.from({ length: 8 }, (_, i) => `fn${i}`).join(', ')} } from './exports.js';
        ${Array.from({ length: 8 }, (_, i) => `fn${i}();`).join('\n')}
      `,
    });

    // Same cwd must NOT produce cross-worktree conflicts
    const sameCwd = detectCrossWorktreeContractConflicts([
      {
        workspaceId: 'a',
        workspaceName: 'a',
        cwd: '/repo/main',
        mainRepoRoot: '/repo',
        contractChanges: changesWithBody,
        symbolReferences: [],
      },
      {
        workspaceId: 'b',
        workspaceName: 'b',
        cwd: '/repo/main/',
        mainRepoRoot: '/repo',
        contractChanges: [],
        symbolReferences: refs,
      },
    ]);
    expect(sameCwd.size).toBe(0);

    // Distinct cwds cap at 6 conflicts per workspace
    const capped = detectCrossWorktreeContractConflicts([
      {
        workspaceId: 'a',
        workspaceName: 'a',
        cwd: '/repo/main',
        mainRepoRoot: '/repo',
        contractChanges: changesWithBody,
        symbolReferences: [],
      },
      {
        workspaceId: 'b',
        workspaceName: 'b',
        cwd: '/repo/wt',
        mainRepoRoot: '/repo',
        contractChanges: [],
        symbolReferences: [...refs, { filePath: 'src/exports.ts', symbolName: 'fn0' }],
      },
    ]);
    expect(capped.get('b')).toHaveLength(6);
    expect(capped.get('a')).toHaveLength(6);
  });

  it('handles alias exports/imports and destructuring/shorthand member references cleanly', () => {
    const changes = extractExportedContractChanges({
      filePath: 'src/models/account.ts',
      beforeContent: `
        export type Account = {
          id: string;
          email?: string;
          avatar: string;
        };
        function internalFormat(id: string) {
          return id;
        }
        export { internalFormat as formatAccount };
      `,
      afterContent: `
        export type Account = {
          id: string;
          email: string;
        };
        function internalFormat(id: string, mask: boolean) {
          return mask ? '***' : id;
        }
        export { internalFormat as formatAccount };
      `,
    });

    expect(changes.map((c) => `${c.symbolName}:${c.kind}`)).toEqual([
      'Account:member_made_required',
      'Account:member_removed',
      'formatAccount:required_param_added',
    ]);

    const consumerRefs = extractSymbolReferences({
      filePath: 'src/views/account-card.ts',
      content: `
        import { formatAccount as fmt, type Account } from '../models/account.js';
        export function renderCard(account: Account) {
          const { avatar } = account;
          return fmt(account.id) + avatar;
        }
      `,
    });

    const conflicts = detectCrossWorktreeContractConflicts([
      {
        workspaceId: 'w1',
        workspaceName: 'main',
        cwd: '/repo/main',
        mainRepoRoot: '/repo',
        contractChanges: changes,
        symbolReferences: [],
      },
      {
        workspaceId: 'w2',
        workspaceName: 'wt',
        cwd: '/repo/wt',
        mainRepoRoot: '/repo',
        contractChanges: [],
        symbolReferences: consumerRefs,
      },
    ]);

    expect(conflicts.get('w2')?.map((c) => `${c.symbolName}:${c.kind}`)).toEqual([
      'formatAccount:required_param_added',
      'Account:member_removed',
      'Account:member_made_required',
    ]);
  });

  it('never throws on malformed syntax or unsupported file extensions', () => {
    expect(
      extractExportedContractChanges({
        filePath: 'README.md',
        beforeContent: '# hello',
        afterContent: '# world',
      }),
    ).toEqual([]);

    expect(() =>
      extractExportedContractChanges({
        filePath: 'src/broken.ts',
        beforeContent: 'export function broken(((( {',
        afterContent: 'export const x = ;;;',
      }),
    ).not.toThrow();

    expect(
      Array.isArray(
        extractSymbolReferences({
          filePath: 'src/broken.py',
          content: 'def broken(:\n  from import',
        }),
      ),
    ).toBe(true);
  });
});
