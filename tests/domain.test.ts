import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  AnomalyEngine,
  DEFAULT_ANOMALY_THRESHOLDS,
  EpisodeProjector,
  LifecycleFSM,
  SessionEngine,
  classifyAction,
  normalizeErrorFingerprint,
  verifyAnnotation,
} from '../src/domain/index.js';
import type {
  ActionCategory,
  Episode,
  FactEvent,
  LifecycleState,
  SemanticAnnotation,
} from '../src/domain/index.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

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

  meta(sessionId = 'sess-1', agentType = 'pi', cwd = '/work/proj'): this {
    const ts = this.nextTs();
    this.facts.push({ id: this.nextId(), parentId: null, ts, kind: 'session_meta', sessionId, cwd, agentType });
    return this;
  }

  prompt(text: string): this {
    const ts = this.nextTs();
    this.facts.push({ id: this.nextId(), parentId: null, ts, kind: 'user_prompt', text });
    return this;
  }

  start(options: {
    tool: string;
    category: ActionCategory;
    targetPath?: string;
    readRange?: string;
    command?: string;
  }): string {
    this.callSeq += 1;
    const callId = `call-${this.callSeq}`;
    const ts = this.nextTs();
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts,
      kind: 'action_started',
      callId,
      tool: options.tool,
      category: options.category,
      ...(options.targetPath === undefined ? {} : { targetPath: options.targetPath }),
      ...(options.readRange === undefined ? {} : { readRange: options.readRange }),
      ...(options.command === undefined ? {} : { command: options.command }),
    });
    return callId;
  }

  finish(
    callId: string,
    tool: string,
    isError = false,
    extra: {
      errorSummary?: string;
      errorFingerprint?: string;
      outputSummary?: string;
      durationMs?: number;
      diffLines?: number;
    } = {},
  ): this {
    const ts = this.nextTs();
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts,
      kind: 'action_finished',
      callId,
      tool,
      isError,
      ...extra,
    });
    return this;
  }

  /** Start + finish in one shot. */
  action(
    options: {
      tool: string;
      category: ActionCategory;
      targetPath?: string;
      readRange?: string;
      command?: string;
      errorSummary?: string;
      errorFingerprint?: string;
      outputSummary?: string;
    },
    isError = false,
  ): this {
    const callId = this.start(options);
    return this.finish(callId, options.tool, isError, {
      ...(options.errorSummary === undefined ? {} : { errorSummary: options.errorSummary }),
      ...(options.errorFingerprint === undefined ? {} : { errorFingerprint: options.errorFingerprint }),
      ...(options.outputSummary === undefined ? {} : { outputSummary: options.outputSummary }),
    });
  }

  note(text = 'done', stopReason?: string): this {
    const ts = this.nextTs();
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts,
      kind: 'assistant_note',
      text,
      hasThinking: false,
      ...(stopReason === undefined ? {} : { stopReason }),
    });
    return this;
  }

  compact(): this {
    const ts = this.nextTs();
    this.facts.push({ id: this.nextId(), parentId: null, ts, kind: 'compaction', tokensBefore: 100_000 });
    return this;
  }

  lifecycle(state: LifecycleState): this {
    const ts = this.nextTs();
    this.facts.push({ id: this.nextId(), parentId: null, ts, kind: 'lifecycle', state });
    return this;
  }
}

function project(facts: readonly FactEvent[]): {
  projector: EpisodeProjector;
  episodes: Episode[];
} {
  const projector = new EpisodeProjector();
  for (const fact of facts) {
    projector.apply(fact);
  }
  const episodes = [...projector.getEpisodes()];
  const current = projector.getCurrentEpisode();
  if (current !== undefined) {
    episodes.push(current);
  }
  return { projector, episodes };
}

function episodeFixture(overrides: Partial<Episode> & { id: string }): Episode {
  return {
    turnIndex: 0,
    phase: 'mutating',
    startedAt: 0,
    factIds: [],
    actionCount: 0,
    toolsUsed: {},
    evidenceLevel: 'static_only',
    touchedFiles: [],
    inspectedFiles: [],
    probeCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    mutationCount: 0,
    ruleAlerts: [],
    ...overrides,
  };
}

