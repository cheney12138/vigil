import { describe, expect, it } from 'vitest';

import {
  buildStalledCommandDiagnosis,
  evaluateCommandSlo,
  extractCommandBaselineKeys,
  extractCommandKey,
  isValidCommandBaselineKey,
} from '../../src/domain/command-slo.js';
import { EpisodeProjector, buildTurnProjections } from '../../src/domain/index.js';
import type { CommandBaselineStats, FactEvent, LifecycleState } from '../../src/domain/types.js';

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

  it('cd /dir && python3 run.py 跳过 cd setup，主命令识别为 script:run.py (T2_script_net)', () => {
    const slo = evaluateCommandSlo('cd /workspace/order-service && python3 run.py', '/workspace/order-service');
    expect(slo.commandKey).toBe('script:run.py');
    expect(slo.displayLabel).toBe('python3 run.py');
    expect(slo.tier).toBe('T2_script_net');
    expect(slo.hardCeilingMs).toBe(240_000);
  });

  it('带前置带参 flag（-s/-pl/-f/-C）的 mvn/mvnw/gradlew/git/cargo 跳过参数值提取真实子命令', () => {
    const mvn = evaluateCommandSlo(
      'source .env && export JAVA_HOME=/jdk && ./mvnw -s settings.xml -pl order-common -am clean test',
      '/workspace/order-service',
    );
    expect(mvn.commandKey).toBe('mvnw test:scoped');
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
    expect(pipedPy.commandKey).toBe('script:check.py');
    expect(pipedPy.tier).toBe('T2_script_net');
  });

  it('extractCommandKey 对纯 setup/mkdir/touch 归入 T0_instant', () => {
    expect(extractCommandKey('cd /workspace/order-service')).toBe('cd');
    expect(evaluateCommandSlo('cd /workspace/order-service', undefined).tier).toBe('T0_instant');
    expect(evaluateCommandSlo('mkdir -p build/out', undefined).tier).toBe('T0_instant');
  });

  it('剥离 shell 裸注释与 heredoc 正文，过滤非命令语法词，不破坏 ${#var}/foo#bar/引号内 #', () => {
    expect(extractCommandKey('# 注释\npytest -q tests/unit')).toBe('pytest');
    expect(extractCommandKey('git status # 勿执行 rm -rf /\necho ok')).toBe('git status');
    expect(extractCommandKey('echo ${#HOME} && echo foo#bar && git commit -m "fix #123"')).toBe(
      'git commit',
    );

    const heredocPy = [
      "python3 - << 'EOF'",
      'import json',
      'def foo():',
      '  return 1',
      'EOF',
    ].join('\n');
    expect(extractCommandKey(heredocPy)).toBe('python3:heredoc');
    expect(evaluateCommandSlo(heredocPy, undefined).tier).toBe('T2_script_net');

    const truncatedHeredocPy = ["python3 - << 'EOF'", 'import json', 'print(123)'].join('\n');
    expect(extractCommandKey(truncatedHeredocPy)).toBe('python3:heredoc');

    expect(extractCommandKey('# only comment')).toBe('shell');
    expect(extractCommandKey('import json\nfor x in items:')).toBe('shell');

    expect(isValidCommandBaselineKey('pytest')).toBe(true);
    expect(isValidCommandBaselineKey('mvn compile')).toBe(true);
    expect(isValidCommandBaselineKey('npm run typecheck')).toBe(true);
    expect(isValidCommandBaselineKey('')).toBe(false);
    expect(isValidCommandBaselineKey('#')).toBe(false);
    expect(isValidCommandBaselineKey('# comment')).toBe(false);
    expect(isValidCommandBaselineKey('import')).toBe(false);
    expect(isValidCommandBaselineKey('for')).toBe(false);
    expect(isValidCommandBaselineKey('123')).toBe(false);
    expect(isValidCommandBaselineKey('.')).toBe(false);
  });

  it('find ... | xargs grep -rn 归因到 find 而非串台报成递归 grep，纯 grep -r 保持原反模式', () => {
    const findXargsCmd = "find . -name '*.ts' | xargs grep -rn foo";
    const findXargsSlo = evaluateCommandSlo(findXargsCmd, '/workspace/order-service');
    expect(findXargsSlo.commandKey).toBe('find');
    expect(findXargsSlo.antiPatterns).not.toContain('unexcluded_recursive_grep');
    expect(findXargsSlo.reasonSummary).toBe('find 递归扫描未排除 node_modules/.git/dist 等大目录');
    const findDiag = buildStalledCommandDiagnosis({
      command: findXargsCmd,
      evaluation: findXargsSlo,
      elapsedMs: 30_000,
    });
    expect(findDiag.diagnosisHeadline).toContain('find');
    expect(findDiag.diagnosisHeadline).not.toContain('递归 grep');

    const findPipeGrepSlo = evaluateCommandSlo(
      "find . -name '*.ts' | grep -rn foo",
      '/workspace/order-service',
    );
    expect(findPipeGrepSlo.commandKey).toBe('find');
    expect(findPipeGrepSlo.antiPatterns).not.toContain('unexcluded_recursive_grep');
    expect(findPipeGrepSlo.reasonSummary).not.toContain('递归 grep');

    const pureGrepSlo = evaluateCommandSlo('grep -rn foo src/', '/workspace/order-service');
    expect(pureGrepSlo.commandKey).toBe('grep');
    expect(pureGrepSlo.antiPatterns).toContain('unexcluded_recursive_grep');
    expect(pureGrepSlo.reasonSummary).toBe('递归 grep 未排除 node_modules/.git/dist 等大目录');
  });

  it('真实链式构建命令（含 F=$(git status | awk) 与 for ... do entryName=$e npx max-app build）识别为 npx max-app build (T3_build_test, 240s)', () => {
    const realBuildCmd = [
      'cd /Users/qianyuchen/work/project/train_mrn_app_grabticket',
      '&& export PATH=/Users/qianyuchen/.nvm/versions/node/v16.20.2/bin:$PATH',
      '&& W=/Users/qianyuchen/multica_workspaces/a1b0b60f-bb9d-45aa-9a0f-df2f61ba264e/49b9b99e/workdir',
      "&& F=$(git status --short | awk '{print $2}' | tr '\\n' ' ');",
      'echo "files: $F";',
      'npx eslint --fix $F >/dev/null 2>&1;',
      'npx eslint $F > $W/lint26.log 2>&1;',
      'echo "ESLINT_EXIT=$?";',
      'grep -E "problems|  error  " $W/lint26.log | head -4;',
      'npx tsc --noEmit -p . > $W/tsc26.log 2>&1;',
      'echo "tsc total=$(grep -c \'error TS\' $W/tsc26.log) (baseline 1152)";',
      'export MAX_TARGET_ENV=mrn;',
      'for e in grabticket-detail traffic-grabticket; do entryName=$e npx max-app build 2>&1 | grep -cE "zip 编译完成" | xargs -I{} echo "$e: {} zips EXIT=${PIPESTATUS[0]}"; done',
    ].join(' ');

    const slo = evaluateCommandSlo(realBuildCmd, '/Users/qianyuchen/work/project/train_mrn_app_grabticket');
    expect(slo.commandKey).toBe('npx max-app build');
    expect(slo.tier).toBe('T3_build_test');
    expect(slo.effectiveTimeoutMs).toBe(240_000);
    expect(slo.exempt).toBe(false);
  });

  it('$(...) 与反引号命令替换不会在内部管道分裂并泄露 status', () => {
    const cmdSubSlo = evaluateCommandSlo(
      "F=$(git status --short | awk '{print $2}') && echo ok",
      '/workspace/order-service',
    );
    expect(cmdSubSlo.commandKey).toBe('echo');
    expect(cmdSubSlo.tier).toBe('T0_instant');

    const backtickSlo = evaluateCommandSlo(
      "F=`git status --short | awk '{print $2}'` && echo ok",
      '/workspace/order-service',
    );
    expect(backtickSlo.commandKey).toBe('echo');
    expect(backtickSlo.tier).toBe('T0_instant');
  });

  it('剥离控制流前缀关键字（if/then/do/else），但孤立语法关键字仍返回 shell', () => {
    const ifThenSlo = evaluateCommandSlo('if test -f a; then cargo build; fi', '/workspace/order-service');
    expect(ifThenSlo.commandKey).toBe('cargo build');
    expect(ifThenSlo.tier).toBe('T3_build_test');

    expect(extractCommandKey('do')).toBe('shell');
    expect(extractCommandKey('done')).toBe('shell');
    expect(extractCommandKey('then')).toBe('shell');
    expect(extractCommandKey('fi')).toBe('shell');
  });

  it('通用 <cli> build/compile 与 npx/pnpx/bunx 构建工具识别为 T3_build_test，保持 npx tsc/eslint/vitest 键名稳定', () => {
    expect(evaluateCommandSlo('mrn build', undefined)).toMatchObject({
      commandKey: 'mrn build',
      tier: 'T3_build_test',
    });
    expect(evaluateCommandSlo('custom-cli compile', undefined)).toMatchObject({
      commandKey: 'custom-cli compile',
      tier: 'T3_build_test',
    });
    expect(evaluateCommandSlo('pnpx max-app build', undefined)).toMatchObject({
      commandKey: 'pnpx max-app build',
      tier: 'T3_build_test',
    });
    expect(evaluateCommandSlo('npx webpack --mode production', undefined)).toMatchObject({
      commandKey: 'npx webpack',
      tier: 'T3_build_test',
    });
    expect(evaluateCommandSlo('bun run build', undefined)).toMatchObject({
      commandKey: 'bun run build',
      tier: 'T3_build_test',
    });
    expect(evaluateCommandSlo('npx tsc --noEmit', undefined)).toMatchObject({
      commandKey: 'npx tsc',
      tier: 'T2_script_net',
    });
    expect(evaluateCommandSlo('npx eslint src/', undefined)).toMatchObject({
      commandKey: 'npx eslint',
      tier: 'T2_script_net',
    });
    expect(evaluateCommandSlo('npx vitest run', undefined)).toMatchObject({
      commandKey: 'npx vitest',
      tier: 'T3_build_test',
    });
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

  it('commandLabel 剥离前置 cd 路径，避免路径中的关键词或脚本后缀干扰命令识别', () => {
    expect(projectSingleRunningTurn('cd /Users/dev/make-app && git status').currentStepLabel).toBe(
      '正在运行 git status',
    );
    expect(projectSingleRunningTurn('cd "/Users/dev/my repo"; pytest -q').currentStepLabel).toBe(
      '正在运行 pytest',
    );
  });

  it('buildStalledCommandDiagnosis 对未识别 shell 命令使用「命令已运行」且不含「已手动中止」', () => {
    const evalShell = evaluateCommandSlo('# only comment', '/workspace/demo');
    const diag = buildStalledCommandDiagnosis({
      command: '# only comment',
      evaluation: evalShell,
      elapsedMs: 45_000,
    });
    expect(diag.diagnosisHeadline).toMatch(/^命令已运行 45s/);
    expect(diag.diagnosisHeadline).not.toContain('shell 已跑');
    expect(diag.steeringPrompt).not.toContain('已手动中止');
  });
});

