import http from 'node:http';
import zlib from 'node:zlib';

import type { ActionCategory } from '../../domain/types.js';
import {
  DEFAULT_OTLP_PORT,
  type LiveFactsBatch,
  type OtlpAgentActivity,
  type OtlpReceiverConfigPatch,
  type OtlpReceiverPort,
  type OtlpReceiverState,
  type OtlpReceiverStatus,
} from '../../ports/live.js';
import { clampOtelPort, loadOtelConfigSync, saveOtelConfigSync } from './config-store.js';
import { OtelFactMapper } from './fact-mapper.js';
import {
  displayNameForOtelAgent,
  normalizeOtlpLogsPayload,
  normalizeOtlpTracesPayload,
  resolveOtelAgentId,
} from './normalizer.js';
import {
  OtlpProtobufDecodeError,
  decodeOtlpLogsProtobuf,
  decodeOtlpMetricsProtobuf,
  decodeOtlpTracesProtobuf,
} from './otlp-proto.js';

export interface OtelLiveReceiverOptions {
  readonly enabled?: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly configPath?: string;
  readonly persistConfig?: boolean;
  readonly maxBodyBytes?: number;
  readonly classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  readonly normalizeErrorFingerprint?: (text: string) => string;
  readonly onStatusChange?: (status: OtlpReceiverStatus) => void;
  readonly onLog?: (message: string) => void;
  readonly now?: () => number;
}

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ACTIVE_AGENTS_RETURNED = 16;
const MAX_TRACKED_AGENTS = 64;
const MAX_TRACKED_SESSIONS_PER_AGENT = 512;
const DEDUPE_NOTIFY_THROTTLE_MS = 250;

interface MutableAgentActivity {
  readonly agentId: string;
  readonly displayName: string;
  eventCount: number;
  readonly sessions: Set<string>;
  lastSeenAt: number;
}

class PayloadTooLargeError extends Error {
  constructor(message = 'Payload too large') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

class BadRequestError extends Error {
  constructor(message = 'Bad request') {
    super(message);
    this.name = 'BadRequestError';
  }
}

function enforceLoopbackHost(rawHost: string | undefined, onLog?: (msg: string) => void): string {
  if (rawHost === undefined || rawHost === '127.0.0.1' || rawHost === 'localhost') {
    return '127.0.0.1';
  }
  if (rawHost === '::1') {
    return '::1';
  }
  onLog?.(`[otel] Non-loopback host "${rawHost}" rejected; coercing to 127.0.0.1`);
  return '127.0.0.1';
}

function isProtobufRequest(contentTypeHeader: string | undefined, body: Buffer): boolean {
  const ct = (contentTypeHeader ?? '').toLowerCase();
  if (
    ct.includes('application/x-protobuf') ||
    ct.includes('application/protobuf') ||
    ct.includes('application/octet-stream')
  ) {
    return true;
  }
  if (ct.includes('application/json') || ct.includes('text/json')) {
    return false;
  }
  for (let i = 0; i < body.length; i += 1) {
    const byte = body[i]!;
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
      continue;
    }
    return byte !== 0x7b && byte !== 0x5b;
  }
  return false;
}

function decompressBody(
  raw: Buffer,
  contentEncodingHeader: string | undefined,
  maxBodyBytes: number,
): Buffer {
  const encoding = (contentEncodingHeader ?? '').trim().toLowerCase();
  if (encoding.length === 0 || encoding === 'identity') {
    return raw;
  }

  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      return zlib.gunzipSync(raw, { maxOutputLength: maxBodyBytes });
    }
    if (encoding === 'deflate') {
      return zlib.inflateSync(raw, { maxOutputLength: maxBodyBytes });
    }
    if (encoding === 'br') {
      return zlib.brotliDecompressSync(raw, { maxOutputLength: maxBodyBytes });
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new PayloadTooLargeError('Decompressed payload exceeds maxBodyBytes');
    }
    throw new BadRequestError(`Failed to decompress ${encoding} OTLP body`);
  }

  throw new BadRequestError(`Unsupported Content-Encoding: ${encoding}`);
}

