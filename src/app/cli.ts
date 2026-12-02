import { fileURLToPath } from 'node:url';
import { resolve as resolvePath, join as joinPath } from 'node:path';
import { homedir } from 'node:os';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';

import { SessionEngine, classifyAction, normalizeErrorFingerprint } from '../domain/index.js';
import { defaultAntigravityRoot } from '../adapters/antigravity/index.js';
import { AntigravityLiveTailer } from '../adapters/antigravity/live-tailer.js';
import { CompositeLiveIngestion } from '../adapters/composite-ingestion.js';
import { PiJsonlAdapter } from '../adapters/pi-jsonl/index.js';
import { PiLiveTailer } from '../adapters/pi-jsonl/live-tailer.js';
import {
  UnixSocketServer,
  UnixSocketClient,
  defaultSocketPath,
} from '../adapters/ipc/index.js';
import {
  FileSemanticCache,
  JsonlUsageLedger,
  NoOpDiagnoserAdapter,
  OpenAICompatibleDiagnoserAdapter,
  buildTurnCacheKey,
  defaultPulseStateDir,
  resolveLlmConfig,
} from '../adapters/diagnoser/index.js';
import { GitGroundTruthAdapter } from '../adapters/git-ground-truth/index.js';
import { FsPolicyEvaluator } from '../adapters/policy/fs-policy-loader.js';
import { SqliteTrapMemoryAdapter } from '../adapters/smartflow/trap-memory.js';
import { SqliteCommandBaselinesAdapter } from '../adapters/smartflow/command-baselines.js';
import { SqliteAssetWorkbenchAdapter } from '../adapters/smartflow/asset-workbench.js';
import { MacOsProcessProbeAdapter } from '../adapters/process-probe/index.js';
import {
  FileTraceRecorder,
  defaultTraceLogDir,
  readRecentTraceEntries,
  type TraceEntry,
} from '../adapters/trace-recorder/index.js';
import type {
  IpcServerMessage,
  LiveIngestionPort,
  LiveSessionSnapshot,
  SemanticCachePort,
  SemanticDiagnoserPort,
  UsageLedgerPort,
} from '../ports/index.js';
import { handleAgyPreToolUse, installAgyHook } from './agy-hook.js';
import { runGoldenEval, formatGoldenEvalReport } from './golden-eval.js';
import { DEFAULT_LAUNCH_AGENT_LOG_PATH, installLaunchAgent } from './launch-agent.js';
import { SmartFlowBackgroundSyncer } from './daemon/smartflow-syncer.js';
import { LiveDaemon } from './live-daemon.js';
import { renderLiveWatchFrame } from './live-watch-renderer.js';
import { ReplayService } from './replay-service.js';
import { formatReplayReport, formatSessionList } from './report-formatter.js';

/**
 * Composition root: the only place in the codebase that is allowed to know both
 * the domain kernel and the concrete adapters. Everything else talks to ports.
 *
 * The kernel's deterministic utilities are re-exported through the composition
 * root so embedding hosts (future daemon/socket server) can share the exact same
 * action classification semantics as the CLI.
 */
export const kernelUtilities = {
  classifyAction,
  normalizeErrorFingerprint,
} as const;

const DEFAULT_LIST_LIMIT = 20;