function annotationFixture(overrides: Partial<SemanticAnnotation> & { id: string }): SemanticAnnotation {
  return {
    targetEpisodeId: 'ep-0-1',
    verdict: 'grounded_progress',
    confidence: 'medium',
    citedFactIds: [],
    verificationStatus: 'pending',
    oneLineSummary: 'summary',
    createdAt: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// classifyAction
// ---------------------------------------------------------------------------

describe('classifyAction', () => {
  const expects: ReadonlyArray<readonly [string, ActionCategory]> = [
    ['read', 'inspect'],
    ['grep', 'inspect'],
    ['find', 'inspect'],
    ['glob', 'inspect'],
    ['ls', 'inspect'],
    ['Glob', 'inspect'],
    ['edit', 'mutate'],
    ['write', 'mutate'],
    ['patch', 'mutate'],
    ['apply_edits', 'mutate'],
    ['apply_patch', 'mutate'],
    ['todo_write', 'other'],
    ['web_search', 'other'],
    ['unknown_tool_xyz', 'other'],
  ];

  for (const [tool, category] of expects) {
    it(`classifies tool ${tool} as ${category}`, () => {
      expect(classifyAction(tool, {})).toBe(category);
    });
  }

  const commandCases: ReadonlyArray<readonly [string, ActionCategory]> = [
    // verify
    ['swift build', 'verify'],
    ['swift test --filter DomainTests', 'verify'],
    ['xcodebuild -scheme AgentPulse test', 'verify'],
    ['cd /Users/q/proj && swift build 2>&1', 'verify'],
    ['export FOO=1 && npm run typecheck', 'verify'],
    ['npm test', 'verify'],
    ['pnpm run lint', 'verify'],
    ['yarn build', 'verify'],
    ['npx tsc --noEmit', 'verify'],
    ['npx vitest run tests/domain.test.ts', 'verify'],
    ['jest --watch=false', 'verify'],
    ['pytest -q', 'verify'],
    ['cargo check', 'verify'],
    ['cargo test', 'verify'],
    ['go test ./...', 'verify'],
    ['go build ./cmd/app', 'verify'],
    ['mvn -q test', 'verify'],
    ['./gradlew build', 'verify'],
    ['eslint src', 'verify'],
    ['ruff check .', 'verify'],
    ['./scripts/check-architecture.sh', 'verify'],
    ['swift scripts/check-architecture.swift', 'verify'],
    ['./scripts/check-architecture.swift', 'verify'],
    ['swift scripts/verify-foo.swift', 'verify'],
    ['scripts/check-all.sh', 'verify'],
    ['swift run my-check', 'verify'],
    ['swift run my-test', 'verify'],
    ['bash scripts/test-history-search.sh', 'verify'],
    ['npm test 2>/dev/null', 'verify'],
    // probe
    ['sample AgentPulse 5 1', 'probe'],
    ['instruments -t "Time Profiler" -p 123', 'probe'],
    ['xctrace record --template "Time Profiler"', 'probe'],
    ['log show --last 5m', 'probe'],
    ['log stream --predicate "process == 1"', 'probe'],
    ['spindump 5 1', 'probe'],
    ['time ./repro.sh', 'probe'],
    ['curl -s http://localhost:8080/health', 'probe'],
    ['node repro.js', 'probe'],
    ['python3 repro.py', 'probe'],
    ['swift repro.swift', 'probe'],
    // mutate
    ['sed -i "" "s/a/b/" src/x.ts', 'mutate'],
    ['rm -rf dist', 'mutate'],
    ['mv a.ts b.ts', 'mutate'],
    ['cp a.ts b.ts', 'mutate'],
    ['mkdir -p src/new', 'mutate'],
    ['touch new.ts', 'mutate'],
    ['git checkout -- .', 'mutate'],
    ['git reset --hard HEAD', 'mutate'],
    ['git apply patch.diff', 'mutate'],
    ['cat src/x.ts > out.txt', 'mutate'],
    ['echo hi | tee log.txt', 'mutate'],
    // inspect
    ['ls -la', 'inspect'],
    ['cat package.json', 'inspect'],
    ['head -20 src/domain/types.ts', 'inspect'],
    ['tail -f app.log', 'inspect'],
    ["sed -n '1,20p' src/domain/types.ts", 'inspect'],
    ['wc -l src/domain/types.ts', 'inspect'],
    ['git status --porcelain', 'inspect'],
    ['git diff --stat', 'inspect'],
    ['git log --oneline | head -5', 'inspect'],
    ['git show HEAD:src/x.ts', 'inspect'],
    ['git branch -a', 'inspect'],
    ['which node', 'inspect'],
    ['echo hi', 'inspect'],
    ['grep -rn "npm test" src', 'inspect'],
    ['rg --files src', 'inspect'],
    ['cat x 2>/dev/null', 'inspect'],
    // other
    ['screenfetch', 'other'],
    ['', 'other'],
  ];

  for (const [command, category] of commandCases) {
    it(`classifies bash ${JSON.stringify(command)} as ${category}`, () => {
      expect(classifyAction('bash', { command })).toBe(category);
    });
  }

  it('reads the command from alternative argument keys', () => {
    expect(classifyAction('shell', { cmd: 'npm test' })).toBe('verify');
    expect(classifyAction('bash', { command: ['npm', 'run', 'build'] })).toBe('verify');
    expect(classifyAction('bash', undefined)).toBe('other');
    expect(classifyAction('', {})).toBe('other');
  });

  it('treats read-only pipelines as inspect but redirect writes as mutate', () => {
    expect(classifyAction('bash', { command: 'git diff | wc -l' })).toBe('inspect');
    expect(classifyAction('bash', { command: 'git diff > review.patch' })).toBe('mutate');
  });

  it('honours the verify > mutate > probe > inspect priority inside one line', () => {
    expect(classifyAction('bash', { command: 'rm -rf dist && npm run build' })).toBe('verify');
    expect(classifyAction('bash', { command: 'sed -i "" s/a/b/ f && node repro.js' })).toBe('mutate');
    expect(classifyAction('bash', { command: 'node repro.js && cat f' })).toBe('probe');
  });
});

// ---------------------------------------------------------------------------
// normalizeErrorFingerprint
// ---------------------------------------------------------------------------

describe('normalizeErrorFingerprint', () => {
  it('collapses the same error from different files and line numbers', () => {
    const a = normalizeErrorFingerprint(
      'Error: Cannot find module "./foo.js"\n    at Object.<anonymous> (/Users/q/proj/src/app/cli.ts:12:5)',
    );
    const b = normalizeErrorFingerprint(
      'error: cannot find module "./foo.js"\n    at Object.<anonymous> (/Users/q/other/lib/x.ts:99:1)',
    );
    expect(a).toBe(b);
    expect(a).toContain('cannot find module');
    expect(a.length).toBeGreaterThan(5);
    expect(a.length).toBeLessThanOrEqual(96);
  });

  it('strips timestamps, uuid, hex addresses and temp paths', () => {
    const withNoise = normalizeErrorFingerprint(
      '2026-01-02T03:04:05.123Z ERROR 0xdeadbeef uuid=8f0e1c2a-1111-2222-3333-444455556666 ENOENT: no such file or directory, open \'/var/folders/ab/cd/T/tmp123/cache.json\'',
    );
    const clean = normalizeErrorFingerprint(
      'ENOENT: no such file or directory, open \'/tmp/zzz/cache.json\'',
    );
    expect(withNoise).toBe(clean);
    expect(withNoise).not.toContain('2026-01-02');
    expect(withNoise).not.toContain('deadbeef');
  });

  it('normalizes numbers so retry counters do not split the fingerprint', () => {
    expect(normalizeErrorFingerprint('Request failed with status 500 after 1234 ms')).toBe(
      normalizeErrorFingerprint('request failed with status 404 after 99 ms'),
    );
  });

  it('keeps genuinely different errors apart', () => {
    const a = normalizeErrorFingerprint('TypeError: x is not a function');
    const b = normalizeErrorFingerprint('SyntaxError: Unexpected token ]');
    expect(a).not.toBe(b);
  });

  it('returns an empty fingerprint for empty input', () => {
    expect(normalizeErrorFingerprint('')).toBe('');
    expect(normalizeErrorFingerprint('   \n  ')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// LifecycleFSM
// ---------------------------------------------------------------------------

describe('LifecycleFSM', () => {
  const event = (kind: string, extra: Record<string, unknown> = {}): FactEvent =>
    ({ id: `${kind}-${Math.random()}`, parentId: null, ts: 1, kind, ...extra }) as unknown as FactEvent;

  it('starts idle', () => {
    expect(new LifecycleFSM().getState()).toBe('idle');
  });

  it('walks prompt -> tool -> thinking', () => {
    const fsm = new LifecycleFSM();
    expect(fsm.apply(event('user_prompt', { text: 'hi' }))).toBe('thinking');
    expect(fsm.apply(event('action_started', { callId: 'c1', tool: 'read', category: 'inspect' }))).toBe(
      'executing_tool',
    );
    expect(fsm.apply(event('action_finished', { callId: 'c1', tool: 'read', isError: false }))).toBe('thinking');
    expect(fsm.getState()).toBe('thinking');
  });

  it('maps assistant_note terminal stop reasons', () => {
    const fsm = new LifecycleFSM();
    fsm.apply(event('user_prompt', { text: 'hi' }));
    expect(fsm.apply(event('assistant_note', { text: 'ok', hasThinking: false, stopReason: 'stop' }))).toBe('idle');
    expect(
      fsm.apply(event('assistant_note', { text: 'boom', hasThinking: false, stopReason: 'error' })),
    ).toBe('aborted');
    expect(
      fsm.apply(event('assistant_note', { text: 'cancel', hasThinking: false, stopReason: 'aborted' })),
    ).toBe('aborted');
  });

  it('keeps state for assistant_note without a terminal stop reason', () => {
    const fsm = new LifecycleFSM();
    fsm.apply(event('user_prompt', { text: 'hi' }));
    fsm.apply(event('action_started', { callId: 'c1', tool: 'read', category: 'inspect' }));
    expect(fsm.apply(event('assistant_note', { text: 'partial', hasThinking: false }))).toBe('executing_tool');
    expect(fsm.apply(event('assistant_note', { text: 'more', hasThinking: true, stopReason: 'length' }))).toBe(
      'executing_tool',
    );
  });

  it('handles compaction and explicit lifecycle facts', () => {
    const fsm = new LifecycleFSM();
    expect(fsm.apply(event('compaction', { tokensBefore: 10 }))).toBe('compacting');
    expect(fsm.apply(event('lifecycle', { state: 'waiting_user' }))).toBe('waiting_user');
    expect(fsm.apply(event('lifecycle', { state: 'stalled' }))).toBe('stalled');
    expect(fsm.apply(event('lifecycle', { state: 'idle' }))).toBe('idle');
  });

  it('ignores facts without liveness meaning and can be reset', () => {
    const fsm = new LifecycleFSM();
    fsm.apply(event('user_prompt', { text: 'hi' }));
    expect(fsm.apply(event('branch_switched', { fromId: 'x' }))).toBe('thinking');
    fsm.reset();
    expect(fsm.getState()).toBe('idle');
  });
});

// ---------------------------------------------------------------------------
// EpisodeProjector
// ---------------------------------------------------------------------------

describe('EpisodeProjector', () => {
  it('slices a turn into exploring -> mutating -> verifying -> recovering -> verifying', () => {
    const b = new SessionBuilder().meta().prompt('fix the failing test');
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/a.ts' });
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/b.ts' });
    b.action({ tool: 'bash', category: 'probe', command: 'node repro.js' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' });
    b.action({ tool: 'bash', category: 'verify', command: 'npx vitest run' }, true);
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' });
    b.action({ tool: 'bash', category: 'verify', command: 'npx vitest run' }, false);

    const { episodes, projector } = project(b.facts);

    expect(episodes.map((episode) => episode.phase)).toEqual([
      'exploring',
      'mutating',
      'verifying',
      'recovering',
      'verifying',
    ]);
    expect(episodes.map((episode) => episode.id)).toEqual([
      'ep-0-1',
      'ep-0-2',
      'ep-0-3',
      'ep-0-4',
      'ep-0-5',
    ]);

    const exploring = episodes[0]!;
    expect(exploring.inspectedFiles).toEqual(['src/a.ts', 'src/b.ts']);
    expect(exploring.probeCount).toBe(1);
    expect(exploring.actionCount).toBe(3);
    expect(exploring.mutationCount).toBe(0);
    expect(exploring.evidenceLevel).toBe('runtime_probed');
    expect(exploring.ruleAlerts).toEqual([]);
    expect(exploring.turnIndex).toBe(0);
    expect(exploring.endedAt).toBeGreaterThan(exploring.startedAt);

    const mutating = episodes[1]!;
    expect(mutating.touchedFiles).toEqual(['src/a.ts']);
    expect(mutating.mutationCount).toBe(1);
    expect(mutating.evidenceLevel).toBe('unverified_mutation');

    const failedVerify = episodes[2]!;
    expect(failedVerify.verifyFailCount).toBe(1);
    expect(failedVerify.verifyPassCount).toBe(0);
    expect(failedVerify.evidenceLevel).toBe('failing_loop');

    const recovering = episodes[3]!;
    expect(recovering.phase).toBe('recovering');
    expect(recovering.mutationCount).toBe(1);
    expect(recovering.evidenceLevel).toBe('unverified_mutation');

    const passingVerify = episodes[4]!;
    expect(passingVerify.verifyPassCount).toBe(1);
    expect(passingVerify.verifyFailCount).toBe(0);
    expect(passingVerify.evidenceLevel).toBe('verified_pass');
    expect(passingVerify.endedAt).toBeUndefined();
    expect(projector.getCurrentEpisode()?.id).toBe('ep-0-5');
  });

  it('classifies a read-only turn as static_only', () => {
    const b = new SessionBuilder().prompt('what does this module do?');
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/domain/types.ts' });
    b.action({ tool: 'grep', category: 'inspect', targetPath: 'src/domain/types.ts' });

    const { episodes } = project(b.facts);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]!.phase).toBe('exploring');
    expect(episodes[0]!.evidenceLevel).toBe('static_only');
    expect(episodes[0]!.probeCount).toBe(0);
  });

  it('keeps inspect inside a mutating episode instead of splitting', () => {
    const b = new SessionBuilder().prompt('patch it');
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' });
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/a.ts' });

    const { episodes } = project(b.facts);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]!.phase).toBe('mutating');
    expect(episodes[0]!.inspectedFiles).toEqual(['src/a.ts']);
    expect(episodes[0]!.actionCount).toBe(2);
  });

  it('marks a runtime probe inside a mutation episode as runtime_probed', () => {
    const b = new SessionBuilder().prompt('patch and measure');
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' });
    b.action({ tool: 'bash', category: 'probe', command: 'sample AgentPulse 5 1' });

    const { episodes } = project(b.facts);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]!.mutationCount).toBe(1);
    expect(episodes[0]!.probeCount).toBe(1);
    expect(episodes[0]!.evidenceLevel).toBe('runtime_probed');
  });

  it('splits turns on user_prompt and tracks the current prompt', () => {
    const b = new SessionBuilder().meta();
    b.prompt('first task');
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/a.ts' });
    const projector = new EpisodeProjector();
    for (const fact of b.facts) {
      projector.apply(fact);
    }
    expect(projector.getCurrentTurnPrompt()).toBe('first task');

    b.prompt('second task');
    const step = projector.apply(b.facts[b.facts.length - 1]!);
    expect(step.closedEpisode?.turnIndex).toBe(0);
    expect(projector.getCurrentTurnPrompt()).toBe('second task');

    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/b.ts' });
    for (const fact of b.facts.slice(-2)) {
      projector.apply(fact);
    }
    expect(projector.getCurrentEpisode()?.turnIndex).toBe(1);
    expect(projector.getEpisodes().map((episode) => episode.turnIndex)).toEqual([0]);
  });

  it('aggregates a deterministic session summary', () => {
    const b = new SessionBuilder().meta();
    b.prompt('one');
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/a.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/b.ts' });
    b.action({ tool: 'bash', category: 'verify', command: 'npm test' }, true);
    b.action({ tool: 'bash', category: 'verify', command: 'npm test' }, false);
    b.action({ tool: 'bash', category: 'probe', command: 'node repro.js' });
    b.prompt('two');
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/a.ts' });
    b.compact();

    const { projector } = project(b.facts);
    const summary = projector.getSummary();

    expect(summary.totalTurns).toBe(2);
    expect(summary.totalFacts).toBe(b.facts.length);
    expect(summary.totalActions).toBe(7);
    expect(summary.totalMutations).toBe(2);
    expect(summary.totalVerifies).toBe(2);
    expect(summary.verifyPassCount).toBe(1);
    expect(summary.verifyFailCount).toBe(1);
    expect(summary.probeCount).toBe(1);
    expect(summary.errorCount).toBe(1);
    expect(summary.compactionCount).toBe(1);
    expect(summary.uniqueTouchedFiles).toEqual(['src/a.ts', 'src/b.ts']);
    expect(summary.durationMs).toBeGreaterThan(0);
    expect(summary.unverifiedMutationsRemaining).toBe(0);
  });

  it('keeps unverified mutations counted until a verify passes', () => {
    const b = new SessionBuilder().prompt('edit only');
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/b.ts' });

    const { projector } = project(b.facts);
    expect(projector.getSummary().unverifiedMutationsRemaining).toBe(2);

    b.action({ tool: 'bash', category: 'verify', command: 'npm test' }, true);
    for (const fact of b.facts.slice(-2)) {
      projector.apply(fact);
    }
    expect(projector.getSummary().unverifiedMutationsRemaining).toBe(2);

    b.action({ tool: 'bash', category: 'verify', command: 'npm test' }, false);
    for (const fact of b.facts.slice(-2)) {
      projector.apply(fact);
    }
    expect(projector.getSummary().unverifiedMutationsRemaining).toBe(0);
  });

  it('reports no current episode before any action', () => {
    const projector = new EpisodeProjector();
    const step = projector.apply({
      id: 'p1',
      parentId: null,
      ts: 10,
      kind: 'user_prompt',
      text: 'hello',
    });
    expect(step.currentEpisode).toBeUndefined();
    expect(step.closedEpisode).toBeUndefined();
    expect(projector.getCurrentEpisode()).toBeUndefined();
    expect(projector.getCurrentTurnPrompt()).toBe('hello');
    expect(projector.getEpisodes()).toEqual([]);
  });

  it('derives categories when an adapter leaves them as other', () => {
    const b = new SessionBuilder().prompt('fallback');
    const callId = b.start({ tool: 'bash', category: 'other', command: 'npm run typecheck' });
    b.finish(callId, 'bash', false);

    const { episodes } = project(b.facts);
    expect(episodes[0]!.phase).toBe('verifying');
    expect(episodes[0]!.verifyPassCount).toBe(1);
    expect(episodes[0]!.evidenceLevel).toBe('verified_pass');
  });

  it('does not leak internal state through returned episodes', () => {
    const b = new SessionBuilder().prompt('mutate');
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' });

    const { projector, episodes } = project(b.facts);
    (episodes[0]!.touchedFiles as string[]).push('hacked.ts');
    expect(projector.getCurrentEpisode()?.touchedFiles).toEqual(['src/a.ts']);
  });
});

// ---------------------------------------------------------------------------
// verifyAnnotation
// ---------------------------------------------------------------------------

describe('verifyAnnotation', () => {
  const b = new SessionBuilder().prompt('fix');
  b.action({ tool: 'read', category: 'inspect', targetPath: 'src/a.ts' });
  b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' });
  const factsById = new Map<string, FactEvent>(b.facts.map((fact) => [fact.id, fact]));
  const { episodes } = project(b.facts);
  const mutatedEpisode = episodes.find((episode) => episode.mutationCount > 0)!;
  const inspectedEpisode = episodes.find((episode) => episode.mutationCount === 0)!;
  const citedFactId = mutatedEpisode.factIds[0]!;

  it('passes degraded_offline through untouched', () => {
    const annotation = annotationFixture({
      id: 'a-degraded',
      verificationStatus: 'degraded_offline',
      citedFactIds: [],
    });
    expect(verifyAnnotation(annotation, factsById, episodes)).toBe(annotation);
  });

  it('rejects annotations without citations', () => {
    const result = verifyAnnotation(
      annotationFixture({ id: 'a-empty', targetEpisodeId: mutatedEpisode.id }),
      factsById,
      episodes,
    );
    expect(result.verificationStatus).toBe('rejected_hallucination');
    expect(result.rejectionReason).toBeTruthy();
  });

  it('rejects annotations citing unknown facts', () => {
    const result = verifyAnnotation(
      annotationFixture({ id: 'a-ghost', citedFactIds: ['fact-does-not-exist'] }),
      factsById,
      episodes,
    );
    expect(result.verificationStatus).toBe('rejected_hallucination');
    expect(result.rejectionReason).toContain('fact-does-not-exist');
  });

  it('rejects grounded_progress on an unverified mutation episode', () => {
    const result = verifyAnnotation(
      annotationFixture({
        id: 'a-ungrounded',
        targetEpisodeId: mutatedEpisode.id,
        citedFactIds: [citedFactId],
        verdict: 'grounded_progress',
      }),
      factsById,
      episodes,
    );
    expect(result.verificationStatus).toBe('rejected_hallucination');
    expect(result.rejectionReason).toContain('grounded_progress');
  });

  it('accepts grounded_progress when the episode has runtime evidence', () => {
    const probed = episodeFixture({ id: 'ep-probed', mutationCount: 1, probeCount: 2 });
    const result = verifyAnnotation(
      annotationFixture({
        id: 'a-probed',
        targetEpisodeId: probed.id,
        citedFactIds: [citedFactId],
        verdict: 'grounded_progress',
      }),
      factsById,
      [probed],
    );
    expect(result.verificationStatus).toBe('accepted');
    expect(result.rejectionReason).toBeUndefined();
  });

  it('accepts non-grounded verdicts when citations resolve', () => {
    const result = verifyAnnotation(
      annotationFixture({
        id: 'a-speculative',
        targetEpisodeId: inspectedEpisode.id,
        citedFactIds: [inspectedEpisode.factIds[0]!],
        verdict: 'speculative_guessing',
      }),
      factsById,
      episodes,
    );
    expect(result.verificationStatus).toBe('accepted');
  });

  it('accepts grounded_progress on a verified episode', () => {
    const verified = episodeFixture({
      id: 'ep-verified',
      mutationCount: 2,
      verifyPassCount: 1,
      evidenceLevel: 'verified_pass',
    });
    const result = verifyAnnotation(
      annotationFixture({
        id: 'a-verified',
        targetEpisodeId: verified.id,
        citedFactIds: [citedFactId],
      }),
      factsById,
      [verified],
    );
    expect(result.verificationStatus).toBe('accepted');
  });
});

// ---------------------------------------------------------------------------
// AnomalyEngine — 5 deterministic L1 rules
// ---------------------------------------------------------------------------

describe('AnomalyEngine thresholds', () => {
  it('exposes the documented defaults', () => {
    expect(DEFAULT_ANOMALY_THRESHOLDS).toEqual({
      unverifiedMutationWatch: 6,
      unverifiedMutationAlert: 12,
      errorLoopAlert: 4,
      fileChurnWatch: 6,
      fileChurnAlert: 10,
      scopeDriftWatchDirs: 3,
      duplicateReadWatch: 3,
    });
  });

  it('accepts partial overrides without losing the rest', () => {
    const engine = new AnomalyEngine({ thresholds: { unverifiedMutationWatch: 2 } });
    expect(engine.getThresholds()).toEqual({
      ...DEFAULT_ANOMALY_THRESHOLDS,
      unverifiedMutationWatch: 2,
    });
  });
});

describe('AnomalyEngine rules', () => {
  it('unverified_mutation_streak raises watch at 6 and alert at 12', () => {
    const watchBuilder = new SessionBuilder().prompt('edit');
    for (let index = 0; index < 6; index += 1) {
      watchBuilder.action({ tool: 'edit', category: 'mutate', targetPath: `src/f${index}.ts` });
    }
    const watchFacts = watchBuilder.facts;
    const watchProjection = project(watchFacts);
    const watchEngine = new AnomalyEngine();
    const watchResult = watchEngine.evaluate({
      sessionId: 's',
      userPrompt: 'edit',
      facts: watchFacts,
      episodes: watchProjection.episodes,
    });
    const watchAlert = watchResult.alerts.find((alert) => alert.code === 'unverified_mutation_streak')!;
    expect(watchAlert.severity).toBe('watch');
    expect(watchAlert.metricValue).toBe(6);
    expect(watchAlert.threshold).toBe(6);
    expect(watchAlert.factIds).toHaveLength(6);
    expect(watchAlert.detail).toContain('校验或测试证据');
    expect(watchAlert.detail).not.toContain('probe / verify');
    expect(watchResult.health).toBe('watch');

    const alertBuilder = new SessionBuilder().prompt('edit');
    for (let index = 0; index < 12; index += 1) {
      alertBuilder.action({ tool: 'edit', category: 'mutate', targetPath: `src/f${index}.ts` });
    }
    const alertFacts = alertBuilder.facts;
    const alertProjection = project(alertFacts);
    const alertEngine = new AnomalyEngine();
    const alertResult = alertEngine.evaluate({
      sessionId: 's',
      userPrompt: 'edit',
      facts: alertFacts,
      episodes: alertProjection.episodes,
    });
    const alert = alertResult.alerts.find((candidate) => candidate.code === 'unverified_mutation_streak')!;
    expect(alert.severity).toBe('alert');
    expect(alert.metricValue).toBe(12);
    expect(alert.threshold).toBe(12);
    expect(alertResult.health).toBe('alert');
  });

  it('resets the mutation streak on probe or verify', () => {
    const b = new SessionBuilder().prompt('edit');
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/b.ts' });
    b.action({ tool: 'bash', category: 'probe', command: 'node repro.js' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/c.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/d.ts' });

    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'edit',
      facts: b.facts,
      episodes,
    });
    expect(result.alerts.filter((alert) => alert.code === 'unverified_mutation_streak')).toEqual([]);
    expect(result.health).toBe('healthy');
  });

  it('error_loop stays silent on 3 identical errors and fires on 4 identical error fingerprints', () => {
    const b = new SessionBuilder().prompt('fix');
    for (let index = 0; index < 3; index += 1) {
      b.action(
        { tool: 'bash', category: 'verify', command: 'npm test', errorSummary: 'Error: boom in (src/a.ts:1:1)' },
        true,
      );
    }
    const threeErrors = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'fix',
      facts: b.facts,
      episodes: project(b.facts).episodes,
    });
    expect(threeErrors.alerts.filter((candidate) => candidate.code === 'error_loop')).toEqual([]);

    b.action(
      { tool: 'bash', category: 'verify', command: 'npm test', errorSummary: 'Error: boom in (src/a.ts:1:1)' },
      true,
    );
    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'fix',
      facts: b.facts,
      episodes,
    });
    const alert = result.alerts.find((candidate) => candidate.code === 'error_loop')!;
    expect(alert.severity).toBe('alert');
    expect(alert.metricValue).toBe(4);
    expect(alert.factIds).toHaveLength(4);
    expect(result.health).toBe('alert');
  });

  it('error_loop ignores 3 different errors and resets after success', () => {
    const b = new SessionBuilder().prompt('fix');
    b.action({ tool: 'bash', category: 'verify', command: 'npm test', errorSummary: 'Error: alpha' }, true);
    b.action({ tool: 'bash', category: 'verify', command: 'npm test', errorSummary: 'Error: beta' }, true);
    b.action({ tool: 'bash', category: 'verify', command: 'npm test', errorSummary: 'Error: gamma' }, true);
    b.action({ tool: 'bash', category: 'verify', command: 'npm test' }, false);
    b.action({ tool: 'bash', category: 'verify', command: 'npm test', errorSummary: 'Error: alpha' }, true);

    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'fix',
      facts: b.facts,
      episodes,
    });
    expect(result.alerts.filter((alert) => alert.code === 'error_loop')).toEqual([]);
  });

  it('error_loop still catches repeated compile failures interleaved with read/edit', () => {
    const b = new SessionBuilder().prompt('fix');
    for (let index = 0; index < 4; index += 1) {
      b.action({ tool: 'read', category: 'inspect', targetPath: 'src/a.ts' }, false);
      b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' }, false);
      b.action(
        { tool: 'bash', category: 'verify', command: 'swift build', errorSummary: 'src/a.ts:12:4: error: cannot find type Foo' },
        true,
      );
    }
    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'fix',
      facts: b.facts,
      episodes,
    });
    const alert = result.alerts.find((candidate) => candidate.code === 'error_loop')!;
    expect(alert.severity).toBe('alert');
    expect(alert.metricValue).toBe(4);
    expect(result.health).toBe('alert');
  });

  it('error_loop extracts real error fingerprint from outputSummary when errorSummary is generic exit code', () => {
    const distinctOutputs = [
      "Sources/A.swift:12:5: error: cannot find type 'Foo' in scope",
      "Sources/B.swift:28:9: error: value of type 'Bar' has no member 'baz'",
      "Sources/C.swift:41:3: error: missing argument for parameter 'id' in call",
      'Tests/FooTests.swift:15:10: error: XCTAssertEqual failed: ("1") is not equal to ("2")',
    ];
    const distinctBuilder = new SessionBuilder().prompt('fix swift tests');
    for (const outputSummary of distinctOutputs) {
      distinctBuilder.action(
        {
          tool: 'bash',
          category: 'verify',
          command: 'swift test',
          errorSummary: 'Command exited with code 1',
          outputSummary,
        },
        true,
      );
    }
    const distinctResult = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'fix swift tests',
      facts: distinctBuilder.facts,
      episodes: project(distinctBuilder.facts).episodes,
    });
    expect(distinctResult.alerts.filter((candidate) => candidate.code === 'error_loop')).toEqual([]);

    const identicalBuilder = new SessionBuilder().prompt('fix swift tests');
    for (let index = 0; index < 4; index += 1) {
      identicalBuilder.action(
        {
          tool: 'bash',
          category: 'verify',
          command: 'swift test',
          errorSummary: 'Command exited with code 1',
          outputSummary: "Sources/A.swift:12:5: error: cannot find type 'Foo' in scope",
        },
        true,
      );
    }
    const identicalResult = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'fix swift tests',
      facts: identicalBuilder.facts,
      episodes: project(identicalBuilder.facts).episodes,
    });
    const alert = identicalResult.alerts.find((candidate) => candidate.code === 'error_loop');
    expect(alert).toBeDefined();
    expect(alert!.metricValue).toBe(4);
    expect(identicalResult.health).toBe('alert');
  });

  it('error_loop ignores benign grep/inspect exit code 1 with no output', () => {
    const b = new SessionBuilder().prompt('search');
    for (let index = 0; index < 4; index += 1) {
      b.action(
        { tool: 'bash', category: 'inspect', command: 'rg missing_symbol src/', errorSummary: '(no output) Command exited with code 1' },
        true,
      );
    }
    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'search',
      facts: b.facts,
      episodes,
    });
    expect(result.alerts.filter((candidate) => candidate.code === 'error_loop')).toEqual([]);
  });

  it('file_churn fires when one file is rewritten 6 times without a green verify', () => {
    const b = new SessionBuilder().prompt('patch');
    for (let index = 0; index < 6; index += 1) {
      b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/domain/engine.ts' });
    }
    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'patch',
      facts: b.facts,
      episodes,
    });
    const alert = result.alerts.find((candidate) => candidate.code === 'file_churn')!;
    expect(alert.severity).toBe('watch');
    expect(alert.metricValue).toBe(6);
    expect(alert.threshold).toBe(6);
    expect(alert.detail).toContain('src/domain/engine.ts');
  });

  it('file_churn escalates to alert at 10 and marks resolved after a passing verify', () => {
    const churn = new SessionBuilder().prompt('patch');
    for (let index = 0; index < 10; index += 1) {
      churn.action({ tool: 'edit', category: 'mutate', targetPath: 'src/engine.ts' });
    }
    const churnProjection = project(churn.facts);
    const churnResult = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'patch',
      facts: churn.facts,
      episodes: churnProjection.episodes,
    });
    const alert = churnResult.alerts.find((candidate) => candidate.code === 'file_churn')!;
    expect(alert.severity).toBe('alert');
    expect(alert.metricValue).toBe(10);
    expect(alert.threshold).toBe(10);
    expect(churnResult.health).toBe('alert');

    const fixed = new SessionBuilder().prompt('patch');
    for (let index = 0; index < 6; index += 1) {
      fixed.action({ tool: 'edit', category: 'mutate', targetPath: 'src/engine.ts' });
    }
    fixed.action({ tool: 'bash', category: 'verify', command: 'npm test' }, false);
    for (let index = 0; index < 3; index += 1) {
      fixed.action({ tool: 'edit', category: 'mutate', targetPath: 'src/engine.ts' });
    }
    const fixedProjection = project(fixed.facts);
    const fixedResult = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'patch',
      facts: fixed.facts,
      episodes: fixedProjection.episodes,
    });
    const retained = fixedResult.alerts.filter((candidate) => candidate.code === 'file_churn');
    expect(retained).toHaveLength(1);
    expect(retained[0]!.metricValue).toBe(6);
    expect(retained[0]!.resolved).toBe(true);
    expect(fixedResult.health).toBe('healthy');
  });

  it('scope_drift fires when writes land in 3 unexplored production directories', () => {
    const b = new SessionBuilder().prompt('patch');
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/domain/types.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/adapters/a.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/app/b.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/infra/c.ts' });

    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'patch',
      facts: b.facts,
      episodes,
    });
    const alert = result.alerts.find((candidate) => candidate.code === 'scope_drift')!;
    expect(alert.severity).toBe('watch');
    expect(alert.metricValue).toBe(3);
    expect(alert.threshold).toBe(3);
  });

  it('scope_drift respects bash inspection paths and exempts test/docs directories', () => {
    const b = new SessionBuilder().prompt('patch');
    b.action({ tool: 'bash', category: 'inspect', command: 'rg foo Sources/UI/Editor' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: '/repo/Sources/UI/Editor/Panel.swift' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: '/repo/tests/panel.test.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: '/repo/docs/notes.md' });

    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'patch',
      facts: b.facts,
      episodes,
    });
    expect(result.alerts.filter((alert) => alert.code === 'scope_drift')).toEqual([]);
  });

  it('scope_drift stays silent when writes stay inside explored directories', () => {
    const b = new SessionBuilder().prompt('patch');
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/domain/types.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/domain/a.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/domain/b.ts' });

    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'patch',
      facts: b.facts,
      episodes,
    });
    expect(result.alerts.filter((alert) => alert.code === 'scope_drift')).toEqual([]);
  });

  it('duplicate_read fires on 3 reads of the same file/range', () => {
    const b = new SessionBuilder().prompt('investigate');
    for (let index = 0; index < 3; index += 1) {
      b.action({ tool: 'read', category: 'inspect', targetPath: 'src/app/cli.ts', readRange: '1:80' });
    }
    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'investigate',
      facts: b.facts,
      episodes,
    });
    const alert = result.alerts.find((candidate) => candidate.code === 'duplicate_read')!;
    expect(alert.severity).toBe('watch');
    expect(alert.metricValue).toBe(3);
    expect(alert.threshold).toBe(3);
  });

  it('duplicate_read differentiates read ranges', () => {
    const b = new SessionBuilder().prompt('investigate');
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/app/cli.ts', readRange: '1:40' });
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/app/cli.ts', readRange: '41:80' });
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/app/cli.ts', readRange: '81:120' });
    const { episodes } = project(b.facts);
    const result = new AnomalyEngine().evaluate({
      sessionId: 's',
      userPrompt: 'investigate',
      facts: b.facts,
      episodes,
    });
    expect(result.alerts.filter((alert) => alert.code === 'duplicate_read')).toEqual([]);
  });
});

