import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, resolve as resolvePath, join as joinPath } from 'node:path';
import { homedir } from 'node:os';
import { copyFile, mkdir, open, readFile, rm } from 'node:fs/promises';

import {
  SessionEngine,
  assembleFlightTimeline,
  buildFlightAnchorLabel,
  buildImmuneAuditSummarySnapshot,
  classifyAction,
  normalizeContextAgentSource,
  normalizeErrorFingerprint,
} from '../domain/index.js';
import type {
  ArtifactUninstallMode,
  DiscoveredSession,
  FlightAnchorEntry,
  FlightAnchorKind,
  ImmuneTraceRecord,
  ManagedArtifactCategory,
} from '../domain/types.js';
import {
  FileSemanticCache,
  JsonlUsageLedger,
  LlmConfigManager,
  NoOpDiagnoserAdapter,
  OpenAIAssetReviewerAdapter,
  OpenAICompatibleDiagnoserAdapter,
  OpenAIProjectRetrospectiveSynthesizer,
  buildTurnCacheKey,
  defaultPulseStateDir,
  resolveLlmConfig,
  type LlmConfigManagerOptions,
  type ResolvedLlmEndpoint,
} from '../adapters/diagnoser/index.js';
import { OpenAISemanticJudgeAdapter } from '../adapters/diagnoser/openai-semantic-judge.js';
import { readImmuneRuleModesSync } from '../adapters/headless-steering/fs-steering-store.js';
import { createImmuneTraceStore } from '../adapters/smartflow/immune-trace-store.js';
import type { DistillPolicyStore } from '../adapters/smartflow/distill-policy-store.js';
import type { TraceEntry } from '../adapters/trace-recorder/index.js';
import type {
  AssetReviewerPort,
  EventIngestionPort,
  IpcServerMessage,
  LiveSessionSnapshot,
  ManagedAgentSourceId,
  ProjectRetrospectiveSynthesizerPort,
  SemanticCachePort,
  SemanticDiagnoserPort,
  SemanticJudgePort,
  UsageLedgerPort,
} from '../ports/index.js';
import type { HarnessPackSourceId } from './harness-pack.js';
import type { LiveDaemon } from './live-daemon.js';

/**
 * Determines whether daemon cold-start should trigger a one-shot SmartFlow
 * sync+mine pass to bootstrap `~/.smartflow/trace.db` on a fresh machine.
 */
export function shouldTriggerColdStartSmartFlowSync(
  dbPath: string,
  fileExists: (path: string) => boolean = existsSync,
): boolean {
  return !fileExists(dbPath);
}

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

