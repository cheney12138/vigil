import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';

import {
  OTLP_TOOL_IDS,
  type OtlpToolId,
  type OtlpToolIntegrationPort,
  type OtlpToolIntegrationStatus,
} from '../../ports/live.js';

const MIN_PORT = 1024;
const MAX_PORT = 65535;
const LOOPBACK_ENDPOINT_RE = /^http:\/\/127\.0\.0\.1:(\d{4,5})$/;

const FENCE_START = '# >>> vigil-otlp:start (managed by Vigil; do not edit manually) >>>';
const FENCE_END = '# <<< vigil-otlp:end <<<';
const TOOL_MARKER_RE = /^#\s*vigil-otlp-tool:\s*([a-z0-9-]+)\s*$/;
const ENDPOINT_ASSIGN_RE = /OTEL_EXPORTER_OTLP_ENDPOINT="([^"]*)"/;

const QWEN_INVALID_JSON_ERROR = '~/.qwen/settings.json 不是合法 JSON，已放弃自动写入';
const QWEN_RESTART_HINT = '新开 Qwen Code 会话即生效';

export interface OtlpToolIntegrationManagerOptions {
  readonly homeDir?: string;
  readonly stateDir?: string;
  readonly shellRcPath?: string;
  readonly pathDirs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

type ShellWrapperToolId = Exclude<OtlpToolId, 'qwen-code'>;

interface ShellWrapperToolSpec {
  readonly toolId: ShellWrapperToolId;
  readonly displayName: string;
  readonly binaryName: string;
  readonly renderWrapper: (endpoint: string) => string;
}

interface QwenCodeBackupState {
  readonly existedBefore: boolean;
  readonly hadTelemetry: boolean;
  readonly previousTelemetry?: unknown;
  readonly managedEndpoint?: string;
}

interface IntegrationStateFile {
  readonly qwenCode?: QwenCodeBackupState;
}

const SHELL_WRAPPER_SPECS: readonly ShellWrapperToolSpec[] = [
  {
    toolId: 'opencode',
    displayName: 'OpenCode',
    binaryName: 'opencode',
    renderWrapper: (endpoint) =>
      `opencode() { OTEL_TRACES_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT="${endpoint}" command opencode "$@"; }`,
  },
  {
    toolId: 'goose',
    displayName: 'Block Goose',
    binaryName: 'goose',
    // Intentionally omit OTEL_EXPORTER_OTLP_PROTOCOL so Goose defaults to http/protobuf
    // instead of triggering silent grpc-tonic drops.
    renderWrapper: (endpoint) =>
      `goose() { OTEL_EXPORTER_OTLP_ENDPOINT="${endpoint}" command goose "$@"; }`,
  },
  {
    toolId: 'kilo-code',
    displayName: 'Kilo Code',
    binaryName: 'kilocode',
    renderWrapper: (endpoint) =>
      `kilocode() { OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT="${endpoint}" command kilocode "$@"; }`,
  },
  {
    toolId: 'codebuddy',
    displayName: 'CodeBuddy',
    binaryName: 'codebuddy',
    renderWrapper: (endpoint) =>
      `codebuddy() { CODEBUDDY_CODE_ENABLE_TELEMETRY=1 OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT="${endpoint}" command codebuddy "$@"; }`,
  },
  {
    toolId: 'factory-droid',
    displayName: 'Factory Droid',
    binaryName: 'droid',
    renderWrapper: (endpoint) =>
      `droid() { OTEL_TELEMETRY_FORMAT=gen_ai OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT="${endpoint}" command droid "$@"; }`,
  },
];

const SHELL_WRAPPER_SPEC_MAP = new Map<ShellWrapperToolId, ShellWrapperToolSpec>(
  SHELL_WRAPPER_SPECS.map((spec) => [spec.toolId, spec]),
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExecutableFile(filePath: string): boolean {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) {
      return false;
    }
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function deduplicateNonEmpty(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of entries) {
    if (entry.length > 0 && !seen.has(entry)) {
      seen.add(entry);
      result.push(entry);
    }
  }
  return result;
}

function defaultPathDirs(homeDir: string, env: NodeJS.ProcessEnv): string[] {
  const rawPath = env.PATH ?? '';
  const pathEntries = rawPath.split(delimiter).filter(Boolean);
  const commonBins = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(homeDir, '.local', 'bin'),
    join(homeDir, '.cargo', 'bin'),
    join(homeDir, '.opencode', 'bin'),
    join(homeDir, '.bun', 'bin'),
    join(homeDir, '.npm-global', 'bin'),
  ];
  return deduplicateNonEmpty([...pathEntries, ...commonBins]);
}

