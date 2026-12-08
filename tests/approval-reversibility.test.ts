import { describe, expect, it } from 'vitest';

import {
  analyzeApprovalRequest,
  buildWorkspaceSummaries,
  reconcileWaveWithCheckpoint,
} from '../src/domain/index.js';
import type {
  SessionProjection,
  SessionSummary,
  TurnProjection,
  WaveCheckpointInfo,
  WorkWave,
  WorkWaveSessionInput,
  WorkspaceCheckpointInput,
} from '../src/domain/index.js';

const TS = 1_735_000_000_000;
const CWD = '/Users/dev/agent-pulse';

const EMPTY_SUMMARY: SessionSummary = {
  totalTurns: 1,
  totalFacts: 4,
  totalActions: 3,
  totalMutations: 1,
  totalVerifies: 1,
  verifyPassCount: 1,
  verifyFailCount: 0,
  probeCount: 0,
  errorCount: 0,
  compactionCount: 0,
  uniqueTouchedFiles: ['src/domain/a.ts'],
  durationMs: 10_000,
  unverifiedMutationsRemaining: 0,
};

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: '修改领域逻辑并测试',
    startedAt: TS,
    endedAt: TS + 10_000,
    isRunning: false,
    dominantPhase: 'mutating',
    evidenceLevel: 'verified_pass',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 3,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: { edit: 1 },
    touchedFiles: [`${CWD}/src/domain/a.ts`, `${CWD}/src/domain/b.ts`],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'hash-1',
    ...overrides,
  };
}

function makeProjection(turnOverrides: Partial<TurnProjection> = {}): SessionProjection {
  const turn = makeTurn(turnOverrides);
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    cwd: CWD,
    lifecycleState: 'idle',
    health: 'healthy',
    currentTurnPrompt: turn.userPrompt,
    episodes: [
      {
        id: 'ep-1',
        index: 0,
        startedAt: TS,
        endedAt: TS + 10_000,
        isClosed: true,
        phase: 'mutating',
        evidenceLevel: 'verified_pass',
        factIds: ['f1'],
        actionCount: 3,
        mutationCount: 1,
        verifyPassCount: 1,
        verifyFailCount: 0,
        probeCount: 0,
        errorCount: 0,
        touchedFiles: turn.touchedFiles,
        inspectedFiles: [],
      },
    ],
    turns: [turn],
    alerts: [],
    annotations: [],
    summary: EMPTY_SUMMARY,
  };
}

function makeSessionInput(turnOverrides: Partial<TurnProjection> = {}): WorkWaveSessionInput {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    cwd: CWD,
    projectName: 'agent-pulse',
    liveState: 'idle',
    lastActivityAt: TS + 10_000,
    headline: '完成修改',
    projection: makeProjection(turnOverrides),
  };
}