describe('AnomalyEngine L2 gate and dedupe', () => {
  const buildAlertedSession = (): { facts: FactEvent[]; episodes: Episode[] } => {
    const b = new SessionBuilder().prompt('patch');
    for (let index = 0; index < 6; index += 1) {
      b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/engine.ts' });
    }
    b.prompt('what happened?');
    const { episodes } = project(b.facts);
    return { facts: b.facts, episodes };
  };

  it('does not duplicate L2 requests across repeated evaluation', () => {
    const { facts, episodes } = buildAlertedSession();
    const engine = new AnomalyEngine();
    const first = engine.evaluate({ sessionId: 's', userPrompt: 'patch', facts, episodes });
    expect(first.triggers.length).toBeGreaterThan(0);
    expect(first.triggers.some((trigger) => trigger.reason === 'alert_review')).toBe(true);
    expect(first.triggers.some((trigger) => trigger.reason === 'episode_closed')).toBe(true);

    const second = engine.evaluate({ sessionId: 's', userPrompt: 'patch', facts, episodes });
    expect(second.triggers).toEqual([]);
    expect(engine.getPendingTriggers()).toEqual(first.triggers);
  });

  it('emits an episode_closed request for every closed episode exactly once', () => {
    const { facts, episodes } = buildAlertedSession();
    const engine = new AnomalyEngine();
    engine.evaluate({ sessionId: 's', userPrompt: 'patch', facts, episodes });
    const closed = episodes.filter((episode) => episode.endedAt !== undefined);
    expect(closed.length).toBeGreaterThan(0);
    const closedTriggers = engine.getPendingTriggers().filter((trigger) => trigger.reason === 'episode_closed');
    expect(closedTriggers.map((trigger) => trigger.episode.id).sort()).toEqual(
      closed.map((episode) => episode.id).sort(),
    );
    for (const trigger of closedTriggers) {
      expect(trigger.sessionId).toBe('s');
      expect(trigger.recentFacts.length).toBeGreaterThan(0);
      expect(trigger.recentFacts.length).toBeLessThanOrEqual(24);
    }
  });

  it('keeps only the highest severity per rule per episode', () => {
    const b = new SessionBuilder().prompt('patch');
    for (let index = 0; index < 6; index += 1) {
      b.action({ tool: 'edit', category: 'mutate', targetPath: `src/f${index}.ts` });
    }
    const firstProjection = project(b.facts);
    const engine = new AnomalyEngine();
    const watch = engine.evaluate({
      sessionId: 's',
      userPrompt: 'patch',
      facts: b.facts,
      episodes: firstProjection.episodes,
    });
    expect(watch.alerts.find((alert) => alert.code === 'unverified_mutation_streak')?.severity).toBe('watch');

    for (let index = 6; index < 12; index += 1) {
      b.action({ tool: 'edit', category: 'mutate', targetPath: `src/f${index}.ts` });
    }
    const secondProjection = project(b.facts);
    const escalated = engine.evaluate({
      sessionId: 's',
      userPrompt: 'patch',
      facts: b.facts,
      episodes: secondProjection.episodes,
    });
    const streakAlerts = escalated.alerts.filter((alert) => alert.code === 'unverified_mutation_streak');
    expect(streakAlerts).toHaveLength(1);
    expect(streakAlerts[0]!.severity).toBe('alert');
    expect(escalated.triggers).toEqual([]);
    const reviews = engine.getPendingTriggers().filter((trigger) => trigger.reason === 'alert_review');
    expect(reviews).toHaveLength(1);
    expect(
      reviews[0]!.alerts.find((alert) => alert.code === 'unverified_mutation_streak')?.severity,
    ).toBe('alert');
  });

  it('gates L2 on health, episode close or explicit request', () => {
    const b = new SessionBuilder().prompt('read');
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/a.ts' });
    const { episodes } = project(b.facts);
    const engine = new AnomalyEngine();
    engine.evaluate({ sessionId: 's', userPrompt: 'read', facts: b.facts, episodes });
    expect(engine.getHealth()).toBe('healthy');
    expect(engine.shouldTriggerL2('alert_review')).toBe(false);
    expect(engine.shouldTriggerL2('episode_closed')).toBe(true);
    expect(engine.shouldTriggerL2('manual_request')).toBe(true);
  });

  it('consumes and resets pending triggers', () => {
    const { facts, episodes } = buildAlertedSession();
    const engine = new AnomalyEngine();
    engine.evaluate({ sessionId: 's', userPrompt: 'patch', facts, episodes });
    expect(engine.consumePendingTriggers().length).toBeGreaterThan(0);
    expect(engine.getPendingTriggers()).toEqual([]);
    engine.reset();
    expect(engine.getAlerts()).toEqual([]);
    expect(engine.getHealth()).toBe('healthy');
  });
});

