// node:test so both `node --test` and `bun test` run this file.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { graphRows } from "../src/lanes.js";

const commit = (hash, ...parents) => ({ hash, parents });

describe("graphRows", () => {
  it("keeps a linear history on one column without a stray incoming edge on the head", () => {
    const { rows, width } = graphRows([commit("c", "b"), commit("b", "a"), commit("a")]);
    assert.strictEqual(width, 1);
    assert.deepStrictEqual(rows.map((row) => row.column), [0, 0, 0]);
    assert.deepStrictEqual(rows.map((row) => row.parents), [[0], [0], []]);
    assert.deepStrictEqual(rows.map((row) => row.top), [[], [true], [true]]);
    assert.deepStrictEqual(rows.at(-1).bottom, [false]);
  });

  it("opens a second column at a merge and joins the parents back on the first", () => {
    const { rows, width } = graphRows([commit("m", "a", "b"), commit("a", "c"), commit("b", "c"), commit("c")]);
    assert.strictEqual(width, 2);
    assert.deepStrictEqual(rows.map((row) => row.column), [0, 0, 1, 0]);
    assert.deepStrictEqual(rows.map((row) => row.parents), [[0, 1], [0], [0], []]);
    assert.deepStrictEqual(rows[0].top, []);
    assert.deepStrictEqual(rows[1].top, [true, true]);
    assert.deepStrictEqual(rows[2].bottom, [true, false]);
  });

  it("reuses a freed column for an unrelated root", () => {
    const { rows, width } = graphRows([commit("x", "p"), commit("p"), commit("z")]);
    assert.strictEqual(width, 1);
    assert.deepStrictEqual(rows.map((row) => row.column), [0, 0, 0]);
    assert.deepStrictEqual(rows.map((row) => row.top), [[], [true], [false]]);
  });

  it("keeps a continuing branch in its own column when an earlier lane is freed", () => {
    const { rows } = graphRows([
      commit("m", "a", "b"),
      commit("a"),
      commit("b", "b2"),
      commit("b2"),
    ]);
    assert.deepStrictEqual(rows.map((row) => row.column), [0, 0, 1, 1]);
    assert.deepStrictEqual(rows[2].parents, [1]);
  });

  it("returns nothing for an empty list", () => {
    assert.deepStrictEqual(graphRows([]), { rows: [], width: 0 });
  });
});
