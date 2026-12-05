import { describe, expect, it } from 'vitest';

import { evaluateCommandSlo, extractCommandKey } from '../../src/domain/command-slo.js';
import { EpisodeProjector, buildTurnProjections } from '../../src/domain/index.js';
import type { FactEvent, LifecycleState } from '../../src/domain/types.js';

const TS = 1_735_000_000_000;
const MVN_PIPELINE_CMD =
  'cd /workspace/order-service && mvn -q -o compile -pl order-common,order-biz -am -DskipTests 2>&1 | grep -E "ERROR|error:" | head -10; echo "exit=${PIPESTATUS[0]}"';

function projectSingleRunningTurn(command: string): ReturnType<typeof buildTurnProjections>[number] {
  const facts: FactEvent[] = [
    {
      id: 'f1',
      parentId: null,
      ts: TS,
      kind: 'session_meta',
      sessionId: 'sess-slo',
      cwd: '/workspace/order-service',
      agentType: 'pi',
    },
    {
      id: 'f2',
      parentId: 'f1',
      ts: TS + 100,
      kind: 'user_prompt',
      text: '编译工程并查看报错',
    },
    {
      id: 'f3',
      parentId: 'f2',
      ts: TS + 200,
      kind: 'action_started',
      callId: 'call-1',
      tool: 'bash',
      category: 'verify',
      command,
    },
    {
      id: 'f4',
      parentId: 'f3',
      ts: TS + 300,
      kind: 'lifecycle',
      state: 'executing_tool',
    },
  ];
  const projector = new EpisodeProjector();
  for (const fact of facts) {
    projector.apply(fact);
  }
  const current = projector.getCurrentEpisode();
  const episodes = [...projector.getEpisodes(), ...(current === undefined ? [] : [current])];
  const turns = buildTurnProjections(episodes, projector.getTurnPrompts(), [], 'executing_tool' as LifecycleState, {
    facts,
    cwd: '/workspace/order-service',
  });
  return turns[0]!;
}

describe('command-slo · 复合长命令识别与分级', () => {
  it('cd + mvn -q -o compile + 管道 grep/head + echo 必须识别为 mvn compile (T3_build_test)', () => {
    const slo = evaluateCommandSlo(MVN_PIPELINE_CMD, '/workspace/order-service');
    expect(slo.commandKey).toBe('mvn compile');
    expect(slo.tier).toBe('T3_build_test');
    expect(slo.exempt).toBe(false);
    expect(slo.antiPatterns).toEqual([]);
  });

  it('cd /dir && python3 run.py 跳过 cd setup，主命令识别为 python3 (T2_script_net)', () => {
    const slo = evaluateCommandSlo('cd /workspace/order-service && python3 run.py', '/workspace/order-service');
    expect(slo.commandKey).toBe('python3');
    expect(slo.tier).toBe('T2_script_net');
  });

  it('带前置带参 flag（-s/-pl/-f/-C）的 mvn/mvnw/gradlew/git/cargo 跳过参数值提取真实子命令', () => {
    const mvn = evaluateCommandSlo(
      'source .env && export JAVA_HOME=/jdk && ./mvnw -s settings.xml -pl order-common -am clean test',
      '/workspace/order-service',
    );
    expect(mvn.commandKey).toBe('mvnw test');
    expect(mvn.tier).toBe('T3_build_test');

    const gradle = evaluateCommandSlo(
      '. ./env.sh && ./gradlew -p subproject clean build --no-daemon',
      '/workspace/order-service',
    );
    expect(gradle.commandKey).toBe('gradlew build');
    expect(gradle.tier).toBe('T3_build_test');

    const git = evaluateCommandSlo('git -C /workspace/order-service status', '/workspace/order-service');
    expect(git.commandKey).toBe('git status');
    expect(git.tier).toBe('T0_instant');

    const cargo = evaluateCommandSlo(
      'cargo -q --manifest-path app/Cargo.toml build',
      '/workspace/order-service',
    );
    expect(cargo.commandKey).toBe('cargo build');
    expect(cargo.tier).toBe('T3_build_test');
  });

  it('mvn spring-boot:run 与 gradle bootRun 豁免为 T4_daemon_wait', () => {
    const mvnRun = evaluateCommandSlo('mvn -pl app spring-boot:run', '/workspace/order-service');
    expect(mvnRun.commandKey).toBe('mvn spring-boot:run');
    expect(mvnRun.tier).toBe('T4_daemon_wait');
    expect(mvnRun.exempt).toBe(true);

    const gradleRun = evaluateCommandSlo('./gradlew bootRun', '/workspace/order-service');
    expect(gradleRun.commandKey).toBe('gradlew bootrun');
    expect(gradleRun.tier).toBe('T4_daemon_wait');
    expect(gradleRun.exempt).toBe(true);
  });

  it('管道下游非递归 grep/rg/awk/sed 视为流式过滤 sink，不抢占上游主命令', () => {
    const pipedCat = evaluateCommandSlo(
      'cd /workspace/order-service && cat app.log | grep -E "ERROR|WARN" | head -20',
      '/workspace/order-service',
    );
    expect(pipedCat.commandKey).toBe('cat');
    expect(pipedCat.tier).toBe('T0_instant');

    const pipedPy = evaluateCommandSlo(
      'python3 check.py | rg ERROR | sed -n "1,5p"',
      '/workspace/order-service',
    );
    expect(pipedPy.commandKey).toBe('python3');
    expect(pipedPy.tier).toBe('T2_script_net');
  });

  it('extractCommandKey 对纯 setup/mkdir/touch 归入 T0_instant', () => {
    expect(extractCommandKey('cd /workspace/order-service')).toBe('cd');
    expect(evaluateCommandSlo('cd /workspace/order-service', undefined).tier).toBe('T0_instant');
    expect(evaluateCommandSlo('mkdir -p build/out', undefined).tier).toBe('T0_instant');
  });
});

describe('TurnProjector · 运行中命令标签精简展示', () => {
  it('复合 Maven 长命令时间线显示「正在运行 mvn compile」，绝不显示「正在运行 mvn -q」', () => {
    const turn = projectSingleRunningTurn(MVN_PIPELINE_CMD);
    const timeline = turn.timeline ?? [];
    expect(timeline.at(-1)?.label).toBe('正在运行 mvn compile');
    expect(turn.currentStepLabel).toBe('正在运行 mvn compile');
  });

  it('带 flag 的 cargo/go 与脚本/包管理器命令均准确提取标签', () => {
    expect(projectSingleRunningTurn('cd /repo && cargo -q build').currentStepLabel).toBe(
      '正在运行 cargo build',
    );
    expect(projectSingleRunningTurn('cd /repo && go test ./...').currentStepLabel).toBe(
      '正在运行 go test',
    );
    expect(projectSingleRunningTurn('cd /repo && ./macos/scripts/build-app.sh release').currentStepLabel).toBe(
      '正在运行 build-app.sh',
    );
    expect(projectSingleRunningTurn('cd /repo && npm --prefix web run build').currentStepLabel).toBe(
      '正在运行 npm run build',
    );
  });
});
