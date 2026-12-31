import { execFile } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const SIDECAR_VERSION = '0.1.0';
export const DEFAULT_POLL_INTERVAL_MS = 5_000;
const EXEC_TIMEOUT_MS = 8_000;
const RECEIPT_MAX_AGE_MS = 60 * 60 * 1_000;
const MAX_POLICY_BYTES = 64 * 1024;
const MAX_REQUEST_BYTES = 64 * 1024;
const KEEP_ALIVE_PROMPT_PREFIX = '[vigil-keepalive:';
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LANGUAGE_SERVER_BIN_RE = /^language_server(?:\.exe)?$/i;

function isLanguageServerBinary(cmd) {
  if (typeof cmd !== 'string' || cmd.trim().length === 0) return false;
  return LANGUAGE_SERVER_BIN_RE.test(basename(cmd.trim()));
}

function isExecutableFile(candidate) {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) return false;
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function writeJsonAtomic(filePath, payload) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 10)}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

function safeUnlink(filePath) {
  try {
    unlinkSync(filePath);
  } catch {
    /* ignore */
  }
}

function sanitizeReceiptId(rawId, fallbackName) {
  if (typeof rawId === 'string' && SAFE_ID_RE.test(rawId)) return rawId;
  const stem = String(fallbackName ?? '').replace(/\.json$/i, '');
  if (SAFE_ID_RE.test(stem)) return stem;
  return `req-${Date.now()}`;
}

function readJsonBounded(filePath, maxBytes) {
  const stat = statSync(filePath);
  if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

export function resolveAgentApiExecutable(env = process.env, homeDir = homedir()) {
  const envExe =
    typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : '';
  if (envExe && isExecutableFile(envExe)) {
    return {
      available: true,
      cmd: envExe,
      baseArgs: isLanguageServerBinary(envExe) ? ['agentapi'] : [],
    };
  }

  const pathEnv = typeof env?.PATH === 'string' ? env.PATH : '';
  if (pathEnv) {
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      const candidate = join(dir, 'agentapi');
      if (isExecutableFile(candidate)) {
        return { available: true, cmd: candidate, baseArgs: [] };
      }
    }
  }

  const defaultCandidate = join(homeDir, '.gemini', 'antigravity', 'bin', 'agentapi');
  if (isExecutableFile(defaultCandidate)) {
    return { available: true, cmd: defaultCandidate, baseArgs: [] };
  }

  return { available: false, cmd: null, baseArgs: [] };
}

function readKeepalivePolicy(baseDir) {
  try {
    const parsed = readJsonBounded(join(baseDir, 'keepalive-policy.json'), MAX_POLICY_BYTES);
    if (!parsed) return { enabled: false };
    const hp =
      parsed.hostPresence &&
      typeof parsed.hostPresence === 'object' &&
      !Array.isArray(parsed.hostPresence)
        ? parsed.hostPresence
        : undefined;
    return {
      ...parsed,
      enabled: parsed.enabled === true,
      ...(hp ? { hostPresence: hp } : {}),
    };
  } catch {
    return { enabled: false };
  }
}

function isPolicyGuardBlocked(policy, conversationId) {
  if (!policy || policy.enabled !== true) return true;
  if (
    typeof conversationId === 'string' &&
    conversationId.length > 0 &&
    Array.isArray(policy.pausedSessionIds) &&
    policy.pausedSessionIds.includes(conversationId)
  ) {
    return true;
  }
  const hp = policy.hostPresence ?? {};
  if (hp.isSleeping === true || hp.isScreenLocked === true || hp.isLowPowerMode === true) {
    return true;
  }
  if (policy.pauseOnBattery === true && hp.isOnBattery === true) {
    return true;
  }
  return false;
}