function validateLoopbackOtlpEndpoint(rawEndpoint: string): string {
  const normalized = rawEndpoint.replace(/\/+$/, '');
  const match = LOOPBACK_ENDPOINT_RE.exec(normalized);
  if (match === null) {
    throw new Error(
      `Invalid OTLP loopback endpoint "${rawEndpoint}": expected http://127.0.0.1:<port> (${MIN_PORT}-${MAX_PORT})`,
    );
  }
  const portRaw = match[1]!;
  const port = Number(portRaw);
  if (
    portRaw.startsWith('0') ||
    !Number.isInteger(port) ||
    port < MIN_PORT ||
    port > MAX_PORT
  ) {
    throw new Error(
      `Invalid OTLP port in endpoint "${rawEndpoint}": must be between ${MIN_PORT} and ${MAX_PORT}`,
    );
  }
  return normalized;
}

function normalizeEndpointForComparison(rawEndpoint: string): string {
  return rawEndpoint.trim().replace(/\/+$/, '');
}

function isLoopbackEndpoint(endpoint: string): boolean {
  const match = LOOPBACK_ENDPOINT_RE.exec(endpoint);
  if (match === null) {
    return false;
  }
  const port = Number(match[1]);
  return !match[1]!.startsWith('0') && Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT;
}

function atomicWriteFileSync(targetPath: string, content: string, defaultMode: number): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  let mode = defaultMode;
  try {
    mode = statSync(targetPath).mode & 0o777;
  } catch {
    // New file: use defaultMode.
  }

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }
}

interface ParsedShellRc {
  readonly hasFence: boolean;
  readonly beforeFence: string;
  readonly afterFence: string;
  readonly installedTools: Map<ShellWrapperToolId, string>;
}

function findLineStart(content: string, needle: string, fromIndex = 0): number {
  let pos = fromIndex;
  while (pos <= content.length) {
    const idx = content.indexOf(needle, pos);
    if (idx === -1) {
      return -1;
    }
    const atLineStart = idx === 0 || content[idx - 1] === '\n';
    const afterNeedleIdx = idx + needle.length;
    const atLineEnd =
      afterNeedleIdx === content.length ||
      content[afterNeedleIdx] === '\n' ||
      content[afterNeedleIdx] === '\r';
    if (atLineStart && atLineEnd) {
      return idx;
    }
    pos = idx + 1;
  }
  return -1;
}

function parseShellRcContent(content: string): ParsedShellRc {
  const installedTools = new Map<ShellWrapperToolId, string>();
  const startIdx = findLineStart(content, FENCE_START);
  if (startIdx === -1) {
    return {
      hasFence: false,
      beforeFence: content,
      afterFence: '',
      installedTools,
    };
  }

  const endIdx = findLineStart(content, FENCE_END, startIdx + FENCE_START.length);
  if (endIdx === -1) {
    throw new Error('Malformed Vigil OTLP fence in shell rc: missing end marker');
  }

  const endLineEnd = endIdx + FENCE_END.length;
  const fenceText = content.slice(startIdx, endLineEnd);
  const lines = fenceText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const markerMatch = TOOL_MARKER_RE.exec(lines[i]!);
    if (markerMatch === null) {
      continue;
    }
    const rawToolId = markerMatch[1] as ShellWrapperToolId;
    if (!SHELL_WRAPPER_SPEC_MAP.has(rawToolId)) {
      continue;
    }
    const nextLine = lines[i + 1] ?? '';
    const endpointMatch = ENDPOINT_ASSIGN_RE.exec(nextLine);
    if (endpointMatch !== null) {
      installedTools.set(rawToolId, normalizeEndpointForComparison(endpointMatch[1]!));
    }
  }

  return {
    hasFence: true,
    beforeFence: content.slice(0, startIdx),
    afterFence: content.slice(endLineEnd),
    installedTools,
  };
}

