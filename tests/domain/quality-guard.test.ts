import { describe, expect, it } from 'vitest';

import {
  SessionEngine,
  classifyAction,
  detectFileTechStack,
  detectVerifyCommandStacks,
  evaluateDeliveryReceipt,
  evaluateRuntimeGuardrails,
  extractExplicitPromptScopes,
  formatTechStackName,
  formatTechStackVerifyHint,
  isExemptDocOrConfigPath,
} from '../../src/domain/index.js';
import type { ActionCategory, FactEvent } from '../../src/domain/types.js';

const CWD = '/Users/dev/agentBuild';

class FactBuilder {
  readonly facts: FactEvent[] = [];
  private ts = 1_735_000_000_000;
  private seq = 0;
  private callSeq = 0;

  private nextId(): string {
    this.seq += 1;
    return `f${this.seq}`;
  }

  private nextTs(step = 1_000): number {
    this.ts += step;
    return this.ts;
  }

  meta(cwd = CWD, sessionId = 'sess-qg', agentType = 'pi'): this {
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'session_meta',
      sessionId,
      cwd,
      agentType,
    });
    return this;
  }

  prompt(text: string): this {
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'user_prompt',
      text,
    });
    return this;
  }

  edit(targetPath: string, tool = 'edit'): this {
    this.callSeq += 1;
    const callId = `call-${this.callSeq}`;
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'action_started',
      callId,
      tool,
      category: 'mutate',
      targetPath,
    });
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'action_finished',
      callId,
      tool,
      isError: false,
    });
    return this;
  }

  verify(
    command: string,
    options: { isError?: boolean; outputSummary?: string; errorSummary?: string } = {},
  ): this {
    this.callSeq += 1;
    const callId = `call-${this.callSeq}`;
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'action_started',
      callId,
      tool: 'bash',
      category: classifyAction('bash', { command }),
      command,
    });
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'action_finished',
      callId,
      tool: 'bash',
      isError: options.isError ?? false,
      ...(options.outputSummary === undefined ? {} : { outputSummary: options.outputSummary }),
      ...(options.errorSummary === undefined ? {} : { errorSummary: options.errorSummary }),
    });
    return this;
  }

  action(
    tool: string,
    category: ActionCategory,
    extra: {
      targetPath?: string;
      command?: string;
      isError?: boolean;
      errorSummary?: string;
      errorFingerprint?: string;
      outputSummary?: string;
    } = {},
  ): this {
    this.callSeq += 1;
    const callId = `call-${this.callSeq}`;
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'action_started',
      callId,
      tool,
      category,
      ...(extra.targetPath === undefined ? {} : { targetPath: extra.targetPath }),
      ...(extra.command === undefined ? {} : { command: extra.command }),
    });
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'action_finished',
      callId,
      tool,
      isError: extra.isError ?? false,
      ...(extra.errorSummary === undefined ? {} : { errorSummary: extra.errorSummary }),
      ...(extra.errorFingerprint === undefined ? {} : { errorFingerprint: extra.errorFingerprint }),
      ...(extra.outputSummary === undefined ? {} : { outputSummary: extra.outputSummary }),
    });
    return this;
  }

  finishNote(text = '已完成修改并验证通过'): this {
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'assistant_note',
      text,
      hasThinking: false,
      stopReason: 'stop',
    });
    return this;
  }
}

// ============================================================================
// 1. ActionClassifier: visual / frontend / macOS build & capture scripts
// ============================================================================

describe('classifyAction · 视觉与构建验证命令扩展', () => {
  const verifyCommands = [
    'node scripts/cap.js',
    'node scripts/cap.mjs --url http://localhost:5173',
    './macos/scripts/build-app.sh release',
    'bash scripts/capture.sh',
    './scripts/screenshot.sh',
    'npx vite build',
    'vite build',
    'npx tsc --noEmit',
    'xcodebuild -scheme AgentPulse test',
    'mcak dev',
    'mcak doctor',
    'npx playwright test',
    'playwright test tests/e2e.spec.ts',
    'mrn-verify --page payment',
    'npx mrn-verify',
    'npx vitest run',
    'swift test',
    'swift build',
    'swift scripts/check-architecture.swift',
    './scripts/check-architecture.swift',
    'swift scripts/verify-foo.swift',
    'scripts/check-all.sh',
    'swift run check-arch',
    'swift run my-test',
    'bash Tools/regress.sh',
    'Tools/regress.sh',
    './scripts/verify.sh',
    './scripts/check.sh',
    'sh ci/test.sh',
    'sh ci/run.sh',
    './scripts/build-app.sh',
    './scripts/validate.sh',
    './scripts/regress',
  ];

  for (const command of verifyCommands) {
    it(`将 "${command}" 归类为 verify`, () => {
      expect(classifyAction('bash', { command })).toBe('verify');
    });
  }

  it('不把读文件、删文件、probe 或 git status 误判为 verify', () => {
    expect(classifyAction('read_file', { targetPath: 'scripts/cap.js' })).toBe('inspect');
    expect(classifyAction('bash', { command: 'cat scripts/cap.js' })).toBe('inspect');
    expect(classifyAction('bash', { command: 'rm -rf screenshot.png' })).toBe('mutate');
    expect(classifyAction('bash', { command: 'git status --short' })).toBe('inspect');
    expect(classifyAction('bash', { command: 'node repro.js' })).toBe('probe');
    expect(classifyAction('bash', { command: 'swift repro.swift' })).toBe('probe');
    expect(classifyAction('bash', { command: 'swift run AgentPulse' })).toBe('probe');
    expect(classifyAction('bash', { command: 'bash Tools/repro.sh' })).toBe('probe');
    expect(classifyAction('bash', { command: 'cat ci/run.sh' })).toBe('inspect');
  });

  it('配置与数据语法校验命令归类为 verify，普通查询 jq / plutil -p 仍保持 inspect', () => {
    const syntaxVerifyCmds = [
      'jq empty flow_save_input.json',
      "jq 'empty' config.json",
      "jq -e '.status == \"ok\"' flow_save_input.json",
      'plutil -lint macos/Info.plist',
      'python3 -m json.tool flow_save_input.json',
      'python -m json.tool data.json',
      'xmllint --noout pom.xml',
      'xmllint --schema schema.xsd doc.xml',
      'xmllint --valid doc.xml',
      'yamllint application.yml',
      'actionlint .github/workflows/ci.yml',
      'sqlfluff lint db/schema.sql',
      'buf lint',
      'buf breaking --against .git#branch=main',
      'helm lint charts/app',
      'nginx -t',
      'docker compose config',
      'docker-compose config',
      'bash -n scripts/deploy.sh',
      'sh -n scripts/build.sh',
      'zsh -n scripts/env.zsh',
    ];
    for (const command of syntaxVerifyCmds) {
      expect(classifyAction('bash', { command }), command).toBe('verify');
    }

    const inspectCmds = [
      "jq '.foo' data.json",
      "jq '.empty' data.json",
      'cat big.json | jq .items',
      'plutil -p macos/Info.plist',
    ];
    for (const command of inspectCmds) {
      expect(classifyAction('bash', { command }), command).toBe('inspect');
    }
    expect(classifyAction('bash', { command: 'bash -c "echo ok"' })).not.toBe('verify');
  });
});