const USAGE = `AgentPulse — 面向 Coding Agent 的离线回放诊断器

用法:
  npm run replay -- <command> [options]

命令:
  list [--limit N]                 发现本机最近的 Pi 会话（默认 ${DEFAULT_LIST_LIMIT} 条）
  replay <path> [options]          回放指定 Pi JSONL 会话并打印诊断报告
  eval [options]                   运行黄金评估集，输出 L1 准确度 + L2 抗漂移评分
  daemon [options]                 启动常驻实时监听 Daemon（Pi JSONL + Antigravity 双源尾随 + Unix Socket 总线）
  watch [options]                  实时终端看板（订阅 Daemon，红绿灯多会话切换）
  trace [options]                  回溯合并后的 Daemon + App 黑匣子时间线（定位卡死/崩溃/拦截）
  install-pi-beacon [--uninstall]  安装/卸载 Pi 只读心跳扩展（补齐思考中/等待弹窗）
  install-agy-hook [--uninstall]      安装/卸载 Antigravity PreToolUse Hook（灵动岛确认/问答）
  install-launch-agent [--uninstall]  安装/卸载 macOS LaunchAgent（开机自启 + 崩溃自动拉起）
  hook pre-tool                       AGY PreToolUse Hook 入口：stdin 读 JSON，stdout 写 decision
  help | --help | -h               显示本帮助

replay 选项:
  --llm <auto|off>  L2 语义诊断模式：off（默认，零成本离线）/ auto（自动解析可用 LLM）
  --model <id>      指定 LLM 模型（配合 --llm auto，覆盖自动探测结果）
  --base-url <url>  指定 OpenAI 兼容端点（配合 --llm auto）
  --max-llm <N>     本次回放允许的 L2 调用上限（默认 8，防超长会话刷屏）
  --with-git        附带工作区真实状态（git status / diff，只读）
  --json            输出机器可读的完整 JSON（projection + warnings + groundTruth）
  --verbose         展开证据细节（factIds / 工具分布 / 读取文件）
  --no-color        关闭 ANSI 颜色（NO_COLOR=1 或非 TTY 时自动关闭）

eval 选项:
  --llm <auto|off>  使用真实 LLM（auto）或确定性兜底（off，默认）跑黄金会话
  --model <id> / --base-url <url>  同 replay
  --json            输出机器可读评分卡
  --no-color        关闭 ANSI 颜色

daemon 选项:
  --socket <path>          Unix Domain Socket 路径（默认跟随 IPC 适配器）
  --sessions-root <dir>    覆盖 Pi 会话根目录（默认 ~/.pi/agent/sessions）
  --antigravity-root <dir> 覆盖 Antigravity 根目录（默认 ~/.gemini/antigravity）
  --no-antigravity         关闭 Antigravity 只读接入（只监控 Pi 会话）
  --llm <auto|off>         实时 L2 语义诊断（off 默认，零成本离线）
  --model <id> / --base-url <url>  同 replay

watch 选项:
  --socket <path>   连接指定 Daemon socket
  --json            逐行打印收到的 NDJSON 事件（不刷新画面）
  --no-color        关闭 ANSI 颜色

trace 选项:
  --last <duration> 回溯窗口，如 30m / 2h / 1d（默认不限，受 --limit 约束）
  --limit <N>       返回最新 N 条事件（默认 60）
  --event <substr>  按事件名子串过滤（如 stalled / hook / verdict / conflict）
  --json            逐行输出原始 NDJSON
  --no-color        关闭 ANSI 颜色

示例:
  npm run replay -- list --limit 10
  npm run replay -- replay ~/.pi/agent/sessions/xxx.jsonl
  npm run replay -- replay ./session.jsonl --llm auto --with-git --verbose
  npm run replay -- eval --llm auto --no-color
  npm run replay -- daemon --llm auto
  npm run replay -- watch --no-color
  npm run replay -- trace --last 2h --event stalled
  npm run replay -- install-pi-beacon
`;

type CliCommand =
  | 'list'
  | 'replay'
  | 'eval'
  | 'daemon'
  | 'watch'
  | 'trace'
  | 'install-pi-beacon'
  | 'install-agy-hook'
  | 'install-launch-agent'
  | 'hook-pre-tool'
  | 'help';

interface CliOptions {
  readonly command: CliCommand;
  readonly path?: string;
  readonly limit: number;
  readonly lastMs?: number;
  readonly eventFilter?: string;
  readonly json: boolean;
  readonly verbose: boolean;
  readonly noColor: boolean;
  readonly llm: 'auto' | 'off';
  readonly model?: string;
  readonly baseUrl?: string;
  readonly maxLlm?: number;
  readonly withGit: boolean;
  readonly socketPath?: string;
  readonly sessionsRoot?: string;
  /** 是否同时接入 Antigravity（默认 true，可用 --no-antigravity 关闭）。 */
  readonly antigravity: boolean;
  readonly antigravityRoot?: string;
  readonly uninstall: boolean;
}

class UsageError extends Error {}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_LIST_LIMIT;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new UsageError(`--limit 需要正整数，收到：${raw}`);
  }
  return parsed;
}

