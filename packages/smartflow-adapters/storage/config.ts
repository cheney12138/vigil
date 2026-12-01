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

export interface SmartFlowConfig {
  sync: {
    lookbackDays: number;
  };
  llm?: SmartFlowLlmConfig;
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

export function loadSmartFlowConfig(configPath?: string): SmartFlowConfig {
  const path = configPath ?? join(smartFlowHomeDir(), "config.json");
  if (!existsSync(path)) return DEFAULT_CONFIG;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as {
      sync?: { lookbackDays?: unknown };
      llm?: { baseUrl?: unknown; apiKey?: unknown; model?: unknown };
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
    return {
      sync: {
        lookbackDays:
          typeof days === "number" && Number.isFinite(days) && days > 0
            ? Math.floor(days)
            : DEFAULT_CONFIG.sync.lookbackDays,
      },
      llm,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}