describe('ApprovalReversibility classification', () => {
  it('classifies read-only tools and read/test/check shell commands as read_only', () => {
    const nonShellCases = [
      { toolName: 'ExitPlanMode' },
      { toolName: 'Read', command: 'src/domain/types.ts' },
      { toolName: 'Grep', command: 'analyzeApprovalRequest' },
      { toolName: 'WebFetch', command: 'https://example.com/docs' },
      { toolName: 'WebSearch', command: 'vitest docs' },
    ];
    for (const tc of nonShellCases) {
      const brief = analyzeApprovalRequest(tc);
      expect(brief.reversibility, tc.toolName).toBe('read_only');
      expect(brief.reversibilityReason, tc.toolName).toBe('纯只读，无副作用');
    }

    const shellReadCases = [
      'git status',
      'git diff src/domain/types.ts',
      'git log -n 5',
      'ls -la src/domain',
      'cat src/domain/index.ts',
      'rg "ApprovalReversibility" src',
      'grep -rn "WorkWave" src/domain',
      'find src -name "*.ts"',
      'npx tsc --noEmit',
      'npx vitest run tests/approval-brief.test.ts',
      'jest tests/a.test.ts',
      'pytest tests/',
      'swift test',
      'npm test',
      'npm run typecheck',
      'npm run check:purity',
      'echo "hello world"',
      'pwd',
      'which node',
    ];
    for (const cmd of shellReadCases) {
      const brief = analyzeApprovalRequest({
        toolName: 'Bash',
        command: cmd,
        cwd: CWD,
        hasActiveWaveCheckpoint: true,
      });
      expect(brief.reversibility, cmd).toBe('read_only');
      expect(brief.reversibilityReason, cmd).toBe('纯只读或校验命令，无副作用');
    }
  });

  it('classifies workspace edits as reversible_local and upgrades to reversible_snapshot when checkpoint is active', () => {
    const editLocal = analyzeApprovalRequest({
      toolName: 'Edit',
      command: `${CWD}/src/domain/approval-brief.ts`,
      cwd: CWD,
    });
    expect(editLocal.reversibility).toBe('reversible_local');
    expect(editLocal.reversibilityReason).toBe('仅改本地工作区，可 Git 撤回');

    const editSnapshot = analyzeApprovalRequest({
      toolName: 'Edit',
      command: `${CWD}/src/domain/approval-brief.ts`,
      cwd: CWD,
      hasActiveWaveCheckpoint: true,
    });
    expect(editSnapshot.reversibility).toBe('reversible_snapshot');
    expect(editSnapshot.reversibilityReason).toBe('已建本轮快照，可一键回退');

    const workspaceShellMutations = [
      "sed -i '' 's/foo/bar/g' src/a.ts",
      "perl -pi -e 's/foo/bar/' src/a.ts",
      'npx prettier --write src/a.ts',
      'npx eslint --fix src/a.ts',
      'ruff --fix src/a.py',
      'gofmt -w main.go',
      'swiftformat Sources/App.swift',
      'mkdir -p src/newdir',
      'touch src/newfile.ts',
      'cp src/a.ts src/b.ts',
      'mv src/a.ts src/b.ts',
      'rm src/old.ts',
      'echo "export {}" > src/empty.ts',
    ];

    for (const cmd of workspaceShellMutations) {
      const localBrief = analyzeApprovalRequest({
        toolName: 'Bash',
        command: cmd,
        cwd: CWD,
        hasActiveWaveCheckpoint: false,
      });
      expect(localBrief.reversibility, `${cmd} (no checkpoint)`).toBe('reversible_local');

      const snapBrief = analyzeApprovalRequest({
        toolName: 'Bash',
        command: cmd,
        cwd: CWD,
        hasActiveWaveCheckpoint: true,
      });
      expect(snapBrief.reversibility, `${cmd} (with checkpoint)`).toBe('reversible_snapshot');
      expect(snapBrief.reversibilityReason, `${cmd} (with checkpoint)`).toBe(
        '已建本轮快照，可一键回退',
      );
    }
  });

  it('classifies local state changes, out-of-workspace writes, and build/cache rm -rf as local_state_change', () => {
    const localStateCases = [
      // Package / env managers
      'npm install lodash',
      'pnpm add zod',
      'yarn remove left-pad',
      'brew install jq',
      'pip install requests',
      'uv add httpx',
      'poetry install',
      'cargo install ripgrep',
      'pod install',
      'swift package update',
      // OS / process / daemon / signing
      'launchctl kickstart system/com.example.daemon',
      'systemctl restart nginx',
      'kill -9 4242',
      'chmod 644 src/a.ts',
      'sudo ls /var/log',
      'defaults write com.example.app flag -bool true',
      'codesign --force --sign - Vigil.app',
      'security find-identity -v -p codesigning',
      'tccutil reset ScreenCapture com.example.app',
      'mcak dev',
      'open dist/Vigil.app',
      'osascript -e "beep"',
      // Git local history / index / branch mutations
      'git commit -m "feat: add reversibility"',
      'git reset --hard HEAD~1',
      'git rebase main',
      'git merge feature/p6',
      'git checkout -b feat/p6',
      'git switch main',
      'git stash',
      'git clean -fd',
      'git cherry-pick abc1234',
      'git revert abc1234',
      'git branch -D stale-branch',
      'git pull origin main',
      'git fetch --all',
      // Build/cache cleanup rm -rf
      'rm -rf dist',
      'rm -rf build .build .next node_modules coverage .cache tmp',
      // Shell write outside cwd
      'echo "secret" > /tmp/outside.txt',
    ];

    for (const cmd of localStateCases) {
      const brief = analyzeApprovalRequest({
        toolName: 'Bash',
        command: cmd,
        cwd: CWD,
        hasActiveWaveCheckpoint: true,
      });
      expect(brief.reversibility, cmd).toBe('local_state_change');
    }

    expect(
      analyzeApprovalRequest({
        toolName: 'Bash',
        command: 'rm -rf dist',
        cwd: CWD,
      }).reversibilityReason,
    ).toBe('清理本地构建/依赖目录');

    const outOfWorkspaceEdit = analyzeApprovalRequest({
      toolName: 'Edit',
      command: '/Users/other/secret.ts',
      cwd: CWD,
      hasActiveWaveCheckpoint: true,
    });
    expect(outOfWorkspaceEdit.reversibility).toBe('local_state_change');
    expect(outOfWorkspaceEdit.reversibilityReason).toBe('修改工作区外或敏感文件');

    const sensitiveEdit = analyzeApprovalRequest({
      toolName: 'Write',
      command: `${CWD}/.env.local`,
      cwd: CWD,
      hasActiveWaveCheckpoint: true,
    });
    expect(sensitiveEdit.reversibility).toBe('local_state_change');
    expect(sensitiveEdit.reversibilityReason).toBe('修改工作区外或敏感文件');

    expect(analyzeApprovalRequest({ toolName: 'CustomTool' }).reversibility).toBe(
      'local_state_change',
    );
    expect(analyzeApprovalRequest({ toolName: 'Bash', command: '' }).reversibility).toBe(
      'local_state_change',
    );
  });

  it('classifies remote pushes, releases, deploys, mutating HTTP, DB writes, and destructive rm -rf as irreversible_external', () => {
    const irreversibleCases = [
      'git push origin main',
      'git tag -d v1.0.0',
      'git send-email --to=dev@example.com 0001.patch',
      'gh pr create --title "feat"',
      'gh pr merge 42 --squash',
      'gh release create v1.0.0',
      'gh issue create --title "bug"',
      'npm publish',
      'yarn publish',
      'pnpm publish --no-git-checks',
      'cargo publish',
      'twine upload dist/*',
      'gem push vigil-0.1.0.gem',
      'mcak release 1.2.0',
      'vercel --prod',
      'vercel deploy',
      'netlify deploy --prod',
      'fly deploy',
      'wrangler deploy',
      'firebase deploy',
      'serverless deploy',
      'sls deploy',
      'kubectl apply -f k8s/deploy.yaml',
      'kubectl -n prod delete pod api-123',
      'helm upgrade vigil ./chart',
      'terraform apply -auto-approve',
      'aws s3 cp dist/app.zip s3://my-bucket/app.zip',
      'aws lambda update-function-code --function-name fn',
      'gcloud run deploy svc',
      'docker push ghcr.io/org/app:latest',
      'scp dist/app.dmg user@host:/srv/releases/',
      'rsync -avz dist/ deploy@prod.example.com:/var/www/',
      'curl -X POST https://api.example.com/webhooks -d \'{"ok":true}\'',
      'mtcurl -X DELETE https://api.example.com/items/1',
      'wget --post-data="a=1" https://api.example.com/submit',
      'psql "$DATABASE_URL" -c "DROP TABLE users;"',
      'mysql -e "DELETE FROM orders WHERE id = 1;"',
      'sqlite3 data.db "TRUNCATE TABLE logs;"',
      'redis-cli FLUSHALL',
      'npx prisma migrate deploy',
      'npx drizzle-kit push',
      'rm -rf /important',
      'rm -fr src/domain',
    ];

    for (const cmd of irreversibleCases) {
      const brief = analyzeApprovalRequest({
        toolName: 'Bash',
        command: cmd,
        cwd: CWD,
        hasActiveWaveCheckpoint: true,
      });
      expect(brief.reversibility, cmd).toBe('irreversible_external');
    }

    // Windows drive letters in local rsync should NOT be misclassified as remote host
    const localWinRsync = analyzeApprovalRequest({
      toolName: 'Bash',
      command: 'rsync -av C:\\src\\a C:\\dst\\b',
      cwd: CWD,
    });
    expect(localWinRsync.reversibility).not.toBe('irreversible_external');
  });

  it('takes the most irreversible tier across chained command segments', () => {
    const testThenPush = analyzeApprovalRequest({
      toolName: 'Bash',
      command: 'npm test && git push origin main',
      cwd: CWD,
      hasActiveWaveCheckpoint: true,
    });
    expect(testThenPush.reversibility).toBe('irreversible_external');
    expect(testThenPush.reversibilityReason).toBe('远程推送，无法通过快照撤回');

    const editThenTest = analyzeApprovalRequest({
      toolName: 'Bash',
      command: "sed -i '' 's/a/b/' src/a.ts && npm test",
      cwd: CWD,
      hasActiveWaveCheckpoint: true,
    });
    expect(editThenTest.reversibility).toBe('reversible_snapshot');

    const editThenInstall = analyzeApprovalRequest({
      toolName: 'Bash',
      command: "sed -i '' 's/a/b/' src/a.ts && npm install lodash",
      cwd: CWD,
      hasActiveWaveCheckpoint: true,
    });
    expect(editThenInstall.reversibility).toBe('local_state_change');
  });
});