function parsePositiveInt(flag: string, raw: string | undefined): number {
  if (raw === undefined) {
    throw new UsageError(`${flag} 需要一个正整数值`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new UsageError(`${flag} 需要正整数，收到：${raw}`);
  }
  return parsed;
}

function parseLlmMode(raw: string | undefined): 'auto' | 'off' {
  if (raw === undefined) {
    throw new UsageError('--llm 需要 auto 或 off');
  }
  const value = raw.trim().toLowerCase();
  if (value === 'auto' || value === 'off') {
    return value;
  }
  throw new UsageError(`--llm 只支持 auto | off，收到：${raw}`);
}

function parseNonEmpty(flag: string, raw: string | undefined): string {
  if (raw === undefined || raw.trim().length === 0) {
    throw new UsageError(`${flag} 需要一个非空值`);
  }
  return raw.trim();
}

function parseDurationMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) {
    throw new UsageError('--last 需要时长格式（例如 30m、2h、1d）');
  }
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/iu.exec(raw.trim());
  if (match === null) {
    throw new UsageError(`--last 只支持 ms/s/m/h/d 时长格式（例如 30m、2h、1d），收到：${raw}`);
  }
  const amount = Number.parseFloat(match[1]!);
  const unit = match[2]!.toLowerCase();
  const multiplier =
    unit === 'ms'
      ? 1
      : unit === 's'
        ? 1_000
        : unit === 'm'
          ? 60_000
          : unit === 'h'
            ? 3_600_000
            : 86_400_000;
  const ms = Math.round(amount * multiplier);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new UsageError(`--last 需要大于 0 的时长，收到：${raw}`);
  }
  return ms;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const rest: string[] = [];
  let json = false;
  let verbose = false;
  let noColor = process.env.NO_COLOR !== undefined || process.stdout.isTTY !== true;
  let explicitLimit: number | undefined;
  let lastMs: number | undefined;
  let eventFilter: string | undefined;
  let llm: 'auto' | 'off' = 'off';
  let model: string | undefined;
  let baseUrl: string | undefined;
  let maxLlm: number | undefined;
  let withGit = false;
  let socketPath: string | undefined;
  let sessionsRoot: string | undefined;
  let antigravity = true;
  let antigravityRoot: string | undefined;
  let uninstall = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    switch (arg) {
      case '--help':
      case '-h':
      case 'help':
        return {
          command: 'help',
          limit: explicitLimit ?? DEFAULT_LIST_LIMIT,
          json,
          verbose,
          noColor,
          llm,
          withGit,
          antigravity,
          uninstall,
        };
      case '--json':
        json = true;
        break;
      case '--verbose':
      case '-v':
        verbose = true;
        break;
      case '--no-color':
        noColor = true;
        break;
      case '--with-git':
        withGit = true;
        break;
      case '--uninstall':
        uninstall = true;
        break;
      case '--limit': {
        index += 1;
        explicitLimit = parseLimit(argv[index]);
        break;
      }
      case '--last': {
        index += 1;
        lastMs = parseDurationMs(argv[index]);
        break;
      }
      case '--event': {
        index += 1;
        eventFilter = parseNonEmpty('--event', argv[index]);
        break;
      }
      case '--llm': {
        index += 1;
        llm = parseLlmMode(argv[index]);
        break;
      }
      case '--model': {
        index += 1;
        const value = argv[index];
        if (value === undefined || value.trim().length === 0) {
          throw new UsageError('--model 需要模型 id');
        }
        model = value;
        break;
      }
      case '--base-url': {
        index += 1;
        const value = argv[index];
        if (value === undefined || value.trim().length === 0) {
          throw new UsageError('--base-url 需要一个 URL');
        }
        baseUrl = value;
        break;
      }
      case '--max-llm': {
        index += 1;
        maxLlm = parsePositiveInt('--max-llm', argv[index]);
        break;
      }
      case '--socket': {
        index += 1;
        socketPath = parseNonEmpty('--socket', argv[index]);
        break;
      }
      case '--sessions-root': {
        index += 1;
        sessionsRoot = parseNonEmpty('--sessions-root', argv[index]);
        break;
      }
      case '--no-antigravity': {
        antigravity = false;
        break;
      }
      case '--antigravity-root': {
        index += 1;
        antigravityRoot = parseNonEmpty('--antigravity-root', argv[index]);
        break;
      }
      default: {
        if (arg.startsWith('--limit=')) {
          explicitLimit = parseLimit(arg.slice('--limit='.length));
        } else if (arg.startsWith('--last=')) {
          lastMs = parseDurationMs(arg.slice('--last='.length));
        } else if (arg.startsWith('--event=')) {
          eventFilter = parseNonEmpty('--event', arg.slice('--event='.length));
        } else if (arg.startsWith('--llm=')) {
          llm = parseLlmMode(arg.slice('--llm='.length));
        } else if (arg.startsWith('--model=')) {
          model = arg.slice('--model='.length);
        } else if (arg.startsWith('--base-url=')) {
          baseUrl = arg.slice('--base-url='.length);
        } else if (arg.startsWith('--max-llm=')) {
          maxLlm = parsePositiveInt('--max-llm', arg.slice('--max-llm='.length));
        } else if (arg.startsWith('--socket=')) {
          socketPath = parseNonEmpty('--socket', arg.slice('--socket='.length));
        } else if (arg.startsWith('--sessions-root=')) {
          sessionsRoot = parseNonEmpty('--sessions-root', arg.slice('--sessions-root='.length));
        } else if (arg.startsWith('--antigravity-root=')) {
          antigravityRoot = parseNonEmpty(
            '--antigravity-root',
            arg.slice('--antigravity-root='.length),
          );
        } else if (arg.startsWith('-')) {
          throw new UsageError(`未知选项：${arg}`);
        } else {
          rest.push(arg);
        }
      }
    }
  }

  const [command, ...positional] = rest;
  const base = {
    limit: explicitLimit ?? (command === 'trace' ? 60 : DEFAULT_LIST_LIMIT),
    lastMs,
    eventFilter,
    json,
    verbose,
    noColor,
    llm,
    model,
    baseUrl,
    maxLlm,
    withGit,
    socketPath,
    sessionsRoot,
    antigravity,
    antigravityRoot,
    uninstall,
  };
  if (command === undefined) {
    return { ...base, command: 'help' };
  }
  if (command === 'list') {
    return { ...base, command: 'list' };
  }
  if (command === 'replay') {
    const target = positional[0];
    if (target === undefined) {
      throw new UsageError('replay 需要会话文件路径，例如：replay ~/.pi/agent/sessions/xxx.jsonl');
    }
    if (positional.length > 1) {
      throw new UsageError(`replay 只接受一个路径，多余参数：${positional.slice(1).join(' ')}`);
    }
    return { ...base, command: 'replay', path: target };
  }
  if (command === 'eval') {
    if (positional.length > 0) {
      throw new UsageError(`eval 不接受位置参数，多余参数：${positional.join(' ')}`);
    }
    return { ...base, command: 'eval' };
  }
  if (
    command === 'daemon' ||
    command === 'watch' ||
    command === 'trace' ||
    command === 'install-pi-beacon' ||
    command === 'install-agy-hook' ||
    command === 'install-launch-agent'
  ) {
    if (positional.length > 0) {
      throw new UsageError(`${command} 不接受位置参数，多余参数：${positional.join(' ')}`);
    }
    return { ...base, command };
  }
  if (command === 'hook') {
    const sub = positional[0];
    if (sub === undefined) {
      throw new UsageError('hook 需要子命令，目前只支持：hook pre-tool');
    }
    if (sub !== 'pre-tool') {
      throw new UsageError(`未知 hook 子命令：${sub}（目前只支持 pre-tool）`);
    }
    if (positional.length > 1) {
      throw new UsageError(`hook pre-tool 不接受额外参数，多余参数：${positional.slice(1).join(' ')}`);
    }
    return { ...base, command: 'hook-pre-tool' };
  }
  throw new UsageError(`未知子命令：${command}`);
}