function defaultExecAgentApi(cmd, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        timeout: options.timeout ?? EXEC_TIMEOUT_MS,
        env: options.env ?? process.env,
        maxBuffer: 256 * 1024,
      },
      (error) => {
        if (!error) {
          resolve({ ok: true, exitCode: 0, error: null });
          return;
        }
        const exitCode = typeof error.code === 'number' ? error.code : 1;
        resolve({
          ok: false,
          exitCode,
          error: error.message ? String(error.message).slice(0, 512) : 'exec_failed',
        });
      },
    );
  });
}

function pruneOldReceipts(receiptsDir, now) {
  if (!existsSync(receiptsDir)) return 0;
  let pruned = 0;
  let entries;
  try {
    entries = readdirSync(receiptsDir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const fullPath = join(receiptsDir, name);
    try {
      const stat = statSync(fullPath);
      if (!stat.isFile()) continue;
      let ts = stat.mtimeMs;
      try {
        const parsed = readJsonBounded(fullPath, MAX_REQUEST_BYTES);
        if (parsed && typeof parsed.sentAt === 'number' && Number.isFinite(parsed.sentAt)) {
          ts = parsed.sentAt;
        }
      } catch {
        /* fallback to mtimeMs */
      }
      if (now - ts > RECEIPT_MAX_AGE_MS) {
        safeUnlink(fullPath);
        pruned += 1;
      }
    } catch {
      /* ignore */
    }
  }
  return pruned;
}

export function writeHeartbeat(baseDir, options = {}) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const resolved = options.agentapi ?? resolveAgentApiExecutable(env, homeDir);
  const heartbeat = {
    pid: process.pid,
    version: SIDECAR_VERSION,
    agentapiAvailable: Boolean(resolved.available),
    agentapiCmd: resolved.cmd ?? null,
    hasLsAddress: Boolean(env?.ANTIGRAVITY_LS_ADDRESS),
    updatedAt: now,
  };
  mkdirSync(baseDir, { recursive: true });
  writeJsonAtomic(join(baseDir, 'keepalive-sidecar-heartbeat.json'), heartbeat);
  return heartbeat;
}

function writeReceipt(receiptsDir, requestId, payload) {
  mkdirSync(receiptsDir, { recursive: true });
  const receiptPath = join(receiptsDir, `${requestId}.json`);
  writeJsonAtomic(receiptPath, payload);
  return receiptPath;
}

