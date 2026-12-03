// node:test so both `node --test` and `bun test` run this file.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CommitLog } from "../src/commit-log.js";
import { aheadBehind, parseId } from "../src/branch-popup.js";
import { displayPath, shortPath, splitRemote, worktreeSubtitle } from "../src/shared.js";

describe("ui formatting helpers", () => {
  it("splitRemote separates the remote prefix from branch names with slashes", () => {
    assert.deepStrictEqual(splitRemote("origin/feat/login"), { prefix: "origin/", name: "feat/login" });
    assert.deepStrictEqual(splitRemote("main"), { prefix: "", name: "main" });
  });

  it("shortPath shortens POSIX and macOS home paths while preserving other roots", () => {
    assert.strictEqual(shortPath("/home/huang/repo"), "~/repo");
    assert.strictEqual(shortPath("/Users/alice/dev/repo"), "~/dev/repo");
    assert.strictEqual(shortPath("/var/repo"), "/var/repo");
  });

  it("worktreeSubtitle shows relative path under main checkout or pool fallback", () => {
    assert.strictEqual(
      worktreeSubtitle({ path: "/repo/.agents/worktrees/topic", name: "topic", inPool: true }, "/repo"),
      ".agents/worktrees/topic",
    );
    assert.strictEqual(
      worktreeSubtitle({ path: "/home/huang/other-wt", name: "other-wt", inPool: false }, "/repo"),
      "~/other-wt",
    );
    assert.strictEqual(
      displayPath({ path: "/repo/sub/wt" }, "/repo"),
      "sub/wt",
    );
  });

  it("aheadBehind formats positive counts and returns null when level", () => {
    assert.strictEqual(aheadBehind(3, 1), "↑3 ↓1");
    assert.strictEqual(aheadBehind(2, 0), "↑2");
    assert.strictEqual(aheadBehind(0, 4), "↓4");
    assert.strictEqual(aheadBehind(0, 0), null);
  });

  it("parseId separates kind, name (including colons/slashes) and optional action", () => {
    assert.deepStrictEqual(parseId("lb:main:checkout"), { kind: "lb", name: "main", action: "checkout" });
    assert.deepStrictEqual(parseId("lb:feat/a:b:new"), { kind: "lb", name: "feat/a:b", action: "new" });
    assert.deepStrictEqual(parseId("rb:origin/feat/x:checkout"), { kind: "rb", name: "origin/feat/x", action: "checkout" });
    assert.deepStrictEqual(parseId("wt:/repo/wt"), { kind: "wt", name: "/repo/wt", action: undefined });
    assert.deepStrictEqual(parseId("repo:/ws/alpha"), { kind: "repo", name: "/ws/alpha", action: undefined });
  });

  it("CommitLog renders empty state and commit rows without throwing", () => {
    const empty = CommitLog({ commits: [] });
    assert.strictEqual(empty.props.className, "bt-tab-empty");

    const tree = CommitLog({
      commits: [
        {
          hash: "1234567890abcdef",
          parents: ["0000000"],
          author: "huang",
          date: "2026-11-24",
          refs: [{ kind: "head", name: "main" }, { kind: "tag", name: "v0.2.2" }],
          subject: "feat(idea-git-tool): 美化界面",
        },
      ],
    });
    assert.strictEqual(tree.props.className, "bt-log");
    assert.strictEqual(tree.props.children.length, 1);
  });
});