function createEngine() {
  return new SessionEngine();
}

interface DiagnoserChoice {
  readonly diagnoser: SemanticDiagnoserPort;
  readonly cache?: SemanticCachePort;
  readonly usageLedger?: UsageLedgerPort;
  /** Human-facing note written to stderr so stdout stays parseable. */
  readonly note?: string;
}

/**
 * `--llm off` (default) is a zero-cost deterministic baseline; `--llm auto`
 * resolves a real OpenAI-compatible endpoint and always keeps the NoOp
 * diagnoser as the offline fallback inside the adapter.
 */
function chooseDiagnoser(options: CliOptions, enablePersistence = false): DiagnoserChoice {
  const fallback = new NoOpDiagnoserAdapter();
  if (options.llm === 'off') {
    return { diagnoser: fallback };
  }

  const config = resolveLlmConfig({
    baseUrl: options.baseUrl,
    model: options.model,
  });
  if (config === undefined) {
    return {
      diagnoser: fallback,
      note: '未找到可用 LLM 配置（--base-url/--model、AGENT_PULSE_LLM_* 或 ~/.pi/agent/models.json），已降级为离线确定性诊断。',
    };
  }

  const cache = enablePersistence ? new FileSemanticCache() : undefined;
  const usageLedger = enablePersistence
    ? new JsonlUsageLedger({ defaultModel: config.model })
    : undefined;

  const adapter = new OpenAICompatibleDiagnoserAdapter({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    fallback,
    ...(config.providerName === undefined ? {} : { providerName: config.providerName }),
    ...(cache === undefined ? {} : { cache }),
    ...(usageLedger === undefined ? {} : { usageLedger }),
  });
  const provider = config.providerName === undefined ? '' : `${config.providerName} · `;
  return {
    diagnoser: adapter,
    ...(cache === undefined ? {} : { cache }),
    ...(usageLedger === undefined ? {} : { usageLedger }),
    note: `L2 语义诊断已启用：${provider}${config.model}（配置来源 ${config.source}）`,
  };
}

async function runList(options: CliOptions): Promise<number> {
  const adapter = new PiJsonlAdapter();
  const discover = adapter.discoverSessions;
  if (discover === undefined) {
    process.stderr.write('当前 Pi 适配器未实现会话发现能力（discoverSessions）。\n');
    return 1;
  }
  const sessions = await discover.call(adapter, { limit: options.limit });
  process.stdout.write(`${formatSessionList(sessions)}\n`);
  return 0;
}

async function runReplay(options: CliOptions): Promise<number> {
  const sourcePath = options.path!;
  const choice = chooseDiagnoser(options);
  if (choice.note !== undefined) {
    process.stderr.write(`${choice.note}\n`);
  }

  const service = new ReplayService({
    ingestion: new PiJsonlAdapter({
      classifyAction,
      normalizeErrorFingerprint,
    }),
    diagnoser: choice.diagnoser,
    createEngine,
    ...(options.withGit ? { groundTruth: new GitGroundTruthAdapter() } : {}),
    ...(options.maxLlm === undefined ? {} : { maxL2Calls: options.maxLlm }),
  });

  const result = await service.replayFile(sourcePath);
  const report = formatReplayReport(result, {
    json: options.json,
    verbose: options.verbose,
    noColor: options.noColor,
  });
  process.stdout.write(`${report}\n`);
  return result.projection.health === 'alert' ? 2 : 0;
}

async function runEval(options: CliOptions): Promise<number> {
  const choice = chooseDiagnoser(options);
  if (choice.note !== undefined) {
    process.stderr.write(`${choice.note}\n`);
  }

  const summary = await runGoldenEval({
    diagnoser: choice.diagnoser,
    createEngine,
  });
  const report = formatGoldenEvalReport(summary, {
    json: options.json,
    noColor: options.noColor,
  });
  process.stdout.write(`${report}\n`);
  return summary.passedCases === summary.totalCases ? 0 : 1;
}

// ============================================================================
// M3: live daemon / watch / beacon installation
// ============================================================================

function createTailer(sessionsRoot: string | undefined): PiLiveTailer {
  return new PiLiveTailer({
    ...(sessionsRoot === undefined ? {} : { sessionsRoot }),
    classifyAction,
    normalizeErrorFingerprint,
  });
}