export async function processQueueOnce(baseDir, options = {}) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const execFn = options.execAgentApi ?? defaultExecAgentApi;
  const resolved = options.agentapi ?? resolveAgentApiExecutable(env, homeDir);
  const hasLsAddress =
    typeof options.hasLsAddress === 'boolean'
      ? options.hasLsAddress
      : Boolean(env?.ANTIGRAVITY_LS_ADDRESS);

  const queueDir = join(baseDir, 'keepalive-queue');
  const receiptsDir = join(baseDir, 'keepalive-receipts');

  pruneOldReceipts(receiptsDir, now);

  if (!existsSync(queueDir)) {
    return null;
  }

  let fileNames;
  try {
    fileNames = readdirSync(queueDir).filter((name) => name.endsWith('.json'));
  } catch {
    return null;
  }
  if (fileNames.length === 0) {
    return null;
  }

  const candidates = [];
  for (const name of fileNames) {
    const filePath = join(queueDir, name);
    try {
      const data = readJsonBounded(filePath, MAX_REQUEST_BYTES);
      if (!data) {
        safeUnlink(filePath);
        continue;
      }
      const createdAt =
        typeof data.createdAt === 'number' && Number.isFinite(data.createdAt)
          ? data.createdAt
          : Number.MAX_SAFE_INTEGER;
      candidates.push({ name, filePath, data, createdAt });
    } catch {
      safeUnlink(filePath);
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  // Strict cap: execute at most 1 keepalive probe per tick to avoid storms.
  const target = candidates[0];
  const req = target.data;
  const requestId = sanitizeReceiptId(req.requestId, target.name);
  const conversationId = typeof req.conversationId === 'string' ? req.conversationId : '';
  const nonce = typeof req.nonce === 'string' ? req.nonce : null;

  const finalizeSkipped = (skippedReason, error = null) => {
    safeUnlink(target.filePath);
    const receipt = {
      requestId,
      conversationId,
      nonce,
      ok: false,
      exitCode: null,
      error,
      skippedReason,
      sentAt: now,
    };
    writeReceipt(receiptsDir, requestId, receipt);
    return receipt;
  };

  const policy = readKeepalivePolicy(baseDir);
  if (isPolicyGuardBlocked(policy, conversationId)) {
    return finalizeSkipped('policy_guard');
  }

  if (
    typeof req.deadlineMs !== 'number' ||
    !Number.isFinite(req.deadlineMs) ||
    now > req.deadlineMs
  ) {
    return finalizeSkipped('deadline_missed');
  }

  const validConversationId = SAFE_ID_RE.test(conversationId);
  const validPrompt =
    typeof req.prompt === 'string' && req.prompt.startsWith(KEEP_ALIVE_PROMPT_PREFIX);
  if (!validConversationId || !validPrompt) {
    return finalizeSkipped('invalid_request', 'invalid_conversation_or_prompt');
  }

  if (!resolved.available || !resolved.cmd || !hasLsAddress) {
    return finalizeSkipped('agentapi_unavailable');
  }

  const prefixArgs = Array.isArray(resolved.baseArgs)
    ? resolved.baseArgs
    : isLanguageServerBinary(resolved.cmd)
      ? ['agentapi']
      : [];
  const result = await execFn(
    resolved.cmd,
    [...prefixArgs, 'send-message', conversationId, req.prompt],
    {
      timeout: EXEC_TIMEOUT_MS,
      env,
    },
  );

  safeUnlink(target.filePath);
  const receipt = {
    requestId,
    conversationId,
    nonce,
    ok: Boolean(result?.ok),
    exitCode: typeof result?.exitCode === 'number' ? result.exitCode : result?.ok ? 0 : 1,
    error: result?.error ?? null,
    sentAt: now,
  };
  writeReceipt(receiptsDir, requestId, receipt);
  return receipt;
}

export async function runSidecarLoop(options = {}) {
  const baseDir =
    options.baseDir ?? process.env.VIGIL_KEEPALIVE_DIR ?? join(homedir(), '.agentpulse');
  const pollIntervalMs =
    typeof options.pollIntervalMs === 'number' && options.pollIntervalMs > 0
      ? options.pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;
  const once = options.once === true;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();

  const runTick = async () => {
    try {
      const agentapi = resolveAgentApiExecutable(env, homeDir);
      writeHeartbeat(baseDir, { env, homeDir, agentapi });
      await processQueueOnce(baseDir, { env, homeDir, agentapi });
    } catch {
      /* sidecar must stay alive across transient filesystem errors */
    }
  };

  await runTick();
  if (once) return;

  let stopped = false;
  let timer = null;
  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };

  if (options.signal) {
    if (options.signal.aborted) return;
    options.signal.addEventListener('abort', stop, { once: true });
  } else {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }

  while (!stopped) {
    await new Promise((resolve) => {
      timer = setTimeout(resolve, pollIntervalMs);
    });
    if (stopped) break;
    await runTick();
  }
}

function parseCliArgs(argv) {
  let baseDir = process.env.VIGIL_KEEPALIVE_DIR ?? join(homedir(), '.agentpulse');
  let once = false;
  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--once') {
      once = true;
    } else if (arg === '--data-dir' && argv[i + 1]) {
      baseDir = argv[i + 1];
      i += 1;
    } else if (arg === '--poll-ms' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) pollIntervalMs = parsed;
      i += 1;
    }
  }
  return { baseDir, once, pollIntervalMs };
}

function isExecutedDirectly() {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const args = parseCliArgs(process.argv.slice(2));
  void runSidecarLoop(args);
}
