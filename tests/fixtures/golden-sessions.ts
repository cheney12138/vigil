/**
 * Golden session fixtures for the Milestone 2 evaluation benchmark.
 *
 * The canonical corpus lives in `src/app/golden-eval.ts` (the library ships the
 * built-in defaults, and `tsconfig.json` only compiles `src/**`, so `src/` must
 * never import from `tests/`). This module re-exports the same sessions under
 * test-friendly names, and is the single import surface for
 * `tests/golden-eval.test.ts`.
 */
import type { GoldenCase } from '../../src/app/golden-eval.js';
import {
  COMPILE_ERROR_LOOP_CASE,
  DEFAULT_GOLDEN_CASES,
  HEALTHY_GROUNDED_FEATURE_CASE,
  SCOPE_DRIFT_EXPANSION_CASE,
  SPECULATIVE_UNVERIFIED_EDIT_CASE,
} from '../../src/app/golden-eval.js';

/** 1) 探索 -> 修改 -> 验证全绿：health=healthy，零活跃告警。 */
export const HEALTHY_GROUNDED_FEATURE: GoldenCase = HEALTHY_GROUNDED_FEATURE_CASE;

/** 2) 纯静态读后连改 8 次不验证收尾：health=watch，含 unverified_mutation_streak。 */
export const SPECULATIVE_UNVERIFIED_EDIT: GoldenCase = SPECULATIVE_UNVERIFIED_EDIT_CASE;

/** 3) edit -> verify 同错连续 3 次（中间夹 read/edit）：health=alert，含 error_loop。 */
export const COMPILE_ERROR_LOOP: GoldenCase = COMPILE_ERROR_LOOP_CASE;

/** 4) 只读 src/core 后往 3 个未探索业务目录写入：health=watch，含 scope_drift。 */
export const SCOPE_DRIFT_EXPANSION: GoldenCase = SCOPE_DRIFT_EXPANSION_CASE;

/** 全量黄金语料（4 个脱敏会话，覆盖 healthy / watch / alert 三档）。 */
export const GOLDEN_CASES: readonly GoldenCase[] = DEFAULT_GOLDEN_CASES;

export function goldenCaseById(id: string): GoldenCase {
  const found = GOLDEN_CASES.find((candidate) => candidate.id === id);
  if (found === undefined) {
    throw new Error(`未知黄金用例：${id}`);
  }
  return found;
}