function createAntigravityTailer(antigravityRoot: string | undefined): AntigravityLiveTailer {
  return new AntigravityLiveTailer({
    ...(antigravityRoot === undefined ? {} : { antigravityRoot }),
    classifyAction,
    normalizeErrorFingerprint,
  });
}

async function removeSocketFile(socketPath: string): Promise<void> {
  try {
    await rm(socketPath, { force: true });
  } catch {
    // The IPC adapter already unlinked it, or it was never created.
  }
}

async function runDaemon(options: CliOptions): Promise<number> {
  const socketPath = options.socketPath ?? defaultSocketPath();
  const choice = chooseDiagnoser(options, true);
  if (choice.note !== undefined) {
    process.stderr.write(`${choice.note}\n`);
  }

  const piTailer = createTailer(options.sessionsRoot);
  const antigravityRoot = options.antigravityRoot ?? defaultAntigravityRoot();
  const ingestion: LiveIngestionPort = options.antigravity
    ? new CompositeLiveIngestion(
        [piTailer, createAntigravityTailer(options.antigravityRoot)],
        { onLog: (message) => process.stderr.write(`[agentpulse] ${message}\n`) },
      )
    : piTailer;
  const server = new UnixSocketServer({ socketPath });
  const cache = choice.cache;
  const groundTruth = new GitGroundTruthAdapter({ timeoutMs: 1500 });
  const policyEvaluator = new FsPolicyEvaluator();
  const trapMemory = new SqliteTrapMemoryAdapter();
  const assetWorkbench = new SqliteAssetWorkbenchAdapter();
  const commandBaselinesAdapter = new SqliteCommandBaselinesAdapter();
  const commandBaselines = commandBaselinesAdapter.loadBaselines();
  const processProbe = new MacOsProcessProbeAdapter();
  const traceRecorder = new FileTraceRecorder({ source: 'daemon' });
  const daemon = new LiveDaemon({
    ingestion,
    ipc: server,
    diagnoser: choice.diagnoser,
    groundTruth,
    policyEvaluator,
    trapMemory,
    assetWorkbench,
    commandBaselines,
    processProbe,
    enableCommandSlo: true,
    ...(choice.usageLedger === undefined ? {} : { usageLedger: choice.usageLedger }),
    ...(cache === undefined
      ? {}
      : {
          lookupCachedAnnotation: (sessionId, turnId, contentHash) =>
            cache.get(buildTurnCacheKey(sessionId, turnId, contentHash)),
        }),
    l2AutoMode: 'alerts_only',
    createEngine,
    traceRecorder,
    onWatchFile: (filePath) => piTailer.watchFile(filePath),
    onLog: (message) => process.stderr.write(`[agentpulse] ${message}\n`),
  });

  await daemon.start();
  const smartflowSyncer = new SmartFlowBackgroundSyncer({
    onSynced: (summary) => {
      const refreshed = commandBaselinesAdapter.loadBaselines();
      daemon.updateCommandBaselines(refreshed);
      daemon.refreshAssetCandidates();
      traceRecorder.record('smartflow_sync', { ...summary, baselineCount: refreshed.size });
    },
    onError: (detail) => {
      traceRecorder.record('smartflow_sync_error', { detail: detail.slice(0, 400) });
    },
  });
  smartflowSyncer.start();
  traceRecorder.record('daemon_boot', {
    socket: socketPath,
    baselineCount: commandBaselines.size,
    antigravity: options.antigravity,
  });
  const stateDir = defaultPulseStateDir();
  process.stdout.write(
    [
      'AgentPulse Daemon 已启动',
      `  socket      ${socketPath}`,
      `  会话目录    ${options.sessionsRoot ?? '~/.pi/agent/sessions（递归尾随）'}`,
      options.antigravity
        ? `  Antigravity ${antigravityRoot}（transcript 增量尾随 + conversation_summaries.db 只读）`
        : '  Antigravity 已关闭（--no-antigravity）',
      `  L2 诊断     ${choice.diagnoser.name}`,
      `  L2 模式     按需解读 + 红色异常自动诊断（常态 0 Token）`,
      `  缓存与留痕  ${stateDir}`,
      `  黑匣子日志  ${defaultTraceLogDir()}`,
      `  命令 SLO    已加载 ${commandBaselines.size} 类历史 P95 基线 + 4 层卡死归因与活体探针`,
      `  知识回流    SmartFlow 自动增量同步（Pi / Antigravity / Claude / Codex · 每 15 分钟）`,
      `  终端看板    npm run replay -- watch${options.socketPath === undefined ? '' : ` --socket ${socketPath}`}`,
      '  （Ctrl+C 优雅退出并清理 socket）',
      '',
    ].join('\n'),
  );

  let exiting = false;
  const onSighup = (): void => {
    process.stderr.write('[agentpulse] 忽略 SIGHUP，继续常驻运行\n');
  };
  const onUnhandledRejection = (reason: unknown): void => {
    const detail = reason instanceof Error ? (reason.stack ?? errorToString(reason)) : String(reason);
    process.stderr.write(`[${new Date().toISOString()}] [agentpulse] unhandledRejection: ${detail}\n`);
    traceRecorder.record('unhandled_rejection', { detail: detail.slice(0, 1000) });
  };

  let onFatal: (() => void) | undefined;
  const onUncaughtException = (error: Error): void => {
    const detail = error.stack ?? error.message;
    process.stderr.write(
      `[${new Date().toISOString()}] [agentpulse] uncaughtException: ${detail}\n`,
    );
    traceRecorder.record('uncaught_exception', { detail: detail.slice(0, 1000) });
    if (!exiting) {
      onFatal?.();
    }
  };

  process.on('SIGHUP', onSighup);
  process.on('unhandledRejection', onUnhandledRejection);
  process.on('uncaughtException', onUncaughtException);

  let onSigint: (() => void) | undefined;
  let onSigterm: (() => void) | undefined;

  try {
    const outcome = await new Promise<{ kind: 'signal'; signal: NodeJS.Signals } | { kind: 'fatal' }>(
      (resolve) => {
        onSigint = (): void => resolve({ kind: 'signal', signal: 'SIGINT' });
        onSigterm = (): void => resolve({ kind: 'signal', signal: 'SIGTERM' });
        onFatal = (): void => resolve({ kind: 'fatal' });
        process.once('SIGINT', onSigint);
        process.once('SIGTERM', onSigterm);
      },
    );
    exiting = true;
    traceRecorder.record('daemon_shutdown', {
      signal: outcome.kind === 'signal' ? outcome.signal : 'FATAL',
    });
    if (outcome.kind === 'signal') {
      process.stderr.write(`收到 ${outcome.signal}，正在优雅退出…\n`);
    } else {
      process.stderr.write('发生未捕获异常，正在清理并退出以便 launchd 拉起…\n');
    }
    await Promise.race([
      Promise.resolve().then(() => {
        smartflowSyncer.stop();
        return daemon.stop().then(() => removeSocketFile(socketPath));
      }),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    if (outcome.kind === 'fatal') {
      return 1;
    }
    process.stdout.write('AgentPulse Daemon 已停止，socket 已清理。\n');
    return 0;
  } finally {
    smartflowSyncer.stop();
    process.off('SIGHUP', onSighup);
    process.off('unhandledRejection', onUnhandledRejection);
    process.off('uncaughtException', onUncaughtException);
    if (onSigint !== undefined) process.off('SIGINT', onSigint);
    if (onSigterm !== undefined) process.off('SIGTERM', onSigterm);
  }
}

const CLEAR_SCREEN = '\u001b[2J\u001b[3J\u001b[H';

async function runWatch(options: CliOptions): Promise<number> {
  const socketPath = options.socketPath ?? defaultSocketPath();
  const sessions = new Map<string, LiveSessionSnapshot>();
  let connected = true;

  const client = new UnixSocketClient({ socketPath });
  let shuttingDown = false;

  const render = (): void => {
    if (options.json || shuttingDown) {
      return;
    }
    const frame = renderLiveWatchFrame([...sessions.values()], {
      socketPath,
      connected,
      noColor: options.noColor,
    });
    process.stdout.write(`${CLEAR_SCREEN}${frame}\n`);
  };

  const handleMessage = (message: IpcServerMessage): void => {
    if (options.json) {
      process.stdout.write(`${JSON.stringify(message)}\n`);
      return;
    }
    switch (message.type) {
      case 'snapshot': {
        sessions.clear();
        for (const session of message.sessions) {
          sessions.set(session.sessionId, session);
        }
        break;
      }
      case 'session_update': {
        sessions.set(message.session.sessionId, message.session);
        break;
      }
      case 'session_removed': {
        sessions.delete(message.sessionId);
        break;
      }
      case 'error': {
        process.stderr.write(`daemon 错误：${message.message}\n`);
        return;
      }
      default: {
        return;
      }
    }
    render();
  };

  client.onMessage(handleMessage);
  client.onStatus((status) => {
    connected = status === 'connected';
    render();
  });

  try {
    await client.connect();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `无法连接 AgentPulse Daemon（${socketPath}）：${message}\n请先启动后台服务：npm run replay -- daemon\n`,
    );
    return 1;
  }

  if (options.json) {
    process.stderr.write(`已订阅 ${socketPath}，逐行输出 NDJSON（Ctrl+C 退出）\n`);
  } else {
    render();
  }

  await new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  });

  // Closing emits a `disconnected` status; never repaint a scary red frame on exit.
  shuttingDown = true;
  client.close();
  if (options.json) {
    process.stderr.write('已断开 AgentPulse Daemon 订阅。\n');
  } else {
    process.stdout.write('\n已断开 AgentPulse Daemon 连接。\n');
  }
  return 0;
}

