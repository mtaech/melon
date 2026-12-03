// node:test so both `node --test` and `bun test` run this file; `expect` keeps the assertions one-liners.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyPendingTarget, assembleBranches, create, discoverRepos, enter, exitWorktree, fetchRemote, formatTargetContext, parseAheadBehind, parseCheckout, parseLog, parseLogRefs, parseRefs, parseStatusCount, parseWorktrees, poolName, remove, setSessionTarget, switchRef } from "../src/host.js";

// `create` writes the pool's .gitignore for an existing branch, so the checkout lives in a scratch directory.
const MAIN = await mkdtemp(path.join(tmpdir(), "dsh-idea-git-tool-"));
after(() => rm(MAIN, { recursive: true, force: true }));

const test = it;
const expect = (actual) => ({
  toEqual: (expected) => assert.deepStrictEqual(actual, expected),
  toBeNull: () => assert.strictEqual(actual, null),
  toBe: (expected) => assert.strictEqual(actual, expected),
  toMatchObject: (expected) => assert.deepStrictEqual(
    Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key]])), expected),
});

const POOL = path.join(MAIN, ".agents", "worktrees");
const TOPIC = path.join(POOL, "topic");

describe("parsing", () => {
  test("parseCheckout reads root and branch, null when detached or outside a checkout", () => {
    expect(parseCheckout("/repo\nmain\n")).toEqual({ root: "/repo", branch: "main" });
    expect(parseCheckout("/repo\nHEAD\n")).toEqual({ root: "/repo", branch: null });
    expect(parseCheckout("")).toBeNull();
  });
  test("parseWorktrees keeps Git order, the main checkout first, detached without a branch, and optional flags", () => {
    const text = ["worktree /repo/main", "HEAD 1", "branch refs/heads/main", "", "worktree /repo/wt with space", "HEAD 2", "detached", "locked reason", "prunable gitdir file points to non-existent location", ""].join("\n");
    expect(parseWorktrees(text)).toEqual([
      { path: "/repo/main", branch: "main" },
      { path: "/repo/wt with space", branch: null, locked: true, prunable: true },
    ]);
    expect(parseWorktrees("")).toEqual([]);
  });
  test("parseStatusCount counts non-empty porcelain lines", () => {
    expect(parseStatusCount(" M src/a.js\n?? src/b.js\n")).toBe(2);
    expect(parseStatusCount("")).toBe(0);
  });
  test("parseRefs splits local and remote, reads upstream and the current mark, skips origin/HEAD", () => {
    const text = ["refs/heads/feat\torigin/feat\t ", "refs/heads/main\torigin/main\t*", "refs/heads/local\t\t ", "refs/remotes/origin/HEAD\t\t", "refs/remotes/origin/feat\t\t"].join("\n");
    expect(parseRefs(text)).toEqual({
      local: [
        { name: "feat", upstream: "origin/feat", current: false },
        { name: "main", upstream: "origin/main", current: true },
        { name: "local", upstream: null, current: false },
      ],
      remote: [{ name: "origin/feat" }],
    });
  });
  test("parseAheadBehind reads `<behind>\\t<ahead>`, null for anything else", () => {
    expect(parseAheadBehind("3\t5\n")).toEqual({ behind: 3, ahead: 5 });
    expect(parseAheadBehind("")).toBeNull();
  });
  test("parseLog reads one commit per line, refs split from the decoration", () => {
    const line = ["abc", "def ghi", "huang", "2026-11-20", "HEAD -> main, origin/main, tag: v1", "feat: x"].join("\x1f");
    expect(parseLog(line)).toEqual([{
      hash: "abc",
      parents: ["def", "ghi"],
      author: "huang",
      date: "2026-11-20",
      refs: [{ kind: "head", name: "main" }, { kind: "ref", name: "origin/main" }, { kind: "tag", name: "v1" }],
      subject: "feat: x",
    }]);
    expect(parseLog("")).toEqual([]);
  });
  test("parseLogRefs keeps HEAD, a tag and a plain ref apart", () => {
    expect(parseLogRefs("HEAD -> main, tag: v1, origin/main")).toEqual([{ kind: "head", name: "main" }, { kind: "tag", name: "v1" }, { kind: "ref", name: "origin/main" }]);
    expect(parseLogRefs("")).toEqual([]);
  });
  test("assembleBranches maps each local branch to the worktree that has it checked out", () => {
    const facts = assembleBranches(
      { root: MAIN, branch: "main" },
      [{ path: MAIN, branch: "main", name: "repo", inPool: false }, { path: TOPIC, branch: "topic", name: "topic", inPool: true }],
      { local: [{ name: "main", upstream: null, current: true }, { name: "topic", upstream: null, current: false }, { name: "stale", upstream: null, current: false }], remote: [] },
      { behind: 1, ahead: 2 },
    );
    expect(facts.local.map((branch) => [branch.name, branch.worktree])).toEqual([["main", MAIN], ["topic", TOPIC], ["stale", null]]);
    expect(facts.ahead).toBe(2);
    expect(assembleBranches(null, [], { local: [], remote: [] }, null).root).toBeNull();
  });
  test("poolName names pool worktrees and refuses the main checkout, the pool itself and siblings", () => {
    expect(poolName(MAIN, path.join(POOL, "feat", "login"))).toBe("feat/login");
    expect(poolName(MAIN, MAIN)).toBeNull();
    expect(poolName(MAIN, POOL)).toBeNull();
    expect(poolName(MAIN, path.resolve("/repo-sibling/wt"))).toBeNull();
  });
});