// ============================================================================
// 2. Exemption rules
// ============================================================================

describe('isExemptDocOrConfigPath', () => {
  it('豁免纯文档、元数据、锁文件及噪音路径', () => {
    expect(isExemptDocOrConfigPath('README.md')).toBe(true);
    expect(isExemptDocOrConfigPath('/Users/dev/agentBuild/AGENTS.md')).toBe(true);
    expect(isExemptDocOrConfigPath('docs/ARCHITECTURE.md')).toBe(true);
    expect(isExemptDocOrConfigPath('notes.txt')).toBe(true);
    expect(isExemptDocOrConfigPath('package-lock.json')).toBe(true);
    expect(isExemptDocOrConfigPath('pnpm-lock.yaml')).toBe(true);
    expect(isExemptDocOrConfigPath('Package.resolved')).toBe(true);
    expect(isExemptDocOrConfigPath('/tmp/foo.ts')).toBe(true);
    expect(isExemptDocOrConfigPath('/Users/dev/.gemini/scratch/a.ts')).toBe(true);
    expect(isExemptDocOrConfigPath('artifacts/shot.png')).toBe(true);
  });

  it('不豁免源码与可执行配置', () => {
    expect(isExemptDocOrConfigPath('src/domain/types.ts')).toBe(false);
    expect(isExemptDocOrConfigPath('macos/Sources/App.swift')).toBe(false);
    expect(isExemptDocOrConfigPath('package.json')).toBe(false);
    expect(isExemptDocOrConfigPath('project.yml')).toBe(false);
    expect(isExemptDocOrConfigPath('scripts/build-app.sh')).toBe(false);
  });
});

// ============================================================================
// 3. DeliveryReceipt (Strict Post-Last-Mutation QA)
// ============================================================================