const TRACE_META_KEYS = new Set(['ts', 'iso', 'pid', 'source', 'event']);

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function pad3(value: number): string {
  return String(value).padStart(3, '0');
}

function formatTraceTimestamp(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

function formatTraceValue(value: unknown): string {
  if (typeof value === 'string') {
    const collapsed = value.replace(/\s+/gu, ' ').trim();
    return collapsed.length <= 120 ? collapsed : `${collapsed.slice(0, 117)}...`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized.length <= 160 ? serialized : `${serialized.slice(0, 157)}...`;
  } catch {
    return String(value);
  }
}

function summarizeTraceFields(entry: TraceEntry): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(entry)) {
    if (TRACE_META_KEYS.has(key) || value === undefined) {
      continue;
    }
    if (Array.isArray(value) && value.length === 0) {
      continue;
    }
    parts.push(`${key}=${formatTraceValue(value)}`);
  }
  return parts.join(' ');
}

function formatTraceLine(entry: TraceEntry, noColor: boolean): string {
  const timeText = formatTraceTimestamp(entry.ts);
  const sourceTag = `[${entry.source}]`.padEnd(8);
  const fieldsText = summarizeTraceFields(entry);
  if (noColor) {
    return fieldsText.length > 0
      ? `${timeText} ${sourceTag} ${entry.event}  ${fieldsText}`
      : `${timeText} ${sourceTag} ${entry.event}`;
  }
  const dim = '\u001b[2m';
  const reset = '\u001b[0m';
  const sourceColor =
    entry.source === 'app'
      ? '\u001b[35m'
      : entry.source === 'hook'
        ? '\u001b[33m'
        : '\u001b[36m';
  const eventColor =
    entry.event.includes('stalled_triggered') ||
    entry.event.includes('uncaught') ||
    entry.event.includes('unhandled') ||
    entry.event.includes('conflict')
      ? '\u001b[31m'
      : entry.event.includes('healed') || entry.event.includes('boot')
        ? '\u001b[32m'
        : '\u001b[1m';
  const base = `${dim}${timeText}${reset} ${sourceColor}${sourceTag}${reset} ${eventColor}${entry.event}${reset}`;
  return fieldsText.length > 0 ? `${base}  ${fieldsText}` : base;
}