const FACTS = {
  root: MAIN,
  branch: "main",
  ahead: 2,
  behind: 1,
  worktrees: [
    { path: MAIN, branch: "main", name: "repo", inPool: false },
    { path: TOPIC, branch: "topic", name: "topic", inPool: true },
  ],
  local: [
    { name: "main", upstream: "origin/main", current: true, worktree: MAIN },
    { name: "topic", upstream: null, current: false, worktree: TOPIC },
    { name: "stale", upstream: null, current: false, worktree: null },
  ],
  remote: [{ name: "origin/main" }, { name: "origin/feature/x" }],
};
const branchesOf = async () => FACTS;
branchesOf.clear = () => {};
const headOf = async () => ({ root: MAIN, branch: "main" });
headOf.clear = () => {};

/** A subprocess service whose Git answers from `script(argv)`; records every invocation. */
function fakeGit(script) {
  const calls = [];
  return {
    calls,
    service: {
      resolveExecutable: async () => "git",
      spawn: ({ argv, cwd }) => {
        const args = argv.slice(1);
        calls.push(args);
        const answer = script?.(args, cwd) ?? { code: 0, out: "", err: "" };
        const reader = (text) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) });
        return { done: Promise.resolve({ exitCode: answer.code, signal: null }), collected: { stdout: reader(answer.out ?? ""), stderr: reader(answer.err ?? "") } };
      },
    },
  };
}

function harness({ worktrees, script, busy = false, cwd = MAIN, sessions } = {}) {
  const calls = [];
  const sessionList = sessions ?? [{ id: "s1", cwd }];
  const agent = {
    runMaintenance: (task) => {
      if (busy) throw new Error("busy");
      return task(new AbortController().signal);
    },
  };
  const git = fakeGit(script);
  const ctx = {
    sessions: {
      get: (id) => sessionList.find((s) => s.id === id),
      list: () => sessionList,
    },
    agents: { get: () => agent },
    workingDirectory: {
      get: (session) => session?.cwd ?? cwd,
      set: async (_agent, target) => { calls.push(["set", target]); return target; },
    },
    get: (name) => (name === "worktrees" && worktrees !== undefined
      ? {
        enter: (agent, request, signal) => { calls.push(["enter", request.name]); return worktrees.enter(agent, request, signal); },
        create: (agent, request, signal) => { calls.push(["create", request]); return worktrees.create(agent, request, signal); },
        exit: (agent, signal) => { calls.push(["exit"]); return worktrees.exit(agent, signal); },
      }
      : undefined),
    subprocess: git.service,
  };
  return { ctx, calls, git: git.calls };
}
const service = ({ refuse, refuseExit, fail } = {}) => ({
  enter: async (_agent, request) => {
    if (refuse !== undefined) throw Object.assign(new Error("refused"), { code: refuse });
    return { path: path.join(POOL, request.name) };
  },
  create: async (_agent, request) => {
    if (fail !== undefined) throw new Error(fail);
    return { path: path.join(POOL, request.name), branch: request.name };
  },
  exit: async () => {
    if (refuseExit !== undefined) throw Object.assign(new Error("not entered"), { code: refuseExit });
    return { path: MAIN };
  },
});