describe('evaluateDeliveryReceipt', () => {
  it('源码改动后跑过同栈通过校验 -> verified_pass，带 verifiedStacks 且无 followUpPrompt', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/macos/A.swift`)
      .edit(`${CWD}/macos/B.swift`)
      .edit(`${CWD}/macos/C.swift`)
      .verify('swift test', { isError: false, outputSummary: 'Swift 测试 45/45 通过' })
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('verified_pass');
    expect(receipt.mutatedSourceFiles).toBe(3);
    expect(receipt.summary).toBe('改 3 文件 · Swift 测试 45/45 通过');
    expect(receipt.verifiedStacks).toEqual(['swift']);
    expect(receipt.followUpPrompt).toBeUndefined();
  });

  it('校验通过后又修改源码且未重测 -> unverified_mutation（验证后又改 1 文件未重测）', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/src/a.ts`)
      .verify('npx vitest run', { isError: false, outputSummary: '测试 12 项通过' })
      .edit(`${CWD}/src/b.ts`)
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('unverified_mutation');
    expect(receipt.mutatedSourceFiles).toBe(2);
    expect(receipt.summary).toBe('改 2 文件 · 验证后又改 1 文件未重测');
    expect(receipt.followUpPrompt).toContain('b.ts');
    expect(receipt.followUpPrompt).toContain('重新验证');
  });

  it('修改源码后零校验 -> unverified_mutation（点名具体文件名）', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/src/domain/quality-guard.ts`)
      .edit(`${CWD}/src/domain/work-wave.ts`)
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('unverified_mutation');
    expect(receipt.mutatedSourceFiles).toBe(2);
    expect(receipt.summary).toBe('改 2 文件 · 末次改动后未跑编译/测试');
    expect(receipt.followUpPrompt).toContain('quality-guard.ts');
    expect(receipt.followUpPrompt).toContain('work-wave.ts');
  });

  it('修改源码且末次校验失败 -> failing_exit（带报错摘要的补救指令）', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/src/domain/types.ts`)
      .verify('npm run typecheck', {
        isError: true,
        errorSummary: 'TS2339: Property deliveryReceipt does not exist',
      })
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('failing_exit');
    expect(receipt.mutatedSourceFiles).toBe(1);
    expect(receipt.summary).toContain('改 1 文件 · 末次校验仍失败');
    expect(receipt.followUpPrompt).toContain('types.ts');
    expect(receipt.followUpPrompt).toContain('TS2339');
  });

  it('只改 .md / AGENTS.md / /tmp/foo.ts -> read_only 且仅统计可见非源码改动；纯噪音仍保持空摘要', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/README.md`)
      .edit(`${CWD}/AGENTS.md`)
      .edit('/tmp/foo.ts')
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('read_only');
    expect(receipt.mutatedSourceFiles).toBe(0);
    expect(receipt.mutatedNonCodeFiles).toBe(2);
    expect(receipt.verificationScope).toBe('none');
    expect(receipt.summary).toBe('改 2 数据/文档 · 无需编译验证');
    expect(receipt.followUpPrompt).toBeUndefined();

    const pureNoiseFacts = new FactBuilder().edit('/tmp/foo.ts').facts;
    const pureNoiseReceipt = evaluateDeliveryReceipt({ facts: pureNoiseFacts, cwd: CWD });
    expect(pureNoiseReceipt.verdict).toBe('read_only');
    expect(pureNoiseReceipt.mutatedSourceFiles).toBe(0);
    expect(pureNoiseReceipt.mutatedNonCodeFiles).toBeUndefined();
    expect(pureNoiseReceipt.summary).toBe('');
  });

  it('纯改 flow_save_input.json：DeliveryReceipt 保持 read_only，TurnProjection 不落入 unverified_mutation', () => {
    const builder = new FactBuilder()
      .meta(CWD)
      .prompt('生成输入数据')
      .edit(`${CWD}/flow_save_input.json`)
      .finishNote('已生成 flow_save_input.json');

    const receipt = evaluateDeliveryReceipt({ facts: builder.facts, cwd: CWD });
    expect(receipt.verdict).toBe('read_only');
    expect(receipt.mutatedSourceFiles).toBe(0);
    expect(receipt.mutatedNonCodeFiles).toBe(1);
    expect(receipt.verificationScope).toBe('none');
    expect(receipt.summary).toBe('改 1 数据/文档 · 无需编译验证');

    const engine = new SessionEngine();
    engine.appendAll(builder.facts);
    const turn = engine.getProjection().turns[0]!;
    expect(turn.deliveryReceipt?.verdict).toBe('read_only');
    expect(turn.evidenceLevel).toBe('static_only');
    expect(turn.codeChanges?.[0]?.fileCategory).toBe('data_or_doc');
  });

  it('混合波次与配置波次：准确区分 mutatedSourceFiles / mutatedNonCodeFiles 与 verificationScope', () => {
    const mixedFacts = new FactBuilder()
      .edit(`${CWD}/src/a.ts`)
      .edit(`${CWD}/flow_save_input.json`)
      .facts;
    const mixedReceipt = evaluateDeliveryReceipt({ facts: mixedFacts, cwd: CWD });
    expect(mixedReceipt.verdict).toBe('unverified_mutation');
    expect(mixedReceipt.mutatedSourceFiles).toBe(1);
    expect(mixedReceipt.mutatedNonCodeFiles).toBe(1);
    expect(mixedReceipt.verificationScope).toBe('code');
    expect(mixedReceipt.summary).toBe('改 1 文件 · 末次改动后未跑编译/测试');

    const configOnlyFacts = new FactBuilder().edit(`${CWD}/package.json`).facts;
    const configReceipt = evaluateDeliveryReceipt({ facts: configOnlyFacts, cwd: CWD });
    expect(configReceipt.verdict).toBe('unverified_mutation');
    expect(configReceipt.mutatedSourceFiles).toBe(1);
    expect(configReceipt.verificationScope).toBe('config');
    expect(configReceipt.summary).toBe('改 1 构建/运行配置 · 建议验证生效');
  });

  it('先跑 mvn test 通过后再写 flow_save_input.json：不降级，保持 verified_pass', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/src/Main.java`)
      .verify('mvn test', { isError: false, outputSummary: '校验通过' })
      .edit(`${CWD}/flow_save_input.json`)
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('verified_pass');
    expect(receipt.mutatedSourceFiles).toBe(1);
    expect(receipt.mutatedNonCodeFiles).toBe(1);
    expect(receipt.verificationScope).toBe('code');
    expect(receipt.verifiedStacks).toEqual(['java']);
    expect(receipt.followUpPrompt).toBeUndefined();
  });

  it('跨栈构建配置追踪：改 package.json + App.swift 仅跑 swift test -> 检出 uncoveredStacks: ["ts"]', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/package.json`)
      .edit(`${CWD}/macos/Sources/App.swift`)
      .verify('swift test', { isError: false, outputSummary: '校验通过' })
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('unverified_mutation');
    expect(receipt.mutatedSourceFiles).toBe(2);
    expect(receipt.uncoveredStacks).toEqual(['ts']);
    expect(receipt.verificationScope).toBe('code');
  });

  it('shortVerifyCommandName 为新增配置校验命令生成简洁展示名', () => {
    const cmds: ReadonlyArray<readonly [string, string, string]> = [
      ['macos/Info.plist', 'plutil -lint macos/Info.plist', 'plutil -lint'],
      ['src/a.ts', 'jq empty flow_save_input.json', 'jq'],
      ['src/a.ts', 'yamllint application.yml', 'yamllint'],
      ['src/a.ts', 'xmllint --noout doc.xml', 'xmllint'],
      ['src/a.ts', 'actionlint .github/workflows/ci.yml', 'actionlint'],
      ['src/a.ts', 'buf lint', 'buf lint'],
      ['src/a.ts', 'bash -n scripts/deploy.sh', 'bash -n'],
      ['src/a.ts', 'docker compose config', 'docker compose config'],
      ['src/a.ts', 'helm lint charts/app', 'helm lint'],
    ];
    for (const [target, command, shortName] of cmds) {
      const facts = new FactBuilder()
        .edit(`${CWD}/${target}`)
        .verify(command, { isError: false, outputSummary: '校验通过' })
        .facts;
      const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
      expect(receipt.verdict, command).toBe('verified_pass');
      expect(receipt.summary, command).toBe(`改 1 文件 · ${shortName} 通过`);
    }
  });

  it('源码改动后运行视觉截图或 macOS 构建脚本 -> 识别为 verify 并给出 verified_pass', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [`${CWD}/src/App.tsx`, 'node scripts/cap.js'],
      [`${CWD}/macos/Sources/App.swift`, './macos/scripts/build-app.sh release'],
      [`${CWD}/src/App.tsx`, 'npx vite build'],
    ];
    for (const [filePath, cmd] of cases) {
      const facts = new FactBuilder()
        .edit(filePath)
        .verify(cmd, { isError: false, outputSummary: '构建成功' })
        .facts;
      const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
      expect(receipt.verdict).toBe('verified_pass');
      expect(receipt.mutatedSourceFiles).toBe(1);
      expect(receipt.followUpPrompt).toBeUndefined();
    }
  });

  it('swift 脚本验证（swift scripts/check-architecture.swift）回执显示脚本名，且时间线标签为 check-architecture.swift', () => {
    const builder = new FactBuilder()
      .meta(CWD)
      .prompt('检查架构规则')
      .edit(`${CWD}/macos/Sources/App.swift`)
      .verify('swift scripts/check-architecture.swift', {
        isError: false,
        outputSummary: '校验通过',
      })
      .finishNote('检查通过');

    const receipt = evaluateDeliveryReceipt({ facts: builder.facts, cwd: CWD });
    expect(receipt.verdict).toBe('verified_pass');
    expect(receipt.summary).toBe('改 1 文件 · check-architecture.swift 通过');
    expect(receipt.verifiedStacks).toEqual(['swift']);

    const engine = new SessionEngine();
    engine.appendAll(builder.facts);
    const turn = engine.getProjection().turns[0]!;
    const verifyStep = turn.timeline?.find((step) => step.kind === 'verify');
    expect(verifyStep?.label).toBe('check-architecture.swift');
  });

  it('跨栈覆盖校验：改 TS + Swift 仅跑 npm run typecheck -> 降级 unverified_mutation 并点名 Swift', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/src/domain/work-wave.ts`)
      .edit(`${CWD}/macos/Sources/HotkeyTap.swift`)
      .verify('npm run typecheck', { isError: false, outputSummary: '执行成功' })
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('unverified_mutation');
    expect(receipt.mutatedSourceFiles).toBe(2);
    expect(receipt.uncoveredStacks).toEqual(['swift']);
    expect(receipt.summary).toBe('改 2 文件 · 改动含 Swift，但未跑 Swift/Xcode 校验');
    expect(receipt.followUpPrompt).toContain('HotkeyTap.swift');
    expect(receipt.followUpPrompt).toContain('swift test / xcodebuild');
  });

  it('跨栈覆盖校验：联合命令 npm run typecheck && swift test 覆盖 TS + Swift -> verified_pass', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/src/domain/work-wave.ts`)
      .edit(`${CWD}/macos/Sources/HotkeyTap.swift`)
      .verify('npm run typecheck && swift test', { isError: false, outputSummary: '执行成功' })
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('verified_pass');
    expect(receipt.verifiedStacks).toEqual(['ts', 'swift']);
    expect(receipt.uncoveredStacks).toBeUndefined();
    expect(receipt.followUpPrompt).toBeUndefined();
  });

  it('跨栈覆盖校验：分别在各自末次改动后通过（TS->vitest, Swift->swift test）-> verified_pass', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/src/a.ts`)
      .verify('npx vitest run', { isError: false })
      .edit(`${CWD}/macos/A.swift`)
      .verify('swift test', { isError: false })
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('verified_pass');
    expect(receipt.verifiedStacks).toEqual(['swift']);
  });

  it('跨栈覆盖校验：通用/E2E/中性脚本（cap.js / verify.sh）覆盖全栈；中性配置文件不触发跨栈误报', () => {
    const swiftCap = new FactBuilder()
      .edit(`${CWD}/macos/A.swift`)
      .verify('node scripts/cap.js', { isError: false })
      .facts;
    const capReceipt = evaluateDeliveryReceipt({ facts: swiftCap, cwd: CWD });
    expect(capReceipt.verdict).toBe('verified_pass');
    expect(capReceipt.verifiedStacks).toEqual(['all']);

    const neutralAndTs = new FactBuilder()
      .edit(`${CWD}/package.json`)
      .edit(`${CWD}/src/a.ts`)
      .verify('npm run typecheck', { isError: false })
      .facts;
    expect(evaluateDeliveryReceipt({ facts: neutralAndTs, cwd: CWD }).verdict).toBe(
      'verified_pass',
    );
  });
});

