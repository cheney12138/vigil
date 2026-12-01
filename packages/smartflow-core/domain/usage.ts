/**
 * 领域模型 · 用量值对象
 *
 * 依赖规则：本目录下所有模块禁止 import 任何 IO设施（node:fs、pi API、网络）。
 * 只允许纯 TypeScript 类型与纯函数。
 */

/** 模型标识（pi 侧标签，如 "catpaw-cli/glm-5.3-flashx"） */
export type ModelId = string;

/** 供应商标识（如 "catboss"）。注意：这是 pi 侧标签，不代表代理内部真实上游 */
export type ProviderId = string;

/**
 * 真实消耗口径（不计缓存的部分）。
 * 命名意图：burn = 真正烧掉的 token。
 */
export interface BurnTokens {
  /** 输入 token（不含 cacheWrite 部分，按供应商返回口径为准） */
  input: number;
  /** 输出 token（含 reasoning；展示层如需拆分思考 token，用 reasoning 字段，不得重复计入合计） */
  output: number;
  /**
   * 思考 token —— output 的子集（pi 文档原文：reasoning is already included in output; do not add it again）。
   * 仅用于展示维度（如思考占比），任何合计/计价逻辑禁止把它当独立分量相加。
   */
  reasoning?: number;
}

/**
 * 缓存口径。
 * 拍板记录：cacheRead/cacheWrite 必须独立呈现，绝不与 burn 混排。
 */
export interface CacheTokens {
  /** 缓存命中（读取） */
  read: number;
  /** 缓存写入 */
  write: number;
}

/** 双口径 token 用量 —— 领域内唯一的质量结构，四个字段不允许散落使用 */
export interface TokenAmount {
  burn: BurnTokens;
  cache: CacheTokens;
}

/**
 * 费用值对象。
 * amount 数值 + 明确的计价制式，两种制式并存时由 PricingRule 决定以哪个为准。
 */
export interface Cost {
  /** 费用数值（美元估算，或 credit 数） */
  amount: number;
  /** 计价制式标识（如 "usd" | "credit:catboss"），来自产生该费用的 PricingRule */
  unit: string;
}

/** 零值常量（纯函数，避免各处手写 {0,0,0,0}） */
export const emptyTokenAmount = (): TokenAmount => ({
  burn: { input: 0, output: 0 },
  cache: { read: 0, write: 0 },
});

/** 双口径相加（纯函数）。reasoning 取两边之和（undefined + undefined = undefined） */
export const addTokenAmount = (a: TokenAmount, b: TokenAmount): TokenAmount => ({
  burn: {
    input: a.burn.input + b.burn.input,
    output: a.burn.output + b.burn.output,
    ...(a.burn.reasoning != null || b.burn.reasoning != null
      ? { reasoning: (a.burn.reasoning ?? 0) + (b.burn.reasoning ?? 0) }
      : {}),
  },
  cache: {
    read: a.cache.read + b.cache.read,
    write: a.cache.write + b.cache.write,
  },
});

/** 汇总 token 数（burn + cache 四个独立分量；reasoning 是 output 子集，绝不参与） */
export const totalTokens = (t: TokenAmount): number =>
  t.burn.input + t.burn.output + t.cache.read + t.cache.write;