describe("enter", () => {
  test("refuses an unknown Session and an unlisted or relative target before touching the Agent", async () => {
    const { ctx, calls, git } = harness();
    expect((await enter(ctx, branchesOf, "nope", TOPIC)).ok).toBe(false);
    expect((await enter(ctx, branchesOf, "s1", "/not/listed")).message).toBe("目标不是本仓库的工作树");
    expect((await enter(ctx, branchesOf, "s1", MAIN)).ok).toBe(false);
    expect((await enter(ctx, branchesOf, "s1", "relative/wt")).ok).toBe(false);
    expect(calls).toEqual([]);
    expect(git).toEqual([]);
  });
  test("moves into a pool worktree through the worktree service by its pool name", async () => {
    const { ctx, calls } = harness({ worktrees: service() });
    expect(await enter(ctx, branchesOf, "s1", TOPIC)).toEqual({ ok: true, path: TOPIC });
    expect(calls).toEqual([["enter", "topic"]]);
  });
  test("falls back to the working-directory service when the worktree service refuses, or is not mounted", async () => {
    const refused = harness({ worktrees: service({ refuse: "WORKTREE_NOT_FOUND" }) });
    expect((await enter(refused.ctx, branchesOf, "s1", TOPIC)).ok).toBe(true);
    expect(refused.calls).toEqual([["enter", "topic"], ["set", TOPIC]]);
    const missing = harness();
    expect((await enter(missing.ctx, branchesOf, "s1", TOPIC)).ok).toBe(true);
    expect(missing.calls).toEqual([["set", TOPIC]]);
  });
  test("reports a busy Agent and a failed move without throwing, and does not swallow other service errors", async () => {
    const busy = harness({ worktrees: service(), busy: true });
    expect((await enter(busy.ctx, branchesOf, "s1", TOPIC)).message).toBe("会话忙，等当前步骤结束再操作");
    const other = harness({ worktrees: service({ refuse: "WORKTREE_UNAVAILABLE" }) });
    expect((await enter(other.ctx, branchesOf, "s1", TOPIC)).ok).toBe(false);
    expect(other.calls).toEqual([["enter", "topic"]]);
  });
});

describe("switchRef", () => {
  test("checks out a local branch Git listed, with the bare name and no shell", async () => {
    const { ctx, git } = harness();
    expect(await switchRef(ctx, branchesOf, headOf, "s1", "stale")).toEqual({ ok: true, ref: "stale" });
    expect(git).toEqual([["switch", "stale"]]);
  });
  test("tracks a remote branch as a new local branch, refusing when a same-named local branch exists", async () => {
    const { ctx, git } = harness();
    expect((await switchRef(ctx, branchesOf, headOf, "s1", "origin/feature/x")).ok).toBe(true);
    expect(git).toEqual([["switch", "--track", "origin/feature/x"]]);
    expect((await switchRef(ctx, branchesOf, headOf, "s1", "origin/main")).message).toBe("本地已存在分支 main，请直接切换该本地分支");
  });
  test("moves into the worktree that already has the branch checked out, and does nothing for the current branch", async () => {
    const elsewhere = harness({ worktrees: service() });
    expect((await switchRef(elsewhere.ctx, branchesOf, headOf, "s1", "topic")).ok).toBe(true);
    expect(elsewhere.calls).toEqual([["enter", "topic"]]);
    expect(elsewhere.git).toEqual([]);
    const current = harness();
    expect(await switchRef(current.ctx, branchesOf, headOf, "s1", "main")).toEqual({ ok: true, ref: "main" });
    expect(current.git).toEqual([]);
  });
  test("refuses a ref Git did not list, a busy Agent, and reports Git's own failure line", async () => {
    const unknown = harness();
    expect((await switchRef(unknown.ctx, branchesOf, headOf, "s1", "--force")).message).toBe("目标不是本仓库的分支");
    expect(unknown.git).toEqual([]);
    const busy = harness({ busy: true });
    expect((await switchRef(busy.ctx, branchesOf, headOf, "s1", "stale")).message).toBe("会话忙，等当前步骤结束再操作");
    const failed = harness({ script: (args) => (args[0] === "switch" ? { code: 1, err: "error: pathspec 'stale' did not match any file(s) known to git\n" } : undefined) });
    expect((await switchRef(failed.ctx, branchesOf, headOf, "s1", "stale")).message).toBe("pathspec 'stale' did not match any file(s) known to git");
  });
});

