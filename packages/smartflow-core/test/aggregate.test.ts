/**
 * 核心单测 · 聚合口径（M1 验收的重中之重）
 *
 * 运行：npx tsx --test test/aggregate.test.ts
 * 断言目标：给定构造的 TurnUsage 输入，聚合输出与手算期望完全一致 ——
 * 这是"与 pi footer 对账"的确定性基础。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { addTokenAmount, emptyTokenAmount } from "../domain/usage.js";
import { groupByDay, groupByModel, sumCosts, sumTurnTokens, toDayBucket } from "../domain/aggregate.js";
import type { TurnUsage } from "../domain/session.js";

const turn = (over: Partial<TurnUsage>): TurnUsage => ({
  entryId: "e1",
  timestamp: Date.parse("2026-11-04T10:00:00"),
  model: "catpaw-cli/glm-5.3-flashx",
  provider: "catboss",
  tokens: emptyTokenAmount(),
  source: "assistant",
  ...over,
});

test("sumTurnTokens：双口径独立累加", () => {
  const turns: TurnUsage[] = [
    turn({ tokens: { burn: { input: 100, output: 50 }, cache: { read: 1000, write: 200 } } }),
    turn({ tokens: { burn: { input: 30, output: 20 }, cache: { read: 500, write: 0 } } }),
  ];
  const sum = sumTurnTokens(turns);
  assert.deepEqual(sum, {
    burn: { input: 130, output: 70 },
    cache: { read: 1500, write: 200 },
  });
});

test("addTokenAmount：恒等与交换", () => {
  const a = emptyTokenAmount();
  const b = { burn: { input: 1, output: 2 }, cache: { read: 3, write: 4 } };
  assert.deepEqual(addTokenAmount(a, b), b);
  assert.deepEqual(addTokenAmount(b, a), b);
});

test("sumCosts：同 unit 合并、跨 unit 拒绝合并", () => {
  assert.deepEqual(sumCosts([{ amount: 1, unit: "usd" }, { amount: 2.5, unit: "usd" }]), {
    amount: 3.5,
    unit: "usd",
  });
  assert.equal(sumCosts([{ amount: 1, unit: "usd" }, { amount: 2, unit: "credit:x" }]), undefined);
  assert.equal(sumCosts([]), undefined);
  assert.equal(sumCosts([undefined, undefined]), undefined);
});

test("groupByModel：分组计数与用量归并", () => {
  const rows = groupByModel([
    turn({ model: "m/a", tokens: { burn: { input: 1, output: 1 }, cache: { read: 0, write: 0 } } }),
    turn({ model: "m/a", tokens: { burn: { input: 2, output: 2 }, cache: { read: 0, write: 0 } } }),
    turn({ model: "m/b", tokens: { burn: { input: 5, output: 5 }, cache: { read: 0, write: 0 } } }),
  ]);
  assert.equal(rows.length, 2);
  const a = rows.find((r) => r.model === "m/a");
  assert.equal(a?.turnCount, 2);
  assert.deepEqual(a?.tokens, { burn: { input: 3, output: 3 }, cache: { read: 0, write: 0 } });
});

test("groupByDay：本地时区分桶有序", () => {
  const rows = groupByDay([
    turn({ timestamp: Date.parse("2026-11-03T23:00:00") }),
    turn({ timestamp: Date.parse("2026-11-04T08:00:00") }),
  ]);
  const expectDays = [Date.parse("2026-11-03T23:00:00"), Date.parse("2026-11-04T08:00:00")].map(toDayBucketFix);
  assert.deepEqual(rows.map((r) => r.day), expectDays);
});

// 与 toDayBucket 同逻辑的镜像实现，避免测试依赖被测物的时区换算写错
const toDayBucketFix = (ts: number): string => {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
};