describe('WorkWave checkpoint reconciliation', () => {
  it('attaches checkpoint via buildWorkspaceSummaries when waveId matches and populates rollbackFiles from codeChanges', () => {
    const session = makeSessionInput({
      codeChanges: [
        { path: 'src/domain/approval-brief.ts', addedLines: 10, removedLines: 2, symbols: [] },
        { path: 'src/domain/types.ts', addedLines: 5, removedLines: 0, symbols: [] },
      ],
    });
    const baseWorkspaces = buildWorkspaceSummaries([session]);
    const waveId = baseWorkspaces[0]!.waves[0]!.id;

    const checkpoint: WaveCheckpointInfo = {
      checkpointId: 'ckpt-1',
      waveId,
      status: 'ready',
      capturedAt: TS + 1_000,
      rollbackFileCount: 0,
      rollbackFiles: [],
      canUndoRollback: false,
    };
    const checkpointInputByCwd = new Map<string, WorkspaceCheckpointInput>([
      [CWD, { waveId, checkpoint }],
    ]);

    const workspaces = buildWorkspaceSummaries([session], { checkpointInputByCwd });
    const reconciledWave = workspaces[0]!.waves[0]!;
    expect(reconciledWave.checkpoint).toEqual({
      ...checkpoint,
      rollbackFiles: [
        'src/domain/approval-brief.ts',
        'src/domain/types.ts',
        'src/domain/a.ts',
        'src/domain/b.ts',
      ],
      rollbackFileCount: 4,
    });
  });

  it('falls back to touchedFiles stripped of cwd prefix, preserves rolled_back files, and ignores mismatched waveId', () => {
    const session = makeSessionInput({
      touchedFiles: [
        `${CWD}/src/domain/a.ts`,
        `${CWD}/src/domain/a.ts`,
        './src/domain/b.ts',
      ],
    });
    const baseWave = buildWorkspaceSummaries([session])[0]!.waves[0]!;

    const readyWave = reconcileWaveWithCheckpoint(
      baseWave,
      {
        waveId: baseWave.id,
        checkpoint: {
          checkpointId: 'ckpt-2',
          waveId: baseWave.id,
          status: 'undone',
          capturedAt: TS + 2_000,
          rollbackFileCount: 0,
          rollbackFiles: [],
          canUndoRollback: false,
          lastActionAt: TS + 5_000,
          lastActionSummary: '已恢复回滚前状态',
        },
      },
      CWD,
    );
    expect(readyWave.checkpoint?.rollbackFiles).toEqual(['src/domain/a.ts', 'src/domain/b.ts']);
    expect(readyWave.checkpoint?.rollbackFileCount).toBe(2);

    const rolledBackInput: WorkspaceCheckpointInput = {
      waveId: baseWave.id,
      checkpoint: {
        checkpointId: 'ckpt-2',
        waveId: baseWave.id,
        status: 'rolled_back',
        capturedAt: TS + 2_000,
        rollbackFileCount: 1,
        rollbackFiles: ['src/domain/only-rolled-back.ts'],
        canUndoRollback: true,
        lastActionAt: TS + 6_000,
        lastActionSummary: '已一键回退 1 个文件',
      },
    };
    const rolledBackWave = reconcileWaveWithCheckpoint(baseWave, rolledBackInput, CWD);
    expect(rolledBackWave.checkpoint).toEqual(rolledBackInput.checkpoint);

    const mismatched: WorkWave = reconcileWaveWithCheckpoint(
      baseWave,
      {
        waveId: 'wave:other',
        checkpoint: rolledBackInput.checkpoint,
      },
      CWD,
    );
    expect(mismatched.checkpoint).toBeUndefined();
  });
});
