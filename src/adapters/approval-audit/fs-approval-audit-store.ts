import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { redactBtwSecrets } from '../../domain/btw-context.js';
import type {
  ApprovalAuditOutcome,
  ApprovalAuditRecord,
  ApprovalRiskLevel,
} from '../../domain/types.js';

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_COMMAND_CHARS = 1600;
const MAX_REASON_CHARS = 500;
const DEFAULT_LOAD_LIMIT = 100;

const VALID_RISK_LEVELS: ReadonlySet<string> = new Set<ApprovalRiskLevel>([
  'low',
  'medium',
  'high',
]);

const VALID_OUTCOMES: ReadonlySet<string> = new Set<ApprovalAuditOutcome>([
  'allow',
  'always_allow',
  'auto_allow',
  'deny',
  'deny_and_rule',
  'policy_block',
  'policy_confirm',
  'fallback_native',
  'timeout',
]);

export interface ApprovalAuditStoreOptions {
  readonly homeDir?: string;
  readonly filePath?: string;
  readonly maxFileBytes?: number;
}

export function defaultApprovalAuditPath(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'approval-audit.jsonl');
}

function resolveStorePath(options?: ApprovalAuditStoreOptions): string {
  return options?.filePath ?? defaultApprovalAuditPath(options?.homeDir);
}

function rotatedAuditPath(filePath: string): string {
  if (filePath.endsWith('.jsonl')) {
    return `${filePath.slice(0, -'.jsonl'.length)}.1.jsonl`;
  }
  return `${filePath}.1`;
}

function isVitestDefaultPathIsolated(options?: ApprovalAuditStoreOptions): boolean {
  return (
    options?.homeDir === undefined &&
    options?.filePath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  );
}

function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

export function sanitizeApprovalAuditRecordForDisk(
  record: ApprovalAuditRecord,
): ApprovalAuditRecord {
  const command =
    record.command === undefined
      ? undefined
      : clipText(redactBtwSecrets(record.command).text, MAX_COMMAND_CHARS);
  const reason =
    record.reason === undefined
      ? undefined
      : clipText(redactBtwSecrets(record.reason).text, MAX_REASON_CHARS);
  const diffFileCount = nonNegativeInt(record.diffFileCount);
  const hasPrePushWarning =
    typeof record.hasPrePushWarning === 'boolean' ? record.hasPrePushWarning : undefined;

  return {
    ...record,
    ...(command === undefined ? {} : { command }),
    ...(reason === undefined ? {} : { reason }),
    ...(diffFileCount === undefined ? {} : { diffFileCount }),
    ...(hasPrePushWarning === undefined ? {} : { hasPrePushWarning }),
  };
}

