/**
 * 独立 fixture 测试 · 领域层（usage / aggregate）
 *
 * 运行：npx tsx --test test/fixture.test.ts
 *
 * 期望值来源（独立于 core/ 实现）：
 * 1. test/fixture/session-sample.jsonl —— 31 条真实 pi 会话记录，
 *    由独立脚本（python）手工统计出的各分量总和（见下方 EXPECTED_* 常量）。
 * 2. pi 官方文档 usage 字段定义：
 *    - reasoning 是 output 的子集（"already included in output; do not add it again"）
 *    - 四个独立分量：input, output, cacheRead, cacheWrite
 * 3. 手算边界用例（空数组、reasoning 缺失侧相加等）。
 *
 * 交叉验证：fixture 每行自带 totalTokens 字段，与 input+output+cacheRead+cacheWrite
 * （不含 reasoning）逐行吻合 —— 这是"reasoning 不得计入总和"的数据级证据。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { addTokenAmount, emptyTokenAmount, totalTokens, type TokenAmount } from "../domain/usage.js";
import { groupByDay, groupByModel, sumTurnTokens, toDayBucket } from "../domain/aggregate.js";
import type { TurnUsage } from "../domain/session.js";

// ---------------------------------------------------------------------------
// 期望值：由独立 python 脚本对 fixture 手工统计（勿从实现反推）
// ---------------------------------------------------------------------------
const EXPECTED_TOTAL = {
  input: 93,
  output: 13281,
  cacheRead: 1065803,
  cacheWrite: 151497,
  reasoning: 1003, // output 的子集，仅作展示维度
};
// 四分量合计（= fixture 各行 totalTokens 字段之和，数据级交叉验证）
const EXPECTED_GRAND_TOTAL_TOKENS = 1230674;

const EXPECTED_BY_DAY = {
  "2026-09-16": { turnCount: 26, input: 78, output: 12615, cacheRead: 761214, cacheWrite: 75070, reasoning: 820 },
  "2026-09-17": { turnCount: 5, input: 15, output: 666, cacheRead: 304589, cacheWrite: 76427, reasoning: 183 },
};

const EXPECTED_MODEL = "gpt-5.6-luna";
const EXPECTED_TURN_COUNT = 31;

// ---------------------------------------------------------------------------
// fixture → TurnUsage 映射（仅依赖领域类型文档中的字段语义，不依赖实现）
// ---------------------------------------------------------------------------
interface FixtureUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  totalTokens?: number;
}
interface FixtureLine {
  type: string;
  id?: string;
  timestamp: string;
  message?: { role: string; model: string; provider?: string; usage?: FixtureUsage };
}

function loadFixtureTurns(): { turns: TurnUsage[]; fileTotalTokensSum: number } {
  const raw = readFileSync(new URL("fixture/session-sample.jsonl", import.meta.url), "utf-8");
  const turns: TurnUsage[] = [];
  let fileTotalTokensSum = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const o = JSON.parse(line) as FixtureLine;
    if (o.type === "message" && o.message?.role === "assistant" && o.message.usage) {
      const u = o.message.usage;
      turns.push({
        entryId: o.id ?? "",
        timestamp: Date.parse(o.timestamp),
        model: o.message.model,
        provider: o.message.provider ?? "",
        tokens: {
          burn: {
            input: u.input ?? 0,
            output: u.output ?? 0,
            ...(u.reasoning != null ? { reasoning: u.reasoning } : {}),
          },
          cache: { read: u.cacheRead ?? 0, write: u.cacheWrite ?? 0 },
        },
        source: "assistant",
      });
      fileTotalTokensSum += u.totalTokens ?? 0;
    }
  }
  return { turns, fileTotalTokensSum };
}

const { turns, fileTotalTokensSum } = loadFixtureTurns();

const ta = (input: number, output: number, read: number, write: number, reasoning?: number): TokenAmount => ({
  burn: { input, output, ...(reasoning != null ? { reasoning } : {}) },
  cache: { read, write },
});

// ---------------------------------------------------------------------------
// 0. fixture 自身的数据一致性（期望值 vs 文件自带的 totalTokens 字段）
// ---------------------------------------------------------------------------
test("fixture 数据自洽：每行 totalTokens = input+output+cacheRead+cacheWrite（不含 reasoning）", () => {
  // 用文件内第一行手算：3+61+0+7376 = 7440（该行自带 totalTokens: 7440）
  assert.equal(totalTokens(ta(3, 61, 0, 7376, 13)), 7440);
  // 全文件 totalTokens 字段之和与手算四分量合计一致（数据级证据，与实现无关）
  assert.equal(fileTotalTokensSum, EXPECTED_GRAND_TOTAL_TOKENS);
});

// ---------------------------------------------------------------------------
// 1. emptyTokenAmount / totalTokens
// ---------------------------------------------------------------------------
test("emptyTokenAmount 返回零值且不含 reasoning 字段", () => {
  const e = emptyTokenAmount();
  assert.deepEqual(e, { burn: { input: 0, output: 0 }, cache: { read: 0, write: 0 } });
  assert.equal(e.burn.input, 0);
  assert.equal(e.burn.output, 0);
  assert.equal(e.cache.read, 0);
  assert.equal(e.cache.write, 0);
  assert.equal("reasoning" in e.burn, false, "零值不应带 reasoning 字段");
});

test("totalTokens 只加四个独立分量，reasoning 不得重复计入", () => {
  // 手算：0+100+0+0 = 100；若把 reasoning(=100) 再加一次会得 200 —— 必须是 100
  assert.equal(totalTokens(ta(0, 100, 0, 0, 100)), 100);
  // 手算：3+61+0+7376 = 7440
  assert.equal(totalTokens(ta(3, 61, 0, 7376)), 7440);
  assert.equal(totalTokens(emptyTokenAmount()), 0);
});

// ---------------------------------------------------------------------------
// 2. addTokenAmount：reasoning 边界
// ---------------------------------------------------------------------------
test("addTokenAmount：单侧有 reasoning(13) + 无 reasoning → 合计 13，且不影响 output", () => {
  const a = ta(3, 61, 0, 7376, 13);
  const b = ta(3, 81, 7376, 90); // 无 reasoning
  const s = addTokenAmount(a, b);
  assert.equal(s.burn.reasoning, 13, "13 + 缺失 → 13，不能是 NaN/undefined");
  assert.equal(s.burn.input, 6);
  assert.equal(s.burn.output, 142);
  assert.equal(s.cache.read, 7376);
  assert.equal(s.cache.write, 7466);
});

test("addTokenAmount：双侧 reasoning 13 + 41 → 合计 54", () => {
  const s = addTokenAmount(ta(0, 61, 0, 0, 13), ta(0, 81, 0, 0, 41));
  assert.equal(s.burn.reasoning, 54);
  assert.equal(s.burn.output, 142);
});

test("addTokenAmount：双侧均无 reasoning → 结果不带 reasoning 字段", () => {
  const s = addTokenAmount(ta(1, 2, 3, 4), ta(5, 6, 7, 8));
  assert.equal("reasoning" in s.burn, false);
  assert.deepEqual(s, { burn: { input: 6, output: 8 }, cache: { read: 10, write: 12 } });
});

test("addTokenAmount：零值是加法单位元（含 reasoning 的场合也保真）", () => {
  const x = ta(3, 61, 0, 7376, 13);
  assert.deepEqual(addTokenAmount(emptyTokenAmount(), x), x);
  assert.deepEqual(addTokenAmount(x, emptyTokenAmount()), x);
});

// ---------------------------------------------------------------------------
// 3. sumTurnTokens：空数组
// ---------------------------------------------------------------------------
test("sumTurnTokens([]) 返回零值（各分量 0，无 reasoning 字段）", () => {
  const s = sumTurnTokens([]);
  assert.deepEqual(s, { burn: { input: 0, output: 0 }, cache: { read: 0, write: 0 } });
  assert.equal("reasoning" in s.burn, false);
});

// ---------------------------------------------------------------------------
// 4. sumTurnTokens：fixture 全量（期望值来自独立 python 统计）
// ---------------------------------------------------------------------------
test("sumTurnTokens(fixture 31 轮) 与独立统计一致", () => {
  assert.equal(turns.length, EXPECTED_TURN_COUNT);
  const s = sumTurnTokens(turns);
  assert.equal(s.burn.input, EXPECTED_TOTAL.input);
  assert.equal(s.burn.output, EXPECTED_TOTAL.output);
  assert.equal(s.cache.read, EXPECTED_TOTAL.cacheRead);
  assert.equal(s.cache.write, EXPECTED_TOTAL.cacheWrite);
  assert.equal(s.burn.reasoning, EXPECTED_TOTAL.reasoning);
});

test("totalTokens(sumTurnTokens(fixture)) = 四分量合计（reasoning 未重复计入）", () => {
  const n = totalTokens(sumTurnTokens(turns));
  assert.equal(n, EXPECTED_GRAND_TOTAL_TOKENS);
  // 若把 reasoning 再加一次会得 1231677 —— 必须等于文件自带 totalTokens 之和
  assert.notEqual(n, EXPECTED_GRAND_TOTAL_TOKENS + EXPECTED_TOTAL.reasoning);
});

// ---------------------------------------------------------------------------
// 5. groupByModel / groupByDay
// ---------------------------------------------------------------------------
test("groupByModel(fixture)：单模型 gpt-5.6-luna，31 轮，与独立统计一致", () => {
  const rows = groupByModel(turns);
  const row = rows.find((r) => r.model === EXPECTED_MODEL);
  assert.ok(row, `应存在模型 ${EXPECTED_MODEL}`);
  assert.equal(row.turnCount, EXPECTED_TURN_COUNT);
  assert.equal(row.tokens.burn.input, EXPECTED_TOTAL.input);
  assert.equal(row.tokens.burn.output, EXPECTED_TOTAL.output);
  assert.equal(row.tokens.cache.read, EXPECTED_TOTAL.cacheRead);
  assert.equal(row.tokens.cache.write, EXPECTED_TOTAL.cacheWrite);
  assert.equal(row.tokens.burn.reasoning, EXPECTED_TOTAL.reasoning);
});

test("groupByDay(fixture)：两天，各天分量与独立统计一致", () => {
  const rows = groupByDay(turns);
  const byDay = new Map(rows.map((r) => [r.day, r]));
  assert.equal(rows.length, 2, "fixture 恰好跨两个 UTC 日");
  for (const [day, exp] of Object.entries(EXPECTED_BY_DAY)) {
    const row = byDay.get(day);
    assert.ok(row, `应存在日期桶 ${day}`);
    assert.equal(row.tokens.burn.input, exp.input, `${day} input`);
    assert.equal(row.tokens.burn.output, exp.output, `${day} output`);
    assert.equal(row.tokens.cache.read, exp.cacheRead, `${day} cacheRead`);
    assert.equal(row.tokens.cache.write, exp.cacheWrite, `${day} cacheWrite`);
    assert.equal(row.tokens.burn.reasoning, exp.reasoning, `${day} reasoning`);
  }
});

test("groupByDay：各天合计守恒（分日之和 = 全量之和）", () => {
  const rows = groupByDay(turns);
  const s = sumTurnTokens(turns);
  for (const k of ["input", "output"] as const) {
    assert.equal(rows.reduce((acc, r) => acc + r.tokens.burn[k], 0), s.burn[k]);
  }
  for (const k of ["read", "write"] as const) {
    assert.equal(rows.reduce((acc, r) => acc + r.tokens.cache[k], 0), s.cache[k]);
  }
});

// ---------------------------------------------------------------------------
// 6. toDayBucket
// ---------------------------------------------------------------------------
test("toDayBucket：正午 UTC 时间戳在任意常见时区解释下日期稳定，格式 YYYY-MM-DD", () => {
  // 2026-09-16T12:00:00Z：UTC 解释为 09-16；UTC+8 为 20:00 同日；UTC-11 为 01:00 同日
  assert.equal(toDayBucket(Date.parse("2026-09-16T12:00:00Z")), "2026-09-16");
  assert.equal(toDayBucket(Date.parse("2027-01-02T12:00:00Z")), "2027-01-02");
  // 格式校验
  assert.match(toDayBucket(Date.parse("2026-09-16T12:00:00Z")), /^\d{4}-\d{2}-\d{2}$/);
});

test("toDayBucket 与 groupByDay 对同一时间戳口径一致", () => {
  const ts = Date.parse("2026-09-16T12:00:00Z");
  const one = [{ entryId: "x", timestamp: ts, model: "m", provider: "p", tokens: emptyTokenAmount(), source: "assistant" } as TurnUsage];
  const rows = groupByDay(one);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].day, toDayBucket(ts));
});