// ---------------------------------------------------------------------------
// SessionEngine
// ---------------------------------------------------------------------------

describe('SessionEngine', () => {
  const buildRichSession = (): SessionBuilder => {
    const b = new SessionBuilder();
    b.meta('sess-42', 'pi', '/work/agentBuild');
    b.prompt('fix the failing domain test');
    b.action({ tool: 'read', category: 'inspect', targetPath: 'src/domain/types.ts' });
    b.action({ tool: 'bash', category: 'probe', command: 'node repro.js' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/domain/engine.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/domain/engine.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/domain/engine.ts' });
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/domain/engine.ts' });
    b.action({ tool: 'bash', category: 'verify', command: 'npx vitest run tests/domain.test.ts' }, true);
    b.prompt('try again');
    b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/domain/engine.ts' });
    b.action({ tool: 'bash', category: 'verify', command: 'npx vitest run tests/domain.test.ts' }, false);
    b.note('all green', 'stop');
    return b;
  };

  it('projects a full immutable session projection', () => {
    const b = buildRichSession();
    const engine = new SessionEngine();
    engine.appendAll(b.facts);
    const projection = engine.getProjection();

    expect(projection.sessionId).toBe('sess-42');
    expect(projection.agentType).toBe('pi');
    expect(projection.cwd).toBe('/work/agentBuild');
    expect(projection.lifecycleState).toBe('idle');
    expect(projection.currentTurnPrompt).toBe('try again');
    expect(projection.episodes.length).toBeGreaterThan(1);
    expect(projection.summary.totalTurns).toBe(2);
    expect(projection.summary.totalActions).toBe(9);
    expect(projection.summary.totalMutations).toBe(5);
    expect(projection.summary.verifyPassCount).toBe(1);
    expect(projection.summary.verifyFailCount).toBe(1);
    expect(projection.summary.probeCount).toBe(1);
    expect(projection.summary.errorCount).toBe(1);
    expect(projection.summary.uniqueTouchedFiles).toEqual(['src/domain/engine.ts']);
    expect(projection.annotations).toEqual([]);
  });

  it('attaches rule alerts to the episode they belong to', () => {
    const b = buildRichSession();
    const engine = new SessionEngine({ thresholds: { unverifiedMutationWatch: 3, fileChurnWatch: 4 } });
    engine.appendAll(b.facts);
    const projection = engine.getProjection();

    expect(projection.alerts.length).toBeGreaterThan(0);
    for (const episode of projection.episodes) {
      const expected = projection.alerts.filter((alert) => alert.episodeId === episode.id);
      expect(episode.ruleAlerts).toEqual(expected);
    }
    const codes = new Set(projection.alerts.map((alert) => alert.code));
    expect(codes.has('file_churn')).toBe(true);
    expect(codes.has('unverified_mutation_streak')).toBe(true);
    for (const alert of projection.alerts) {
      expect(alert.factIds.length).toBeGreaterThan(0);
      expect(alert.id).toBe(`alert:${alert.code}:${alert.episodeId}`);
      // Passing verify at the end of turn 2 resolves the earlier turn-1 risk alerts.
      expect(alert.resolved).toBe(true);
    }
    expect(projection.health).toBe('healthy');
  });

  it('derives health and pending L2 requests from the ledger alone', () => {
    const b = new SessionBuilder();
    b.meta('sess-42', 'pi', '/work/agentBuild');
    b.prompt('edit without verify');
    for (let index = 0; index < 6; index += 1) {
      b.action({ tool: 'edit', category: 'mutate', targetPath: 'src/domain/engine.ts' });
    }
    b.prompt('follow up');
    const engine = new SessionEngine();
    engine.appendAll(b.facts);
    const projection = engine.getProjection();

    expect(['watch', 'alert']).toContain(projection.health);
    expect(projection.pendingL2Triggers.length).toBeGreaterThan(0);
    expect(projection.pendingL2Triggers.some((trigger) => trigger.reason === 'alert_review')).toBe(true);
    expect(projection.pendingL2Triggers.some((trigger) => trigger.reason === 'episode_closed')).toBe(true);
    for (const trigger of projection.pendingL2Triggers) {
      expect(trigger.sessionId).toBe('sess-42');
      expect(trigger.episode.id).toBe(trigger.episode.id);
      expect(trigger.recentFacts.length).toBeLessThanOrEqual(24);
    }

    const consumed = engine.consumePendingL2Triggers();
    expect(consumed).toEqual(projection.pendingL2Triggers);
    expect(engine.getProjection().pendingL2Triggers).toEqual([]);
  });

  it('recomputes episode ruleAlerts from the given thresholds', () => {
    const b = new SessionBuilder().prompt('patch');
    for (let index = 0; index < 2; index += 1) {
      b.action({ tool: 'edit', category: 'mutate', targetPath: `src/f${index}.ts` });
    }
    const strict = new SessionEngine({ thresholds: { unverifiedMutationWatch: 2 } });
    strict.appendAll(b.facts);
    expect(strict.getProjection().alerts.some((alert) => alert.code === 'unverified_mutation_streak')).toBe(
      true,
    );

    const relaxed = new SessionEngine();
    relaxed.appendAll(b.facts);
    expect(relaxed.getProjection().alerts.some((alert) => alert.code === 'unverified_mutation_streak')).toBe(
      false,
    );
  });

  it('is idempotent for duplicate fact ids and keeps the ledger append-only', () => {
    const b = buildRichSession();
    const engine = new SessionEngine();
    engine.appendAll(b.facts);
    const first = engine.getProjection();

    engine.appendAll(b.facts);
    const second = engine.getProjection();
    expect(second.summary.totalFacts).toBe(first.summary.totalFacts);
    expect(second.summary.totalActions).toBe(first.summary.totalActions);
    expect(second.alerts).toEqual(first.alerts);

    for (const fact of b.facts) {
      expect(engine.getFactById(fact.id)).toBeDefined();
    }
    expect(engine.getFactById('missing-fact')).toBeUndefined();
  });

  it('returns stable projections across repeated reads', () => {
    const engine = new SessionEngine();
    engine.appendAll(buildRichSession().facts);
    const first = engine.getProjection();
    const second = engine.getProjection();
    expect(second).toEqual(first);
  });

  it('works incrementally one fact at a time', () => {
    const b = buildRichSession();
    const incremental = new SessionEngine();
    for (const fact of b.facts) {
      incremental.append(fact);
    }
    const batched = new SessionEngine();
    batched.appendAll(b.facts);

    expect(incremental.getProjection()).toEqual(batched.getProjection());
  });

  it('verifies annotations against the ledger and keeps them in the projection', () => {
    const b = buildRichSession();
    const engine = new SessionEngine();
    engine.appendAll(b.facts);

    const projection = engine.getProjection();
    const verifiedEpisode = projection.episodes.find((episode) => episode.verifyPassCount > 0)!;
    const mutatedEpisode = projection.episodes.find(
      (episode) => episode.mutationCount > 0 && episode.verifyPassCount === 0 && episode.probeCount === 0,
    )!;

    const accepted = engine.attachAnnotation(
      annotationFixture({
        id: 'a-ok',
        targetEpisodeId: verifiedEpisode.id,
        citedFactIds: [verifiedEpisode.factIds[0]!],
        verdict: 'grounded_progress',
      }),
    );
    expect(accepted.verificationStatus).toBe('accepted');

    const rejected = engine.attachAnnotation(
      annotationFixture({
        id: 'a-bad',
        targetEpisodeId: mutatedEpisode.id,
        citedFactIds: [mutatedEpisode.factIds[0]!],
        verdict: 'grounded_progress',
      }),
    );
    expect(rejected.verificationStatus).toBe('rejected_hallucination');
    expect(rejected.rejectionReason).toBeTruthy();

    const ghost = engine.attachAnnotation(
      annotationFixture({
        id: 'a-ghost',
        targetEpisodeId: verifiedEpisode.id,
        citedFactIds: ['nope'],
      }),
    );
    expect(ghost.verificationStatus).toBe('rejected_hallucination');

    const offline = engine.attachAnnotation(
      annotationFixture({ id: 'a-offline', verificationStatus: 'degraded_offline', citedFactIds: [] }),
    );
    expect(offline.verificationStatus).toBe('degraded_offline');

    const after = engine.getProjection();
    expect(after.annotations.map((annotation) => annotation.id)).toEqual([
      'a-ok',
      'a-bad',
      'a-ghost',
      'a-offline',
    ]);
    expect(after.annotations.find((annotation) => annotation.id === 'a-ok')?.verificationStatus).toBe('accepted');

    // Re-attaching the same annotation id replaces instead of duplicating.
    engine.attachAnnotation(
      annotationFixture({
        id: 'a-ok',
        targetEpisodeId: verifiedEpisode.id,
        citedFactIds: [verifiedEpisode.factIds[0]!],
        verificationStatus: 'degraded_offline',
      }),
    );
    expect(engine.getProjection().annotations).toHaveLength(4);
  });

  it('never lets an annotation mutate Layer 1 or Layer 2', () => {
    const b = buildRichSession();
    const engine = new SessionEngine();
    engine.appendAll(b.facts);
    const before = engine.getProjection();

    const target = before.episodes[0]!;
    engine.attachAnnotation(
      annotationFixture({
        id: 'a-l2',
        targetEpisodeId: target.id,
        citedFactIds: [target.factIds[0]!],
        verdict: 'stuck_loop',
      }),
    );

    const after = engine.getProjection();
    expect(after.episodes).toEqual(before.episodes);
    expect(after.alerts).toEqual(before.alerts);
    expect(after.summary).toEqual(before.summary);
    expect(after.health).toBe(before.health);
  });

  it('starts from an empty, healthy projection and can be reset', () => {
    const engine = new SessionEngine();
    const empty = engine.getProjection();
    expect(empty.sessionId).toBe('unknown-session');
    expect(empty.health).toBe('healthy');
    expect(empty.lifecycleState).toBe('idle');
    expect(empty.episodes).toEqual([]);
    expect(empty.summary.totalFacts).toBe(0);

    engine.appendAll(buildRichSession().facts);
    expect(engine.getProjection().episodes.length).toBeGreaterThan(0);

    engine.reset();
    expect(engine.getProjection()).toEqual(empty);
    expect(engine.getFactById('f1')).toBeUndefined();
  });

  it('ignores malformed events instead of corrupting the ledger', () => {
    const engine = new SessionEngine();
    engine.append({ id: '', parentId: null, ts: 1, kind: 'user_prompt', text: 'x' });
    engine.append(null as unknown as FactEvent);
    expect(engine.getProjection().summary.totalFacts).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Architecture guard: the domain kernel must stay pure
// ---------------------------------------------------------------------------

describe('domain purity', () => {
  const domainDir = new URL('../src/domain/', import.meta.url).pathname;

  it('imports no Node I/O, adapters or app code', () => {
    for (const entry of readdirSync(domainDir)) {
      if (!entry.endsWith('.ts')) {
        continue;
      }
      const source = readFileSync(join(domainDir, entry), 'utf8');
      expect(source, `${entry} must not import node builtins`).not.toMatch(/from\s+'node:/);
      expect(source, `${entry} must not require()`).not.toMatch(/\brequire\s*\(/);
      expect(source, `${entry} must not import adapters`).not.toMatch(/from\s+'\.\.\/adapters/);
      expect(source, `${entry} must not import app code`).not.toMatch(/from\s+'\.\.\/app/);
      expect(source, `${entry} must not import the SDK`).not.toMatch(/from\s+'@[^']*'/);
    }
  });

  it('uses .js extensions on every relative import', () => {
    for (const entry of readdirSync(domainDir)) {
      if (!entry.endsWith('.ts')) {
        continue;
      }
      const source = readFileSync(join(domainDir, entry), 'utf8');
      const specs = [...source.matchAll(/from\s+'(\.\.?\/[^']+)'/g)].map((match) => match[1]!);
      for (const spec of specs) {
        expect(spec.endsWith('.js'), `${entry} -> ${spec}`).toBe(true);
      }
    }
  });
});