describe('技术栈识别辅助函数', () => {
  it('detectFileTechStack 准确识别语言并忽略中性配置文件', () => {
    expect(detectFileTechStack('src/a.ts')).toBe('ts');
    expect(detectFileTechStack('src/App.tsx')).toBe('ts');
    expect(detectFileTechStack('src/Page.vue')).toBe('ts');
    expect(detectFileTechStack('macos/App.swift')).toBe('swift');
    expect(detectFileTechStack('scripts/tool.py')).toBe('python');
    expect(detectFileTechStack('cmd/main.go')).toBe('go');
    expect(detectFileTechStack('src/lib.rs')).toBe('rust');
    expect(detectFileTechStack('src/Main.java')).toBe('java');
    expect(detectFileTechStack('src/Main.kt')).toBe('java');
    expect(detectFileTechStack('package.json')).toBeUndefined();
    expect(detectFileTechStack('scripts/build.sh')).toBeUndefined();
    expect(detectFileTechStack('Info.plist')).toBeUndefined();
  });

  it('detectVerifyCommandStacks 支持联合命令、单栈命令与通用命令', () => {
    expect(detectVerifyCommandStacks('npm run typecheck && swift test')).toEqual(
      new Set(['ts', 'swift']),
    );
    expect(detectVerifyCommandStacks('pytest && go test ./...')).toEqual(
      new Set(['python', 'go']),
    );
    expect(detectVerifyCommandStacks('cargo test')).toEqual(new Set(['rust']));
    expect(detectVerifyCommandStacks('./gradlew test')).toEqual(new Set(['java']));
    expect(detectVerifyCommandStacks('swift scripts/check-architecture.swift')).toEqual(
      new Set(['swift']),
    );
    expect(detectVerifyCommandStacks('./macos/scripts/build-app.sh release')).toEqual(
      new Set(['swift']),
    );
    expect(detectVerifyCommandStacks('node scripts/cap.js')).toBe('all');
    expect(detectVerifyCommandStacks('npx playwright test')).toBe('all');
    expect(detectVerifyCommandStacks('./scripts/verify.sh')).toBe('all');
    expect(detectVerifyCommandStacks('bash Tools/regress.sh')).toBe('all');
    expect(detectVerifyCommandStacks('sh ci/test.sh')).toBe('all');
    expect(detectVerifyCommandStacks(undefined)).toBe('all');
    expect(formatTechStackName('swift')).toBe('Swift');
    expect(formatTechStackVerifyHint('ts')).toBe('npm run typecheck / vitest');
  });
});