describe("create", () => {
  test("refuses names that leave the pool and bases Git did not list, before running anything", async () => {
    const { ctx, git, calls } = harness({ worktrees: service() });
    for (const name of ["", "/abs", "a/../b", "a\\b", undefined]) {
      expect((await create(ctx, branchesOf, headOf, "s1", null, name)).message).toBe("分支名无效");
    }
    expect((await create(ctx, branchesOf, headOf, "s1", "nope", "fresh")).message).toBe("基准不是本仓库的分支");
    expect(git).toEqual([]);
    expect(calls).toEqual([]);
  });
  test("a new branch goes through the worktree service with a full base ref, HEAD when no base is named", async () => {
    const { ctx, calls } = harness({ worktrees: service() });
    expect((await create(ctx, branchesOf, headOf, "s1", "origin/feature/x", "fresh")).ok).toBe(true);
    expect((await create(ctx, branchesOf, headOf, "s1", "stale", "fresh2")).ok).toBe(true);
    expect((await create(ctx, branchesOf, headOf, "s1", null, "fresh3")).ok).toBe(true);
    expect(calls).toEqual([
      ["create", { name: "fresh", from: "refs/remotes/origin/feature/x" }],
      ["create", { name: "fresh2", from: "refs/heads/stale" }],
      ["create", { name: "fresh3" }],
    ]);
  });
  test("an existing branch is checked out into a new pool worktree and the Session moves there", async () => {
    const { ctx, calls, git } = harness({ worktrees: service() });
    expect(await create(ctx, branchesOf, headOf, "s1", null, "stale")).toEqual({ ok: true, path: path.join(POOL, "stale") });
    expect(calls).toEqual([["set", path.join(POOL, "stale")]]);
    expect(git).toEqual([["check-ref-format", "--branch", "stale"], ["worktree", "add", "--", path.join(POOL, "stale"), "stale"]]);
    expect(await readFile(path.join(POOL, ".gitignore"), "utf8")).toBe("*\n");
  });
  test("refuses a name Git rejects, a worktree that already exists, a missing service, and a busy Agent", async () => {
    const bad = harness({ script: (args) => (args[0] === "check-ref-format" ? { code: 1 } : undefined) });
    expect((await create(bad.ctx, branchesOf, headOf, "s1", null, "bad name")).message).toBe("分支名无效");
    const taken = harness({ worktrees: service() });
    expect((await create(taken.ctx, branchesOf, headOf, "s1", null, "topic")).message).toBe("同名工作树已存在");
    const missing = harness();
    expect((await create(missing.ctx, branchesOf, headOf, "s1", null, "fresh")).message).toBe("worktree 服务未挂载");
    const busy = harness({ worktrees: service(), busy: true });
    expect((await create(busy.ctx, branchesOf, headOf, "s1", null, "fresh")).message).toBe("会话忙，等当前步骤结束再操作");
  });
});

describe("remove", () => {
  test("removes a listed worktree from the main checkout, refusing the main checkout, the Session's own worktree and unlisted paths", async () => {
    const { ctx, git } = harness();
    expect(await remove(ctx, branchesOf, headOf, "s1", TOPIC)).toEqual({ ok: true });
    expect(git).toEqual([["worktree", "remove", "--", TOPIC]]);
    const inside = harness({ cwd: TOPIC });
    expect((await remove(inside.ctx, branchesOf, headOf, "s1", TOPIC)).message).toBe("不能删除当前会话所在的工作树");
    const { ctx: other } = harness();
    expect((await remove(other, branchesOf, headOf, "s1", MAIN)).message).toBe("目标不是本仓库的工作树");
    expect((await remove(other, branchesOf, headOf, "s1", "/elsewhere")).message).toBe("目标不是本仓库的工作树");
  });
  test("reports Git's refusal, such as a worktree with uncommitted changes", async () => {
    const { ctx } = harness({ script: (args) => (args[0] === "worktree" ? { code: 1, err: "fatal: 'topic' contains modified or untracked files, use --force to delete it\n" } : undefined) });
    expect((await remove(ctx, branchesOf, headOf, "s1", TOPIC)).message).toBe("'topic' contains modified or untracked files, use --force to delete it");
  });
  test("refuses removing a worktree when the Session is in a subdirectory or another active Session uses it", async () => {
    const subDir = harness({ cwd: path.join(TOPIC, "packages", "app") });
    expect((await remove(subDir.ctx, branchesOf, headOf, "s1", TOPIC)).message).toBe("不能删除当前会话所在的工作树");
    const otherUser = harness({
      cwd: MAIN,
      sessions: [{ id: "s1", cwd: MAIN }, { id: "s2", cwd: path.join(TOPIC, "src") }],
    });
    expect((await remove(otherUser.ctx, branchesOf, headOf, "s1", TOPIC)).message).toBe("不能删除其他会话正在使用的工作树");
  });
});