function parseAuditRecordLine(line: string): ApprovalAuditRecord | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const raw = parsed as Record<string, unknown>;
  const id = nonEmptyString(raw['id']);
  const ts = raw['ts'];
  const agentType = nonEmptyString(raw['agentType']);
  const projectName = raw['projectName'];
  const cwd = raw['cwd'];
  const toolName = nonEmptyString(raw['toolName']);
  const headline = nonEmptyString(raw['headline']);
  const riskLevel = raw['riskLevel'];
  const outcome = raw['outcome'];

  if (
    id === undefined ||
    typeof ts !== 'number' ||
    !Number.isFinite(ts) ||
    agentType === undefined ||
    typeof projectName !== 'string' ||
    typeof cwd !== 'string' ||
    toolName === undefined ||
    headline === undefined ||
    typeof riskLevel !== 'string' ||
    !VALID_RISK_LEVELS.has(riskLevel) ||
    typeof outcome !== 'string' ||
    !VALID_OUTCOMES.has(outcome)
  ) {
    return undefined;
  }

  const requestId = nonEmptyString(raw['requestId']);
  const sessionId = nonEmptyString(raw['sessionId']);
  const command = nonEmptyString(raw['command']);
  const policyRuleLabel = nonEmptyString(raw['policyRuleLabel']);
  const policyRuleSource = nonEmptyString(raw['policyRuleSource']);
  const matchedPattern = nonEmptyString(raw['matchedPattern']);
  const ruleId = nonEmptyString(raw['ruleId']);
  const reason = nonEmptyString(raw['reason']);
  const diffFileCount = nonNegativeInt(raw['diffFileCount']);
  const hasPrePushWarning =
    typeof raw['hasPrePushWarning'] === 'boolean' ? raw['hasPrePushWarning'] : undefined;

  return {
    id,
    ts,
    ...(requestId === undefined ? {} : { requestId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    agentType,
    projectName,
    cwd,
    toolName,
    ...(command === undefined ? {} : { command }),
    headline,
    riskLevel: riskLevel as ApprovalRiskLevel,
    outcome: outcome as ApprovalAuditOutcome,
    ...(policyRuleLabel === undefined ? {} : { policyRuleLabel }),
    ...(policyRuleSource === undefined ? {} : { policyRuleSource }),
    ...(matchedPattern === undefined ? {} : { matchedPattern }),
    ...(ruleId === undefined ? {} : { ruleId }),
    ...(reason === undefined ? {} : { reason }),
    ...(diffFileCount === undefined ? {} : { diffFileCount }),
    ...(hasPrePushWarning === undefined ? {} : { hasPrePushWarning }),
  };
}

function readRecordsFromFile(filePath: string): ApprovalAuditRecord[] {
  if (!existsSync(filePath)) return [];
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const records: ApprovalAuditRecord[] = [];
  for (const line of content.split(/\r?\n/u)) {
    const record = parseAuditRecordLine(line);
    if (record !== undefined) {
      records.push(record);
    }
  }
  return records;
}

/**
 * Append a single redacted, bounded ApprovalAuditRecord to JSONL storage.
 * Fail-open: never throws on filesystem or serialization errors.
 */
export function appendApprovalAuditRecordSync(
  record: ApprovalAuditRecord,
  options?: ApprovalAuditStoreOptions,
): void {
  if (isVitestDefaultPathIsolated(options)) {
    return;
  }
  try {
    const filePath = resolveStorePath(options);
    const maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });

    if (existsSync(filePath)) {
      try {
        const size = statSync(filePath).size;
        if (size >= maxFileBytes) {
          renameSync(filePath, rotatedAuditPath(filePath));
        }
      } catch {
        // Ignore stat/rotate errors and attempt append
      }
    }

    const sanitized = sanitizeApprovalAuditRecordForDisk(record);
    const line = `${JSON.stringify({ ...sanitized, iso: new Date(sanitized.ts).toISOString() })}\n`;
    appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Fail-open
  }
}

/**
 * Load up to `limit` most recent ApprovalAuditRecords ordered oldest-to-newest
 * (matching InteractionBroker's append-order ring buffer).
 * Fail-open: returns `[]` on missing/unreadable files or under default VITEST isolation.
 */
export function loadRecentApprovalAuditRecordsSync(
  options?: ApprovalAuditStoreOptions,
  limit = DEFAULT_LOAD_LIMIT,
): ApprovalAuditRecord[] {
  if (isVitestDefaultPathIsolated(options)) {
    return [];
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    return [];
  }
  const maxRecords = Math.trunc(limit);
  try {
    const filePath = resolveStorePath(options);
    const primaryRecords = readRecordsFromFile(filePath);
    const combined =
      primaryRecords.length < maxRecords
        ? [...readRecordsFromFile(rotatedAuditPath(filePath)), ...primaryRecords]
        : primaryRecords;

    const deduped = new Map<string, ApprovalAuditRecord>();
    for (const record of combined) {
      if (deduped.has(record.id)) {
        deduped.delete(record.id);
      }
      deduped.set(record.id, record);
    }

    const ordered = [...deduped.values()];
    return ordered.length > maxRecords ? ordered.slice(-maxRecords) : ordered;
  } catch {
    return [];
  }
}