// ============================================================================
// 4. Runtime Guardrails
// ============================================================================

describe('evaluateRuntimeGuardrails', () => {
  it('churn_while_failing：正常迭代（3~4 次修改 + 1~2 次校验失败）不误报；连续修改 ≥ 8 次且 ≥ 3 轮校验失败时触发 amber 静默提示；校验通过后清零', () => {
    const healthyEdits = new FactBuilder()
      .edit(`${CWD}/src/a.ts`)
      .edit(`${CWD}/src/a.ts`)
      .edit(`${CWD}/src/a.ts`)
      .edit(`${CWD}/src/a.ts`)
      .facts;
    expect(
      evaluateRuntimeGuardrails({ facts: healthyEdits, userPrompt: '优化一下逻辑', cwd: CWD }),
    ).toBeUndefined();

    // 正常迭代：新建/修改 + 1 次单测失败 + 修改 2~3 次（共 4 次修改、2 次校验失败）绝不误报
    const normalIteration = new FactBuilder()
      .edit(`${CWD}/src/a.ts`)
      .verify('npm test', { isError: true, errorSummary: 'AssertionError: expected 1 to be 2' })
      .edit(`${CWD}/src/a.ts`)
      .edit(`${CWD}/src/a.ts`)
      .verify('npm test', { isError: true, errorSummary: 'AssertionError: expected 1 to be 3' })
      .edit(`${CWD}/src/a.ts`)
      .facts;
    expect(
      evaluateRuntimeGuardrails({ facts: normalIteration, userPrompt: '修一下测试', cwd: CWD }),
    ).toBeUndefined();

    // 仅 1 次校验失败即使改满 8 次也不触发 churn_while_failing
    const eightEditsOneFail = new FactBuilder()
      .edit(`${CWD}/src/a.ts`)
      .verify('npm test', { isError: true, errorSummary: 'AssertionError: expected 1 to be 2' });
    for (let i = 0; i < 7; i += 1) {
      eightEditsOneFail.edit(`${CWD}/src/a.ts`);
    }
    expect(
      evaluateRuntimeGuardrails({ facts: eightEditsOneFail.facts, userPrompt: '修一下测试', cwd: CWD }),
    ).toBeUndefined();

    // 极端场景：同文件改 ≥ 8 次 + ≥ 3 轮校验失败 -> 温和 amber 提示（proactiveBanner: false）
    const failingChurn = new FactBuilder()
      .edit(`${CWD}/src/a.ts`)
      .verify('npm test', { isError: true, errorSummary: 'AssertionError: step 1' })
      .edit(`${CWD}/src/a.ts`)
      .edit(`${CWD}/src/a.ts`)
      .verify('npm test', { isError: true, errorSummary: 'AssertionError: step 2' })
      .edit(`${CWD}/src/a.ts`)
      .edit(`${CWD}/src/a.ts`)
      .verify('npm test', { isError: true, errorSummary: 'AssertionError: expected 1 to be 2' })
      .edit(`${CWD}/src/a.ts`)
      .edit(`${CWD}/src/a.ts`)
      .edit(`${CWD}/src/a.ts`)
      .facts;
    const alert = evaluateRuntimeGuardrails({
      facts: failingChurn,
      userPrompt: '修一下测试',
      cwd: CWD,
    });
    expect(alert).toBeDefined();
    expect(alert!.code).toBe('churn_while_failing');
    expect(alert!.severity).toBe('amber');
    expect(alert!.proactiveBanner).toBe(false);
    expect(alert!.reason).toContain('a.ts');
    expect(alert!.reason).toContain('8 次');
    expect(alert!.reason).toContain('3 轮');
    expect(alert!.steeringPrompt).toContain('a.ts');
    expect(alert!.steeringPrompt).toContain('AssertionError');

    const recovered = new FactBuilder();
    recovered.facts.push(...failingChurn);
    recovered.verify('npm test', { isError: false, outputSummary: '测试 5 项通过' });
    expect(
      evaluateRuntimeGuardrails({ facts: recovered.facts, userPrompt: '修一下测试', cwd: CWD }),
    ).toBeUndefined();
  });

  it('已停用基于自然语言 prompt 的 explicit_scope_drift：散文含目录名或跨目录修改不再误报', () => {
    expect(
      extractExplicitPromptScopes('用 Node.js 帮我优化一下 pass/fail 状态判断 /plan', CWD),
    ).toEqual([]);

    const proseFacts = new FactBuilder().edit(`${CWD}/macos/Sources/HotkeyTap.swift`).facts;
    expect(
      evaluateRuntimeGuardrails({
        facts: proseFacts,
        userPrompt: 'app/产品的迭代过程中，先看看快捷键监听怎么优化',
        cwd: CWD,
      }),
    ).toBeUndefined();

    const crossDirFacts = new FactBuilder().edit(`${CWD}/macos/Foo.swift`).facts;
    expect(
      evaluateRuntimeGuardrails({
        facts: crossDirFacts,
        userPrompt: '请只修改 src/domain/ 目录',
        cwd: CWD,
      }),
    ).toBeUndefined();
  });

  it('unverified_burst：改 4 文件静默；改 5 个源码文件未验证触发黄灯（proactiveBanner: false）；5 个 .md 豁免；验证后清零', () => {
    const fourFiles = new FactBuilder()
      .edit(`${CWD}/src/f1.ts`)
      .edit(`${CWD}/src/f2.ts`)
      .edit(`${CWD}/src/f3.ts`)
      .edit(`${CWD}/src/f4.ts`)
      .facts;
    expect(
      evaluateRuntimeGuardrails({ facts: fourFiles, userPrompt: '重构模块', cwd: CWD }),
    ).toBeUndefined();

    const fiveFiles = new FactBuilder()
      .edit(`${CWD}/src/f1.ts`)
      .edit(`${CWD}/src/f2.ts`)
      .edit(`${CWD}/src/f3.ts`)
      .edit(`${CWD}/src/f4.ts`)
      .edit(`${CWD}/src/f5.ts`)
      .facts;
    const burst = evaluateRuntimeGuardrails({
      facts: fiveFiles,
      userPrompt: '重构模块',
      cwd: CWD,
    });
    expect(burst).toBeDefined();
    expect(burst!.code).toBe('unverified_burst');
    expect(burst!.severity).toBe('amber');
    expect(burst!.proactiveBanner).toBe(false);
    expect(burst!.reason).toContain('5 个源码文件');
    expect(burst!.steeringPrompt).toContain('f1.ts');

    const fiveDocs = new FactBuilder()
      .edit(`${CWD}/docs/d1.md`)
      .edit(`${CWD}/docs/d2.md`)
      .edit(`${CWD}/docs/d3.md`)
      .edit(`${CWD}/docs/d4.md`)
      .edit(`${CWD}/docs/d5.md`)
      .facts;
    expect(
      evaluateRuntimeGuardrails({ facts: fiveDocs, userPrompt: '补文档', cwd: CWD }),
    ).toBeUndefined();

    const burstThenVerify = new FactBuilder()
      .edit(`${CWD}/src/f1.ts`)
      .edit(`${CWD}/src/f2.ts`)
      .edit(`${CWD}/src/f3.ts`)
      .edit(`${CWD}/src/f4.ts`)
      .edit(`${CWD}/src/f5.ts`)
      .verify('npm run typecheck', { isError: false })
      .facts;
    expect(
      evaluateRuntimeGuardrails({ facts: burstThenVerify, userPrompt: '重构模块', cwd: CWD }),
    ).toBeUndefined();
  });

  it('严格优先级：stalled > error_loop > churn_while_failing > unverified_burst', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/src/f1.ts`)
      .verify('npm test', { isError: true, errorSummary: 'err 1' })
      .edit(`${CWD}/src/f1.ts`)
      .verify('npm test', { isError: true, errorSummary: 'err 2' })
      .edit(`${CWD}/src/f1.ts`)
      .verify('npm test', { isError: true, errorSummary: 'err 3' })
      .edit(`${CWD}/src/f1.ts`)
      .edit(`${CWD}/src/f1.ts`)
      .edit(`${CWD}/src/f1.ts`)
      .edit(`${CWD}/src/f1.ts`)
      .edit(`${CWD}/src/f1.ts`)
      .edit(`${CWD}/src/f2.ts`)
      .edit(`${CWD}/src/f3.ts`)
      .edit(`${CWD}/src/f4.ts`)
      .edit(`${CWD}/src/f5.ts`)
      .facts;

    const topStalled = evaluateRuntimeGuardrails({
      facts,
      userPrompt: '只改 macos/',
      cwd: CWD,
      stalledInfo: { stepLabel: '正在运行 npm test' },
      errorLoopInfo: { count: 3, errorSummary: 'err' },
    });
    expect(topStalled!.code).toBe('stalled');

    const topLoop = evaluateRuntimeGuardrails({
      facts,
      userPrompt: '只改 macos/',
      cwd: CWD,
      errorLoopInfo: { count: 3, errorSummary: 'err' },
    });
    expect(topLoop!.code).toBe('error_loop');

    const topChurn = evaluateRuntimeGuardrails({
      facts,
      userPrompt: '只改 macos/',
      cwd: CWD,
    });
    expect(topChurn!.code).toBe('churn_while_failing');

    const burstFacts = new FactBuilder()
      .edit(`${CWD}/src/f1.ts`)
      .edit(`${CWD}/src/f2.ts`)
      .edit(`${CWD}/src/f3.ts`)
      .edit(`${CWD}/src/f4.ts`)
      .edit(`${CWD}/src/f5.ts`)
      .facts;
    const topBurst = evaluateRuntimeGuardrails({
      facts: burstFacts,
      userPrompt: '只改 macos/',
      cwd: CWD,
    });
    expect(topBurst!.code).toBe('unverified_burst');
  });
});

// ============================================================================
// 5. SessionEngine + TurnProjection Integration
// ============================================================================

describe('SessionEngine · 交付质检单与证据一致性', () => {
  it('校验通过后再次修改源码时，TurnProjection 的 deliveryReceipt 与 evidenceLevel 同步降级为 unverified_mutation', () => {
    const builder = new FactBuilder()
      .meta(CWD)
      .prompt('更新质检引擎')
      .edit(`${CWD}/src/a.ts`)
      .verify('npx vitest run', { isError: false, outputSummary: '测试 10 项通过' })
      .edit(`${CWD}/src/b.ts`)
      .finishNote('已完成');

    const engine = new SessionEngine();
    engine.appendAll(builder.facts);
    const turn = engine.getProjection().turns[0]!;

    expect(turn.deliveryReceipt?.verdict).toBe('unverified_mutation');
    expect(turn.deliveryReceipt?.summary).toBe('改 2 文件 · 验证后又改 1 文件未重测');
    expect(turn.evidenceLevel).toBe('unverified_mutation');
  });

  it('源码修改后执行 node scripts/cap.js 通过，交付质检单为 verified_pass', () => {
    const builder = new FactBuilder()
      .meta(CWD)
      .prompt('修复样式并截图验证')
      .edit(`${CWD}/src/ui.tsx`)
      .verify('node scripts/cap.js', { isError: false, outputSummary: '校验通过' })
      .finishNote('已修复并截图确认');

    const engine = new SessionEngine();
    engine.appendAll(builder.facts);
    const turn = engine.getProjection().turns[0]!;

    expect(turn.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(turn.deliveryReceipt?.mutatedSourceFiles).toBe(1);
    expect(turn.evidenceLevel).toBe('verified_pass');
  });

  it('glance 回归现场：早期 edit_file 触发 error_loop + 第 1 次 regress.sh 失败，修复后第 2 次 bash Tools/regress.sh 通过 -> verified_pass', () => {
    const builder = new FactBuilder()
      .meta(CWD)
      .prompt('修复 DockController 布局与托盘')
      .action('edit_file', 'mutate', {
        targetPath: `${CWD}/Sources/DockController.swift`,
        isError: true,
        errorSummary: 'Target not found in DockController.swift',
        errorFingerprint: 'target not found',
      })
      .action('edit_file', 'mutate', {
        targetPath: `${CWD}/Sources/DockController.swift`,
        isError: true,
        errorSummary: 'Target not found in DockController.swift',
        errorFingerprint: 'target not found',
      })
      .action('edit_file', 'mutate', {
        targetPath: `${CWD}/Sources/DockController.swift`,
        isError: true,
        errorSummary: 'Target not found in DockController.swift',
        errorFingerprint: 'target not found',
      })
      .edit(`${CWD}/Sources/DockController.swift`, 'edit_file')
      .edit(`${CWD}/Sources/Other.swift`, 'edit_file')
      .verify('bash Tools/regress.sh', {
        isError: true,
        errorSummary: 'Argument order mismatch in DockController+LayoutAndTray.swift',
      })
      .edit(`${CWD}/Sources/DockController+LayoutAndTray.swift`, 'edit_file')
      .verify('bash Tools/regress.sh', {
        isError: false,
        outputSummary: 'Swift 测试 161/161 通过',
      })
      .action('bash', 'probe', { command: 'bash Tools/run.sh', isError: false })
      .finishNote('已修复并跑通 regress.sh');

    const engine = new SessionEngine();
    engine.appendAll(builder.facts);
    const turn = engine.getProjection().turns[0]!;

    expect(turn.verifyPassCount).toBe(1);
    expect(turn.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(turn.deliveryReceipt?.summary).toBe('改 3 文件 · Swift 测试 161/161 通过');
    expect(turn.deliveryReceipt?.summary).not.toContain('末次校验仍失败');
    expect(turn.evidenceLevel).toBe('verified_pass');

    // 即使上层仍传入 hasErrorLoop: true，末次校验已通过且无后续失败时也绝不误报 failing_exit
    const forcedLoopReceipt = evaluateDeliveryReceipt({
      facts: builder.facts,
      hasErrorLoop: true,
      cwd: CWD,
    });
    expect(forcedLoopReceipt.verdict).toBe('verified_pass');
    expect(forcedLoopReceipt.summary).toBe('改 3 文件 · Swift 测试 161/161 通过');
  });

  it('带输出特征（Swift 测试 161/161 通过 / Build complete!）的未知脚本在交付质检中识别为 verify', () => {
    const facts = new FactBuilder()
      .edit(`${CWD}/Sources/App.swift`, 'edit_file')
      .action('bash', 'probe', {
        command: 'bash Tools/custom_runner.sh',
        isError: false,
        outputSummary: 'Swift 测试 161/161 通过',
      })
      .facts;

    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt.verdict).toBe('verified_pass');
    expect(receipt.summary).toBe('改 1 文件 · Swift 测试 161/161 通过');
  });

  it('真正未恢复的 error_loop（无后续校验通过）依然正确判为 failing_exit', () => {
    const unrecoveredVerify = new FactBuilder()
      .edit(`${CWD}/Sources/App.swift`, 'edit_file')
      .verify('bash Tools/regress.sh', { isError: true, errorSummary: 'compile error A' })
      .verify('bash Tools/regress.sh', { isError: true, errorSummary: 'compile error A' })
      .verify('bash Tools/regress.sh', { isError: true, errorSummary: 'compile error A' })
      .facts;
    const verifyReceipt = evaluateDeliveryReceipt({
      facts: unrecoveredVerify,
      hasErrorLoop: true,
      cwd: CWD,
    });
    expect(verifyReceipt.verdict).toBe('failing_exit');
    expect(verifyReceipt.summary).toContain('末次校验仍失败');

    const unrecoveredTool = new FactBuilder()
      .edit(`${CWD}/Sources/App.swift`, 'edit_file')
      .action('edit_file', 'mutate', {
        targetPath: `${CWD}/Sources/App.swift`,
        isError: true,
        errorSummary: 'Target not found',
        errorFingerprint: 'target not found',
      })
      .facts;
    const toolReceipt = evaluateDeliveryReceipt({
      facts: unrecoveredTool,
      hasErrorLoop: true,
      cwd: CWD,
    });
    expect(toolReceipt.verdict).toBe('failing_exit');
    expect(toolReceipt.summary).toContain('错误循环未恢复');
    expect(toolReceipt.summary).not.toContain('末次校验仍失败');
  });

  it('沙箱权限受限导致测试失败（无编译/语法错）-> amber unverified_mutation + sandboxBlocked: true', () => {
    const agySandboxNotice =
      'There were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true.';
    const vitestEpermFacts = new FactBuilder()
      .edit(`${CWD}/src/server.ts`)
      .verify('npx vitest run tests/server.test.ts', {
        isError: true,
        errorSummary: `${agySandboxNotice}\nError: connect EPERM 127.0.0.1:8080`,
      })
      .facts;

    const vitestReceipt = evaluateDeliveryReceipt({ facts: vitestEpermFacts, cwd: CWD });
    expect(vitestReceipt.verdict).toBe('unverified_mutation');
    expect(vitestReceipt.sandboxBlocked).toBe(true);
    expect(vitestReceipt.sandboxBlockedCommand).toBe('npx vitest run tests/server.test.ts');
    expect(vitestReceipt.summary).toBe('改 1 文件 · 校验因沙箱受限中断（待放行重跑）');
    expect(vitestReceipt.followUpPrompt).not.toContain('BypassSandbox');
    expect(vitestReceipt.followUpPrompt).toContain('关闭沙箱限制');
    expect(vitestReceipt.followUpPrompt).toContain('npx vitest run tests/server.test.ts');

    // Also test adapter-flagged sandboxBlocked when errorSummary was denoised to a clean runtime error
    const swiftRuntimeBuilder = new FactBuilder().edit(`${CWD}/macos/App.swift`);
    swiftRuntimeBuilder.facts.push(
      {
        id: 'f-sv-1',
        parentId: null,
        ts: 1_735_000_010_000,
        kind: 'action_started',
        callId: 'call-sv-1',
        tool: 'run_command',
        category: 'verify',
        command: 'swift test',
      },
      {
        id: 'f-sv-2',
        parentId: null,
        ts: 1_735_000_012_000,
        kind: 'action_finished',
        callId: 'call-sv-1',
        tool: 'run_command',
        isError: true,
        sandboxBlocked: true,
        errorSummary: 'Command exited with code 1.',
      },
    );
    const swiftReceipt = evaluateDeliveryReceipt({ facts: swiftRuntimeBuilder.facts, cwd: CWD });
    expect(swiftReceipt.verdict).toBe('unverified_mutation');
    expect(swiftReceipt.sandboxBlocked).toBe(true);
    expect(swiftReceipt.sandboxBlockedCommand).toBe('swift test');
  });

  it('stalledInfo 缺失 stepLabel 时输出「当前任务长时间无响应」且不含「已手动中止」', () => {
    const guardrail = evaluateRuntimeGuardrails({
      facts: [],
      userPrompt: '排查问题',
      stalledInfo: {},
    });
    expect(guardrail?.code).toBe('stalled');
    expect(guardrail?.reason).toBe('当前任务长时间无响应');
    expect(guardrail?.reason).not.toContain('当前步骤「当前步骤」');
    expect(guardrail?.steeringPrompt).not.toContain('已手动中止');
  });

  it('即使附带 AGY 沙箱提示，真实 TS/Swift 编译错误仍严格保持红灯 failing_exit', () => {
    const agySandboxNotice =
      'There were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true.';

    const tsCompileFacts = new FactBuilder()
      .edit(`${CWD}/src/a.ts`)
      .verify('npm run typecheck', {
        isError: true,
        errorSummary: `${agySandboxNotice}\nsrc/a.ts(10,5): error TS2304: Cannot find name 'Foo'.`,
      })
      .facts;
    const tsReceipt = evaluateDeliveryReceipt({ facts: tsCompileFacts, cwd: CWD });
    expect(tsReceipt.verdict).toBe('failing_exit');
    expect(tsReceipt.sandboxBlocked).toBeUndefined();

    const swiftCompileFacts = new FactBuilder()
      .edit(`${CWD}/macos/Foo.swift`)
      .verify('swift test', {
        isError: true,
        errorSummary: `${agySandboxNotice}\nmacos/Foo.swift:10:5: error: cannot find 'bar' in scope`,
      })
      .facts;
    const swiftReceipt = evaluateDeliveryReceipt({ facts: swiftCompileFacts, cwd: CWD });
    expect(swiftReceipt.verdict).toBe('failing_exit');
    expect(swiftReceipt.sandboxBlocked).toBeUndefined();
  });
});
