/**
 * 领域模型 · 会话聚合维度（文件类型 / MCP server / Skill）
 *
 * 归因聚合的补充维度，全部纯函数。
 * 数据来源：AttributedTurn 的 toolNames/toolSummaries（driven 层已归一化）。
 */
import type { AttributedTurn } from "./attribution.js";
import { burnOf } from "./attribution.js";

/** 文件类型编辑统计行 */
export interface FileTypeInfoRow {
  ext: string;            // ".ts" / ".md" / "(无扩展名)"
  edits: number;          // 编辑次数
  burn: number;           // 关联轮次真实消耗合计
}

/** 编辑最频繁的文件行 */
export interface FileEditRow {
  file: string;           // 路径（可能截断）
  edits: number;
  ext: string;
}

/** MCP server 聚合行 */
export interface McpServerRow {
  server: string;         // server 名（如 "ingee-mcp"）
  calls: number;
  burn: number;           // 关联轮次真实消耗合计
}

/** Skill 调用行 */
export interface SkillCallRow {
  skill: string;          // skill 名
  calls: number;
  burn: number;
}

export interface DimensionAggregation {
  fileTypes: FileTypeInfoRow[];
  topFiles: FileEditRow[];
  mcpServers: McpServerRow[];
  skills: SkillCallRow[];
}

const extOf = (p: string): string => {
  const base = p.split("/").pop() ?? p;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "(无扩展名)";
};

/** 从工具调用参数摘要中提取文件路径（write/edit/read 的 file_path 在 summary 里） */
const pathOf = (summary: string | undefined): string => {
  if (!summary) return "";
  return summary.trim();
};

/**
 * 多维度聚合（纯函数）。
 * MCP 识别：toolNames 里 "mcp" 的参数摘要是 JSON（含 server/tool 字段），
 * 但 driven 层的 summary 可能是任意字符串 —— 优先解析 JSON，失败按字面量归组。
 * Skill 识别：工具名以 "skill:" 开头，或名为 "skill"。
 */
export const aggregateDimensions = (turns: readonly AttributedTurn[]): DimensionAggregation => {
  const fileTypes = new Map<string, { edits: number; burn: number }>();
  const files = new Map<string, { edits: number; ext: string }>();
  const mcps = new Map<string, { calls: number; burn: number }>();
  const skills = new Map<string, { calls: number; burn: number }>();

  for (const t of turns) {
    const burn = burnOf(t.tokens);
    for (let i = 0; i < t.toolNames.length; i++) {
      const name = t.toolNames[i];
      const summary = t.toolSummaries[i] ?? "";

      // 文件类工具：write/edit/read（有路径摘要的）
      if ((name === "write" || name === "edit" || name === "read") && summary) {
        const p = pathOf(summary);
        if (p && (p.startsWith("/") || p.startsWith("~") || p.includes("."))) {
          const ext = extOf(p);
          const ft = fileTypes.get(ext) ?? { edits: 0, burn: 0 };
          ft.edits += 1;
          ft.burn += burn;
          fileTypes.set(ext, ft);
          const f = files.get(p) ?? { edits: 0, ext };
          f.edits += 1;
          files.set(p, f);
        }
      }

      // MCP：工具名为 "mcp"，summary 是 JSON（{"server":...} 或 {"tool":"server_tool","args":...}）
      if (name === "mcp") {
        let server = "(未知)";
        try {
          const parsed = JSON.parse(summary) as { server?: string; tool?: string };
          if (parsed.tool) server = parsed.tool.split("_")[0].split("-")[0];
          else if (parsed.server) server = parsed.server;
          // 参数里没有 server/tool 字段（如 {"search":...} 裸参数格式）：初始值兜底 "(未知)"，
          // 绝不把 JSON 串本身当名字展示
        } catch {
          // 截断/异常 JSON：正则捞字段；捞不到保持 "(未知)"
          const m = /"(?:server|tool)"\s*:\s*"([^"]+)"/.exec(summary);
          if (m) server = m[1].split("_")[0].split("-")[0];
        }
        const e = mcps.get(server) ?? { calls: 0, burn: 0 };
        e.calls += 1;
        e.burn += burn;
        mcps.set(server, e);
      }

      // Skill：工具名 skill:xxx 或 skill
      if (name.startsWith("skill:") || name === "skill") {
        const skill = name.startsWith("skill:") ? name.slice(6) : summary || "skill";
        const e = skills.get(skill) ?? { calls: 0, burn: 0 };
        e.calls += 1;
        e.burn += burn;
        skills.set(skill, e);
      }
    }
  }

  const topFiles: FileEditRow[] = [...files.entries()]
    .map(([file, v]) => ({ file, edits: v.edits, ext: v.ext }))
    .sort((a, b) => b.edits - a.edits)
    .slice(0, 10);

  return {
    fileTypes: [...fileTypes.entries()]
      .map(([ext, v]) => ({ ext, edits: v.edits, burn: v.burn }))
      .sort((a, b) => b.edits - a.edits),
    topFiles,
    mcpServers: [...mcps.entries()]
      .map(([server, v]) => ({ server, calls: v.calls, burn: v.burn }))
      .sort((a, b) => b.burn - a.burn),
    skills: [...skills.entries()]
      .map(([skill, v]) => ({ skill, calls: v.calls, burn: v.burn }))
      .sort((a, b) => b.calls - a.calls),
  };
};