function runTrace(options: CliOptions): number {
  const entries = readRecentTraceEntries({
    limit: options.limit,
    ...(options.lastMs === undefined ? {} : { lastMs: options.lastMs }),
    ...(options.eventFilter === undefined ? {} : { eventFilter: options.eventFilter }),
  });

  if (options.json) {
    for (const entry of entries) {
      process.stdout.write(`${JSON.stringify(entry)}\n`);
    }
    return 0;
  }

  if (entries.length === 0) {
    process.stdout.write(`暂无匹配的黑匣子事件（日志目录：${defaultTraceLogDir()}）。\n`);
    return 0;
  }

  for (const entry of entries) {
    process.stdout.write(`${formatTraceLine(entry, options.noColor)}\n`);
  }
  return 0;
}

function beaconSourcePath(): string {
  return fileURLToPath(new URL('../../extensions/pi/agent-pulse-beacon.ts', import.meta.url));
}

function beaconTargetPath(): string {
  return joinPath(homedir(), '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts');
}

async function runInstallBeacon(options: CliOptions): Promise<number> {
  const source = beaconSourcePath();
  const target = beaconTargetPath();

  if (options.uninstall) {
    try {
      await readFile(target, 'utf8');
    } catch {
      process.stdout.write(`未安装 Pi 心跳扩展（${target} 不存在），无需卸载。\n`);
      return 0;
    }
    await rm(target, { force: true });
    process.stdout.write(
      [
        `已卸载 Pi 心跳扩展：${target}`,
        '',
        '注意：',
        '  · 重启 Pi 后心跳事件才会完全停止；',
        '  · AgentPulse Daemon / watch 不受影响，只是会退化到纯 JSONL 尾随模式',
        '    （丢失「思考中 / 等待弹窗 / agent_settled」等细粒度实时状态）。',
        '',
      ].join('\n'),
    );
    return 0;
  }

  let sourceContent: string;
  try {
    sourceContent = await readFile(source, 'utf8');
  } catch {
    process.stderr.write(`仓库内未找到心跳扩展源文件：${source}\n`);
    return 1;
  }

  const existing = await readFile(target, 'utf8').catch(() => undefined);
  if (existing === sourceContent) {
    process.stdout.write(`Pi 心跳扩展已是最新版本，无需重复安装：${target}\n`);
    return 0;
  }

  await mkdir(joinPath(homedir(), '.pi', 'agent', 'extensions'), { recursive: true });
  await copyFile(source, target);
  process.stdout.write(
    [
      existing === undefined ? `已安装 Pi 心跳扩展：${target}` : `已更新 Pi 心跳扩展：${target}`,
      '',
      '下一步：',
      '  1. 重启 Pi（或 /reload-extensions），扩展会自动加载；',
      '  2. 启动后台服务：npm run replay -- daemon --llm auto',
      '  3. 打开实时看板：npm run replay -- watch',
      '',
      '该扩展是只读的：它只订阅 Pi 的生命周期事件并往 Unix Socket 发心跳，',
      '不修改任何会话文件、不介入 Agent 决策。卸载：npm run replay -- install-pi-beacon --uninstall',
      '',
    ].join('\n'),
  );
  return 0;
}

const MAX_HOOK_STDIN_BYTES = 4 * 1024 * 1024;

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY === true) {
    // 人工在终端里直接跑 `hook pre-tool`：没有管道，别挂在这里等 EOF。
    return '';
  }
  const chunks: string[] = [];
  let total = 0;
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    total += text.length;
    if (total > MAX_HOOK_STDIN_BYTES) break;
    chunks.push(text);
  }
  return chunks.join('');
}