describe("linked worktree pool root & fetch / exit", () => {
  test("enter and create use mainRoot instead of linked worktree root when called inside a worktree", async () => {
    const OTHER_WT = path.join(POOL, "sibling");
    const wtFacts = {
      root: TOPIC,
      branch: "topic",
      ahead: 0,
      behind: 0,
      dirty: 0,
      worktrees: [
        { path: MAIN, branch: "main", name: "main", inPool: false },
        { path: TOPIC, branch: "topic", name: "topic", inPool: true },
        { path: OTHER_WT, branch: "sibling", name: "sibling", inPool: true },
      ],
      local: [
        { name: "main", upstream: null, current: false, worktree: MAIN },
        { name: "topic", upstream: null, current: true, worktree: TOPIC },
        { name: "sibling", upstream: null, current: false, worktree: OTHER_WT },
        { name: "idle", upstream: null, current: false, worktree: null },
      ],
      remote: [],
    };
    const wtBranchesOf = async () => wtFacts;
    wtBranchesOf.clear = () => {};

    const { ctx, calls, git } = harness({ cwd: TOPIC, worktrees: service() });
    expect(await enter(ctx, wtBranchesOf, "s1", OTHER_WT)).toEqual({ ok: true, path: OTHER_WT });
    expect(await create(ctx, wtBranchesOf, headOf, "s1", null, "idle")).toEqual({ ok: true, path: path.join(POOL, "idle") });
    expect(calls).toEqual([
      ["enter", "sibling"],
      ["set", path.join(POOL, "idle")],
    ]);
    expect(git).toEqual([
      ["check-ref-format", "--branch", "idle"],
      ["worktree", "add", "--", path.join(POOL, "idle"), "idle"],
    ]);
  });

  test("fetchRemote runs git fetch --prune and clears caches; exitWorktree returns to mainRoot", async () => {
    let cleared = 0;
    const wtFacts = {
      root: TOPIC,
      branch: "topic",
      worktrees: [
        { path: MAIN, branch: "main", name: "main", inPool: false },
        { path: TOPIC, branch: "topic", name: "topic", inPool: true },
      ],
      local: [],
      remote: [],
    };
    const wtBranchesOf = async () => wtFacts;
    wtBranchesOf.clear = () => { cleared += 1; };
    const wtHeadOf = async () => ({ root: TOPIC, branch: "topic" });
    wtHeadOf.clear = () => { cleared += 1; };

    const { ctx, calls, git } = harness({ cwd: TOPIC, worktrees: service() });
    expect(await fetchRemote(ctx, wtBranchesOf, wtHeadOf, "s1")).toEqual({ ok: true });
    expect(git).toEqual([["fetch", "--prune"]]);
    expect(await exitWorktree(ctx, wtBranchesOf, wtHeadOf, "s1")).toEqual({ ok: true, path: MAIN });
    expect(calls).toEqual([["exit"]]);
    expect(cleared).toBe(4);

    const fallback = harness({ cwd: TOPIC, worktrees: service({ refuseExit: "WORKTREE_NOT_ENTERED" }) });
    expect(await exitWorktree(fallback.ctx, wtBranchesOf, wtHeadOf, "s1")).toEqual({ ok: true, path: MAIN });
    expect(fallback.calls).toEqual([["exit"], ["set", MAIN]]);
  });
});