const USAGE = `Vigil — 面向 Coding Agent 的离线回放诊断器

用法:
  npm run replay -- <command> [options]

命令:
  list [--limit N] [--agent <all|pi|claude|codex|workbuddy|dsh|copilot>]  发现本机最近的会话（默认 ${DEFAULT_LIST_LIMIT} 条）
  replay <path> [options]          回放指定会话（自动识别 Pi / Claude / Codex / WorkBuddy / DSH / Copilot）并打印诊断报告
  eval [options]                   运行黄金评估集，输出 L1 准确度 + L2 抗漂移评分
  daemon [options]                 启动常驻实时监听 Daemon（Pi + Antigravity + Claude Code + Codex + WorkBuddy + DSH + Copilot 七源尾随 + Unix Socket 总线）
  watch [options]                  实时终端看板（订阅 Daemon，红绿灯多会话切换）
  trace [options]                  回溯合并后的 Daemon + App 黑匣子时间线（定位卡死/崩溃/拦截）
  install-pi-beacon [--uninstall]  安装/卸载 Pi 只读心跳扩展（补齐思考中/等待弹窗）
  install-agy-hook [--uninstall]      安装/卸载 Antigravity PreToolUse Hook（灵动岛确认/问答）
  install-claude-hook [--uninstall]   安装/卸载 Claude Code Hooks（非阻塞心跳 + 灵动岛确认/问答）
  install-codex-hook [--uninstall]    安装/卸载 OpenAI Codex Hooks（非阻塞心跳 + 灵动岛确认/问答）
  install-workbuddy-hook [--uninstall] 安装/卸载 WorkBuddy Hooks（非阻塞心跳 + 灵动岛确认/问答）
  install-dsh-hook [--uninstall]      安装/卸载 DeepSeek Harness Hooks（非阻塞心跳 + 灵动岛确认/问答）
  install-copilot-hook [--uninstall]  安装/卸载 GitHub Copilot CLI Hooks（~/.copilot/hooks/vigil.json）
  install-harness-pack [--agent <all|pi|antigravity|claude|codex|workbuddy|copilot>] [--uninstall]  安装/卸载 Agent 阶段清单与并行协作效率约定包
  install-launch-agent [--uninstall]  安装/卸载 macOS LaunchAgent（开机自启 + 崩溃自动拉起）
  artifacts <status|migrate|uninstall> [options]  盘点、迁移或无痕卸载 Vigil 托管产出物（默认保留本地历史库）
  immune-audit [--since-days N] [--db <path>] [--json]  汇总 Shadow/Immune 规则命中率、假阳性率与晋升就绪度
  immune-status [--days N] [--db <path>] [--json]      查看铁证免疫规则实时生效模式（shadow / soft_block）与近 N 天审计状态
  immune-trace <traceId> [--db <path>] [--json]         查看单条免疫追溯记录的证据链、反事实结论与反馈
  flight-timeline [--cwd <dir>] [--wave <waveId>] [--limit N] [--json]  查看指定仓库的黑匣子多锚点时间轴
  topology [--since-days N] [--db <path>] [--json]      查看多代理拓扑核验与卡死短板汇总
  ablation [--days N] [--project <dir>] [--json]        扫描本机 Skill 与指令文档，输出僵尸清单与可转硬门禁报告
  hygiene-audit [--since-days N] [--db <path>] [--json] 汇总会话换窗与压缩卫生审计账单（采纳率与误报率）
  golden export <traceId> [--session-file <path>] [--case-id <id>] [--db <path>]  导出脱敏后的 Golden 用例模板
  copilot-hook --event <name>         GitHub Copilot CLI Hook 入口：stdin 读 JSON，fail-open 输出决策
  hook pre-tool                       AGY PreToolUse Hook 入口：stdin 读 JSON，stdout 写 decision
  hook agy-post-tool                  AGY PostToolUse Hook 入口：stdin 读 JSON，暂存文件避坑纸条并输出 {}
  hook agy-pre-invocation             AGY PreInvocation Hook 入口：stdin 读 JSON，按需注入已暂存纸条
  hook claude                         Claude Code Hook 入口：stdin 读 JSON，按需写 hookSpecificOutput
  hook codex                          OpenAI Codex Hook 入口：stdin 读 JSON，按需写 hookSpecificOutput
  hook workbuddy                      WorkBuddy Hook 入口：stdin 读 JSON，按需写 hookSpecificOutput
  hook dsh                            DeepSeek Harness Hook 入口：stdin 读 JSON，按需写 hookSpecificOutput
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
  --claude-root <dir>      覆盖 Claude Code 根目录（默认 ~/.claude）
  --codex-root <dir>       覆盖 Codex 根目录（默认 ~/.codex）
  --workbuddy-root <dir>   覆盖 WorkBuddy 根目录（默认 ~/.workbuddy）
  --dsh-root <dir>         覆盖 DeepSeek Harness 根目录（默认 ~/.dsh）
  --copilot-root <dir>     覆盖 GitHub Copilot CLI 根目录（默认 ~/.copilot）
  --no-antigravity         关闭 Antigravity 只读接入
  --no-claude              关闭 Claude Code 只读接入
  --no-codex               关闭 Codex 只读接入
  --no-workbuddy           关闭 WorkBuddy 只读接入
  --no-dsh                 关闭 DeepSeek Harness 只读接入
  --no-copilot             关闭 GitHub Copilot CLI 只读接入
  --no-otlp                关闭本地回环 OTLP 接收器（默认开启 127.0.0.1:12138）
  --otlp-port <port>       覆盖本地 OTLP/HTTP 监听端口（1024..65535，默认 12138）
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

artifacts 选项:
  status [--json]                     列出当前生效注入、历史待迁移项与估算首轮 Token 成本
  migrate [--json]                    迁回历史「SmartFlow 沉淀规范」到托管手册并升级旧效率围栏
  uninstall [options]                 无痕撤回外部注入（默认 --external-only，保留本地历史库）
    --id <id>                         仅卸载指定条目 ID（如 hook:codex / fence:pi）
    --category <cat>                  按类别卸载（hook / efficiency_fence / handbook_skill / handbook_rule / policy_guard / launch_agent / legacy_rule）
    --external-only                   仅撤回外部注入并保留本地历史库与托管手册（默认）
    --purge-local-data                撤回外部注入并彻底清除本地手册、策略与 SmartFlow 历史数据
    --home <dir>                      覆盖用户主目录
    --vigil-root <dir>                覆盖 ~/.vigil 根目录
    --json                            输出机器可读 JSON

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

export type CliCommand =
  | 'list'
  | 'replay'
  | 'eval'
  | 'daemon'
  | 'watch'
  | 'trace'
  | 'install-pi-beacon'
  | 'install-agy-hook'
  | 'install-claude-hook'
  | 'install-codex-hook'
  | 'install-workbuddy-hook'
  | 'install-dsh-hook'
  | 'install-copilot-hook'
  | 'install-harness-pack'
  | 'install-launch-agent'
  | 'artifacts'
  | 'immune-audit'
  | 'immune-status'
  | 'immune-trace'
  | 'flight-timeline'
  | 'topology'
  | 'ablation'
  | 'hygiene-audit'
  | 'golden-export'
  | 'copilot-hook'
  | 'hook-pre-tool'
  | 'hook-agy-post-tool'
  | 'hook-agy-pre-invocation'
  | 'hook-claude'
  | 'hook-codex'
  | 'hook-workbuddy'
  | 'hook-dsh'
  | 'help';

type ListAgentFilter =
  | 'all'
  | 'pi'
  | 'antigravity'
  | 'claude'
  | 'codex'
  | 'workbuddy'
  | 'dsh'
  | 'copilot';

export interface CliOptions {
  readonly command: CliCommand;
  readonly path?: string;
  readonly limit: number;
  readonly agent: ListAgentFilter;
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
  readonly claude: boolean;
  readonly claudeRoot?: string;
  readonly codex: boolean;
  readonly codexRoot?: string;
  readonly workbuddy: boolean;
  readonly workbuddyRoot?: string;
  readonly dsh: boolean;
  readonly dshRoot?: string;
  readonly copilot: boolean;
  readonly copilotRoot?: string;
  readonly otlp: boolean;
  readonly otlpPort?: number;
  readonly uninstall: boolean;
  readonly artifactsAction?: 'status' | 'migrate' | 'uninstall';
  readonly artifactId?: string;
  readonly artifactCategory?: ManagedArtifactCategory;
  readonly artifactUninstallMode?: ArtifactUninstallMode;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly sinceDays?: number;
  readonly days?: number;
  readonly projectDirs?: readonly string[];
  readonly dbPath?: string;
  readonly traceId?: string;
  readonly sessionFile?: string;
  readonly caseId?: string;
  readonly maxFacts?: number;
  readonly cwd?: string;
  readonly waveId?: string;
  readonly guardConfigPath?: string;
}

const VALID_ARTIFACT_CATEGORIES: ReadonlySet<string> = new Set([
  'hook',
  'efficiency_fence',
  'handbook_skill',
  'handbook_rule',
  'policy_guard',
  'launch_agent',
  'legacy_rule',
  'context_policy',
]);

function parseArtifactCategory(raw: string | undefined): ManagedArtifactCategory {
  const value = parseNonEmpty('--category', raw);
  if (!VALID_ARTIFACT_CATEGORIES.has(value)) {
    throw new UsageError(
      `--category 只支持 hook | efficiency_fence | handbook_skill | handbook_rule | policy_guard | launch_agent | legacy_rule | context_policy，收到：${value}`,
    );
  }
  return value as ManagedArtifactCategory;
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

function parsePort(flag: string, raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/u.test(raw.trim())) {
    throw new UsageError(`${flag} 需要 1024..65535 范围内的整数端口，收到：${raw ?? ''}`);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    throw new UsageError(`${flag} 需要 1024..65535 范围内的整数端口，收到：${raw}`);
  }
  return parsed;
}

function parsePositiveNumber(flag: string, raw: string | undefined): number {
  if (raw === undefined) {
    throw new UsageError(`${flag} 需要一个正数值`);
  }
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new UsageError(`${flag} 需要大于 0 的数字，收到：${raw}`);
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

function parseAgentFilter(raw: string | undefined): ListAgentFilter {
  if (raw === undefined) {
    throw new UsageError(
      '--agent 需要 all | pi | antigravity | claude | codex | workbuddy | dsh | copilot',
    );
  }
  const value = raw.trim().toLowerCase();
  if (
    value === 'all' ||
    value === 'pi' ||
    value === 'antigravity' ||
    value === 'claude' ||
    value === 'codex' ||
    value === 'workbuddy' ||
    value === 'dsh' ||
    value === 'copilot'
  ) {
    return value;
  }
  if (value === 'agy') {
    return 'antigravity';
  }
  if (value === 'claude-code') {
    return 'claude';
  }
  if (value === 'codebuddy') {
    return 'workbuddy';
  }
  if (value === 'deepseek-harness') {
    return 'dsh';
  }
  if (value === 'github-copilot') {
    return 'copilot';
  }
  throw new UsageError(
    `--agent 只支持 all | pi | antigravity | claude | codex | workbuddy | dsh | copilot，收到：${raw}`,
  );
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

export function parseArgs(argv: readonly string[]): CliOptions {
  const rest: string[] = [];
  let json = false;
  let verbose = false;
  let noColor = process.env.NO_COLOR !== undefined || process.stdout.isTTY !== true;
  let explicitLimit: number | undefined;
  let agent: ListAgentFilter = 'all';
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
  let claude = true;
  let claudeRoot: string | undefined;
  let codex = true;
  let codexRoot: string | undefined;
  let workbuddy = true;
  let workbuddyRoot: string | undefined;
  let dsh = true;
  let dshRoot: string | undefined;
  let copilot = true;
  let copilotRoot: string | undefined;
  let otlp = true;
  let otlpPort: number | undefined;
  let uninstall = false;
  let artifactId: string | undefined;
  let artifactCategory: ManagedArtifactCategory | undefined;
  let artifactUninstallMode: ArtifactUninstallMode | undefined;
  let homeDir: string | undefined;
  let vigilRoot: string | undefined;
  let sinceDays: number | undefined;
  let days: number | undefined;
  const projectDirs: string[] = [];
  let dbPath: string | undefined;
  let sessionFile: string | undefined;
  let caseId: string | undefined;
  let maxFacts: number | undefined;
  let cwd: string | undefined;
  let waveId: string | undefined;
  let guardConfigPath: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    switch (arg) {
      case '--help':
      case '-h':
      case 'help':
        return {
          command: 'help',
          limit: explicitLimit ?? DEFAULT_LIST_LIMIT,
          agent,
          json,
          verbose,
          noColor,
          llm,
          withGit,
          antigravity,
          claude,
          codex,
          workbuddy,
          dsh,
          copilot,
          otlp,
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
      case '--external-only':
        if (artifactUninstallMode === 'purge_local_data') {
          throw new UsageError('--external-only 与 --purge-local-data 不能同时使用');
        }
        artifactUninstallMode = 'external_only';
        break;
      case '--purge-local-data':
        if (artifactUninstallMode === 'external_only') {
          throw new UsageError('--external-only 与 --purge-local-data 不能同时使用');
        }
        artifactUninstallMode = 'purge_local_data';
        break;
      case '--id': {
        index += 1;
        artifactId = parseNonEmpty('--id', argv[index]);
        break;
      }
      case '--category': {
        index += 1;
        artifactCategory = parseArtifactCategory(argv[index]);
        break;
      }
      case '--home': {
        index += 1;
        homeDir = parseNonEmpty('--home', argv[index]);
        break;
      }
      case '--vigil-root': {
        index += 1;
        vigilRoot = parseNonEmpty('--vigil-root', argv[index]);
        break;
      }
      case '--since-days': {
        index += 1;
        sinceDays = parsePositiveNumber('--since-days', argv[index]);
        break;
      }
      case '--days': {
        index += 1;
        days = parsePositiveNumber('--days', argv[index]);
        break;
      }
      case '--project': {
        index += 1;
        projectDirs.push(parseNonEmpty('--project', argv[index]));
        break;
      }
      case '--db': {
        index += 1;
        dbPath = parseNonEmpty('--db', argv[index]);
        break;
      }
      case '--session-file': {
        index += 1;
        sessionFile = parseNonEmpty('--session-file', argv[index]);
        break;
      }
      case '--case-id': {
        index += 1;
        caseId = parseNonEmpty('--case-id', argv[index]);
        break;
      }
      case '--max-facts': {
        index += 1;
        maxFacts = parsePositiveInt('--max-facts', argv[index]);
        break;
      }
      case '--cwd': {
        index += 1;
        cwd = parseNonEmpty('--cwd', argv[index]);
        break;
      }
      case '--wave': {
        index += 1;
        waveId = parseNonEmpty('--wave', argv[index]);
        break;
      }
      case '--guard-config': {
        index += 1;
        guardConfigPath = parseNonEmpty('--guard-config', argv[index]);
        break;
      }
      case '--limit': {
        index += 1;
        explicitLimit = parseLimit(argv[index]);
        break;
      }
      case '--agent': {
        index += 1;
        agent = parseAgentFilter(argv[index]);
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
      case '--no-claude': {
        claude = false;
        break;
      }
      case '--claude-root': {
        index += 1;
        claudeRoot = parseNonEmpty('--claude-root', argv[index]);
        break;
      }
      case '--no-codex': {
        codex = false;
        break;
      }
      case '--codex-root': {
        index += 1;
        codexRoot = parseNonEmpty('--codex-root', argv[index]);
        break;
      }
      case '--no-workbuddy': {
        workbuddy = false;
        break;
      }
      case '--workbuddy-root': {
        index += 1;
        workbuddyRoot = parseNonEmpty('--workbuddy-root', argv[index]);
        break;
      }
      case '--no-dsh': {
        dsh = false;
        break;
      }
      case '--dsh-root': {
        index += 1;
        dshRoot = parseNonEmpty('--dsh-root', argv[index]);
        break;
      }
      case '--no-copilot': {
        copilot = false;
        break;
      }
      case '--copilot-root': {
        index += 1;
        copilotRoot = parseNonEmpty('--copilot-root', argv[index]);
        break;
      }
      case '--no-otlp': {
        otlp = false;
        break;
      }
      case '--otlp-port': {
        index += 1;
        otlpPort = parsePort('--otlp-port', argv[index]);
        break;
      }
      default: {
        if (arg.startsWith('--limit=')) {
          explicitLimit = parseLimit(arg.slice('--limit='.length));
        } else if (arg.startsWith('--agent=')) {
          agent = parseAgentFilter(arg.slice('--agent='.length));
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
        } else if (arg.startsWith('--claude-root=')) {
          claudeRoot = parseNonEmpty('--claude-root', arg.slice('--claude-root='.length));
        } else if (arg.startsWith('--codex-root=')) {
          codexRoot = parseNonEmpty('--codex-root', arg.slice('--codex-root='.length));
        } else if (arg.startsWith('--workbuddy-root=')) {
          workbuddyRoot = parseNonEmpty('--workbuddy-root', arg.slice('--workbuddy-root='.length));
        } else if (arg.startsWith('--dsh-root=')) {
          dshRoot = parseNonEmpty('--dsh-root', arg.slice('--dsh-root='.length));
        } else if (arg.startsWith('--copilot-root=')) {
          copilotRoot = parseNonEmpty('--copilot-root', arg.slice('--copilot-root='.length));
        } else if (arg.startsWith('--otlp-port=')) {
          otlpPort = parsePort('--otlp-port', arg.slice('--otlp-port='.length));
        } else if (arg.startsWith('--id=')) {
          artifactId = parseNonEmpty('--id', arg.slice('--id='.length));
        } else if (arg.startsWith('--category=')) {
          artifactCategory = parseArtifactCategory(arg.slice('--category='.length));
        } else if (arg.startsWith('--home=')) {
          homeDir = parseNonEmpty('--home', arg.slice('--home='.length));
        } else if (arg.startsWith('--vigil-root=')) {
          vigilRoot = parseNonEmpty('--vigil-root', arg.slice('--vigil-root='.length));
        } else if (arg.startsWith('--since-days=')) {
          sinceDays = parsePositiveNumber('--since-days', arg.slice('--since-days='.length));
        } else if (arg.startsWith('--days=')) {
          days = parsePositiveNumber('--days', arg.slice('--days='.length));
        } else if (arg.startsWith('--project=')) {
          projectDirs.push(parseNonEmpty('--project', arg.slice('--project='.length)));
        } else if (arg.startsWith('--db=')) {
          dbPath = parseNonEmpty('--db', arg.slice('--db='.length));
        } else if (arg.startsWith('--session-file=')) {
          sessionFile = parseNonEmpty('--session-file', arg.slice('--session-file='.length));
        } else if (arg.startsWith('--case-id=')) {
          caseId = parseNonEmpty('--case-id', arg.slice('--case-id='.length));
        } else if (arg.startsWith('--max-facts=')) {
          maxFacts = parsePositiveInt('--max-facts', arg.slice('--max-facts='.length));
        } else if (arg.startsWith('--cwd=')) {
          cwd = parseNonEmpty('--cwd', arg.slice('--cwd='.length));
        } else if (arg.startsWith('--wave=')) {
          waveId = parseNonEmpty('--wave', arg.slice('--wave='.length));
        } else if (arg.startsWith('--guard-config=')) {
          guardConfigPath = parseNonEmpty('--guard-config', arg.slice('--guard-config='.length));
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
    agent,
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
    claude,
    claudeRoot,
    codex,
    codexRoot,
    workbuddy,
    workbuddyRoot,
    dsh,
    dshRoot,
    copilot,
    copilotRoot,
    otlp,
    otlpPort,
    uninstall,
    artifactId,
    artifactCategory,
    artifactUninstallMode,
    homeDir,
    vigilRoot,
    sinceDays,
    days,
    ...(projectDirs.length > 0 ? { projectDirs } : {}),
    dbPath,
    sessionFile,
    caseId,
    maxFacts,
    cwd,
    waveId,
    guardConfigPath,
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
    command === 'install-claude-hook' ||
    command === 'install-codex-hook' ||
    command === 'install-workbuddy-hook' ||
    command === 'install-dsh-hook' ||
    command === 'install-copilot-hook' ||
    command === 'copilot-hook' ||
    command === 'install-harness-pack' ||
    command === 'install-launch-agent'
  ) {
    if (positional.length > 0) {
      throw new UsageError(`${command} 不接受位置参数，多余参数：${positional.join(' ')}`);
    }
    return { ...base, command };
  }
  if (command === 'artifacts') {
    const sub = positional[0];
    if (sub !== 'status' && sub !== 'migrate' && sub !== 'uninstall') {
      throw new UsageError(
        sub === undefined
          ? 'artifacts 需要子命令：status | migrate | uninstall'
          : `未知 artifacts 子命令：${sub}（支持 status | migrate | uninstall）`,
      );
    }
    if (positional.length > 1) {
      throw new UsageError(`artifacts ${sub} 不接受额外位置参数：${positional.slice(1).join(' ')}`);
    }
    return { ...base, command: 'artifacts', artifactsAction: sub };
  }
  if (command === 'immune-audit') {
    if (positional.length > 0) {
      throw new UsageError(`immune-audit 不接受位置参数，多余参数：${positional.join(' ')}`);
    }
    return { ...base, command: 'immune-audit' };
  }
  if (command === 'immune-status') {
    if (positional.length > 0) {
      throw new UsageError(`immune-status 不接受位置参数，多余参数：${positional.join(' ')}`);
    }
    return { ...base, command: 'immune-status' };
  }
  if (command === 'flight-timeline') {
    if (positional.length > 0) {
      throw new UsageError(`flight-timeline 不接受位置参数，多余参数：${positional.join(' ')}`);
    }
    return { ...base, command: 'flight-timeline' };
  }
  if (command === 'topology') {
    if (positional.length > 0) {
      throw new UsageError(`topology 不接受位置参数，多余参数：${positional.join(' ')}`);
    }
    return { ...base, command: 'topology' };
  }
  if (command === 'ablation') {
    if (positional.length > 0) {
      throw new UsageError(`ablation 不接受位置参数，多余参数：${positional.join(' ')}`);
    }
    return { ...base, command: 'ablation' };
  }
  if (command === 'hygiene-audit') {
    if (positional.length > 0) {
      throw new UsageError(`hygiene-audit 不接受位置参数，多余参数：${positional.join(' ')}`);
    }
    return { ...base, command: 'hygiene-audit' };
  }
  if (command === 'immune-trace') {
    const traceId = positional[0];
    if (traceId === undefined || traceId.trim().length === 0) {
      throw new UsageError('immune-trace 需要 traceId，例如：immune-trace it_0123456789abcdef');
    }
    if (positional.length > 1) {
      throw new UsageError(
        `immune-trace 只接受一个 traceId，多余参数：${positional.slice(1).join(' ')}`,
      );
    }
    return { ...base, command: 'immune-trace', traceId: traceId.trim() };
  }
  if (command === 'golden') {
    const sub = positional[0];
    if (sub !== 'export') {
      throw new UsageError(
        sub === undefined
          ? 'golden 需要子命令：export <traceId>'
          : `未知 golden 子命令：${sub}（仅支持 export）`,
      );
    }
    const traceId = positional[1];
    if (traceId === undefined || traceId.trim().length === 0) {
      throw new UsageError('golden export 需要 traceId，例如：golden export it_0123456789abcdef');
    }
    if (positional.length > 2) {
      throw new UsageError(
        `golden export 只接受一个 traceId，多余参数：${positional.slice(2).join(' ')}`,
      );
    }
    return { ...base, command: 'golden-export', traceId: traceId.trim() };
  }
  if (command === 'hook') {
    const sub = positional[0];
    if (sub === undefined) {
      throw new UsageError(
        'hook 需要子命令：pre-tool | agy-post-tool | agy-pre-invocation | claude | codex | workbuddy | dsh | copilot',
      );
    }
    if (
      sub !== 'pre-tool' &&
      sub !== 'agy-post-tool' &&
      sub !== 'agy-pre-invocation' &&
      sub !== 'claude' &&
      sub !== 'codex' &&
      sub !== 'workbuddy' &&
      sub !== 'dsh' &&
      sub !== 'copilot'
    ) {
      throw new UsageError(
        `未知 hook 子命令：${sub}（支持 pre-tool | agy-post-tool | agy-pre-invocation | claude | codex | workbuddy | dsh | copilot）`,
      );
    }
    if (positional.length > 1) {
      throw new UsageError(`hook ${sub} 不接受额外参数，多余参数：${positional.slice(1).join(' ')}`);
    }
    const hookCmd: CliCommand =
      sub === 'agy-post-tool'
        ? 'hook-agy-post-tool'
        : sub === 'agy-pre-invocation'
          ? 'hook-agy-pre-invocation'
          : sub === 'claude'
            ? 'hook-claude'
            : sub === 'codex'
              ? 'hook-codex'
              : sub === 'workbuddy'
                ? 'hook-workbuddy'
                : sub === 'dsh'
                  ? 'hook-dsh'
                  : sub === 'copilot'
                    ? 'copilot-hook'
                    : 'hook-pre-tool';
    return { ...base, command: hookCmd };
  }
  throw new UsageError(`未知子命令：${command}`);
}

function createEngine() {
  return new SessionEngine();
}

interface DiagnoserChoice {
  readonly diagnoser: SemanticDiagnoserPort;
  readonly assetReviewer?: AssetReviewerPort;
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
  const assetReviewer = new OpenAIAssetReviewerAdapter({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    ...(config.providerName === undefined ? {} : { providerName: config.providerName }),
    ...(usageLedger === undefined ? {} : { usageLedger }),
  });
  const provider = config.providerName === undefined ? '' : `${config.providerName} · `;
  return {
    diagnoser: adapter,
    assetReviewer,
    ...(cache === undefined ? {} : { cache }),
    ...(usageLedger === undefined ? {} : { usageLedger }),
    note: `L2 语义诊断已启用：${provider}${config.model}（配置来源 ${config.source}）`,
  };
}

function buildLlmAdaptersFromManager(
  manager: LlmConfigManager,
  deps: {
    readonly fallback: SemanticDiagnoserPort;
    readonly cache: SemanticCachePort;
    readonly usageLedger: UsageLedgerPort;
    readonly policyStore?: DistillPolicyStore;
  },
): {
  readonly diagnoser: SemanticDiagnoserPort;
  readonly assetReviewer?: AssetReviewerPort;
  readonly semanticJudge?: SemanticJudgePort;
  readonly projectRetrospectiveSynthesizer?: ProjectRetrospectiveSynthesizerPort;
  readonly diagnosisEndpoint?: ResolvedLlmEndpoint;
  readonly assetReviewEndpoint?: ResolvedLlmEndpoint;
} {
  const diagnosisEndpoint = manager.resolveActiveDiagnosis();
  const assetReviewEndpoint = manager.resolveActiveAssetReview();

  const diagnoser: SemanticDiagnoserPort =
    diagnosisEndpoint === undefined
      ? deps.fallback
      : new OpenAICompatibleDiagnoserAdapter({
          baseUrl: diagnosisEndpoint.baseUrl,
          apiKey: diagnosisEndpoint.apiKey,
          model: diagnosisEndpoint.model,
          apiFormat: diagnosisEndpoint.apiFormat,
          authHeaderMode: diagnosisEndpoint.authHeaderMode,
          providerName: diagnosisEndpoint.providerName,
          ...(diagnosisEndpoint.timeoutMs === undefined
            ? {}
            : { timeoutMs: diagnosisEndpoint.timeoutMs }),
          fallback: deps.fallback,
          cache: deps.cache,
          usageLedger: deps.usageLedger,
        });

  const assetReviewer: AssetReviewerPort | undefined =
    assetReviewEndpoint === undefined
      ? undefined
      : new OpenAIAssetReviewerAdapter({
          baseUrl: assetReviewEndpoint.baseUrl,
          apiKey: assetReviewEndpoint.apiKey,
          model: assetReviewEndpoint.model,
          apiFormat: assetReviewEndpoint.apiFormat,
          authHeaderMode: assetReviewEndpoint.authHeaderMode,
          providerName: assetReviewEndpoint.providerName,
          ...(assetReviewEndpoint.timeoutMs === undefined
            ? {}
            : { timeoutMs: assetReviewEndpoint.timeoutMs }),
          usageLedger: deps.usageLedger,
        });

  const judgeEndpoint = assetReviewEndpoint ?? diagnosisEndpoint;
  const semanticJudge: SemanticJudgePort | undefined =
    judgeEndpoint === undefined
      ? undefined
      : new OpenAISemanticJudgeAdapter({
          baseUrl: judgeEndpoint.baseUrl,
          apiKey: judgeEndpoint.apiKey,
          model: judgeEndpoint.model,
          apiFormat: judgeEndpoint.apiFormat,
          authHeaderMode: judgeEndpoint.authHeaderMode,
          providerName: judgeEndpoint.providerName,
          ...(judgeEndpoint.timeoutMs === undefined
            ? {}
            : { timeoutMs: judgeEndpoint.timeoutMs }),
          usageLedger: deps.usageLedger,
          ...(deps.policyStore === undefined ? {} : { policyStore: deps.policyStore }),
        });

  const projectRetrospectiveSynthesizer: ProjectRetrospectiveSynthesizerPort | undefined =
    judgeEndpoint === undefined
      ? undefined
      : new OpenAIProjectRetrospectiveSynthesizer({
          baseUrl: judgeEndpoint.baseUrl,
          apiKey: judgeEndpoint.apiKey,
          model: judgeEndpoint.model,
          apiFormat: judgeEndpoint.apiFormat,
          authHeaderMode: judgeEndpoint.authHeaderMode,
          providerName: judgeEndpoint.providerName,
          timeoutMs: Math.max(judgeEndpoint.timeoutMs ?? 0, 120_000),
          usageLedger: deps.usageLedger,
        });

  return {
    diagnoser,
    ...(assetReviewer === undefined ? {} : { assetReviewer }),
    ...(semanticJudge === undefined ? {} : { semanticJudge }),
    ...(projectRetrospectiveSynthesizer === undefined ? {} : { projectRetrospectiveSynthesizer }),
    ...(diagnosisEndpoint === undefined ? {} : { diagnosisEndpoint }),
    ...(assetReviewEndpoint === undefined ? {} : { assetReviewEndpoint }),
  };
}

export interface LlmAdapterUpdatePayload {
  readonly diagnoser: SemanticDiagnoserPort;
  readonly assetReviewer?: AssetReviewerPort;
  readonly semanticJudge?: SemanticJudgePort;
  readonly projectRetrospectiveSynthesizer?: ProjectRetrospectiveSynthesizerPort;
}

export function toLlmAdapterUpdatePayload(adapters: {
  readonly diagnoser: SemanticDiagnoserPort;
  readonly assetReviewer?: AssetReviewerPort;
  readonly semanticJudge?: SemanticJudgePort;
  readonly projectRetrospectiveSynthesizer?: ProjectRetrospectiveSynthesizerPort;
}): LlmAdapterUpdatePayload {
  return {
    diagnoser: adapters.diagnoser,
    ...(adapters.assetReviewer === undefined
      ? {}
      : { assetReviewer: adapters.assetReviewer }),
    ...(adapters.semanticJudge === undefined
      ? {}
      : { semanticJudge: adapters.semanticJudge }),
    ...(adapters.projectRetrospectiveSynthesizer === undefined
      ? {}
      : { projectRetrospectiveSynthesizer: adapters.projectRetrospectiveSynthesizer }),
  };
}

export function buildLlmConfigLifecycleHandlers(deps: {
  readonly llmConfigManager: LlmConfigManager;
  readonly fallback: SemanticDiagnoserPort;
  readonly cache: SemanticCachePort;
  readonly usageLedger: UsageLedgerPort;
  readonly policyStore?: DistillPolicyStore;
  readonly getDaemon: () => Pick<
    LiveDaemon,
    'updateLlmAdapters' | 'broadcastLlmConfigSnapshot'
  >;
}): {
  readonly getLlmConfig: () => ReturnType<LlmConfigManager['getSnapshot']>;
  readonly onLlmConfigRefresh: () => ReturnType<LlmConfigManager['refresh']>;
  readonly onLlmConfigSave: (
    req: Parameters<LlmConfigManager['save']>[0],
  ) => ReturnType<LlmConfigManager['save']>;
  readonly onLlmConfigTest: (
    req: Parameters<LlmConfigManager['testConnectivity']>[0],
  ) => ReturnType<LlmConfigManager['testConnectivity']>;
} {
  const reloadAdapters = (): void => {
    const nextAdapters = buildLlmAdaptersFromManager(deps.llmConfigManager, {
      fallback: deps.fallback,
      cache: deps.cache,
      usageLedger: deps.usageLedger,
      ...(deps.policyStore === undefined ? {} : { policyStore: deps.policyStore }),
    });
    deps.getDaemon().updateLlmAdapters(toLlmAdapterUpdatePayload(nextAdapters));
  };

  return {
    getLlmConfig: () => deps.llmConfigManager.getSnapshot(),
    onLlmConfigRefresh: () => {
      const snapshot = deps.llmConfigManager.refresh();
      reloadAdapters();
      deps.getDaemon().broadcastLlmConfigSnapshot(snapshot);
      return snapshot;
    },
    onLlmConfigSave: (req) => {
      const result = deps.llmConfigManager.save(req);
      if (result.ok) {
        reloadAdapters();
      }
      return result;
    },
    onLlmConfigTest: (req) => deps.llmConfigManager.testConnectivity(req),
  };
}

function sessionSortTimestamp(session: DiscoveredSession): number {
  const withStartedAt = session as DiscoveredSession & { readonly startedAt?: number };
  return typeof withStartedAt.startedAt === 'number' && Number.isFinite(withStartedAt.startedAt)
    ? withStartedAt.startedAt
    : session.modifiedAt;
}

async function runList(options: CliOptions): Promise<number> {
  const adapters: EventIngestionPort[] = [];
  if (options.agent === 'all' || options.agent === 'pi') {
    const { PiJsonlAdapter } = await import('../adapters/pi-jsonl/index.js');
    adapters.push(
      new PiJsonlAdapter({
        ...(options.sessionsRoot === undefined ? {} : { sessionsRoot: options.sessionsRoot }),
      }),
    );
  }
  if (options.agent === 'all' || options.agent === 'claude') {
    const { ClaudeCodeAdapter } = await import('../adapters/claude-code/index.js');
    adapters.push(
      new ClaudeCodeAdapter({
        ...(options.claudeRoot === undefined ? {} : { claudeRoot: options.claudeRoot }),
      }),
    );
  }
  if (options.agent === 'all' || options.agent === 'codex') {
    const { CodexAdapter } = await import('../adapters/codex/index.js');
    adapters.push(
      new CodexAdapter({
        ...(options.codexRoot === undefined ? {} : { codexRoot: options.codexRoot }),
      }),
    );
  }
  if (options.agent === 'all' || options.agent === 'workbuddy') {
    const { WorkBuddyAdapter } = await import('../adapters/workbuddy/index.js');
    adapters.push(
      new WorkBuddyAdapter({
        ...(options.workbuddyRoot === undefined ? {} : { workBuddyRoot: options.workbuddyRoot }),
      }),
    );
  }
  if (options.agent === 'all' || options.agent === 'dsh') {
    const { DshAdapter } = await import('../adapters/dsh/index.js');
    adapters.push(
      new DshAdapter({
        ...(options.dshRoot === undefined ? {} : { dshRoot: options.dshRoot }),
      }),
    );
  }
  if (options.agent === 'all' || options.agent === 'copilot') {
    const { CopilotAdapter } = await import('../adapters/copilot/index.js');
    adapters.push(
      new CopilotAdapter({
        ...(options.copilotRoot === undefined ? {} : { copilotRoot: options.copilotRoot }),
      }),
    );
  }

  const settled = await Promise.allSettled(
    adapters.map((adapter) =>
      adapter.discoverSessions !== undefined
        ? adapter.discoverSessions({ limit: options.limit })
        : Promise.resolve<readonly DiscoveredSession[]>([]),
    ),
  );
  const combined: DiscoveredSession[] = [];
  for (const result of settled) {
    if (result.status === 'fulfilled') {
      combined.push(...result.value);
    }
  }
  combined.sort(
    (left, right) =>
      sessionSortTimestamp(right) - sessionSortTimestamp(left) ||
      right.modifiedAt - left.modifiedAt,
  );
  const sessions = combined.slice(0, options.limit);
  const { formatSessionList } = await import('./report-formatter.js');
  process.stdout.write(`${formatSessionList(sessions)}\n`);
  return 0;
}

async function readHeadText(filePath: string, maxBytes = 16 * 1024): Promise<string> {
  try {
    const handle = await open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
}

async function detectReplayIngestionAdapter(sourcePath: string): Promise<EventIngestionPort> {
  const parserOpts = { classifyAction, normalizeErrorFingerprint };
  const forward = sourcePath.replace(/\\/gu, '/');
  if (sourcePath.toLowerCase().endsWith('.jsonl.zstd') || forward.includes('/.dsh/')) {
    const { DshAdapter } = await import('../adapters/dsh/index.js');
    return new DshAdapter(parserOpts);
  }
  if (forward.includes('/.copilot/')) {
    const { CopilotAdapter } = await import('../adapters/copilot/index.js');
    return new CopilotAdapter(parserOpts);
  }

  const head = await readHeadText(sourcePath);
  const firstLine = head
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  if (firstLine !== undefined) {
    try {
      const parsed = JSON.parse(firstLine) as Record<string, unknown>;
      const type = parsed.type;
      if (
        type === 'session-meta' ||
        type === 'function_call' ||
        type === 'function_call_result' ||
        '__codebuddyLocal' in parsed
      ) {
        const { WorkBuddyAdapter } = await import('../adapters/workbuddy/index.js');
        return new WorkBuddyAdapter(parserOpts);
      }
      if (
        type === 'session_meta' ||
        type === 'turn_context' ||
        type === 'event_msg' ||
        type === 'response_item'
      ) {
        const { CodexAdapter } = await import('../adapters/codex/index.js');
        return new CodexAdapter(parserOpts);
      }
      if (
        type === 'session.start' ||
        type === 'session_start' ||
        type === 'user.message' ||
        type === 'tool.execution_start' ||
        type === 'tool.execution_complete' ||
        type === 'session.task_complete' ||
        type === 'session.idle'
      ) {
        const { CopilotAdapter } = await import('../adapters/copilot/index.js');
        return new CopilotAdapter(parserOpts);
      }
      if (
        type === 'user/message' ||
        type === 'turn/start' ||
        type === 'tool/call' ||
        type === 'tool/result' ||
        type === 'assistant/message' ||
        type === 'turn/end' ||
        type === 'hook/invoked' ||
        type === 'session_header' ||
        type === 'session/header' ||
        (typeof parsed.id === 'string' &&
          ('createdAt' in parsed || 'agentPreset' in parsed || 'delegationDepth' in parsed))
      ) {
        const { DshAdapter } = await import('../adapters/dsh/index.js');
        return new DshAdapter(parserOpts);
      }
      if (
        typeof parsed.sessionId === 'string' ||
        typeof parsed.uuid === 'string' ||
        type === 'user' ||
        type === 'assistant' ||
        type === 'queue-operation' ||
        type === 'file-history-snapshot' ||
        type === 'attachment'
      ) {
        const { ClaudeCodeAdapter } = await import('../adapters/claude-code/index.js');
        return new ClaudeCodeAdapter(parserOpts);
      }
      if (type === 'session') {
        const { PiJsonlAdapter } = await import('../adapters/pi-jsonl/index.js');
        return new PiJsonlAdapter(parserOpts);
      }
    } catch {
      /* 非 JSON 首行：走路径启发式兜底 */
    }
  }

  if (forward.includes('/.workbuddy/')) {
    const { WorkBuddyAdapter } = await import('../adapters/workbuddy/index.js');
    return new WorkBuddyAdapter(parserOpts);
  }
  if (basename(sourcePath).startsWith('rollout-') || forward.includes('/.codex/')) {
    const { CodexAdapter } = await import('../adapters/codex/index.js');
    return new CodexAdapter(parserOpts);
  }
  if (forward.includes('/.claude/')) {
    const { ClaudeCodeAdapter } = await import('../adapters/claude-code/index.js');
    return new ClaudeCodeAdapter(parserOpts);
  }
  const { PiJsonlAdapter } = await import('../adapters/pi-jsonl/index.js');
  return new PiJsonlAdapter(parserOpts);
}

async function runReplay(options: CliOptions): Promise<number> {
  const sourcePath = options.path!;
  const choice = chooseDiagnoser(options);
  if (choice.note !== undefined) {
    process.stderr.write(`${choice.note}\n`);
  }

  const [{ ReplayService }, { formatReplayReport }, ingestion] = await Promise.all([
    import('./replay-service.js'),
    import('./report-formatter.js'),
    detectReplayIngestionAdapter(sourcePath),
  ]);
  const groundTruth = options.withGit
    ? new (await import('../adapters/git-ground-truth/index.js')).GitGroundTruthAdapter()
    : undefined;
  const service = new ReplayService({
    ingestion,
    diagnoser: choice.diagnoser,
    createEngine,
    ...(groundTruth === undefined ? {} : { groundTruth }),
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

  const { runGoldenEval, formatGoldenEvalReport } = await import('./golden-eval.js');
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

async function removeSocketFile(socketPath: string): Promise<void> {
  try {
    await rm(socketPath, { force: true });
  } catch {
    // The IPC adapter already unlinked it, or it was never created.
  }
}

export function createDaemonLlmConfigManager(
  options: Pick<CliOptions, 'llm' | 'baseUrl' | 'model'>,
  managerOptions?: Omit<LlmConfigManagerOptions, 'defaultEnabled' | 'explicitOverride'>,
): LlmConfigManager {
  const hasExplicitOverride =
    Boolean(options.baseUrl?.trim()) || Boolean(options.model?.trim());
  return new LlmConfigManager({
    ...managerOptions,
    defaultEnabled: options.llm !== 'off' && hasExplicitOverride,
    ...(options.baseUrl || options.model
      ? {
          explicitOverride: {
            ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
            ...(options.model ? { model: options.model } : {}),
          },
        }
      : {}),
  });
}

async function runDaemon(options: CliOptions): Promise<number> {
  const [
    { defaultAntigravityRoot },
    { AntigravityLiveTailer },
    { ClaudeCodeLiveTailer, defaultClaudeRoot },
    { CodexLiveTailer, defaultCodexRoot },
    { WorkBuddyLiveTailer, defaultWorkBuddyRoot },
    { DshLiveTailer, defaultDshRoot },
    { CopilotLiveTailer, defaultCopilotRoot },
    { PiLiveTailer },
    { OtelLiveReceiver, OtlpToolIntegrationManager, loadOtelConfigSync },
    { UnixSocketServer, defaultSocketPath },
    { GitGroundTruthAdapter },
    { FsPolicyEvaluator },
    { HygieneSnoozeStore },
    { SqliteTrapMemoryAdapter },
    { SqliteCommandBaselinesAdapter, defaultSmartFlowTraceDbPath },
    { SqliteAssetWorkbenchAdapter, ensureTraceDbPerformanceIndexes },
    { DistillPolicyStore },
    { cleanupLegacySkillGateDeliveryContractsSync },
    { SqliteHarnessAdoptionRecorder },
    { createDefaultExternalTaskResolvers },
    { MacOsProcessProbeAdapter },
    { FileTraceRecorder, defaultTraceLogDir },
    { HarnessWorkshopService },
    { CostWorkshopService },
    { ProjectRetrospectiveService },
    { SmartFlowBackgroundSyncer },
    { RuntimeStateStore },
    { SourceRegistry },
    { LiveDaemon },
  ] = await Promise.all([
    import('../adapters/antigravity/index.js'),
    import('../adapters/antigravity/live-tailer.js'),
    import('../adapters/claude-code/index.js'),
    import('../adapters/codex/index.js'),
    import('../adapters/workbuddy/index.js'),
    import('../adapters/dsh/index.js'),
    import('../adapters/copilot/index.js'),
    import('../adapters/pi-jsonl/live-tailer.js'),
    import('../adapters/otel/index.js'),
    import('../adapters/ipc/index.js'),
    import('../adapters/git-ground-truth/index.js'),
    import('../adapters/policy/fs-policy-loader.js'),
    import('../adapters/hygiene/hygiene-snooze-store.js'),
    import('../adapters/smartflow/trap-memory.js'),
    import('../adapters/smartflow/command-baselines.js'),
    import('../adapters/smartflow/asset-workbench.js'),
    import('../adapters/smartflow/distill-policy-store.js'),
    import('../adapters/policy/fs-policy-writer.js'),
    import('../adapters/smartflow/harness-adoption-recorder.js'),
    import('./external-task-providers.js'),
    import('../adapters/process-probe/index.js'),
    import('../adapters/trace-recorder/index.js'),
    import('../adapters/smartflow/harness-workshop.js'),
    import('../adapters/smartflow/cost-workshop.js'),
    import('../adapters/smartflow/project-retrospective-service.js'),
    import('./daemon/smartflow-syncer.js'),
    import('./daemon/runtime-state-store.js'),
    import('./daemon/source-registry.js'),
    import('./live-daemon.js'),
  ]);

  const socketPath = options.socketPath ?? defaultSocketPath();
  let usageLedger: JsonlUsageLedger | undefined;
  const usageLedgerDelegate: UsageLedgerPort = {
    record: (entry) => usageLedger?.record(entry),
    getSummary: () =>
      usageLedger?.getSummary() ?? {
        model: 'unknown',
        remoteCalls: 0,
        localCacheHits: 0,
        degradedCalls: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        promptCacheHitTokens: 0,
        avgLatencyMs: 0,
      },
  };
  const llmConfigManager = createDaemonLlmConfigManager(options, {
    usageLedger: usageLedgerDelegate,
  });
  const fallback = new NoOpDiagnoserAdapter();
  const cache = new FileSemanticCache();
  const initialDiagEndpoint = llmConfigManager.resolveActiveDiagnosis();
  usageLedger = new JsonlUsageLedger(
    initialDiagEndpoint === undefined ? {} : { defaultModel: initialDiagEndpoint.model },
  );
  const distillPolicyStore = new DistillPolicyStore();
  const legacySkillGateCleanup = cleanupLegacySkillGateDeliveryContractsSync();
  if (legacySkillGateCleanup.removedContracts > 0) {
    process.stderr.write(
      `[Vigil] 已自动清理 ${legacySkillGateCleanup.removedContracts} 条历史 skill-gate 对话级交付契约（覆盖 ${legacySkillGateCleanup.cleanedFiles} 个项目；提交前门禁仍由 skill-runtime-guard 独立守护）。\n`,
    );
  }
  const initialAdapters = buildLlmAdaptersFromManager(llmConfigManager, {
    fallback,
    cache,
    usageLedger,
    policyStore: distillPolicyStore,
  });
  if (initialAdapters.diagnosisEndpoint !== undefined) {
    const ep = initialAdapters.diagnosisEndpoint;
    process.stderr.write(
      `L2 语义诊断已启用：${ep.providerName} · ${ep.model} (${ep.apiFormat}，配置来源 ${ep.source})\n`,
    );
  } else if (options.llm !== 'off') {
    process.stderr.write(
      '未启用外部 LLM 诊断（默认仅发现本机配置、不自动调用外部模型；如需启用请在设置中授权或传入 --base-url/--model）。\n',
    );
  }

  const piTailer = new PiLiveTailer({
    ...(options.sessionsRoot === undefined ? {} : { sessionsRoot: options.sessionsRoot }),
    classifyAction,
    normalizeErrorFingerprint,
  });
  const antigravityRoot = options.antigravityRoot ?? defaultAntigravityRoot();
  const agyTailer = new AntigravityLiveTailer({
    ...(options.antigravityRoot === undefined ? {} : { antigravityRoot: options.antigravityRoot }),
    classifyAction,
    normalizeErrorFingerprint,
  });
  const claudeRoot = options.claudeRoot ?? defaultClaudeRoot();
  const claudeTailer = new ClaudeCodeLiveTailer({
    ...(options.claudeRoot === undefined ? {} : { claudeRoot: options.claudeRoot }),
    classifyAction,
    normalizeErrorFingerprint,
  });
  const codexRoot = options.codexRoot ?? defaultCodexRoot();
  const codexTailer = new CodexLiveTailer({
    ...(options.codexRoot === undefined ? {} : { codexRoot: options.codexRoot }),
    classifyAction,
    normalizeErrorFingerprint,
  });
  const workBuddyRoot = options.workbuddyRoot ?? defaultWorkBuddyRoot();
  const workBuddyTailer = new WorkBuddyLiveTailer({
    ...(options.workbuddyRoot === undefined ? {} : { workBuddyRoot: options.workbuddyRoot }),
    classifyAction,
    normalizeErrorFingerprint,
  });
  const dshRoot = options.dshRoot ?? defaultDshRoot();
  const dshTailer = new DshLiveTailer({
    ...(options.dshRoot === undefined ? {} : { dshRoot: options.dshRoot }),
    classifyAction,
    normalizeErrorFingerprint,
  });
  const copilotRoot = options.copilotRoot ?? defaultCopilotRoot();
  const copilotTailer = new CopilotLiveTailer({
    ...(options.copilotRoot === undefined ? {} : { copilotRoot: options.copilotRoot }),
    classifyAction,
    normalizeErrorFingerprint,
  });

  const disabledByCli = new Set<ManagedAgentSourceId>();
  if (!options.antigravity) disabledByCli.add('antigravity');
  if (!options.claude) disabledByCli.add('claude-code');
  if (!options.codex) disabledByCli.add('codex');
  if (!options.workbuddy) disabledByCli.add('workbuddy');
  if (!options.dsh) disabledByCli.add('dsh');
  if (!options.copilot) disabledByCli.add('copilot');

  let daemonRef: LiveDaemon | undefined;
  const adoptionRecorder = new SqliteHarnessAdoptionRecorder();
  const sourceRegistry = new SourceRegistry({
    tailers: {
      pi: piTailer,
      antigravity: agyTailer,
      'claude-code': claudeTailer,
      codex: codexTailer,
      workbuddy: workBuddyTailer,
      dsh: dshTailer,
      copilot: copilotTailer,
    },
    ...(options.antigravityRoot === undefined ? {} : { antigravityRoot: options.antigravityRoot }),
    ...(options.claudeRoot === undefined ? {} : { claudeRoot: options.claudeRoot }),
    ...(options.codexRoot === undefined ? {} : { codexRoot: options.codexRoot }),
    ...(options.workbuddyRoot === undefined ? {} : { workBuddyRoot: options.workbuddyRoot }),
    ...(options.dshRoot === undefined ? {} : { dshRoot: options.dshRoot }),
    ...(options.copilotRoot === undefined ? {} : { copilotRoot: options.copilotRoot }),
    disabledByCli,
    adoptionRecorder,
    onSourceDisabled: (sourceId) => {
      daemonRef?.removeSessionsByAgentType(sourceId);
    },
    onRecordExternalArtifact: (entry) => daemonRef?.recordExternalArtifact(entry),
    onExternalArtifactMutated: () => {
      if (daemonRef === undefined) return;
      return daemonRef.refreshManagedArtifacts().then(() => undefined);
    },
    onLog: (message) => process.stderr.write(`[vigil] ${message}\n`),
  });

  const server = new UnixSocketServer({
    socketPath,
    onRuntimeGuardrailConfig: (enabled) => {
      daemonRef?.setRuntimeGuardrailHintsEnabled(enabled);
    },
    onDangerousCommandGuardConfig: (enabled) => {
      daemonRef?.setDangerousCommandGuardEnabled(enabled);
    },
  });
  const groundTruth = new GitGroundTruthAdapter({ timeoutMs: 1500 });
  const policyEvaluator = new FsPolicyEvaluator();
  const trapMemory = new SqliteTrapMemoryAdapter();
  const assetWorkbench = new SqliteAssetWorkbenchAdapter({
    policyStore: distillPolicyStore,
    hasLlmConfigured: () =>
      llmConfigManager.resolveActiveAssetReview() !== undefined ||
      llmConfigManager.resolveActiveDiagnosis() !== undefined,
  });
  ensureTraceDbPerformanceIndexes(defaultSmartFlowTraceDbPath());
  const commandBaselinesAdapter = new SqliteCommandBaselinesAdapter();
  const commandBaselines = commandBaselinesAdapter.loadBaselines();
  const processProbe = new MacOsProcessProbeAdapter();
  const externalTaskResolvers = createDefaultExternalTaskResolvers();
  const traceRecorder = new FileTraceRecorder({ source: 'daemon' });
  const runtimeStateStore = new RuntimeStateStore({
    onError: (error) =>
      process.stderr.write(
        `[vigil] runtimeStateStore error: ${error instanceof Error ? errorToString(error) : String(error)}\n`,
      ),
  });
  const hygieneSnoozeStore = new HygieneSnoozeStore({
    onError: (error) =>
      process.stderr.write(
        `[vigil] hygieneSnoozeStore error: ${error instanceof Error ? errorToString(error) : String(error)}\n`,
      ),
  });
  let smartflowSyncer: InstanceType<typeof SmartFlowBackgroundSyncer> | undefined;
  const harnessWorkshop = new HarnessWorkshopService({
    resolvePlaybooksForSource: (sourceId) => sourceRegistry.getInstalledHarnessPlaybooks(sourceId),
    syncBeforeAudit: async () => {
      await smartflowSyncer?.runOrWait();
    },
    onUpdate: (snapshot) => {
      daemonRef?.broadcastHarnessWorkshop(snapshot);
    },
    onLog: (message) => process.stderr.write(`[vigil] ${message}\n`),
  });
  const costWorkshop = new CostWorkshopService({
    onSnapshotChange: (snapshot) => {
      daemonRef?.broadcastCostAuditSnapshot(snapshot);
    },
    onLog: (message) => process.stderr.write(`[vigil] ${message}\n`),
  });
  const projectRetrospective = new ProjectRetrospectiveService({
    synthesizer: initialAdapters.projectRetrospectiveSynthesizer,
    onSnapshotChange: (snapshot, meta) => {
      daemonRef?.broadcastProjectRetrospectiveSnapshot(snapshot, meta);
    },
    onLog: (message) => process.stderr.write(`[vigil] ${message}\n`),
  });
  const { projectRetrospectiveSynthesizer: _initRetrospectiveSynth, ...initialDaemonAdapters } =
    toLlmAdapterUpdatePayload(initialAdapters);
  const llmConfigHandlers = buildLlmConfigLifecycleHandlers({
    llmConfigManager,
    fallback,
    cache,
    usageLedger,
    policyStore: distillPolicyStore,
    getDaemon: () => daemon,
  });
  const otelConfig = loadOtelConfigSync();
  const otlpEnabled = options.otlp ? otelConfig.enabled : false;
  const otlpPort = options.otlpPort ?? otelConfig.port;
  const otlpReceiver = new OtelLiveReceiver({
    enabled: otlpEnabled,
    port: otlpPort,
    classifyAction,
    normalizeErrorFingerprint,
    onStatusChange: (status) => {
      daemonRef?.broadcastOtlpReceiverStatus(status);
    },
    onLog: (message) => process.stderr.write(`[vigil] ${message}\n`),
  });
  const otlpToolIntegrations = new OtlpToolIntegrationManager();
  const daemon: LiveDaemon = new LiveDaemon({
    ingestion: sourceRegistry,
    otlpReceiver,
    otlpToolIntegrations,
    ipc: server,
    ...initialDaemonAdapters,
    groundTruth,
    policyEvaluator,
    trapMemory,
    assetWorkbench,
    onBeforeDistillScan: async () => {
      await smartflowSyncer?.runOrWait();
    },
    commandBaselines,
    processProbe,
    externalTaskResolvers,
    enableCommandSlo: true,
    usageLedger,
    lookupCachedAnnotation: (sessionId, turnId, contentHash) =>
      cache.get(buildTurnCacheKey(sessionId, turnId, contentHash)),
    l2AutoMode: 'manual_only',
    createEngine,
    traceRecorder,
    sourceRegistry,
    runtimeStateStore,
    hygieneSnoozeStore,
    ...llmConfigHandlers,
    resolveBtwEndpoint: () => llmConfigManager.resolveActiveBtwEndpoint(),
    enableCodexAppServer: options.codex,
    codexRoot,
    ...(options.antigravityRoot === undefined ? {} : { antigravityRoot: options.antigravityRoot }),
    ...(options.claudeRoot === undefined ? {} : { claudeRoot: options.claudeRoot }),
    ...(options.workbuddyRoot === undefined ? {} : { workBuddyRoot: options.workbuddyRoot }),
    ...(options.dshRoot === undefined ? {} : { dshRoot: options.dshRoot }),
    ...(options.copilotRoot === undefined ? {} : { copilotRoot: options.copilotRoot }),
    onSyncHarnessWorkshopFromDisk: () => {
      harnessWorkshop.syncLocalPlaybookStates();
    },
    onWatchFile: (filePath) => sourceRegistry.watchFile(filePath),
    onWakeTailer: (agentType) => {
      const sourceId = normalizeContextAgentSource(agentType);
      if (sourceId !== undefined) {
        sourceRegistry.wakeTailer(sourceId);
      }
    },
    getAgentSources: () =>
      sourceRegistry.getStatuses(
        daemon.getActiveCountsBySource(),
        daemon.getUsageBySource(),
      ),
    onSourceControl: async (control) => {
      const result = await sourceRegistry.applyControl(control);
      if (result.ok) {
        if (control.op === 'set_harness_playbook' && control.playbookId !== undefined) {
          if (control.enabled === false) {
            harnessWorkshop.markPlaybookDismissed(control.sourceId, control.playbookId);
          } else if (control.enabled === true) {
            harnessWorkshop.clearPlaybookDismissed(control.sourceId, control.playbookId);
          }
        } else if (control.op === 'uninstall_harness_pack') {
          harnessWorkshop.markPlaybookDismissed(control.sourceId);
        } else if (control.op === 'install_harness_pack') {
          harnessWorkshop.clearPlaybookDismissed(control.sourceId);
        }

        if (
          control.op === 'install_harness_pack' ||
          control.op === 'uninstall_harness_pack' ||
          control.op === 'set_harness_playbook' ||
          control.op === 'promote_harness_pack_top'
        ) {
          harnessWorkshop.syncLocalPlaybookStates();
          void harnessWorkshop.refresh();
        }
      }
      return result;
    },
    getHarnessWorkshop: () => harnessWorkshop.getSnapshot(),
    onHarnessWorkshopRefresh: async (opts) => {
      await harnessWorkshop.refresh({ ...opts, forceSync: true });
    },
    costWorkshop,
    projectRetrospective,
    isSourceMonitoringEnabled: (sourceId) => sourceRegistry.isMonitoringEnabled(sourceId),
    onSessionSettled: () => {
      smartflowSyncer?.scheduleSettledSync();
    },
    onLog: (message) => process.stderr.write(`[vigil] ${message}\n`),
  });
  daemonRef = daemon;

  await daemon.start();
  const initialWorkshopTimer = setTimeout(() => {
    void harnessWorkshop.refresh();
  }, 3000);
  if (typeof initialWorkshopTimer.unref === 'function') {
    initialWorkshopTimer.unref();
  }
  smartflowSyncer = new SmartFlowBackgroundSyncer({
    isDaemonBusy: () => daemon.hasActiveBusySessions(),
    onSynced: (summary) => {
      const refreshed = commandBaselinesAdapter.loadBaselines();
      daemon.updateCommandBaselines(refreshed);
      daemon.refreshAssetCandidates();
      void harnessWorkshop.refresh();
      const costSnap = costWorkshop.getSnapshot();
      if (costSnap.status !== 'idle') {
        void costWorkshop.refresh({ days: costSnap.days, sync: false });
      }
      traceRecorder.record('smartflow_sync', { ...summary, baselineCount: refreshed.size });
    },
    onIdleAfterSync: async () => {
      await daemon.runIdleSemanticJudgePass();
    },
    onError: (detail) => {
      traceRecorder.record('smartflow_sync_error', { detail: detail.slice(0, 400) });
    },
  });
  smartflowSyncer.scheduleStartupCompactCheck();
  // 停用 15 分钟周期性后台 sync+mine，改为会话结算防抖（60s）+ 5 分钟冷却的事件驱动增量同步，并保留 smartflowSyncer.runOrWait() 供用户主动刷新耗能透视/工坊时按需执行
  let coldStartSyncTimer: ReturnType<typeof setTimeout> | undefined;
  const smartflowDbPath = defaultSmartFlowTraceDbPath();
  if (shouldTriggerColdStartSmartFlowSync(smartflowDbPath)) {
    coldStartSyncTimer = setTimeout(() => {
      coldStartSyncTimer = undefined;
      process.stderr.write(
        `[vigil] 首次冷启动未检测到 ${smartflowDbPath}，自动触发一次性历史会话扫描与规则挖掘…\n`,
      );
      void smartflowSyncer?.runOnce();
    }, 2_500);
    if (typeof coldStartSyncTimer.unref === 'function') {
      coldStartSyncTimer.unref();
    }
  }
  traceRecorder.record('daemon_boot', {
    socket: socketPath,
    baselineCount: commandBaselines.size,
    antigravity: options.antigravity,
    claude: options.claude,
    codex: options.codex,
    workbuddy: options.workbuddy,
    dsh: options.dsh,
    copilot: options.copilot,
  });
  const stateDir = defaultPulseStateDir();
  process.stdout.write(
    [
      'Vigil Daemon 已启动',
      `  socket      ${socketPath}`,
      `  会话目录    ${options.sessionsRoot ?? '~/.pi/agent/sessions + ~/.multica/pi-sessions（递归尾随）'}`,
      sourceRegistry.isMonitoringEnabled('antigravity')
        ? `  Antigravity ${antigravityRoot}（transcript 增量尾随 + conversation_summaries.db 只读）`
        : '  Antigravity 已关闭',
      sourceRegistry.isMonitoringEnabled('claude-code')
        ? `  Claude Code ${claudeRoot}（projects JSONL 增量尾随）`
        : '  Claude Code 已关闭',
      sourceRegistry.isMonitoringEnabled('codex')
        ? `  Codex       ${codexRoot}（rollout JSONL 增量尾随）`
        : '  Codex       已关闭',
      sourceRegistry.isMonitoringEnabled('workbuddy')
        ? `  WorkBuddy   ${workBuddyRoot}（projects JSONL 增量尾随）`
        : '  WorkBuddy   已关闭',
      sourceRegistry.isMonitoringEnabled('dsh')
        ? `  DSH         ${dshRoot}（sessions JSONL / zstd 增量尾随）`
        : '  DSH         已关闭',
      sourceRegistry.isMonitoringEnabled('copilot')
        ? `  Copilot CLI ${copilotRoot}（session-state events.jsonl 增量尾随）`
        : '  Copilot CLI 已关闭',
      `  L2 诊断     ${initialAdapters.diagnoser.name}`,
      `  L2 模式     按需解读 + 红色异常自动诊断（常态 0 Token）`,
      `  缓存与留痕  ${stateDir}`,
      `  黑匣子日志  ${defaultTraceLogDir()}`,
      `  命令 SLO    已加载 ${commandBaselines.size} 类历史 P95 基线 + 4 层卡死归因与活体探针`,
      `  知识回流    SmartFlow 按需增量同步（打开「省时与规则清理 → 消耗分析」点刷新时触发）`,
      `  终端看板    npm run replay -- watch${options.socketPath === undefined ? '' : ` --socket ${socketPath}`}`,
      '  （Ctrl+C 优雅退出并清理 socket）',
      '',
    ].join('\n'),
  );

  let exiting = false;
  const onSighup = (): void => {
    process.stderr.write('[vigil] 忽略 SIGHUP，继续常驻运行\n');
  };
  const onUnhandledRejection = (reason: unknown): void => {
    const detail = reason instanceof Error ? (reason.stack ?? errorToString(reason)) : String(reason);
    process.stderr.write(`[${new Date().toISOString()}] [vigil] unhandledRejection: ${detail}\n`);
    traceRecorder.record('unhandled_rejection', { detail: detail.slice(0, 1000) });
  };

  let onFatal: (() => void) | undefined;
  const onUncaughtException = (error: Error): void => {
    const detail = error.stack ?? error.message;
    process.stderr.write(
      `[${new Date().toISOString()}] [vigil] uncaughtException: ${detail}\n`,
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
        if (coldStartSyncTimer !== undefined) {
          clearTimeout(coldStartSyncTimer);
          coldStartSyncTimer = undefined;
        }
        smartflowSyncer?.stop();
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
    process.stdout.write('Vigil Daemon 已停止，socket 已清理。\n');
    return 0;
  } finally {
    if (coldStartSyncTimer !== undefined) {
      clearTimeout(coldStartSyncTimer);
      coldStartSyncTimer = undefined;
    }
    smartflowSyncer?.stop();
    process.off('SIGHUP', onSighup);
    process.off('unhandledRejection', onUnhandledRejection);
    process.off('uncaughtException', onUncaughtException);
    if (onSigint !== undefined) process.off('SIGINT', onSigint);
    if (onSigterm !== undefined) process.off('SIGTERM', onSigterm);
  }
}

const CLEAR_SCREEN = '\u001b[2J\u001b[3J\u001b[H';

async function runWatch(options: CliOptions): Promise<number> {
  const [{ UnixSocketClient, defaultSocketPath }, { renderLiveWatchFrame }] = await Promise.all([
    import('../adapters/ipc/index.js'),
    import('./live-watch-renderer.js'),
  ]);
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
      `无法连接 Vigil Daemon（${socketPath}）：${message}\n请先启动后台服务：npm run replay -- daemon\n`,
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
    process.stderr.write('已断开 Vigil Daemon 订阅。\n');
  } else {
    process.stdout.write('\n已断开 Vigil Daemon 连接。\n');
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

async function runTrace(options: CliOptions): Promise<number> {
  const { defaultTraceLogDir, readRecentTraceEntries } = await import(
    '../adapters/trace-recorder/index.js'
  );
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
        '  · Vigil Daemon / watch 不受影响，只是会退化到纯 JSONL 尾随模式',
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
  let decision: { readonly decision: string; readonly reason?: string } = { decision: 'ask' };
  try {
    const raw = await readStdinText();
    if (raw.trim().length > 0) {
      payload = JSON.parse(raw);
    }
    const { handleAgyPreToolUse } = await import('./agy-hook.js');
    decision = await handleAgyPreToolUse(payload);
  } catch {
    decision = { decision: 'ask' };
  }
  try {
    process.stdout.write(`${JSON.stringify(decision)}\n`);
  } catch {
    /* stdout 已关闭：忽略 */
  }
  return 0;
}

async function runHookClaude(): Promise<number> {
  try {
    const raw = await readStdinText();
    const payload: unknown = raw.trim().length > 0 ? JSON.parse(raw) : {};
    const { handleClaudeHook } = await import('./claude-hook.js');
    const result = await handleClaudeHook(payload);
    if (result.stdoutJson !== undefined) {
      process.stdout.write(`${JSON.stringify(result.stdoutJson)}\n`);
    }
  } catch {
    /* 绝不阻断 Claude Code */
  }
  return 0;
}

async function runHookCodex(): Promise<number> {
  try {
    const raw = await readStdinText();
    const payload: unknown = raw.trim().length > 0 ? JSON.parse(raw) : {};
    const { handleCodexHook } = await import('./codex-hook.js');
    const result = await handleCodexHook(payload);
    if (result.stdoutJson !== undefined) {
      process.stdout.write(`${JSON.stringify(result.stdoutJson)}\n`);
    }
  } catch {
    /* 绝不阻断 Codex */
  }
  return 0;
}

async function runHookWorkBuddy(): Promise<number> {
  try {
    const raw = await readStdinText();
    const payload: unknown = raw.trim().length > 0 ? JSON.parse(raw) : {};
    const { handleWorkBuddyHook } = await import('./workbuddy-hook.js');
    const result = await handleWorkBuddyHook(payload);
    if (result.stdoutJson !== undefined) {
      process.stdout.write(`${JSON.stringify(result.stdoutJson)}\n`);
    }
  } catch {
    /* 绝不阻断 WorkBuddy */
  }
  return 0;
}

async function runHookDsh(): Promise<number> {
  try {
    const raw = await readStdinText();
    const payload: unknown = raw.trim().length > 0 ? JSON.parse(raw) : {};
    const { handleDshHook } = await import('./dsh-hook.js');
    const result = await handleDshHook(payload);
    if (result.stdoutJson !== undefined) {
      process.stdout.write(`${JSON.stringify(result.stdoutJson)}\n`);
    }
  } catch {
    /* 绝不阻断 DeepSeek Harness */
  }
  return 0;
}

async function runHookCopilot(eventName?: string): Promise<number> {
  const isPreToolUse = eventName?.trim().toLowerCase() === 'pretooluse';
  try {
    const raw = await readStdinText();
    const { runCopilotHookFromStdin } = await import('./copilot-hook.js');
    const result = await runCopilotHookFromStdin(raw, {
      ...(eventName === undefined ? {} : { eventName }),
    });
    if (result.stdoutJson !== undefined) {
      process.stdout.write(`${JSON.stringify(result.stdoutJson)}\n`);
    } else if (isPreToolUse) {
      process.stdout.write('{"permissionDecision":"allow"}\n');
    }
  } catch {
    if (isPreToolUse) {
      try {
        process.stdout.write('{"permissionDecision":"allow"}\n');
      } catch {
        /* ignore closed stdout */
      }
    }
  }
  return 0;
}

async function runInstallClaudeHook(options: CliOptions): Promise<number> {
  try {
    const { installClaudeHook } = await import('./claude-hook.js');
    const result = await installClaudeHook({
      ...(options.uninstall ? { uninstall: true } : {}),
      ...(options.claudeRoot === undefined ? {} : { claudeRoot: options.claudeRoot }),
    });
    if (options.uninstall) {
      process.stdout.write(
        result.changed
          ? `已卸载 Claude Code Hook：${result.settingsPath}\n`
          : `未安装 Claude Code Hook（${result.settingsPath}），无需卸载。\n`,
      );
      return 0;
    }
    process.stdout.write(
      [
        result.changed
          ? `已安装 Claude Code Hooks：${result.settingsPath}`
          : `Claude Code Hooks 已是最新，无需重复安装：${result.settingsPath}`,
        `  命令  ${result.hookCommand}`,
        '卸载：npm run replay -- install-claude-hook --uninstall',
        '',
      ].join('\n'),
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`安装 Claude Code Hook 失败：${message}\n`);
    return 1;
  }
}

async function runInstallCodexHook(options: CliOptions): Promise<number> {
  try {
    const { installCodexHook } = await import('./codex-hook.js');
    const result = await installCodexHook({
      ...(options.uninstall ? { uninstall: true } : {}),
      ...(options.codexRoot === undefined ? {} : { codexRoot: options.codexRoot }),
    });
    if (options.uninstall) {
      process.stdout.write(
        result.changed
          ? `已卸载 Codex Hook：${result.hooksPath}\n`
          : `未安装 Codex Hook（${result.hooksPath}），无需卸载。\n`,
      );
      return 0;
    }
    process.stdout.write(
      [
        result.changed
          ? `已安装 Codex Hooks：${result.hooksPath}`
          : `Codex Hooks 已是最新，无需重复安装：${result.hooksPath}`,
        `  命令  ${result.hookCommand}`,
        '卸载：npm run replay -- install-codex-hook --uninstall',
        '',
      ].join('\n'),
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`安装 Codex Hook 失败：${message}\n`);
    return 1;
  }
}

async function runInstallWorkBuddyHook(options: CliOptions): Promise<number> {
  try {
    const { installWorkBuddyHook } = await import('./workbuddy-hook.js');
    const result = await installWorkBuddyHook({
      ...(options.uninstall ? { uninstall: true } : {}),
      ...(options.workbuddyRoot === undefined ? {} : { workBuddyRoot: options.workbuddyRoot }),
    });
    if (options.uninstall) {
      process.stdout.write(
        result.changed
          ? `已卸载 WorkBuddy Hook：${result.settingsPath}\n`
          : `未安装 WorkBuddy Hook（${result.settingsPath}），无需卸载。\n`,
      );
      return 0;
    }
    process.stdout.write(
      [
        result.changed
          ? `已安装 WorkBuddy Hooks：${result.settingsPath}`
          : `WorkBuddy Hooks 已是最新，无需重复安装：${result.settingsPath}`,
        `  命令  ${result.hookCommand}`,
        '卸载：npm run replay -- install-workbuddy-hook --uninstall',
        '',
      ].join('\n'),
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`安装 WorkBuddy Hook 失败：${message}\n`);
    return 1;
  }
}

async function runInstallDshHook(options: CliOptions): Promise<number> {
  try {
    const { installDshHook } = await import('./dsh-hook.js');
    const result = await installDshHook({
      ...(options.uninstall ? { uninstall: true } : {}),
      ...(options.dshRoot === undefined ? {} : { dshRoot: options.dshRoot }),
    });
    if (options.uninstall) {
      process.stdout.write(
        result.changed
          ? `已卸载 DeepSeek Harness Hook：${result.hooksPath}\n`
          : `未安装 DeepSeek Harness Hook（${result.hooksPath}），无需卸载。\n`,
      );
      return 0;
    }
    process.stdout.write(
      [
        result.changed
          ? `已安装 DeepSeek Harness Hooks：${result.hooksPath}`
          : `DeepSeek Harness Hooks 已是最新，无需重复安装：${result.hooksPath}`,
        `  命令  ${result.hookCommand}`,
        '卸载：npm run replay -- install-dsh-hook --uninstall',
        '',
      ].join('\n'),
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`安装 DeepSeek Harness Hook 失败：${message}\n`);
    return 1;
  }
}

async function runInstallCopilotHook(options: CliOptions): Promise<number> {
  try {
    const { installCopilotHook } = await import('./copilot-hook.js');
    const result = await installCopilotHook({
      ...(options.uninstall ? { uninstall: true } : {}),
      ...(options.copilotRoot === undefined ? {} : { copilotRoot: options.copilotRoot }),
    });
    if (options.uninstall) {
      process.stdout.write(
        result.changed
          ? `已卸载 Copilot CLI Hook：${result.hookPath}\n`
          : `未安装 Copilot CLI Hook（${result.hookPath}），无需卸载。\n`,
      );
      return 0;
    }
    process.stdout.write(
      [
        result.changed
          ? `已安装 Copilot CLI Hooks：${result.hookPath}`
          : `Copilot CLI Hooks 已是最新，无需重复安装：${result.hookPath}`,
        `  命令  ${result.hookCommand}`,
        '卸载：npm run replay -- install-copilot-hook --uninstall',
        '',
      ].join('\n'),
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`安装 Copilot CLI Hook 失败：${message}\n`);
    return 1;
  }
}

async function runInstallAgyHook(options: CliOptions): Promise<number> {
  try {
    const { installAgyHook } = await import('./agy-hook.js');
    const result = await installAgyHook(options.uninstall ? { uninstall: true } : {});
    let sidecarLine: string | undefined;
    try {
      const { installAgyKeepaliveSidecar } = await import(
        '../adapters/keepalive/fs-keepalive-sidecar-installer.js'
      );
      const sidecarResult = await installAgyKeepaliveSidecar(
        options.uninstall ? { uninstall: true } : {},
      );
      if (options.uninstall) {
        sidecarLine = sidecarResult.changed
          ? `已卸载 Antigravity 保活 Sidecar：${sidecarResult.targetDir}`
          : `未安装 Antigravity 保活 Sidecar（${sidecarResult.targetDir}），无需卸载。`;
      } else {
        sidecarLine = sidecarResult.changed
          ? `已安装/更新 Antigravity 保活 Sidecar：${sidecarResult.targetDir}（请在 Antigravity 插件管理中启用 Vigil Keepalive Sidecar）`
          : `Antigravity 保活 Sidecar 已是最新：${sidecarResult.targetDir}`;
      }
    } catch (sidecarError) {
      const detail = sidecarError instanceof Error ? sidecarError.message : String(sidecarError);
      sidecarLine = `警告：${options.uninstall ? '卸载' : '安装'} Antigravity 保活 Sidecar 失败（不影响 Hook）：${detail}`;
    }
    if (options.uninstall) {
      process.stdout.write(
        [
          result.changed
            ? `已卸载 Antigravity Hook：${result.hooksJsonPath}（仅删除 "agent-pulse" 键）`
            : `未安装 Antigravity Hook（${result.hooksJsonPath} 中没有 "agent-pulse" 键），无需卸载。`,
          ...(sidecarLine === undefined ? [] : [sidecarLine]),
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
        ...(sidecarLine === undefined ? [] : [sidecarLine]),
        '',
        `  注册键      "agent-pulse"（其它工具 hooks 原样保留）`,
        `  matcher     ask_question|run_command`,
        `  命令        ${result.hookCommand}`,
        `  超时        无审批超时（Hook 进程兜底上限 86400s）`,
        '',
        '下一步：',
        '  1. 确保已构建：npm run build（Hook 调用的是编译产物 dist/app/cli.js）；',
        '  2. 重启 Antigravity，让 hooks.json 生效；',
        '  3. 启动后台服务：npm run replay -- daemon',
        '',
        '行为：普通命令 0ms 放行；高危命令与 ask_question 走灵动岛，',
        'Daemon 未运行或断开连接时自动退回 Antigravity 原生弹窗。',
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

function resolveHarnessPackTargets(agent: ListAgentFilter): readonly HarnessPackSourceId[] {
  switch (agent) {
    case 'pi':
      return ['pi'];
    case 'antigravity':
      return ['antigravity'];
    case 'claude':
      return ['claude-code'];
    case 'codex':
      return ['codex'];
    case 'workbuddy':
      return ['workbuddy'];
    case 'dsh':
      return [];
    case 'copilot':
      return ['copilot'];
    case 'all':
      return ['pi', 'claude-code', 'codex', 'workbuddy'];
  }
}

async function runInstallHarnessPack(options: CliOptions): Promise<number> {
  const [
    { SqliteHarnessAdoptionRecorder },
    { defaultPiBeaconTargetPath, installPiBeaconFile },
    { installHarnessPack },
  ] = await Promise.all([
    import('../adapters/smartflow/harness-adoption-recorder.js'),
    import('./daemon/source-registry.js'),
    import('./harness-pack.js'),
  ]);
  const targets = resolveHarnessPackTargets(options.agent);
  const uninstall = options.uninstall;
  const adoptionRecorder = new SqliteHarnessAdoptionRecorder();

  for (const sourceId of targets) {
    const result = await installHarnessPack({ sourceId, uninstall });
    if (result.changed) {
      try {
        adoptionRecorder.record({
          agent: sourceId,
          packVersion: result.packVersion,
          action: uninstall ? 'disabled' : 'enabled',
          targetPath: result.displayPath,
          note: 'cli',
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[vigil] 记录 Harness 采纳事件失败（已忽略）：${msg}\n`);
      }
    }
    if (uninstall) {
      process.stdout.write(
        result.changed
          ? `已卸载 ${sourceId} 效率约定包：${result.targetPath}\n`
          : `未检测到 ${sourceId} 效率约定包，无需卸载：${result.targetPath}\n`,
      );
      continue;
    }

    let extra = '';
    if (sourceId === 'pi' && !existsSync(defaultPiBeaconTargetPath())) {
      const beaconResult = await installPiBeaconFile();
      extra = `（已同步安装 Pi 心跳与 update_steps 扩展：${beaconResult.targetPath}）`;
    }
    const prefix = result.changed ? `已安装 ${sourceId} 效率约定包` : `${sourceId} 效率约定包已是最新`;
    process.stdout.write(`${prefix}：${result.targetPath}${extra}\n`);
  }

  return 0;
}

