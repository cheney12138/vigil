/**
 * partitionInteractiveFirst：列表分组的数据层纯函数
 *
 * 期望值来自需求描述（交互会话在前、multica 托管在后、组内保持时间序），
 * 不依赖实现推导。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { partitionInteractiveFirst } from "../domain/session.js";

const s = (id: string, origin?: string, lastActiveAt = 0) => ({ sessionId: id, origin, lastActiveAt });

test("交互会话在前，multica 托管在后", () => {
  const rows = [s("m1", "multica"), s("p1", "pi"), s("m2", "multica"), s("p2", "pi")];
  const out = partitionInteractiveFirst(rows);
  assert.deepEqual(
    out.map((r) => r.sessionId),
    ["p1", "p2", "m1", "m2"],
  );
});

test("组内保持原有时间序（稳定分区）", () => {
  const rows = [
    s("p-new", "pi", 100),
    s("m-new", "multica", 90),
    s("p-old", "pi", 50),
    s("m-old", "multica", 10),
  ];
  const out = partitionInteractiveFirst(rows);
  assert.deepEqual(
    out.map((r) => r.sessionId),
    ["p-new", "p-old", "m-new", "m-old"],
  );
});

test("origin 缺失按交互会话处理", () => {
  const rows = [s("m1", "multica"), s("unknown"), s("p1", "pi")];
  const out = partitionInteractiveFirst(rows);
  assert.deepEqual(
    out.map((r) => r.sessionId),
    ["unknown", "p1", "m1"],
  );
});

test("空数组 / 单一来源", () => {
  assert.deepEqual(partitionInteractiveFirst([]), []);
  const onlyPi = [s("a", "pi"), s("b", "pi")];
  assert.deepEqual(partitionInteractiveFirst(onlyPi).map((r) => r.sessionId), ["a", "b"]);
  const onlyMc = [s("x", "multica")];
  assert.deepEqual(partitionInteractiveFirst(onlyMc).map((r) => r.sessionId), ["x"]);
});

test("不修改输入数组", () => {
  const rows = [s("m1", "multica"), s("p1", "pi")];
  partitionInteractiveFirst(rows);
  assert.deepEqual(
    rows.map((r) => r.sessionId),
    ["m1", "p1"],
  );
});
