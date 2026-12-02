/**
 * SmartFlow 配置与默认路径解析（~/.smartflow/config.json & ~/.smartflow/trace.db）
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SmartFlowLlmConfig {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}

export interface SmartFlowWorkspacesConfig {
  pin?: string[];
  ignore?: string[];
}

export interface SmartFlowRulebookConfig {
  label: string;
  skillDir: string;
  matchWorkspaces: string[];
}

export interface SmartFlowConfig {
  sync: {
    lookbackDays: number;
  };
  llm?: SmartFlowLlmConfig;
  workspaces?: SmartFlowWorkspacesConfig;
  rulebooks?: SmartFlowRulebookConfig[];
}

export const DEFAULT_CONFIG: SmartFlowConfig = {
  sync: {
    lookbackDays: 30,
  },
};

export function smartFlowHomeDir(): string {
  return process.env.SMARTFLOW_HOME || join(homedir(), ".smartflow");
}

export function resolveDbPath(cliDb?: string): string {
  if (cliDb && cliDb.trim()) return cliDb.trim();
  if (process.env.SMARTFLOW_DB && process.env.SMARTFLOW_DB.trim()) {
    return process.env.SMARTFLOW_DB.trim();
  }
  return join(smartFlowHomeDir(), "trace.db");
}

function parseStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed.length > 0 && !out.includes(trimmed)) {
        out.push(trimmed);
      }
    }
  }
  return out;
}

function parseWorkspacesConfig(raw: unknown): SmartFlowWorkspacesConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as { pin?: unknown; ignore?: unknown };
  const pin = parseStringArray(obj.pin);
  const ignore = parseStringArray(obj.ignore);
  if (pin === undefined && ignore === undefined) return undefined;
  return {
    ...(pin !== undefined ? { pin } : {}),
    ...(ignore !== undefined ? { ignore } : {}),
  };
}

function parseRulebooksConfig(raw: unknown): SmartFlowRulebookConfig[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SmartFlowRulebookConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as { label?: unknown; skillDir?: unknown; matchWorkspaces?: unknown };
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const skillDir = typeof obj.skillDir === "string" ? obj.skillDir.trim() : "";
    const matchWorkspaces = parseStringArray(obj.matchWorkspaces) ?? [];
    if (label.length === 0 || skillDir.length === 0 || matchWorkspaces.length === 0) {
      continue;
    }
    out.push({ label, skillDir, matchWorkspaces });
  }
  return out.length > 0 ? out : undefined;
}

export function loadSmartFlowConfig(configPath?: string): SmartFlowConfig {
  const path = configPath ?? join(smartFlowHomeDir(), "config.json");
  if (!existsSync(path)) return DEFAULT_CONFIG;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as {
      sync?: { lookbackDays?: unknown };
      llm?: { baseUrl?: unknown; apiKey?: unknown; model?: unknown };
      workspaces?: unknown;
      rulebooks?: unknown;
    };
    const days = raw?.sync?.lookbackDays;
    const llmRaw = raw?.llm;
    const llm: SmartFlowLlmConfig | undefined =
      llmRaw && typeof llmRaw === "object"
        ? {
            baseUrl: typeof llmRaw.baseUrl === "string" ? llmRaw.baseUrl : undefined,
            apiKey: typeof llmRaw.apiKey === "string" ? llmRaw.apiKey : undefined,
            model: typeof llmRaw.model === "string" ? llmRaw.model : undefined,
          }
        : undefined;
    const workspaces = parseWorkspacesConfig(raw?.workspaces);
    const rulebooks = parseRulebooksConfig(raw?.rulebooks);
    return {
      sync: {
        lookbackDays:
          typeof days === "number" && Number.isFinite(days) && days > 0
            ? Math.floor(days)
            : DEFAULT_CONFIG.sync.lookbackDays,
      },
      ...(llm !== undefined ? { llm } : {}),
      ...(workspaces !== undefined ? { workspaces } : {}),
      ...(rulebooks !== undefined ? { rulebooks } : {}),
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}