async function runInstallLaunchAgent(options: CliOptions): Promise<number> {
  try {
    const { DEFAULT_LAUNCH_AGENT_LOG_PATH, installLaunchAgent } = await import('./launch-agent.js');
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

async function runArtifacts(options: CliOptions): Promise<number> {
  const [
    { SqliteAssetWorkbenchAdapter },
    { createArtifactEffectivenessEnricher },
    { archiveWorkbenchAssetsForUninstalledItems, createManagedArtifactServices },
  ] = await Promise.all([
    import('../adapters/smartflow/asset-workbench.js'),
    import('../adapters/smartflow/artifact-effectiveness-evaluator.js'),
    import('./live-daemon.js'),
  ]);
  const action = options.artifactsAction ?? 'status';
  const assetWorkbench =
    action === 'uninstall'
      ? new SqliteAssetWorkbenchAdapter({
          ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
          ...(options.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
        })
      : undefined;

  const { artifactRegistry } = createManagedArtifactServices({
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
    ...(options.claudeRoot === undefined ? {} : { claudeRoot: options.claudeRoot }),
    ...(options.codexRoot === undefined ? {} : { codexRoot: options.codexRoot }),
    ...(options.workbuddyRoot === undefined ? {} : { workBuddyRoot: options.workbuddyRoot }),
    ...(options.dshRoot === undefined ? {} : { dshRoot: options.dshRoot }),
    ...(options.copilotRoot === undefined ? {} : { copilotRoot: options.copilotRoot }),
    ...(assetWorkbench === undefined
      ? {}
      : {
          onArtifactsUninstalled: (items, mode) => {
            archiveWorkbenchAssetsForUninstalledItems(assetWorkbench, items, mode);
          },
        }),
    snapshotEnricher: createArtifactEffectivenessEnricher(),
  });

  if (action === 'status') {
    const snapshot = await artifactRegistry.inspectSnapshot();
    if (options.json) {
      process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
      return 0;
    }

    const lines: string[] = [
      `Vigil 托管产出物盘点（${snapshot.vigilRoot}）`,
      `  手册目录          ${snapshot.handbookDir}`,
      `  生效托管条目      ${snapshot.summary.activeCount} 项（Hooks ${snapshot.summary.hookCount} · 效率围栏 ${snapshot.summary.fenceCount} · 手册规则 ${snapshot.summary.handbookRuleCount} · 硬门禁 ${snapshot.summary.policyGuardCount}）`,
      `  历史待迁移项      ${snapshot.summary.legacyCount} 项`,
      `  估算首轮 Token    ~${snapshot.summary.totalEstimatedTokens} tokens`,
      '',
    ];

    if (snapshot.items.length === 0) {
      lines.push('当前未发现任何 Vigil 托管或历史遗留条目。');
    } else {
      lines.push('条目明细:');
      for (const item of snapshot.items) {
        const tokenLabel =
          item.estimatedTokens !== undefined && item.estimatedTokens > 0
            ? ` · ~${item.estimatedTokens} tok`
            : '';
        lines.push(
          `  [${item.status}] ${item.id}  (${item.category} · 来源 ${item.origin}${tokenLabel})`,
        );
        lines.push(`      路径: ${item.displayPath} — ${item.title}`);
      }
    }

    if (snapshot.summary.legacyCount > 0) {
      lines.push('');
      lines.push(
        `提示：检测到 ${snapshot.summary.legacyCount} 项历史待迁移项，可运行 \`npm run replay -- artifacts migrate\` 迁回托管手册。`,
      );
    }

    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  }

  if (action === 'migrate') {
    const result = await artifactRegistry.migrateLegacyArtifacts();
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ok ? 0 : 1;
    }

    const lines: string[] = [
      result.message,
      `  迁回历史规则  ${result.migratedRuleCount} 条`,
      `  升级效率围栏  ${result.migratedFenceCount} 份`,
      `  清理/更新文件 ${result.cleanedFiles.length > 0 ? result.cleanedFiles.join(', ') : '无'}`,
      ...(result.backupDir === undefined ? [] : [`  备份目录      ${result.backupDir}`]),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
    return result.ok ? 0 : 1;
  }

  // action === 'uninstall'
  let result;
  if (options.artifactId !== undefined) {
    result = await artifactRegistry.uninstallById(options.artifactId);
  } else if (options.artifactCategory !== undefined) {
    result = await artifactRegistry.uninstallByCategory(options.artifactCategory);
  } else {
    result = await artifactRegistry.uninstallAll(
      options.artifactUninstallMode ?? 'external_only',
    );
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }

  const lines: string[] = [
    result.message,
    `  模式    ${result.mode ?? (options.artifactId !== undefined ? `id:${options.artifactId}` : `category:${options.artifactCategory}`)}`,
    `  已移除  ${result.removedIds.length > 0 ? result.removedIds.join(', ') : '无'}`,
    ...(result.skippedIds.length > 0 ? [`  已跳过  ${result.skippedIds.join(', ')}`] : []),
    ...(result.backupDir === undefined ? [] : [`  备份    ${result.backupDir}`]),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return result.ok ? 0 : 1;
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
    const { registerDefaultExternalTaskProviders } = await import('./external-task-providers.js');
    registerDefaultExternalTaskProviders();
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
      return await runTrace(options);
    }
    if (options.command === 'install-pi-beacon') {
      return await runInstallBeacon(options);
    }
    if (options.command === 'install-agy-hook') {
      return await runInstallAgyHook(options);
    }
    if (options.command === 'install-claude-hook') {
      return await runInstallClaudeHook(options);
    }
    if (options.command === 'install-codex-hook') {
      return await runInstallCodexHook(options);
    }
    if (options.command === 'install-workbuddy-hook') {
      return await runInstallWorkBuddyHook(options);
    }
    if (options.command === 'install-dsh-hook') {
      return await runInstallDshHook(options);
    }
    if (options.command === 'install-copilot-hook') {
      return await runInstallCopilotHook(options);
    }
    if (options.command === 'install-harness-pack') {
      return await runInstallHarnessPack(options);
    }
    if (options.command === 'install-launch-agent') {
      return await runInstallLaunchAgent(options);
    }
    if (options.command === 'artifacts') {
      return await runArtifacts(options);
    }
    if (options.command === 'immune-audit') {
      const { runImmuneAuditCommand } = await import('./immune-cli.js');
      return runImmuneAuditCommand({
        ...(options.sinceDays === undefined ? {} : { sinceDays: options.sinceDays }),
        ...(options.dbPath === undefined ? {} : { dbPath: options.dbPath }),
        json: options.json,
      });
    }
    if (options.command === 'immune-status') {
      return runImmuneStatusCommand({
        ...(options.days !== undefined
          ? { days: options.days }
          : options.sinceDays !== undefined
            ? { days: options.sinceDays }
            : {}),
        ...(options.dbPath === undefined ? {} : { dbPath: options.dbPath }),
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        ...(options.guardConfigPath === undefined
          ? {}
          : { guardConfigPath: options.guardConfigPath }),
        json: options.json,
      });
    }
    if (options.command === 'flight-timeline') {
      return await runFlightTimelineCommand({
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.waveId === undefined ? {} : { waveId: options.waveId }),
        limit: options.limit,
        json: options.json,
      });
    }
    if (options.command === 'topology') {
      const { runTopologySummaryCommand } = await import('./immune-cli.js');
      return runTopologySummaryCommand({
        ...(options.sinceDays === undefined ? {} : { sinceDays: options.sinceDays }),
        ...(options.dbPath === undefined ? {} : { dbPath: options.dbPath }),
        json: options.json,
      });
    }
    if (options.command === 'ablation') {
      const { runContextAblationCommand } = await import('./immune-cli.js');
      const windowDays = options.days ?? options.sinceDays;
      const resolvedProjectDirs =
        options.projectDirs !== undefined && options.projectDirs.length > 0
          ? options.projectDirs
          : [process.cwd()];
      const res = await runContextAblationCommand({
        ...(windowDays === undefined ? {} : { windowDays }),
        projectDirs: resolvedProjectDirs,
        json: options.json,
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        ...(options.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
      });
      process.stdout.write(res.output);
      return res.exitCode;
    }
    if (options.command === 'hygiene-audit') {
      const { runHygieneAuditCommand } = await import('./immune-cli.js');
      const res = runHygieneAuditCommand({
        ...(options.sinceDays === undefined ? {} : { sinceDays: options.sinceDays }),
        ...(options.dbPath === undefined ? {} : { dbPath: options.dbPath }),
        json: options.json,
      });
      process.stdout.write(res.output);
      return res.exitCode;
    }
    if (options.command === 'immune-trace') {
      const { runImmuneTraceCommand } = await import('./immune-cli.js');
      return runImmuneTraceCommand({
        traceId: options.traceId ?? '',
        ...(options.dbPath === undefined ? {} : { dbPath: options.dbPath }),
        json: options.json,
      });
    }
    if (options.command === 'golden-export') {
      const { runGoldenExportCommand } = await import('./immune-cli.js');
      return await runGoldenExportCommand({
        traceId: options.traceId ?? '',
        ...(options.dbPath === undefined ? {} : { dbPath: options.dbPath }),
        ...(options.sessionFile === undefined ? {} : { sessionFile: options.sessionFile }),
        ...(options.caseId === undefined ? {} : { caseId: options.caseId }),
        ...(options.maxFacts === undefined ? {} : { maxFacts: options.maxFacts }),
      });
    }
    if (options.command === 'hook-pre-tool') {
      return await runHookPreTool();
    }
    if (options.command === 'hook-agy-post-tool') {
      const { runAgyPostToolHookFromStdin } = await import('./agy-hook.js');
      return await runAgyPostToolHookFromStdin();
    }
    if (options.command === 'hook-agy-pre-invocation') {
      const { runAgyPreInvocationHookFromStdin } = await import('./agy-hook.js');
      return await runAgyPreInvocationHookFromStdin();
    }
    if (options.command === 'hook-claude') {
      return await runHookClaude();
    }
    if (options.command === 'hook-codex') {
      return await runHookCodex();
    }
    if (options.command === 'hook-workbuddy') {
      return await runHookWorkBuddy();
    }
    if (options.command === 'hook-dsh') {
      return await runHookDsh();
    }
    if (options.command === 'copilot-hook') {
      return await runHookCopilot(options.eventFilter);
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

function formatAnchorKindLabel(kind: FlightAnchorKind): string {
  switch (kind) {
    case 'wave_start':
      return '波次开始';
    case 'pre_compact':
      return '压缩前';
    case 'pre_subagent_merge':
      return '合流前';
    case 'pre_immune_action':
      return '熔断前';
  }
}

export async function runFlightTimelineCommand(options: {
  readonly cwd?: string;
  readonly waveId?: string;
  readonly limit?: number;
  readonly json?: boolean;
  readonly stdout?: { write(chunk: string): void };
} = {}): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const cwd = options.cwd ?? process.cwd();
  const { GitWaveCheckpointAdapter } = await import('../adapters/git-ground-truth/wave-checkpoint.js');
  const adapter = new GitWaveCheckpointAdapter();
  let summaries: readonly import('../ports/index.js').WaveCheckpointPersistedSummary[] = [];
  try {
    summaries = await adapter.listForRepo(cwd);
  } catch {
    summaries = [];
  }
  const records: FlightAnchorEntry[] = summaries.map((summary) => {
    const anchorKind: FlightAnchorKind = summary.anchorKind ?? 'wave_start';
    return {
      checkpointId: summary.checkpointId,
      waveId: summary.waveId,
      ...(summary.sessionId !== undefined ? { sessionId: summary.sessionId } : {}),
      anchorKind,
      label: summary.label?.trim() || buildFlightAnchorLabel(anchorKind),
      capturedAt: summary.capturedAt,
      treeSha: summary.treeSha ?? '',
      status: summary.status,
      ...(summary.noCodeDiff !== undefined ? { noCodeDiff: summary.noCodeDiff } : {}),
      canUndoRollback: summary.canUndoRollback,
      ...(summary.safetyCheckpointId !== undefined
        ? { safetyCheckpointId: summary.safetyCheckpointId }
        : {}),
      ...(summary.factRange !== undefined ? { factRange: summary.factRange } : {}),
      ...(summary.topologySummary !== undefined
        ? { topologySummary: summary.topologySummary }
        : {}),
      ...(summary.diffFromPrev !== undefined ? { diffFromPrev: summary.diffFromPrev } : {}),
    };
  });
  const snapshot = assembleFlightTimeline({
    cwd,
    ...(options.waveId !== undefined ? { waveId: options.waveId } : {}),
    records,
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    nowMs: Date.now(),
  });

  if (options.json === true) {
    stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    return 0;
  }

  const lines: string[] = [
    `Vigil 飞行黑匣子时间轴（工作区：${snapshot.cwd}，共 ${snapshot.totalAnchors} 个锚点）`,
  ];
  if (snapshot.anchors.length === 0) {
    lines.push('暂无黑匣子锚点记录。');
  } else {
    for (const anchor of snapshot.anchors) {
      const ts = new Date(anchor.capturedAt).toISOString();
      const diffText =
        anchor.noCodeDiff === true
          ? '无代码变动'
          : anchor.diffFromPrev !== undefined
            ? `改动 ${anchor.diffFromPrev.changedFileCount} 文件`
            : '基线';
      lines.push(
        `  - [${formatAnchorKindLabel(anchor.anchorKind)}] ${anchor.label} | ${anchor.checkpointId} | ${anchor.status} | ${diffText} | ${ts}`,
      );
    }
  }
  stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

export function runImmuneStatusCommand(options: {
  readonly days?: number;
  readonly dbPath?: string;
  readonly homeDir?: string;
  readonly guardConfigPath?: string;
  readonly json?: boolean;
  readonly stdout?: { write(chunk: string): void };
} = {}): number {
  const stdout = options.stdout ?? process.stdout;
  const nowMs = Date.now();
  const days =
    typeof options.days === 'number' && Number.isFinite(options.days) && options.days > 0
      ? options.days
      : 30;
  const sinceMs = nowMs - Math.round(days * 86_400_000);
  const activeModes = readImmuneRuleModesSync({
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.guardConfigPath === undefined ? {} : { guardConfigPath: options.guardConfigPath }),
  });

  let traces: readonly ImmuneTraceRecord[] = [];
  try {
    const store = createImmuneTraceStore(
      options.dbPath !== undefined ? { dbPath: options.dbPath } : undefined,
    );
    traces = store.listRecent({ sinceMs, limit: 2000 });
  } catch {
    traces = [];
  }

  const summary = buildImmuneAuditSummarySnapshot(traces, {
    nowMs,
    sinceMs,
    activeModes,
  });

  if (options.json === true) {
    stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  const ruleTitles: Record<keyof typeof activeModes, string> = {
    shadow_loop_breaker: '死循环自动止血',
    shadow_unverified_stop: '改码零验真温和打回',
    shadow_evidence_tamper: '毁证据 / 失控爆改熔断',
    shadow_checklist_incomplete: '清单完备性闸门（防漏任务）',
    shadow_code_redline_stop: '代码红线未清停机闸门',
  };
  const statsByRule = new Map(summary.rules.map((rule) => [rule.ruleId, rule]));
  const lines: string[] = [
    `Vigil 运行时免疫系统状态（近 ${Math.round(days)} 天，共 ${summary.totalTraces} 条追溯记录）`,
  ];
  for (const ruleId of Object.keys(activeModes) as Array<keyof typeof activeModes>) {
    const mode = activeModes[ruleId];
    const modeLabel = mode === 'soft_block' ? '软拦截 (soft_block)' : '影子观察 (shadow)';
    const stat = statsByRule.get(ruleId);
    const hits = stat?.totalHits ?? 0;
    const precision =
      stat?.precisionRate !== null && stat?.precisionRate !== undefined
        ? `${Math.round(stat.precisionRate * 100)}%`
        : '-';
    const fpRate =
      stat?.falsePositiveRate !== null && stat?.falsePositiveRate !== undefined
        ? `${(stat.falsePositiveRate * 100).toFixed(1)}%`
        : '-';
    const gap = stat?.graduationGapReason ?? `样本观察中（当前 ${hits}/10 次）`;
    lines.push(
      `  - ${ruleTitles[ruleId]} (${ruleId}): ${modeLabel} | 命中 ${hits} 次 | 精准度 ${precision} | 误报 ${fpRate} | ${gap}`,
    );
  }
  stdout.write(`${lines.join('\n')}\n`);
  return 0;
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
