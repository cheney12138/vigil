/**
 * 现有资产只读快照读取器（严格只读：绝不修改 ~/.pi/agent 或任何项目仓库文件）
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ExistingAssetsReader,
  ExistingAssetsSnapshot,
  ExistingProjectRulesSummary,
  ExistingSkillSummary,
} from "@smartflow/core";

export interface ExistingAssetsOptions {
  piAgentDir?: string;
  claudeDir?: string;
}

function safeReadText(filePath: string, maxChars: number): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = readFileSync(filePath, "utf-8").trim();
    if (!raw) return undefined;
    return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n... [truncated]` : raw;
  } catch {
    return undefined;
  }
}

/** 从 SKILL.md 的 YAML frontmatter 解析 name 与 description（纯文本解析，无外部 YAML 依赖） */
export function parseSkillFrontmatter(
  content: string,
  fallbackName: string,
): ExistingSkillSummary {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  let name = fallbackName;
  let description = "";

  if (fmMatch) {
    const body = fmMatch[1];
    const nameMatch = /^name:\s*(.+)$/m.exec(body);
    if (nameMatch) {
      name = nameMatch[1].trim().replace(/^["']|["']$/g, "");
    }
    const multiMatch = /^description:\s*[|>]-?\s*\r?\n((?:\s+.+\r?\n?)+)/m.exec(body);
    if (multiMatch) {
      description = multiMatch[1].replace(/\s+/g, " ").trim();
    } else {
      const descMatch = /^description:\s*(.+)$/m.exec(body);
      if (descMatch) {
        description = descMatch[1].trim().replace(/^["']|["']$/g, "");
      }
    }
  }

  if (!description) {
    const lines = content
      .replace(/^---[\s\S]*?---\s*/, "")
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .filter(Boolean);
    description = (lines[0] ?? "").slice(0, 200);
  }

  return {
    name,
    description: description.length > 220 ? `${description.slice(0, 219)}…` : description,
  };
}

function findProjectRoot(cwd: string): string {
  const home = homedir();
  let cur = cwd.replace(/\/+$/, "") || "/";
  for (let i = 0; i < 5; i++) {
    if (!cur || cur === "/" || cur === home) break;
    try {
      if (existsSync(join(cur, ".git"))) return cur;
    } catch {
      // ignore
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cwd;
}

export function loadExistingAssetsSnapshot(
  projectCwds: ReadonlyArray<{ projectKey: string; cwd: string }>,
  options: ExistingAssetsOptions = {},
): ExistingAssetsSnapshot {
  const home = homedir();
  const piAgentDir = options.piAgentDir ?? join(home, ".pi", "agent");
  const claudeDir = options.claudeDir ?? join(home, ".claude");

  const globalAgentsMdPath = join(piAgentDir, "AGENTS.md");
  const globalAgentsMd = safeReadText(globalAgentsMdPath, 6000);

  const globalClaudeMdPath = join(claudeDir, "CLAUDE.md");
  const globalClaudeMd = safeReadText(globalClaudeMdPath, 4000);

  const skillsDir = join(piAgentDir, "skills");
  const skills: ExistingSkillSummary[] = [];
  if (existsSync(skillsDir)) {
    try {
      const entries = readdirSync(skillsDir).sort();
      for (const name of entries) {
        if (name.startsWith(".") || name.startsWith("_backup")) continue;
        const skillDir = join(skillsDir, name);
        try {
          if (!statSync(skillDir).isDirectory()) continue;
        } catch {
          continue;
        }
        const skillFile = join(skillDir, "SKILL.md");
        const raw = safeReadText(skillFile, 4000);
        if (raw) {
          skills.push(parseSkillFrontmatter(raw, name));
        }
      }
    } catch {
      // ignore unreadable dir
    }
  }

  const projectRules: ExistingProjectRulesSummary[] = [];
  const seenRoots = new Set<string>();
  for (const { projectKey, cwd } of projectCwds) {
    if (!cwd || !existsSync(cwd)) continue;
    const root = findProjectRoot(cwd);
    if (seenRoots.has(root)) continue;
    seenRoots.add(root);

    for (const fileName of ["AGENTS.md", "CLAUDE.md"]) {
      const candidate = join(root, fileName);
      const content = safeReadText(candidate, 3000);
      if (content) {
        projectRules.push({ projectKey, filePath: candidate, content });
      }
    }
  }

  return {
    globalAgentsMdPath: globalAgentsMd ? globalAgentsMdPath : undefined,
    globalAgentsMd,
    globalClaudeMdPath: globalClaudeMd ? globalClaudeMdPath : undefined,
    globalClaudeMd,
    skills,
    projectRules,
  };
}

export class FsExistingAssetsReader implements ExistingAssetsReader {
  constructor(private readonly options: ExistingAssetsOptions = {}) {}

  loadSnapshot(
    projectCwds: ReadonlyArray<{ projectKey: string; cwd: string }>,
  ): ExistingAssetsSnapshot {
    return loadExistingAssetsSnapshot(projectCwds, this.options);
  }
}
