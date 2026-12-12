import { describe, expect, it } from 'vitest';

import {
  isBenignPluginPreToolHookBlock,
  isBenignUpstreamRetryError,
} from '../../src/domain/anomaly-engine.js';
import { AnomalyEngine, EpisodeProjector } from '../../src/domain/index.js';
import type { ActionCategory, Episode, FactEvent } from '../../src/domain/index.js';

class SessionBuilder {
  readonly facts: FactEvent[] = [];
  private t = 1_000;
  private n = 0;
  private callSeq = 0;

  private nextId(): string {
    this.n += 1;
    return `f${this.n}`;
  }

  private nextTs(): number {
    this.t += 1_000;
    return this.t;
  }

  prompt(text: string): this {
    const ts = this.nextTs();
    this.facts.push({ id: this.nextId(), parentId: null, ts, kind: 'user_prompt', text });
    return this;
  }

  action(
    options: {
      tool: string;
      category: ActionCategory;
      targetPath?: string;
      command?: string;
      errorSummary?: string;
      errorFingerprint?: string;
    },
    isError = false,
  ): this {
    this.callSeq += 1;
    const callId = `call-${this.callSeq}`;
    const startTs = this.nextTs();
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: startTs,
      kind: 'action_started',
      callId,
      tool: options.tool,
      category: options.category,
      ...(options.targetPath === undefined ? {} : { targetPath: options.targetPath }),
      ...(options.command === undefined ? {} : { command: options.command }),
    });
    const finishTs = this.nextTs();
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: finishTs,
      kind: 'action_finished',
      callId,
      tool: options.tool,
      isError,
      ...(options.errorSummary === undefined ? {} : { errorSummary: options.errorSummary }),
      ...(options.errorFingerprint === undefined ? {} : { errorFingerprint: options.errorFingerprint }),
    });
    return this;
  }
}

function evaluateErrorLoops(facts: readonly FactEvent[], userPrompt = 'investigate') {
  const projector = new EpisodeProjector();
  for (const fact of facts) {
    projector.apply(fact);
  }
  const episodes: Episode[] = [...projector.getEpisodes()];
  const current = projector.getCurrentEpisode();
  if (current !== undefined) {
    episodes.push(current);
  }
  return new AnomalyEngine().evaluate({
    sessionId: 'sess-plugin-hooks',
    userPrompt,
    facts,
    episodes,
  });
}

describe('isBenignPluginPreToolHookBlock', () => {
  it('recognizes Billion-Context Read Quota Guard soft blocks and soft confirmation prompts', () => {
    expect(
      isBenignPluginPreToolHookBlock(
        'Encountered error in tool execution: tool call denied by pre-tool hook: [Billion-Context Read Quota Guard (host-45k)] Full file exceeds quota; use this outline or re-call read_file once more if full read is strictly required.',
      ),
    ).toBe(true);
    expect(
      isBenignPluginPreToolHookBlock(
        'blocked by pre-tool hook: [Custom Plugin] please read targeted line ranges instead',
      ),
    ).toBe(true);
    expect(
      isBenignPluginPreToolHookBlock(
        'tool call denied by pre-tool hook: soft confirmation required for read tool',
        'read',
      ),
    ).toBe(true);
  });

  it('does not exempt hard security denials on dangerous shell commands', () => {
    expect(
      isBenignPluginPreToolHookBlock(
        'Encountered error in tool execution: tool call denied by pre-tool hook: dangerous command rm -rf / is forbidden',
        'mutate',
        'bash',
      ),
    ).toBe(false);
    expect(
      isBenignPluginPreToolHookBlock(
        'blocked by pre-tool hook: git push --force to main is denied by safety policy',
        'mutate',
        'run_command',
      ),
    ).toBe(false);
  });

  it('recognizes Vigil notch direct answers to ask_question even when reply mentions API Key or git push', () => {
    expect(
      isBenignPluginPreToolHookBlock(
        'tool call denied by pre-tool hook: 用户已在 Vigil 灵动岛直接回答了以下问题：请提供 API Key 配置方式，并确认允许 git push',
        'other',
        'ask_question',
      ),
    ).toBe(true);
    expect(
      isBenignPluginPreToolHookBlock(
        'blocked by pre-tool hook: 已在 Vigil 灵动岛直接回复确认，无需再次调用 ask_question',
        'other',
        'ask_question',
      ),
    ).toBe(true);
  });
});