function renderShellFence(installedTools: ReadonlyMap<ShellWrapperToolId, string>): string {
  const lines: string[] = [FENCE_START];
  for (const spec of SHELL_WRAPPER_SPECS) {
    const endpoint = installedTools.get(spec.toolId);
    if (endpoint === undefined) {
      continue;
    }
    lines.push(`# vigil-otlp-tool: ${spec.toolId}`);
    lines.push(spec.renderWrapper(endpoint));
  }
  lines.push(FENCE_END);
  return lines.join('\n');
}

function buildUpdatedShellRcContent(
  originalContent: string,
  installedTools: ReadonlyMap<ShellWrapperToolId, string>,
): string {
  const parsed = parseShellRcContent(originalContent);

  if (installedTools.size === 0) {
    if (!parsed.hasFence) {
      return originalContent;
    }
    // Consume the newline immediately following FENCE_END so removing the fence
    // does not leave behind extra blank lines or triple newlines.
    let after = parsed.afterFence;
    if (after.startsWith('\r\n')) {
      after = after.slice(2);
    } else if (after.startsWith('\n')) {
      after = after.slice(1);
    }

    let before = parsed.beforeFence;
    if (before.length === 0) {
      return after.replace(/^\r?\n/, '');
    }
    if (after.length === 0) {
      if (before.endsWith('\n\n')) {
        before = before.slice(0, -1);
      }
      return before;
    }
    if (before.endsWith('\n\n') && (after.startsWith('\n') || after.startsWith('\r\n'))) {
      before = before.slice(0, -1);
    }
    return before + after;
  }

  const fence = renderShellFence(installedTools);
  if (parsed.hasFence) {
    const trailing = parsed.afterFence.length === 0 ? '\n' : parsed.afterFence;
    return parsed.beforeFence + fence + trailing;
  }

  if (originalContent.length === 0) {
    return `${fence}\n`;
  }
  if (originalContent.endsWith('\n\n')) {
    return `${originalContent}${fence}\n`;
  }
  if (originalContent.endsWith('\n')) {
    return `${originalContent}\n${fence}\n`;
  }
  return `${originalContent}\n\n${fence}\n`;
}

export class OtlpToolIntegrationManager implements OtlpToolIntegrationPort {
  private readonly homeDir: string;
  private readonly stateDir: string;
  private readonly shellRcPath: string;
  private readonly pathDirs: readonly string[];

  constructor(options?: OtlpToolIntegrationManagerOptions) {
    const env = options?.env ?? process.env;
    this.homeDir = options?.homeDir ?? homedir();
    this.stateDir = options?.stateDir ?? join(this.homeDir, '.agentpulse');
    const defaultRcFile = (env.SHELL ?? '').trim().endsWith('bash') ? '.bashrc' : '.zshrc';
    this.shellRcPath = options?.shellRcPath ?? join(this.homeDir, defaultRcFile);
    this.pathDirs =
      options?.pathDirs !== undefined
        ? deduplicateNonEmpty(options.pathDirs)
        : defaultPathDirs(this.homeDir, env);
  }

  inspectAll(currentEndpoint: string): readonly OtlpToolIntegrationStatus[] {
    const normalizedCurrent = normalizeEndpointForComparison(currentEndpoint);
    const shellTools = this.readInstalledShellToolsSafe();

    return OTLP_TOOL_IDS.map((toolId) => {
      if (toolId === 'qwen-code') {
        return this.inspectQwenCode(normalizedCurrent);
      }
      return this.inspectShellWrapper(toolId, shellTools, normalizedCurrent);
    });
  }