function readRequestBody(req: http.IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const rawContentLength = req.headers['content-length'];
    if (typeof rawContentLength === 'string') {
      const parsedLen = Number(rawContentLength);
      if (Number.isFinite(parsedLen) && parsedLen > maxBodyBytes) {
        req.resume();
        reject(new PayloadTooLargeError(`Content-Length ${parsedLen} exceeds ${maxBodyBytes}`));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.resume();
      reject(err);
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        fail(new PayloadTooLargeError(`Request body exceeds ${maxBodyBytes} bytes`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (err: Error): void => {
      fail(new BadRequestError(err.message));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function parseJsonPayload(buf: Buffer): unknown {
  if (buf.length === 0) {
    return {};
  }
  const text = buf.toString('utf8').trim();
  if (text.length === 0) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequestError('Invalid JSON OTLP payload');
  }
}

function extractMetricsResourceAgents(payload: unknown): readonly {
  readonly agentId: string;
  readonly count: number;
}[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return [];
  }
  const root = payload as Record<string, unknown>;
  const list = Array.isArray(root.resourceMetrics)
    ? root.resourceMetrics
    : Array.isArray(root.resource_metrics)
      ? root.resource_metrics
      : [];

  const results: { agentId: string; count: number }[] = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const rm = item as Record<string, unknown>;
    const resource =
      typeof rm.resource === 'object' && rm.resource !== null
        ? (rm.resource as Record<string, unknown>)
        : undefined;
    const rawAttrs = Array.isArray(resource?.attributes) ? resource.attributes : [];
    const resourceAttrs: Record<string, string> = {};
    for (const kv of rawAttrs) {
      if (typeof kv !== 'object' || kv === null) continue;
      const rec = kv as Record<string, unknown>;
      const key = typeof rec.key === 'string' ? rec.key.trim() : '';
      const valObj =
        typeof rec.value === 'object' && rec.value !== null
          ? (rec.value as Record<string, unknown>)
          : undefined;
      const strVal =
        typeof valObj?.stringValue === 'string'
          ? valObj.stringValue
          : typeof valObj?.string_value === 'string'
            ? valObj.string_value
            : undefined;
      if (key.length > 0 && strVal !== undefined) {
        resourceAttrs[key] = strVal;
      }
    }

    const scopeMetrics = Array.isArray(rm.scopeMetrics)
      ? rm.scopeMetrics
      : Array.isArray(rm.scope_metrics)
        ? rm.scope_metrics
        : [];
    let count = 0;
    for (const sm of scopeMetrics) {
      if (typeof sm !== 'object' || sm === null) continue;
      const smRec = sm as Record<string, unknown>;
      if (typeof smRec.metricCount === 'number') {
        count += smRec.metricCount;
      } else if (Array.isArray(smRec.metrics)) {
        count += smRec.metrics.length;
      }
    }

    if (Object.keys(resourceAttrs).length > 0) {
      const agentId = resolveOtelAgentId(resourceAttrs);
      results.push({ agentId, count: Math.max(1, count) });
    }
  }
  return results;
}

export class OtelLiveReceiver implements OtlpReceiverPort {
  private readonly host: string;
  private readonly configPath?: string;
  private readonly explicitPersistConfig?: boolean;
  private readonly maxBodyBytes: number;
  private readonly mapper: OtelFactMapper;
  private readonly onStatusChange?: (status: OtlpReceiverStatus) => void;
  private readonly onLog?: (message: string) => void;
  private readonly now: () => number;

  private enabled: boolean;
  private port: number;
  private state: OtlpReceiverState;
  private boundPort: number | undefined;
  private errorMessage: string | undefined;
  private acceptedRequests = 0;
  private processedEvents = 0;
  private deduplicatedBatches = 0;
  private lastEventAt: number | undefined;
  private readonly agentActivity = new Map<string, MutableAgentActivity>();

  private server: http.Server | undefined;
  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private dedupeNotifyTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options?: OtelLiveReceiverOptions) {
    this.onLog = options?.onLog;
    this.onStatusChange = options?.onStatusChange;
    this.now = options?.now ?? (() => Date.now());
    this.host = enforceLoopbackHost(options?.host, this.onLog);
    this.configPath = options?.configPath;
    this.explicitPersistConfig = options?.persistConfig;
    this.maxBodyBytes =
      options?.maxBodyBytes !== undefined &&
      Number.isFinite(options.maxBodyBytes) &&
      options.maxBodyBytes > 0
        ? Math.floor(options.maxBodyBytes)
        : DEFAULT_MAX_BODY_BYTES;

    const loaded =
      options?.configPath !== undefined
        ? loadOtelConfigSync({ configPath: options.configPath })
        : undefined;

    this.enabled = options?.enabled ?? loaded?.enabled ?? true;
    if (options?.port === 0) {
      this.port = 0;
    } else if (options?.port !== undefined) {
      this.port = clampOtelPort(options.port, DEFAULT_OTLP_PORT);
    } else {
      this.port = loaded?.port ?? DEFAULT_OTLP_PORT;
    }

    this.state = this.enabled ? 'disabled' : 'disabled';
    this.mapper = new OtelFactMapper({
      classifyAction: options?.classifyAction,
      normalizeErrorFingerprint: options?.normalizeErrorFingerprint,
    });
  }

  private enqueueLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const next = this.lifecycleQueue.then(task, task);
    this.lifecycleQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private shouldPersistConfig(): boolean {
    if (this.explicitPersistConfig !== undefined) {
      return this.explicitPersistConfig;
    }
    if (this.configPath !== undefined) {
      return true;
    }
    return !process.env.VITEST;
  }

  private emitStatusChange(): void {
    this.onStatusChange?.(this.getStatus());
  }

  private recordAgentActivity(
    agentId: string,
    sessionId: string | undefined,
    eventCount: number,
    timestampMs: number,
  ): void {
    let entry = this.agentActivity.get(agentId);
    if (entry === undefined) {
      entry = {
        agentId,
        displayName: displayNameForOtelAgent(agentId),
        eventCount: 0,
        sessions: new Set<string>(),
        lastSeenAt: timestampMs,
      };
      this.agentActivity.set(agentId, entry);
      if (this.agentActivity.size > MAX_TRACKED_AGENTS) {
        let oldestKey: string | undefined;
        let oldestTs = Number.POSITIVE_INFINITY;
        for (const [k, v] of this.agentActivity.entries()) {
          if (v.lastSeenAt < oldestTs) {
            oldestTs = v.lastSeenAt;
            oldestKey = k;
          }
        }
        if (oldestKey !== undefined) {
          this.agentActivity.delete(oldestKey);
        }
      }
    }
    entry.eventCount += eventCount;
    if (sessionId !== undefined && entry.sessions.size < MAX_TRACKED_SESSIONS_PER_AGENT) {
      entry.sessions.add(sessionId);
    }
    if (timestampMs > entry.lastSeenAt) {
      entry.lastSeenAt = timestampMs;
    }
  }

  getStatus(): OtlpReceiverStatus {
    const activePort = this.boundPort ?? this.port;
    const urlHost = this.host === '::1' ? '[::1]' : this.host;
    const activeAgents: OtlpAgentActivity[] = Array.from(this.agentActivity.values())
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .slice(0, MAX_ACTIVE_AGENTS_RETURNED)
      .map((entry) => ({
        agentId: entry.agentId,
        displayName: entry.displayName,
        eventCount: entry.eventCount,
        sessionCount: entry.sessions.size,
        lastSeenAt: entry.lastSeenAt,
      }));

    return {
      enabled: this.enabled,
      state: this.state,
      host: this.host,
      port: this.port,
      ...(this.boundPort !== undefined ? { boundPort: this.boundPort } : {}),
      endpoint: `http://${urlHost}:${activePort}`,
      protocols: ['http/json', 'http/protobuf'],
      acceptedRequests: this.acceptedRequests,
      processedEvents: this.processedEvents,
      deduplicatedBatches: this.deduplicatedBatches,
      ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
      activeAgents,
      ...(this.errorMessage !== undefined ? { errorMessage: this.errorMessage } : {}),
    };
  }

  recordDeduplicatedBatch(): void {
    this.deduplicatedBatches += 1;
    if (this.dedupeNotifyTimer !== undefined || this.onStatusChange === undefined) {
      return;
    }
    this.dedupeNotifyTimer = setTimeout(() => {
      this.dedupeNotifyTimer = undefined;
      this.emitStatusChange();
    }, DEDUPE_NOTIFY_THROTTLE_MS);
    if (typeof this.dedupeNotifyTimer.unref === 'function') {
      this.dedupeNotifyTimer.unref();
    }
  }

  private async bindServer(): Promise<void> {
    await this.closeServer();

    if (!this.enabled) {
      this.state = 'disabled';
      this.boundPort = undefined;
      this.errorMessage = undefined;
      this.emitStatusChange();
      return;
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    await new Promise<void>((resolve) => {
      let settled = false;

      const onListenError = (err: NodeJS.ErrnoException): void => {
        if (settled) return;
        settled = true;
        server.removeListener('listening', onListening);
        try {
          server.close();
        } catch {
          // Ignore close errors.
        }
        this.server = undefined;
        this.boundPort = undefined;
        if (err.code === 'EADDRINUSE') {
          this.state = 'port_conflict';
          this.errorMessage = `端口 ${this.port} 已被其他进程占用，请在设置中更换端口`;
        } else {
          this.state = 'error';
          this.errorMessage = err.message;
        }
        this.onLog?.(`[otel] Failed to listen on ${this.host}:${this.port}: ${this.errorMessage}`);
        this.emitStatusChange();
        resolve();
      };

      const onListening = (): void => {
        if (settled) return;
        settled = true;
        server.removeListener('error', onListenError);
        server.on('error', (runtimeErr: Error) => {
          this.onLog?.(`[otel] Server error: ${runtimeErr.message}`);
        });

        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr !== null ? addr.port : this.port;
        this.server = server;
        this.boundPort = actualPort;
        this.state = 'listening';
        this.errorMessage = undefined;
        this.emitStatusChange();
        resolve();
      };

      server.once('error', onListenError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });
  }

  private async closeServer(): Promise<void> {
    const existing = this.server;
    this.server = undefined;
    this.boundPort = undefined;
    if (existing === undefined) {
      return;
    }
    await new Promise<void>((resolve) => {
      try {
        if (typeof existing.closeAllConnections === 'function') {
          existing.closeAllConnections();
        }
        existing.close(() => {
          resolve();
        });
      } catch {
        resolve();
      }
    });
  }

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    await this.enqueueLifecycle(async () => {
      this.onBatch = onBatch;
      await this.bindServer();
    });
  }

  async stop(): Promise<void> {
    if (this.dedupeNotifyTimer !== undefined) {
      clearTimeout(this.dedupeNotifyTimer);
      this.dedupeNotifyTimer = undefined;
    }
    await this.enqueueLifecycle(async () => {
      await this.closeServer();
      this.state = 'disabled';
      this.errorMessage = undefined;
      this.emitStatusChange();
    });
  }

  async reconfigure(patch: OtlpReceiverConfigPatch): Promise<OtlpReceiverStatus> {
    return this.enqueueLifecycle(async () => {
      if (patch.port !== undefined) {
        if (
          typeof patch.port !== 'number' ||
          !Number.isInteger(patch.port) ||
          patch.port < 1024 ||
          patch.port > 65535
        ) {
          throw new RangeError('OTLP port must be an integer between 1024 and 65535');
        }
        this.port = patch.port;
      }

      if (patch.enabled !== undefined) {
        this.enabled = Boolean(patch.enabled);
      }

      if (this.shouldPersistConfig()) {
        saveOtelConfigSync(
          { enabled: this.enabled, port: this.port },
          this.configPath !== undefined ? { configPath: this.configPath } : undefined,
        );
      }

      if (this.onBatch !== undefined) {
        await this.bindServer();
      } else {
        this.state = 'disabled';
        this.boundPort = undefined;
        this.errorMessage = undefined;
        this.emitStatusChange();
      }

      return this.getStatus();
    });
  }

  private sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  private sendOtlpSuccess(res: http.ServerResponse, useProtobuf: boolean): void {
    if (useProtobuf) {
      res.writeHead(200, {
        'Content-Type': 'application/x-protobuf',
        'Content-Length': 0,
      });
      res.end(Buffer.alloc(0));
      return;
    }
    this.sendJson(res, 200, {});
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

    if (pathname === '/health') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        this.sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      this.sendJson(res, 200, this.getStatus());
      return;
    }

    const isOtlpRoute =
      pathname === '/v1/logs' || pathname === '/v1/traces' || pathname === '/v1/metrics';
    if (!isOtlpRoute) {
      this.sendJson(res, 404, { error: 'Not Found' });
      return;
    }

    if (method !== 'POST') {
      res.setHeader('Allow', 'POST');
      this.sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    try {
      const rawBody = await readRequestBody(req, this.maxBodyBytes);
      const decompressed = decompressBody(
        rawBody,
        req.headers['content-encoding'],
        this.maxBodyBytes,
      );
      const useProtobuf = isProtobufRequest(req.headers['content-type'], decompressed);
      const nowMs = this.now();

      if (pathname === '/v1/metrics') {
        const decodedMetrics = useProtobuf
          ? decodeOtlpMetricsProtobuf(decompressed)
          : parseJsonPayload(decompressed);
        this.acceptedRequests += 1;
        for (const item of extractMetricsResourceAgents(decodedMetrics)) {
          this.recordAgentActivity(item.agentId, undefined, 0, nowMs);
        }
        this.sendOtlpSuccess(res, useProtobuf);
        this.emitStatusChange();
        return;
      }

      const decoded = useProtobuf
        ? pathname === '/v1/logs'
          ? decodeOtlpLogsProtobuf(decompressed)
          : decodeOtlpTracesProtobuf(decompressed)
        : parseJsonPayload(decompressed);

      const normalizedEvents =
        pathname === '/v1/logs'
          ? normalizeOtlpLogsPayload(decoded, nowMs)
          : normalizeOtlpTracesPayload(decoded, nowMs);

      this.acceptedRequests += 1;
      this.processedEvents += normalizedEvents.length;

      for (const ev of normalizedEvents) {
        this.recordAgentActivity(ev.agentId, ev.sessionId, 1, ev.timestampMs);
        if (this.lastEventAt === undefined || ev.timestampMs > this.lastEventAt) {
          this.lastEventAt = ev.timestampMs;
        }
      }

      const mappedBatches = this.mapper.mapEvents(normalizedEvents);
      if (this.onBatch !== undefined) {
        for (const mapped of mappedBatches) {
          this.onBatch({
            sessionId: mapped.sessionId,
            agentType: mapped.agentType,
            cwd: mapped.cwd,
            sourcePath: `otlp://${mapped.agentType}/${mapped.sessionId}`,
            ingestSource: 'otlp',
            events: mapped.events,
            warnings: [],
          });
        }
      }

      this.sendOtlpSuccess(res, useProtobuf);
      this.emitStatusChange();
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        res.writeHead(413, {
          'Content-Type': 'application/json',
          Connection: 'close',
        });
        res.end(JSON.stringify({ error: err.message }));
        return;
      }
      if (err instanceof BadRequestError || err instanceof OtlpProtobufDecodeError) {
        this.sendJson(res, 400, { error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : 'Internal Server Error';
      this.onLog?.(`[otel] Unexpected request error: ${message}`);
      this.sendJson(res, 500, { error: message });
    }
  }
}