/**
 * `hook pre-tool`：AGY PreToolUse 的 stdio 入口。
 * 无论发生什么都输出一行合法 JSON，且始终以 0 退出——绝不能用异常卡死 AGY。
 */
async function runHookPreTool(): Promise<number> {
  let payload: unknown = {};
  let decision: { readonly decision: string; readonly reason?: string } = { decision: 'allow' };
  try {
    const raw = await readStdinText();
    if (raw.trim().length > 0) {
      payload = JSON.parse(raw);
    }
    decision = await handleAgyPreToolUse(payload);
  } catch {
    decision = { decision: 'allow' };
  }
  try {
    process.stdout.write(`${JSON.stringify(decision)}\n`);
  } catch {
    /* stdout 已关闭：忽略 */
  }
  return 0;
}

async function runInstallAgyHook(options: CliOptions): Promise<number> {
  try {
    const result = await installAgyHook(options.uninstall ? { uninstall: true } : {});
    if (options.uninstall) {
      process.stdout.write(
        [
          result.changed
            ? `已卸载 Antigravity Hook：${result.hooksJsonPath}（仅删除 "agent-pulse" 键）`
            : `未安装 Antigravity Hook（${result.hooksJsonPath} 中没有 "agent-pulse" 键），无需卸载。`,
          '',
          '其它工具的 hooks（如 "codeisland"）保持原样。',
          '',
        ].join('\n'),
      );
      return 0;
    }

    process.stdout.write(
      [
        result.changed
          ? `已安装 Antigravity PreToolUse Hook：${result.hooksJsonPath}`
          : `Antigravity PreToolUse Hook 已是最新，无需重复安装：${result.hooksJsonPath}`,
        '',
        `  注册键      "agent-pulse"（其它工具 hooks 原样保留）`,
        `  matcher     ask_question|run_command`,
        `  命令        ${result.hookCommand}`,
        `  超时        130s（覆盖灵动岛问答 120s / 权限确认 90s）`,
        '',
        '下一步：',
        '  1. 确保已构建：npm run build（Hook 调用的是编译产物 dist/app/cli.js）；',
        '  2. 重启 Antigravity，让 hooks.json 生效；',
        '  3. 启动后台服务：npm run replay -- daemon',
        '',
        '行为：普通命令 0ms 放行；高危命令与 ask_question 走灵动岛，',
        'Daemon 未运行/超时则自动退回 Antigravity 原生弹窗。',
        '卸载：npm run replay -- install-agy-hook --uninstall',
        '',
      ].join('\n'),
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`安装 Antigravity Hook 失败：${message}\n`);
    return 1;
  }
}

function errorToString(error: Error): string {
  return error.message.length > 0 ? error.message : String(error);
}

async function runInstallLaunchAgent(options: CliOptions): Promise<number> {
  try {
    const result = await installLaunchAgent(options.uninstall ? { uninstall: true } : {});
    if (result.action === 'uninstalled') {
      process.stdout.write(
        [
          `已卸载 macOS LaunchAgent：${result.plistPath}`,
          '已停止并移除 launchd 常驻配置。',
          '',
        ].join('\n'),
      );
      return 0;
    }

    process.stdout.write(
      [
        `已安装 macOS LaunchAgent：${result.plistPath}`,
        '',
        `  Node 路径   ${result.nodePath}`,
        `  CLI 入口    ${result.cliPath}`,
        '  KeepAlive   true（崩溃后 3s 自动拉起，ProcessType=Interactive）',
        `  日志文件    ${DEFAULT_LAUNCH_AGENT_LOG_PATH}`,
        `  加载状态    ${result.loaded ? '已通过 launchctl bootstrap 启动' : '已写入 plist（未加载）'}`,
        '',
        '提示：请确保已运行 npm run build 生成 dist/app/cli.js。',
        '卸载：npm run replay -- install-launch-agent --uninstall',
        '',
      ].join('\n'),
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`安装 LaunchAgent 失败：${message}\n`);
    return 1;
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`参数错误：${message}\n\n${USAGE}`);
    return 1;
  }

  if (options.command === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }

  try {
    if (options.command === 'list') {
      return await runList(options);
    }
    if (options.command === 'eval') {
      return await runEval(options);
    }
    if (options.command === 'daemon') {
      return await runDaemon(options);
    }
    if (options.command === 'watch') {
      return await runWatch(options);
    }
    if (options.command === 'trace') {
      return runTrace(options);
    }
    if (options.command === 'install-pi-beacon') {
      return await runInstallBeacon(options);
    }
    if (options.command === 'install-agy-hook') {
      return await runInstallAgyHook(options);
    }
    if (options.command === 'install-launch-agent') {
      return await runInstallLaunchAgent(options);
    }
    if (options.command === 'hook-pre-tool') {
      return await runHookPreTool();
    }
    return await runReplay(options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`执行失败：${message}\n`);
    if (options.verbose && error instanceof Error && error.stack !== undefined) {
      process.stderr.write(`${error.stack}\n`);
    }
    return 1;
  }
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return resolvePath(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