  async install(
    toolId: OtlpToolId,
    endpoint: string,
  ): Promise<readonly OtlpToolIntegrationStatus[]> {
    this.assertSupportedToolId(toolId);
    const normalizedEndpoint = validateLoopbackOtlpEndpoint(endpoint);

    if (toolId === 'qwen-code') {
      this.installQwenCode(normalizedEndpoint);
    } else {
      this.installShellWrapper(toolId, normalizedEndpoint);
    }

    return this.inspectAll(normalizedEndpoint);
  }

  async uninstall(
    toolId: OtlpToolId,
    currentEndpoint: string,
  ): Promise<readonly OtlpToolIntegrationStatus[]> {
    this.assertSupportedToolId(toolId);

    if (toolId === 'qwen-code') {
      this.uninstallQwenCode();
    } else {
      this.uninstallShellWrapper(toolId);
    }

    return this.inspectAll(currentEndpoint);
  }

  async syncInstalledEndpoints(
    newEndpoint: string,
  ): Promise<readonly OtlpToolIntegrationStatus[]> {
    const normalizedEndpoint = validateLoopbackOtlpEndpoint(newEndpoint);
    const currentStatuses = this.inspectAll(normalizedEndpoint);

    const qwenStatus = currentStatuses.find((item) => item.toolId === 'qwen-code');
    if (qwenStatus?.installed) {
      this.installQwenCode(normalizedEndpoint);
    }

    const installedShellTools = new Map<ShellWrapperToolId, string>();
    let hasInstalledShellTool = false;
    for (const status of currentStatuses) {
      if (status.toolId !== 'qwen-code' && status.installed) {
        installedShellTools.set(status.toolId, normalizedEndpoint);
        hasInstalledShellTool = true;
      }
    }

    if (hasInstalledShellTool) {
      const original = existsSync(this.shellRcPath)
        ? readFileSync(this.shellRcPath, 'utf8')
        : '';
      const parsed = parseShellRcContent(original);
      for (const toolId of parsed.installedTools.keys()) {
        installedShellTools.set(toolId, normalizedEndpoint);
      }
      const nextContent = buildUpdatedShellRcContent(original, installedShellTools);
      atomicWriteFileSync(this.shellRcPath, nextContent, 0o644);
    }

    return this.inspectAll(normalizedEndpoint);
  }

  private assertSupportedToolId(toolId: string): asserts toolId is OtlpToolId {
    if (!OTLP_TOOL_IDS.includes(toolId as OtlpToolId)) {
      throw new Error(`Unsupported OTLP tool ID: ${toolId}`);
    }
  }

  private get qwenSettingsPath(): string {
    return join(this.homeDir, '.qwen', 'settings.json');
  }

  private get stateBackupPath(): string {
    return join(this.stateDir, 'otlp-integrations.json');
  }