describe("discoverRepos & nested repo ops", () => {
  test("discovers bounded nested checkouts and ignores skipped/hidden/symlinks/nested-inside-repo", async () => {
    const ws = await mkdtemp(path.join(tmpdir(), "dsh-idea-git-ws-"));
    try {
      await mkdir(path.join(ws, "alpha", ".git"), { recursive: true });
      await mkdir(path.join(ws, "alpha", "inner-ignored", ".git"), { recursive: true });
      await mkdir(path.join(ws, "groups", "beta", ".git"), { recursive: true });
      await mkdir(path.join(ws, "d1", "d2", "d3", ".git"), { recursive: true });
      await mkdir(path.join(ws, "d1", "d2", "deep4", "d4", ".git"), { recursive: true });
      await mkdir(path.join(ws, "node_modules", "pkg", ".git"), { recursive: true });
      await mkdir(path.join(ws, ".hidden", "repo", ".git"), { recursive: true });
      await mkdir(path.join(ws, "broken", ".git"), { recursive: true });
      await symlink(path.join(ws, "groups"), path.join(ws, "link-groups"));

      const { ctx } = harness({
        script: (args, cwd) => {
          if (args[0] !== "rev-parse") return undefined;
          if (cwd === path.join(ws, "broken")) return { code: 128, err: "fatal: not a git repository\n" };
          return { code: 0, out: `${cwd}\nmain\n` };
        },
      });
      const found = await discoverRepos(ctx, ws);
      expect(found).toEqual([
        { path: path.join(ws, "alpha"), rel: "alpha", name: "alpha", branch: "main" },
        { path: path.join(ws, "d1", "d2", "d3"), rel: "d1/d2/d3", name: "d3", branch: "main" },
        { path: path.join(ws, "groups", "beta"), rel: "groups/beta", name: "beta", branch: "main" },
      ]);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  test("enter, switchRef, create, and remove target a nested sub-repo without calling worktrees on non-Git cwd", async () => {
    const ws = await mkdtemp(path.join(tmpdir(), "dsh-idea-git-sub-"));
    try {
      const sub = path.join(ws, "alpha");
      await mkdir(sub, { recursive: true });
      const subPool = path.join(sub, ".agents", "worktrees");
      const subTopic = path.join(subPool, "topic");
      const subFacts = {
        root: sub,
        branch: "main",
        ahead: 0,
        behind: 0,
        worktrees: [
          { path: sub, branch: "main", name: "alpha", inPool: false },
          { path: subTopic, branch: "topic", name: "topic", inPool: true },
        ],
        local: [
          { name: "main", upstream: null, current: true, worktree: sub },
          { name: "topic", upstream: null, current: false, worktree: subTopic },
          { name: "dev", upstream: null, current: false, worktree: null },
        ],
        remote: [{ name: "origin/feat", upstream: null, current: false }],
      };
      const nestedHeadOf = async () => ({
        root: null,
        branch: null,
        repos: [{ path: sub, rel: "alpha", name: "alpha", branch: "main" }],
      });
      nestedHeadOf.clear = () => {};
      const nestedBranchesOf = async (dir) => (dir === sub
        ? subFacts
        : { root: null, branch: null, ahead: null, behind: null, worktrees: [], local: [], remote: [], repos: [{ path: sub, rel: "alpha", name: "alpha", branch: "main" }] });
      nestedBranchesOf.clear = () => {};

      const gitCwds = [];
      const { ctx, calls, git } = harness({
        cwd: ws,
        worktrees: service(),
        script: (_args, cwd) => { gitCwds.push(cwd); return undefined; },
      });

      // Unlisted or missing sub-repo rejections
      expect((await enter(ctx, nestedBranchesOf, "s1", subTopic, "/outside/repo", nestedHeadOf)).message).toBe("目标不是当前目录下的 Git 仓库");
      expect((await switchRef(ctx, nestedBranchesOf, nestedHeadOf, "s1", "dev", "relative/repo")).message).toBe("目标不是当前目录下的 Git 仓库");
      expect((await create(ctx, nestedBranchesOf, nestedHeadOf, "s1", null, "feat-x")).message).toBe("当前目录不是 Git 仓库");

      // switchRef runs checkout in `sub`, and switches to topic worktree via workingDirectory.set (not worktrees.enter)
      expect(await switchRef(ctx, nestedBranchesOf, nestedHeadOf, "s1", "dev", sub)).toEqual({ ok: true, ref: "dev" });
      expect(await switchRef(ctx, nestedBranchesOf, nestedHeadOf, "s1", "topic", sub)).toEqual({ ok: true, ref: "topic" });

      // enter sets workingDirectory directly without calling worktrees.enter
      expect(await enter(ctx, nestedBranchesOf, "s1", subTopic, sub, nestedHeadOf)).toEqual({ ok: true, path: subTopic });

      // create adds a new-branch worktree via git worktree add + workingDirectory.set instead of worktrees.create
      const created = path.join(subPool, "new-wt");
      expect(await create(ctx, nestedBranchesOf, nestedHeadOf, "s1", null, "new-wt", sub)).toEqual({ ok: true, path: created });
      expect(await readFile(path.join(subPool, ".gitignore"), "utf8")).toBe("*\n");

      // remove removes the sub-repo's worktree
      expect(await remove(ctx, nestedBranchesOf, nestedHeadOf, "s1", subTopic, sub)).toEqual({ ok: true });

      expect(gitCwds).toEqual([sub, sub, sub, sub]);
      expect(git).toEqual([
        ["switch", "dev"],
        ["check-ref-format", "--branch", "new-wt"],
        ["worktree", "add", "-b", "new-wt", "--", created],
        ["worktree", "remove", "--", subTopic],
      ]);
      expect(calls).toEqual([
        ["set", subTopic],
        ["set", subTopic],
        ["set", created],
      ]);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });
});

describe("session target & deferred apply", () => {
  test("setSessionTarget pins branch, worktree, and create targets even on an unloaded blank Session", async () => {
    const targets = new Map();
    const { ctx } = harness({ cwd: MAIN, sessions: [] });

    // Current branch is applied immediately
    const cur = await setSessionTarget(ctx, branchesOf, headOf, targets, { sessionId: "blank-1", cwd: MAIN, kind: "branch", ref: "main" });
    expect(cur.ok).toBe(true);
    expect(cur.target.status).toBe("applied");

    // Non-current branch and remote branch stay pending until first turn
    const pendBranch = await setSessionTarget(ctx, branchesOf, headOf, targets, { sessionId: "blank-2", cwd: MAIN, kind: "branch", ref: "origin/feature/x" });
    expect(pendBranch.ok).toBe(true);
    expect(pendBranch.target.status).toBe("pending");
    expect(pendBranch.target.isRemote).toBe(true);

    // Worktree target
    const wt = await setSessionTarget(ctx, branchesOf, headOf, targets, { sessionId: "blank-3", cwd: MAIN, kind: "worktree", path: TOPIC });
    expect(wt.ok).toBe(true);
    expect(wt.target.status).toBe("pending");
    expect(wt.target.ref).toBe("topic");

    // Create target
    const cr = await setSessionTarget(ctx, branchesOf, headOf, targets, { sessionId: "blank-4", cwd: MAIN, kind: "create", from: "main", ref: "feat/new" });
    expect(cr.ok).toBe(true);
    expect(cr.target.status).toBe("pending");
    expect(cr.target.path).toBe(path.join(POOL, "feat/new"));

    // Rejections: conflicting local branch for remote tracking, invalid branch name
    expect((await setSessionTarget(ctx, branchesOf, headOf, targets, { sessionId: "blank-5", cwd: MAIN, kind: "branch", ref: "origin/main" })).message).toBe("本地已存在分支 main，请直接选择该本地分支");
    expect((await setSessionTarget(ctx, branchesOf, headOf, targets, { sessionId: "blank-5", cwd: MAIN, kind: "create", ref: "bad..name/../x" })).message).toBe("分支名无效");
  });

  test("applyPendingTarget executes remote switch, worktree enter, create, and records failures safely", async () => {
    const targets = new Map();
    const { ctx, calls, git } = harness({ cwd: MAIN, worktrees: service() });
    const agent = { session: { id: "s1", cwd: MAIN } };

    // 1. Remote branch -> git switch --track, strips remote prefix
    await setSessionTarget(ctx, branchesOf, headOf, targets, { sessionId: "s1", cwd: MAIN, kind: "branch", ref: "origin/feature/x" });
    const r1 = await applyPendingTarget(ctx, branchesOf, headOf, targets, agent, new AbortController().signal);
    expect(r1.ok).toBe(true);
    expect(targets.get("s1").status).toBe("applied");
    expect(targets.get("s1").ref).toBe("feature/x");
    expect(targets.get("s1").isRemote).toBe(false);

    // 2. Worktree -> worktrees.enter
    await setSessionTarget(ctx, branchesOf, headOf, targets, { sessionId: "s1", cwd: MAIN, kind: "worktree", path: TOPIC });
    const r2 = await applyPendingTarget(ctx, branchesOf, headOf, targets, agent, new AbortController().signal);
    expect(r2.ok).toBe(true);
    expect(targets.get("s1").status).toBe("applied");

    // 3. Create new worktree -> worktrees.create
    await setSessionTarget(ctx, branchesOf, headOf, targets, { sessionId: "s1", cwd: MAIN, kind: "create", from: "main", ref: "feat/demo" });
    const r3 = await applyPendingTarget(ctx, branchesOf, headOf, targets, agent, new AbortController().signal);
    expect(r3.ok).toBe(true);
    expect(targets.get("s1").status).toBe("applied");

    expect(git).toEqual([
      ["switch", "--track", "origin/feature/x"],
      ["check-ref-format", "--branch", "feat/demo"],
    ]);
    expect(calls).toEqual([
      ["enter", "topic"],
      ["create", { name: "feat/demo", from: "refs/heads/main" }],
    ]);

    // 4. Failure records status=failed instead of throwing
    const failing = harness({
      cwd: MAIN,
      script: (args) => (args[0] === "switch" ? { code: 1, err: "fatal: dirty working tree\n" } : undefined),
    });
    const failTargets = new Map();
    await setSessionTarget(failing.ctx, branchesOf, headOf, failTargets, { sessionId: "s1", cwd: MAIN, kind: "branch", ref: "stale" });
    const rFail = await applyPendingTarget(failing.ctx, branchesOf, headOf, failTargets, agent, new AbortController().signal);
    expect(rFail.ok).toBe(false);
    expect(failTargets.get("s1").status).toBe("failed");
    expect(failTargets.get("s1").error).toBe("dirty working tree");
  });

  test("formatTargetContext renders clear directives and handles sub-repo targets without moving parent cwd", async () => {
    expect(formatTargetContext(null)).toBe("");

    const ws = await mkdtemp(path.join(tmpdir(), "dsh-idea-git-target-"));
    try {
      const sub = path.join(ws, "alpha");
      await mkdir(sub, { recursive: true });
      const subFacts = {
        root: sub,
        branch: "main",
        ahead: 0,
        behind: 0,
        dirty: 0,
        worktrees: [{ path: sub, branch: "main", name: "alpha", inPool: false }],
        local: [
          { name: "main", upstream: null, current: true, worktree: sub },
          { name: "dev", upstream: null, current: false, worktree: null },
        ],
        remote: [],
      };
      const nestedHeadOf = async () => ({
        root: null,
        branch: null,
        repos: [{ path: sub, rel: "alpha", name: "alpha", branch: "main" }],
      });
      nestedHeadOf.clear = () => {};
      const nestedBranchesOf = async (dir) => (dir === sub ? subFacts : { root: null, branch: null, worktrees: [], local: [], remote: [] });
      nestedBranchesOf.clear = () => {};

      const { ctx, calls, git } = harness({ cwd: ws });
      const targets = new Map();
      const setRes = await setSessionTarget(ctx, nestedBranchesOf, nestedHeadOf, targets, {
        sessionId: "s1", cwd: ws, kind: "branch", repo: sub, ref: "dev",
      });
      expect(setRes.ok).toBe(true);
      expect(setRes.target.repoRel).toBe("alpha");

      const ctxTextBefore = formatTargetContext(targets.get("s1"));
      expect(ctxTextBefore.includes("子仓库 alpha")).toBe(true);
      expect(ctxTextBefore.includes("dev")).toBe(true);

      const applied = await applyPendingTarget(ctx, nestedBranchesOf, nestedHeadOf, targets, { session: { id: "s1", cwd: ws } }, new AbortController().signal);
      expect(applied.ok).toBe(true);
      expect(git).toEqual([["switch", "dev"]]);
      expect(calls).toEqual([]);

      const failedText = formatTargetContext({ kind: "branch", repo: sub, repoRel: "alpha", ref: "dev", path: sub, status: "failed", error: "dirty" });
      expect(failedText.includes("dirty")).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });
});