describe('command-slo · 解释器拆族、通用 CLI 动词、冷启动护栏与反模式压顶', () => {
  it('python3 -c 短内联与 python3 fedo_prepare.py / ./scripts/fedo_prepare.py 彻底分桶隔离且不拿裸 python3 展示「平时 <Xs」', () => {
    const inlineKeys = extractCommandBaselineKeys("python3 -c 'import json; print(1)'");
    expect(inlineKeys).toEqual({
      primaryKey: 'python3:inline',
      displayLabel: 'python3 -c',
    });
    const inlineSlo = evaluateCommandSlo("python3 -c 'import json; print(1)'", undefined);
    expect(inlineSlo.tier).toBe('T0_instant');
    expect(inlineSlo.antiPatterns).toEqual([]);

    const scriptKeys1 = extractCommandBaselineKeys('python3 a/b/fedo_prepare.py --env prod');
    const scriptKeys2 = extractCommandBaselineKeys('./scripts/fedo_prepare.py --env prod');
    expect(scriptKeys1).toEqual({
      primaryKey: 'script:fedo_prepare.py',
      familyKey: 'python3:script',
      displayLabel: 'python3 fedo_prepare.py',
    });
    expect(scriptKeys2).toEqual({
      primaryKey: 'script:fedo_prepare.py',
      familyKey: 'python3:script',
      displayLabel: 'fedo_prepare.py',
    });

    // 遗留 cmd_skeleton 兼容
    expect(extractCommandBaselineKeys('python3 <PATH:.py>')).toEqual({
      primaryKey: 'python3:script',
      displayLabel: 'python3 script',
    });

    // 仅存在裸 python3 与 python3:inline 基线时，新脚本绝不继承裸 python3 基线
    const contaminatedBaselines = new Map<string, CommandBaselineStats>([
      ['python3', { sampleCount: 100, p50Ms: 3_000, p95Ms: 20_000 }],
      ['python3:inline', { sampleCount: 50, p50Ms: 200, p95Ms: 800 }],
    ]);
    const coldScriptSlo = evaluateCommandSlo(
      'python3 scripts/fedo_prepare.py',
      '/workspace/app',
      contaminatedBaselines,
    );
    expect(coldScriptSlo.historicalP95Ms).toBeUndefined();
    expect(coldScriptSlo.exactBaselineP95Ms).toBeUndefined();
    expect(coldScriptSlo.effectiveTimeoutMs).toBe(60_000);
    expect(coldScriptSlo.hardCeilingMs).toBe(240_000);

    // 仅有 familyKey (python3:script) 命中时，严禁回退用于超时计算或渲染「平时 <Xs」
    const familyBaselines = new Map<string, CommandBaselineStats>([
      ...contaminatedBaselines,
      ['python3:script', { sampleCount: 12, p50Ms: 5_000, p95Ms: 20_000 }],
    ]);
    const familySlo = evaluateCommandSlo(
      'python3 scripts/fedo_prepare.py',
      '/workspace/app',
      familyBaselines,
    );
    expect(familySlo.exactBaselineP95Ms).toBeUndefined();
    expect(familySlo.historicalP95Ms).toBeUndefined();
    const familyDiag = buildStalledCommandDiagnosis({
      command: 'python3 scripts/fedo_prepare.py',
      evaluation: familySlo,
      elapsedMs: 68_000,
    });
    expect(familyDiag.diagnosisHeadline).toMatch(/^python3 fedo_prepare\.py 已运行 1m 8s/);
    expect(familyDiag.diagnosisHeadline).not.toContain('平时 <');
    expect(familyDiag.expectedP95Ms).toBeUndefined();

    // 未限定项目作用域的 exact script 基线绝不用于展示「平时 <Xs」
    const unscopedBaselines = new Map<string, CommandBaselineStats>([
      ['script:fedo_prepare.py', { sampleCount: 12, p50Ms: 18_000, p95Ms: 35_000 }],
    ]);
    expect(
      evaluateCommandSlo('python3 scripts/fedo_prepare.py', '/workspace/app', unscopedBaselines)
        .exactBaselineP95Ms,
    ).toBeUndefined();

    // 仅项目作用域 exact script 样本 >= 12 且低方差时才填充 exactBaselineP95Ms 并展示「平时 <Xs」
    const exactBaselines = new Map<string, CommandBaselineStats>([
      ['app::script:fedo_prepare.py', { sampleCount: 12, p50Ms: 18_000, p95Ms: 35_000 }],
    ]);
    const exactSlo = evaluateCommandSlo(
      'python3 scripts/fedo_prepare.py',
      '/workspace/app',
      exactBaselines,
    );
    expect(exactSlo.exactBaselineP95Ms).toBe(35_000);
    const exactDiag = buildStalledCommandDiagnosis({
      command: 'python3 scripts/fedo_prepare.py',
      evaluation: exactSlo,
      elapsedMs: 120_000,
    });
    expect(exactDiag.diagnosisHeadline).toContain('python3 fedo_prepare.py 已运行 2m（平时 <35s）');
    expect(exactDiag.expectedP95Ms).toBe(35_000);
  });

  it('python3 -m 与 uv run 与通用 CLI 动词提取正确拆桶', () => {
    const pyMod = extractCommandBaselineKeys('python3 -m pytest -q tests/');
    expect(pyMod).toEqual({
      primaryKey: 'python3 -m pytest',
      familyKey: 'python3:module',
      displayLabel: 'python3 -m pytest',
    });
    expect(evaluateCommandSlo('python3 -m pytest -q tests/', undefined).tier).toBe('T3_build_test');
    expect(evaluateCommandSlo('python3 -m mypy src/', undefined).tier).toBe('T3_build_test');

    expect(evaluateCommandSlo('uv run pytest -q', undefined)).toMatchObject({
      commandKey: 'uv run pytest',
      tier: 'T3_build_test',
    });
    expect(evaluateCommandSlo('uv run scripts/sync_data.py', undefined)).toMatchObject({
      commandKey: 'script:sync_data.py',
      tier: 'T2_script_net',
    });

    expect(extractCommandBaselineKeys('mtdev dms --app demo')).toEqual({
      primaryKey: 'mtdev dms',
      familyKey: 'mtdev',
      displayLabel: 'mtdev dms',
    });
    expect(extractCommandBaselineKeys('gh pr view 12')).toEqual({
      primaryKey: 'gh pr',
      familyKey: 'gh',
      displayLabel: 'gh pr',
    });
    // 基础文件/搜索工具不抽取位置参数作为动词
    expect(extractCommandKey('ls src')).toBe('ls');
    expect(extractCommandKey('grep pattern src')).toBe('grep');
  });

  it('find . 与 rg -u 标出 broad_dir_unexcluded_scan + H1_unbounded_scan + 零宽限压顶', () => {
    const findDot = evaluateCommandSlo('find . -name "*.ts"', '/workspace/app');
    expect(findDot.antiPatterns).toContain('broad_dir_unexcluded_scan');
    expect(findDot.effectiveTimeoutMs).toBeLessThanOrEqual(25_000);
    expect(findDot.hardCeilingMs).toBe(findDot.effectiveTimeoutMs);
    expect(findDot.hazardClass).toBe('H1_unbounded_scan');
    expect(findDot.allowCpuRunningExtension).toBe(false);
    expect(findDot.allowPassiveNetworkWait).toBe(false);

    const rgUnrestricted = evaluateCommandSlo('rg -uu needle', '/workspace/app');
    expect(rgUnrestricted.antiPatterns).toContain('broad_dir_unexcluded_scan');
    expect(rgUnrestricted.effectiveTimeoutMs).toBeLessThanOrEqual(25_000);
    expect(rgUnrestricted.hazardClass).toBe('H1_unbounded_scan');
    expect(rgUnrestricted.allowCpuRunningExtension).toBe(false);

    const rgNoIgnore = evaluateCommandSlo('rg --no-ignore needle .', '/workspace/app');
    expect(rgNoIgnore.antiPatterns).toContain('broad_dir_unexcluded_scan');

    // 正常 rg 与带 -maxdepth 的 find 不误伤
    const cleanFind = evaluateCommandSlo('find . -maxdepth 2 -name "*.ts"', '/workspace/app');
    expect(cleanFind.antiPatterns).toEqual([]);
    expect(cleanFind.hazardClass).toBe('H0_clean');
    expect(cleanFind.allowCpuRunningExtension).toBe(true);
  });

  it('裸 python3 / node / sqlite3 触发 missing_input_stdin_wait，不误伤 --version 与 -c', () => {
    for (const bareCmd of ['python3', 'python', 'node', 'sqlite3', 'bash', 'sh']) {
      const slo = evaluateCommandSlo(bareCmd, '/workspace/app');
      expect(slo.antiPatterns).toContain('missing_input_stdin_wait');
      expect(slo.effectiveTimeoutMs).toBeLessThanOrEqual(12_000);
      expect(slo.hazardClass).toBe('H2_blocking_hang');
      expect(slo.allowCpuRunningExtension).toBe(false);
      expect(slo.allowPassiveNetworkWait).toBe(false);
    }

    for (const safeCmd of [
      'python3 --version',
      'python3 -V',
      'python3 --help',
      'python3 -h',
      "python3 -c 'print(1)'",
      'node -v',
      'node -e "console.log(1)"',
      'echo "print(1)" | python3',
      'sqlite3 dev.db "SELECT 1"',
    ]) {
      const slo = evaluateCommandSlo(safeCmd, '/workspace/app');
      expect(slo.antiPatterns).not.toContain('missing_input_stdin_wait');
    }
  });
});