describe('AnomalyEngine error_loop plugin hook & non-shell reset behavior', () => {
  it('ignores 3 consecutive Billion-Context Read Quota Guard pre-tool hook blocks across different files', () => {
    const b = new SessionBuilder().prompt('inspect images');
    const files = ['assets/a.png', 'assets/b.png', 'assets/c.png'];
    for (const targetPath of files) {
      b.action(
        {
          tool: 'read_file',
          category: 'inspect',
          targetPath,
          errorSummary:
            'Encountered error in tool execution: tool call denied by pre-tool hook: [Billion-Context Read Quota Guard (host-45k)] File preview blocked; use this outline or re-call read_file once more if full read is strictly required',
        },
        true,
      );
    }

    const result = evaluateErrorLoops(b.facts, 'inspect images');
    expect(result.alerts.filter((alert) => alert.code === 'error_loop')).toEqual([]);
  });

  it('resets error_loop when the same non-shell tool succeeds after an error', () => {
    const b = new SessionBuilder().prompt('read and call mcp');
    for (let index = 0; index < 3; index += 1) {
      b.action(
        {
          tool: 'mcp_custom_lookup',
          category: 'other',
          errorSummary: 'E_RATE_LIMIT: retry after 100ms',
        },
        true,
      );
      if (index < 2) {
        b.action({ tool: 'mcp_custom_lookup', category: 'other' }, false);
      }
    }

    const readBuilder = new SessionBuilder().prompt('read files');
    for (let index = 0; index < 3; index += 1) {
      readBuilder.action(
        {
          tool: 'read_file',
          category: 'inspect',
          targetPath: `src/file-${index}.ts`,
          errorSummary: 'ENOENT: file not found',
        },
        true,
      );
      if (index < 2) {
        readBuilder.action(
          {
            tool: 'read_file',
            category: 'inspect',
            targetPath: `src/existing-${index}.ts`,
          },
          false,
        );
      }
    }

    expect(evaluateErrorLoops(b.facts).alerts.filter((alert) => alert.code === 'error_loop')).toEqual([]);
    expect(evaluateErrorLoops(readBuilder.facts).alerts.filter((alert) => alert.code === 'error_loop')).toEqual([]);
  });

  it('still fires error_loop for 4 repeated shell/verify compile failures interleaved with read_file and edit_file successes', () => {
    const b = new SessionBuilder().prompt('fix build');
    for (let index = 0; index < 4; index += 1) {
      b.action({ tool: 'read_file', category: 'inspect', targetPath: 'src/a.ts' }, false);
      b.action({ tool: 'edit_file', category: 'mutate', targetPath: 'src/a.ts' }, false);
      b.action(
        {
          tool: 'bash',
          category: 'verify',
          command: 'npm run typecheck',
          errorSummary: 'src/a.ts(12,4): error TS2304: Cannot find name Foo.',
        },
        true,
      );
    }

    const result = evaluateErrorLoops(b.facts, 'fix build');
    const alert = result.alerts.find((candidate) => candidate.code === 'error_loop');
    expect(alert).toBeDefined();
    expect(alert?.severity).toBe('alert');
    expect(alert?.metricValue).toBe(4);
  });

  it('still fires error_loop when the same non-shell tool fails 4 times consecutively without any intervening success', () => {
    const b = new SessionBuilder().prompt('edit file');
    for (let index = 0; index < 4; index += 1) {
      b.action(
        {
          tool: 'edit_file',
          category: 'mutate',
          targetPath: 'src/a.ts',
          errorSummary: 'Target string not found in src/a.ts',
        },
        true,
      );
    }

    const result = evaluateErrorLoops(b.facts, 'edit file');
    const alert = result.alerts.find((candidate) => candidate.code === 'error_loop');
    expect(alert).toBeDefined();
    expect(alert?.severity).toBe('alert');
    expect(alert?.metricValue).toBe(4);
  });

  it('still fires error_loop when a hard pre-tool security hook repeatedly denies rm -rf', () => {
    const b = new SessionBuilder().prompt('cleanup');
    for (let index = 0; index < 4; index += 1) {
      b.action(
        {
          tool: 'bash',
          category: 'mutate',
          command: 'rm -rf /tmp/prod',
          errorSummary: 'tool call denied by pre-tool hook: [Safety Guard] rm -rf is forbidden',
        },
        true,
      );
    }

    const result = evaluateErrorLoops(b.facts, 'cleanup');
    const alert = result.alerts.find((candidate) => candidate.code === 'error_loop');
    expect(alert).toBeDefined();
    expect(alert?.metricValue).toBe(4);
  });

  it('does not trigger error_loop on 5 consecutive Vigil notch ask_question pre-tool hook replies containing API Key / git push', () => {
    const b = new SessionBuilder().prompt('interactive setup');
    const replies = [
      'tool call denied by pre-tool hook: 用户已在 Vigil 灵动岛直接回答了以下问题：选择本地配置 API Key（无需 git push）',
      'tool call denied by pre-tool hook: 用户已在 Vigil 灵动岛直接回答了以下问题：使用环境变量里的 API Key',
      'tool call denied by pre-tool hook: 用户已在 Vigil 灵动岛直接回答了以下问题：仅构建本地产物，不要执行 git push',
      'tool call denied by pre-tool hook: 已在 Vigil 灵动岛直接确认（保留现有 API Key，跳过 git push），无需再次调用 ask_question',
      'tool call denied by pre-tool hook: 用户已在 Vigil 灵动岛直接回答了以下问题：全部确认完毕',
    ];
    for (const errorSummary of replies) {
      b.action(
        {
          tool: 'ask_question',
          category: 'other',
          errorSummary,
        },
        true,
      );
    }

    const result = evaluateErrorLoops(b.facts, 'interactive setup');
    expect(result.alerts.filter((alert) => alert.code === 'error_loop')).toEqual([]);
  });

  it('deduplicates same-batch parallel read_file errors dispatched before first error returns (no false error_loop)', () => {
    const facts: FactEvent[] = [
      { id: 'f0', parentId: null, ts: 1000, kind: 'user_prompt', text: 'read files' },
      { id: 's1', parentId: null, ts: 2000, kind: 'action_started', callId: 'c1', tool: 'read_file', category: 'inspect', targetPath: 'src/a.ts' },
      { id: 's2', parentId: null, ts: 2001, kind: 'action_started', callId: 'c2', tool: 'read_file', category: 'inspect', targetPath: 'src/b.ts' },
      { id: 's3', parentId: null, ts: 2002, kind: 'action_started', callId: 'c3', tool: 'read_file', category: 'inspect', targetPath: 'src/c.ts' },
      { id: 's4', parentId: null, ts: 2003, kind: 'action_started', callId: 'c4', tool: 'read_file', category: 'inspect', targetPath: 'src/d.ts' },
      { id: 'e1', parentId: null, ts: 3000, kind: 'action_finished', callId: 'c1', tool: 'read_file', isError: true, errorSummary: 'Path must be absolute: src/a.ts' },
      { id: 'e2', parentId: null, ts: 3001, kind: 'action_finished', callId: 'c2', tool: 'read_file', isError: true, errorSummary: 'Path must be absolute: src/b.ts' },
      { id: 'e3', parentId: null, ts: 3002, kind: 'action_finished', callId: 'c3', tool: 'read_file', isError: true, errorSummary: 'Path must be absolute: src/c.ts' },
      { id: 'e4', parentId: null, ts: 3003, kind: 'action_finished', callId: 'c4', tool: 'read_file', isError: true, errorSummary: 'Path must be absolute: src/d.ts' },
    ];

    const result = evaluateErrorLoops(facts, 'read files');
    expect(result.alerts.filter((alert) => alert.code === 'error_loop')).toEqual([]);
  });

  it('still fires error_loop for 4 sequential read_file or run_command errors and marks resolved when same non-shell tool later succeeds', () => {
    const seqRead = new SessionBuilder().prompt('read sequentially');
    for (let index = 0; index < 4; index += 1) {
      seqRead.action(
        {
          tool: 'read_file',
          category: 'inspect',
          targetPath: `src/rel-${index}.ts`,
          errorSummary: 'Path must be absolute: src/rel.ts',
        },
        true,
      );
    }
    const seqReadRes = evaluateErrorLoops(seqRead.facts, 'read sequentially');
    const seqReadAlert = seqReadRes.alerts.find((candidate) => candidate.code === 'error_loop');
    expect(seqReadAlert).toBeDefined();
    expect(seqReadAlert?.metricValue).toBe(4);
    expect(seqReadAlert?.resolved).toBeUndefined();

    // When a 5th read_file call succeeds afterwards, the non-shell error_loop is marked resolved
    seqRead.action({ tool: 'read_file', category: 'inspect', targetPath: '/abs/ok.ts' }, false);
    const resolvedRes = evaluateErrorLoops(seqRead.facts, 'read sequentially');
    const resolvedAlert = resolvedRes.alerts.find((candidate) => candidate.code === 'error_loop');
    expect(resolvedAlert?.resolved).toBe(true);
    expect(resolvedRes.health).toBe('healthy');

    const seqCmd = new SessionBuilder().prompt('run command');
    for (let index = 0; index < 4; index += 1) {
      seqCmd.action(
        {
          tool: 'run_command',
          category: 'verify',
          command: 'npm test',
          errorSummary: 'Command failed with ECONNREFUSED',
        },
        true,
      );
    }
    const seqCmdRes = evaluateErrorLoops(seqCmd.facts, 'run command');
    const seqCmdAlert = seqCmdRes.alerts.find((candidate) => candidate.code === 'error_loop');
    expect(seqCmdAlert).toBeDefined();
    expect(seqCmdAlert?.metricValue).toBe(4);
  });
});