  private formatDisplayPath(targetPath: string): string {
    const rel = relative(this.homeDir, targetPath);
    if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) {
      return `~/${rel.split(sep).join('/')}`;
    }
    return targetPath;
  }

  private hasBinaryInPath(binaryName: string): boolean {
    for (const dir of this.pathDirs) {
      if (isExecutableFile(join(dir, binaryName))) {
        return true;
      }
    }
    return false;
  }

  private readStateFile(): IntegrationStateFile {
    try {
      const raw = readFileSync(this.stateBackupPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (isPlainObject(parsed)) {
        return parsed as IntegrationStateFile;
      }
    } catch {
      // Missing or invalid state file falls back to empty state.
    }
    return {};
  }

  private writeStateFile(state: IntegrationStateFile): void {
    atomicWriteFileSync(this.stateBackupPath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
  }

  private readQwenSettingsStrict(): {
    readonly existed: boolean;
    readonly data: Record<string, unknown>;
  } {
    if (!existsSync(this.qwenSettingsPath)) {
      return { existed: false, data: {} };
    }
    let parsed: unknown;
    try {
      const raw = readFileSync(this.qwenSettingsPath, 'utf8');
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(QWEN_INVALID_JSON_ERROR);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(QWEN_INVALID_JSON_ERROR);
    }
    return { existed: true, data: parsed };
  }

  private readQwenSettingsSafe(): Record<string, unknown> | undefined {
    if (!existsSync(this.qwenSettingsPath)) {
      return undefined;
    }
    try {
      const raw = readFileSync(this.qwenSettingsPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private inspectQwenCode(normalizedCurrent: string): OtlpToolIntegrationStatus {
    const detectedOnDisk =
      this.hasBinaryInPath('qwen') || existsSync(this.qwenSettingsPath);
    const settings = this.readQwenSettingsSafe();
    const state = this.readStateFile();
    const isManaged = state.qwenCode !== undefined;

    const telemetry = settings && isPlainObject(settings.telemetry) ? settings.telemetry : undefined;
    const rawEndpoint =
      telemetry && typeof telemetry.otlpEndpoint === 'string'
        ? telemetry.otlpEndpoint.trim()
        : undefined;
    const normalizedConfigured =
      rawEndpoint && rawEndpoint.length > 0
        ? normalizeEndpointForComparison(rawEndpoint)
        : undefined;
    const telemetryEnabled = telemetry?.enabled === true;

    let installed = false;
    let configuredEndpoint: string | undefined;
    let externalEndpoint: string | undefined;

    if (telemetryEnabled && normalizedConfigured !== undefined) {
      const loopback = isLoopbackEndpoint(normalizedConfigured);
      if ((isManaged && loopback) || (!isManaged && normalizedConfigured === normalizedCurrent)) {
        installed = true;
        configuredEndpoint = normalizedConfigured;
      } else {
        externalEndpoint = rawEndpoint;
      }
    } else if (
      telemetry?.enabled !== false &&
      rawEndpoint !== undefined &&
      rawEndpoint.length > 0 &&
      normalizedConfigured !== undefined
    ) {
      if (!isLoopbackEndpoint(normalizedConfigured) || (!isManaged && normalizedConfigured !== normalizedCurrent)) {
        externalEndpoint = rawEndpoint;
      }
    }

    return {
      toolId: 'qwen-code',
      displayName: 'Qwen Code',
      detectedOnDisk,
      installed,
      mechanism: 'config_file',
      configPath: this.formatDisplayPath(this.qwenSettingsPath),
      ...(configuredEndpoint !== undefined ? { configuredEndpoint } : {}),
      ...(externalEndpoint !== undefined ? { externalEndpoint } : {}),
      needsPortSync: installed && configuredEndpoint !== normalizedCurrent,
      restartHint: QWEN_RESTART_HINT,
    };
  }

  private installQwenCode(normalizedEndpoint: string): void {
    const { existed, data } = this.readQwenSettingsStrict();
    const existingState = this.readStateFile();
    const existingBackup = existingState.qwenCode;

    const hadTelemetry = Object.prototype.hasOwnProperty.call(data, 'telemetry');
    const previousTelemetry = hadTelemetry ? structuredClone(data.telemetry) : undefined;
    const existingTelemetryObj = isPlainObject(data.telemetry) ? data.telemetry : {};

    const nextSettings: Record<string, unknown> = {
      ...data,
      telemetry: {
        ...existingTelemetryObj,
        enabled: true,
        target: 'local',
        otlpProtocol: 'http',
        otlpEndpoint: normalizedEndpoint,
      },
    };

    atomicWriteFileSync(
      this.qwenSettingsPath,
      `${JSON.stringify(nextSettings, null, 2)}\n`,
      0o644,
    );

    const nextBackup: QwenCodeBackupState = existingBackup
      ? {
          ...existingBackup,
          managedEndpoint: normalizedEndpoint,
        }
      : {
          existedBefore: existed,
          hadTelemetry,
          ...(hadTelemetry ? { previousTelemetry } : {}),
          managedEndpoint: normalizedEndpoint,
        };

    this.writeStateFile({
      ...existingState,
      qwenCode: nextBackup,
    });
  }

  private uninstallQwenCode(): void {
    const existingState = this.readStateFile();
    const backup = existingState.qwenCode;

    if (existsSync(this.qwenSettingsPath)) {
      const { data } = this.readQwenSettingsStrict();
      const nextSettings: Record<string, unknown> = { ...data };

      if (backup !== undefined) {
        if (backup.hadTelemetry) {
          nextSettings.telemetry = backup.previousTelemetry;
        } else {
          delete nextSettings.telemetry;
        }

        if (!backup.existedBefore && Object.keys(nextSettings).length === 0) {
          rmSync(this.qwenSettingsPath, { force: true });
        } else {
          atomicWriteFileSync(
            this.qwenSettingsPath,
            `${JSON.stringify(nextSettings, null, 2)}\n`,
            0o644,
          );
        }
      } else if (
        isPlainObject(nextSettings.telemetry) &&
        typeof nextSettings.telemetry.otlpEndpoint === 'string' &&
        isLoopbackEndpoint(normalizeEndpointForComparison(nextSettings.telemetry.otlpEndpoint))
      ) {
        delete nextSettings.telemetry;
        atomicWriteFileSync(
          this.qwenSettingsPath,
          `${JSON.stringify(nextSettings, null, 2)}\n`,
          0o644,
        );
      }
    }

    if (backup !== undefined) {
      const nextState: Record<string, unknown> = { ...existingState };
      delete nextState.qwenCode;
      this.writeStateFile(nextState as IntegrationStateFile);
    }
  }

  private readInstalledShellToolsSafe(): ReadonlyMap<ShellWrapperToolId, string> {
    if (!existsSync(this.shellRcPath)) {
      return new Map();
    }
    try {
      const content = readFileSync(this.shellRcPath, 'utf8');
      return parseShellRcContent(content).installedTools;
    } catch {
      return new Map();
    }
  }

  private inspectShellWrapper(
    toolId: ShellWrapperToolId,
    installedTools: ReadonlyMap<ShellWrapperToolId, string>,
    normalizedCurrent: string,
  ): OtlpToolIntegrationStatus {
    const spec = SHELL_WRAPPER_SPEC_MAP.get(toolId)!;
    // Shell-wrapper integrations wrap a real CLI binary in PATH; do not false-positive
    // on shared or leftover dotfiles (e.g. WorkBuddy creating ~/.codebuddy without codebuddy CLI).
    const detectedOnDisk = this.hasBinaryInPath(spec.binaryName);
    const configuredEndpoint = installedTools.get(toolId);
    const installed = configuredEndpoint !== undefined;
    const configPath = this.formatDisplayPath(this.shellRcPath);

    return {
      toolId: spec.toolId,
      displayName: spec.displayName,
      detectedOnDisk,
      installed,
      mechanism: 'shell_wrapper',
      configPath,
      ...(configuredEndpoint !== undefined ? { configuredEndpoint } : {}),
      needsPortSync: installed && configuredEndpoint !== normalizedCurrent,
      restartHint: `新开终端或执行 source ${configPath} 后生效`,
    };
  }

  private installShellWrapper(toolId: ShellWrapperToolId, normalizedEndpoint: string): void {
    const original = existsSync(this.shellRcPath)
      ? readFileSync(this.shellRcPath, 'utf8')
      : '';
    const parsed = parseShellRcContent(original);
    const nextTools = new Map(parsed.installedTools);
    nextTools.set(toolId, normalizedEndpoint);

    const nextContent = buildUpdatedShellRcContent(original, nextTools);
    atomicWriteFileSync(this.shellRcPath, nextContent, 0o644);
  }

  private uninstallShellWrapper(toolId: ShellWrapperToolId): void {
    if (!existsSync(this.shellRcPath)) {
      return;
    }
    const original = readFileSync(this.shellRcPath, 'utf8');
    const parsed = parseShellRcContent(original);
    if (!parsed.installedTools.has(toolId)) {
      return;
    }

    const nextTools = new Map(parsed.installedTools);
    nextTools.delete(toolId);
    const nextContent = buildUpdatedShellRcContent(original, nextTools);
    atomicWriteFileSync(this.shellRcPath, nextContent, 0o644);
  }
}