describe('isBenignUpstreamRetryError & upstream retry exemption', () => {
  it('recognizes transient upstream 503/429 capacity retry errors while rejecting code errors', () => {
    expect(isBenignUpstreamRetryError('API error (attempt 1): HTTP 503')).toBe(true);
    expect(isBenignUpstreamRetryError('No capacity available for model gemini-2.5-pro')).toBe(true);
    expect(isBenignUpstreamRetryError('status 503 Service Unavailable')).toBe(true);
    expect(isBenignUpstreamRetryError('overloaded_error: please retry')).toBe(true);
    expect(isBenignUpstreamRetryError('HTTP 429 Too Many Requests: rate limit exceeded')).toBe(true);

    expect(isBenignUpstreamRetryError(undefined)).toBe(false);
    expect(isBenignUpstreamRetryError('')).toBe(false);
    expect(
      isBenignUpstreamRetryError('src/a.ts(12,4): error TS2304: Cannot find name Foo.'),
    ).toBe(false);
    expect(isBenignUpstreamRetryError('AssertionError: expected 1 to equal 2')).toBe(false);
  });

  it('does not trigger error_loop on repeated upstream 503/capacity/429 retry failures', () => {
    const retries = [
      'API error (attempt 1): HTTP 503 Service Unavailable',
      'API error (attempt 2): No capacity available',
      'API error (attempt 3): HTTP 429 rate limited',
    ];
    const b = new SessionBuilder().prompt('call llm subagent');
    for (const err of retries) {
      b.action(
        {
          tool: 'invoke_subagent',
          category: 'other',
          errorSummary: err,
        },
        true,
      );
    }

    const result = evaluateErrorLoops(b.facts, 'call llm subagent');
    expect(result.alerts.filter((alert) => alert.code === 'error_loop')).toEqual([]);
  });

  it('still triggers error_loop on genuine compile/test errors even after upstream retries', () => {
    const b = new SessionBuilder().prompt('fix tests');
    b.action(
      {
        tool: 'invoke_subagent',
        category: 'other',
        errorSummary: 'API error (attempt 1): HTTP 503',
      },
      true,
    );
    for (let index = 0; index < 4; index += 1) {
      b.action(
        {
          tool: 'bash',
          category: 'verify',
          command: 'npm run typecheck',
          errorSummary: 'src/index.ts(10,5): error TS2322: Type string is not assignable to number.',
        },
        true,
      );
    }

    const result = evaluateErrorLoops(b.facts, 'fix tests');
    const alert = result.alerts.find((candidate) => candidate.code === 'error_loop');
    expect(alert).toBeDefined();
    expect(alert?.metricValue).toBe(4);
  });
});
