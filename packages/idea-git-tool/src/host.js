/**
 * dsh-idea-git-tool — Host half.
 *
 * A cordis plugin exposing routes on the host webserver for the bundled
 * browser half, which calls them with plain `fetch` (the `plugin-dashboard` /
 * `model-select-plus` pattern):
 *   - GET  /plugins/dsh-idea-git-tool/api/checkout?cwd=<dir>
 *     → { root, branch, repos } of the checkout holding `cwd`; when `cwd` is not inside a Git
 *       checkout, `root`/`branch` are null and `repos` lists Git repositories discovered under `cwd`
 *   - GET  /plugins/dsh-idea-git-tool/api/branches?cwd=<dir>[&repo=<dir>]
 *     → { root, branch, ahead, behind, worktrees, local, remote, repos }: the checkout's worktrees,
 *       local branches with upstream and the worktree that has each checked out, remote branches,
 *       and discovered sub-repositories when `cwd` itself is not a checkout
 *   - GET  /plugins/dsh-idea-git-tool/api/log?cwd=<dir>[&repo=<dir>][&all=0|1][&limit=<n>][&skip=<n>]
 *     → { root, commits, hasMore }: the newest commits in topological order with parents, author,
 *       date, refs and subject, for the Git page's graph
 *   - POST /plugins/dsh-idea-git-tool/api/checkout/batch { cwds, fresh? } batch checkout lookup for active rows
 *   - POST /plugins/dsh-idea-git-tool/api/enter    { sessionId, path, repo? }   move the Session into a listed worktree
 *   - POST /plugins/dsh-idea-git-tool/api/switch   { sessionId, ref, repo? }    `git switch` a listed branch, tracking a remote one
 *   - POST /plugins/dsh-idea-git-tool/api/create   { sessionId, from, name, repo? }  new worktree on a new or existing branch
 *   - POST /plugins/dsh-idea-git-tool/api/remove   { sessionId, path, repo? }   `git worktree remove` a listed worktree
 *   - GET  /plugins/dsh-idea-git-tool/api/target?sessionId=<id>        read the Session's pinned branch/worktree target
 *   - POST /plugins/dsh-idea-git-tool/api/target { sessionId, ... }    pin a branch, worktree, or new worktree for the Session
 *   - POST /plugins/dsh-idea-git-tool/api/target/clear { sessionId }   clear the Session's pinned target
 *   - DELETE /plugins/dsh-idea-git-tool/api/target?sessionId=<id>      clear the Session's pinned target
 *   - POST /plugins/dsh-idea-git-tool/api/fetch    { sessionId, repo? }         `git fetch --prune` for the repository
 *   - POST /plugins/dsh-idea-git-tool/api/exit     { sessionId }                return the Session from a linked worktree to main checkout
 *
 * Every POST except `remove` runs as Agent maintenance (`agent.runMaintenance`), so a
 * running turn is never interrupted and a busy Agent refuses. Git runs through
 * `ctx.subprocess` with Git's repository-selecting environment cleared, never through
 * a shell, and every argument the client sends is checked against what Git listed.
 * Reads are cached per directory for a short while because the Session list asks
 * for every row's branch at once.
 *
 * @param ctx - the mounted host Cordis context.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const name = "dsh-idea-git-tool";
export const inject = ["webServer", "subprocess", "sessions", "agents", "workingDirectory"];

const PREFIX = "/plugins/dsh-idea-git-tool/api";
const CACHE_MS = 10_000;
const DISCOVER_CACHE_MS = 60_000;
const GIT_TIMEOUT_MS = 5_000;
const FETCH_TIMEOUT_MS = 15_000;
// shortcut: the worktree service's default pool; read its config if a repository ever overrides it.
const POOL_DIR = ".agents/worktrees";

/** Inherited repository, attribute-tree and command-line configuration selectors Git must not see. */
const GIT_ENV = Object.fromEntries([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_CEILING_DIRECTORIES", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE", "GIT_ATTR_SOURCE",
].map((key) => [key, undefined]));

const LOG_LIMIT = 100;
const LOG_FORMAT = "%H%x1f%P%x1f%an%x1f%ad%x1f%D%x1f%s";
const DISCOVER_MAX_DEPTH = 3;
const DISCOVER_MAX_DIRS = 200;
const DISCOVER_MAX_REPOS = 32;
const DISCOVER_SKIP = new Set([
  "node_modules", "dist", "build", "target", "out", "vendor", "venv", "__pycache__",
]);

const NOT_LOADED = { ok: false, message: "会话未加载，打开会话后再操作" };
const BUSY = { ok: false, message: "会话忙，等当前步骤结束再操作" };
const NO_BRANCHES = { root: null, branch: null, ahead: null, behind: null, dirty: 0, worktrees: [], local: [], remote: [], repos: [] };

// ───────── pure parsing (tested in test/host.test.js) ─────────

/**
 * Parse `git rev-parse --show-toplevel --abbrev-ref HEAD`.
 * @param text - the command's stdout.
 * @returns the checkout, `branch` null on a detached HEAD, or null when the output is not a checkout.
 */
export function parseCheckout(text) {
  const [root = "", ref = ""] = text.split(/\r?\n/).map((line) => line.trim());
  if (root === "" || ref === "") return null;
  return { root, branch: ref === "HEAD" ? null : ref };
}

/**
 * Parse `git worktree list --porcelain`. The main checkout comes first.
 * @param text - the command's stdout.
 * @returns worktrees in Git's order, `branch` null for a detached HEAD.
 */
export function parseWorktrees(text) {
  const items = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const head = /^worktree (.+)$/m.exec(block);
    if (head === null) continue;
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block);
    const item = { path: head[1], branch: branch === null ? null : branch[1] };
    if (/^bare$/m.test(block)) item.bare = true;
    if (/^locked(?:\s|$)/m.test(block)) item.locked = true;
    if (/^prunable(?:\s|$)/m.test(block)) item.prunable = true;
    items.push(item);
  }
  return items;
}

/** Count changed entries from `git status --porcelain=v1`. */
export function parseStatusCount(text) {
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() !== "") count += 1;
  }
  return count;
}

/**
 * Parse `git for-each-ref --format='%(refname)%09%(upstream:short)%09%(HEAD)' refs/heads refs/remotes`.
 * @param text - the command's stdout.
 * @returns local branches with upstream and which is current, and remote branches; `origin/HEAD` is skipped.
 */
export function parseRefs(text) {
  const local = [];
  const remote = [];
  for (const line of text.split(/\r?\n/)) {
    if (line === "") continue;
    const [ref = "", upstream = "", head = ""] = line.split("\t");
    if (ref.startsWith("refs/heads/")) {
      local.push({ name: ref.slice("refs/heads/".length), upstream: upstream === "" ? null : upstream, current: head === "*" });
    } else if (ref.startsWith("refs/remotes/")) {
      const name = ref.slice("refs/remotes/".length);
      if (!name.endsWith("/HEAD")) remote.push({ name });
    }
  }
  return { local, remote };
}

/**
 * Parse `git rev-list --left-right --count <upstream>...HEAD`.
 * @param text - the command's stdout.
 * @returns `{ ahead, behind }` of HEAD against its upstream, or null for anything else.
 */
export function parseAheadBehind(text) {
  const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(text);
  return match === null ? null : { behind: Number(match[1]), ahead: Number(match[2]) };
}

/**
 * Parse `git log --pretty=format:%H%x1f%P%x1f%an%x1f%ad%x1f%D%x1f%s`.
 * @param text - the command's stdout, one commit per line.
 * @returns commits in Git's order; `refs` keeps the decorations that name branches and tags.
 */
export function parseLog(text) {
  const commits = [];
  for (const line of text.split(/\r?\n/)) {
    if (line === "") continue;
    const [hash = "", parents = "", author = "", date = "", decoration = "", ...rest] = line.split("\x1f");
    if (hash === "") continue;
    commits.push({
      hash,
      parents: parents === "" ? [] : parents.split(" "),
      author,
      date,
      refs: parseLogRefs(decoration),
      subject: rest.join("\x1f"),
    });
  }
  return commits;
}

/**
 * Split `%D` decorations into refs: `HEAD -> main` names the current branch,
 * `tag: v1` a tag, anything else a remote or other ref.
 * @param text - one commit's decoration field.
 * @returns one `{ kind, name }` per ref, in Git's order.
 */
export function parseLogRefs(text) {
  const refs = [];
  for (const item of text.split(", ")) {
    if (item === "") continue;
    const arrow = item.indexOf(" -> ");
    const named = arrow === -1 ? item : item.slice(arrow + 4);
    if (item.startsWith("tag: ")) refs.push({ kind: "tag", name: named.slice(5) });
    else if (item === "HEAD") refs.push({ kind: "head", name: "HEAD" });
    else if (item.startsWith("HEAD -> ")) refs.push({ kind: "head", name: named });
    else refs.push({ kind: "ref", name: named });
  }
  return refs;
}

/**
 * Name of `target` inside the worktree pool of the repository whose main checkout is `main`.
 * @param main - main checkout root.
 * @param target - a worktree path.
 * @returns slash-separated name the worktree service accepts, or null outside the pool.
 */
export function poolName(main, target) {
  const rel = path.relative(path.join(main, POOL_DIR), target);
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel) ? null : rel.split(path.sep).join("/");
}

/** Join Git's parsed facts into the `/branches` answer. */
export function assembleBranches(checkout, worktrees, refs, aheadBehind, repos = [], dirty = 0) {
  if (checkout === null) return { ...NO_BRANCHES, repos };
  return {
    root: checkout.root,
    branch: checkout.branch,
    ahead: aheadBehind?.ahead ?? null,
    behind: aheadBehind?.behind ?? null,
    dirty,
    worktrees,
    local: refs.local.map((branch) => ({ ...branch, worktree: worktrees.find((wt) => wt.branch === branch.name)?.path ?? null })),
    remote: refs.remote,
    repos,
  };
}

// ───────── git ─────────

/** Run Git in `cwd` and return its exit code, stdout and stderr; never throws for a non-zero exit. */
async function git(ctx, cwd, args, timeoutMs = GIT_TIMEOUT_MS) {
  const signal = AbortSignal.timeout(timeoutMs);
  const program = await ctx.subprocess.resolveExecutable("git", undefined, signal);
  const handle = ctx.subprocess.spawn({
    argv: [program, ...args],
    cwd,
    env: { ...GIT_ENV, GIT_TERMINAL_PROMPT: "0" },
    graceMs: 1_000,
    signal,
    stdio: { stdin: "ignore", stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 16 } },
  });
  const outcome = await handle.done;
  return {
    code: outcome.exitCode,
    text: handle.collected.stdout?.readFrom(0).text ?? "",
    err: handle.collected.stderr?.readFrom(0).text ?? "",
  };
}

/** The first line of a failed Git command's stderr, for the message the client shows. */
function gitFailure(result) {
  return (result.err.trim().split(/\r?\n/)[0] || `git exited with code ${result.code}`).replace(/^(fatal|error|致命错误|错误)[：:]\s*/, "");
}

/** Describe the checkout holding `dir`, or return null outside a checkout or when Git cannot run. */
async function checkoutOf(ctx, dir) {
  try {
    const { code, text } = await git(ctx, dir, ["rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"]);
    return code === 0 ? parseCheckout(text) : null;
  } catch (error) {
    console.warn("[dsh-idea-git-tool] git unavailable:", error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Find Git repositories nested under a non-Git directory `rootDir`.
 * Stops descending at `.git` entries, skips hidden/build folders and symlinks,
 * and validates each candidate with `checkoutOf` so only real checkouts are listed.
 */
export async function discoverRepos(ctx, rootDir) {
  const candidates = [];
  const queue = [{ dir: rootDir, depth: 0 }];
  let visited = 0;

  while (queue.length > 0 && visited < DISCOVER_MAX_DIRS && candidates.length < DISCOVER_MAX_REPOS) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    visited += 1;
    if (depth > 0 && entries.some((entry) => entry.name === ".git")) {
      candidates.push(dir);
      continue;
    }
    if (depth >= DISCOVER_MAX_DEPTH) continue;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || DISCOVER_SKIP.has(entry.name)) continue;
      queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
    }
  }

  const seen = new Set();
  const repos = [];
  for (let i = 0; i < candidates.length; i += 8) {
    const batch = candidates.slice(i, i + 8);
    const results = await Promise.all(batch.map(async (dir) => {
      const checkout = await checkoutOf(ctx, dir);
      return checkout === null ? null : { dir, checkout };
    }));
    for (const item of results) {
      if (item === null || seen.has(item.checkout.root)) continue;
      const rel = path.relative(rootDir, item.checkout.root).split(path.sep).join("/");
      if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      seen.add(item.checkout.root);
      repos.push({
        path: item.checkout.root,
        rel,
        name: path.basename(item.checkout.root),
        branch: item.checkout.branch,
      });
    }
  }
  repos.sort((a, b) => a.rel.localeCompare(b.rel));
  return repos;
}

/** `{ root, branch, repos }` of the checkout holding `dir`, or nested repos when `dir` is not a checkout. */
async function checkoutFacts(ctx, dir, discover = (target) => discoverRepos(ctx, target)) {
  const checkout = await checkoutOf(ctx, dir);
  if (checkout !== null) return { root: checkout.root, branch: checkout.branch, repos: [] };
  const repos = await discover(dir);
  return { root: null, branch: null, repos };
}

/** Everything the branch popup lists for the checkout holding `dir`. */
async function branchFacts(ctx, dir) {
  const checkout = await checkoutOf(ctx, dir);
  if (checkout === null) return NO_BRANCHES;
  const [listing, refs, status] = await Promise.all([
    git(ctx, dir, ["worktree", "list", "--porcelain"]),
    git(ctx, dir, ["for-each-ref", "--format=%(refname)%09%(upstream:short)%09%(HEAD)", "refs/heads", "refs/remotes"]),
    git(ctx, dir, ["status", "--porcelain=v1"]),
  ]);
  const parsedWorktrees = parseWorktrees(listing.text);
  const mainRoot = parsedWorktrees[0]?.path ?? checkout.root;
  const worktrees = parsedWorktrees.map((item) => ({
    ...item,
    name: path.basename(item.path),
    inPool: poolName(mainRoot, item.path) !== null,
  }));
  const parsed = parseRefs(refs.text);
  const current = parsed.local.find((branch) => branch.current);
  let aheadBehind = null;
  if (current !== undefined && current.upstream !== null) {
    const count = await git(ctx, dir, ["rev-list", "--left-right", "--count", `${current.upstream}...HEAD`]);
    aheadBehind = count.code === 0 ? parseAheadBehind(count.text) : null;
  }
  const dirty = status.code === 0 ? parseStatusCount(status.text) : 0;
  return assembleBranches(checkout, worktrees, parsed, aheadBehind, [], dirty);
}

/** The newest commits of the checkout holding `dir`, topologically ordered so the graph reads downward. */
async function logFacts(ctx, dir, { all = false, limit = LOG_LIMIT, skip = 0 } = {}) {
  const checkout = await checkoutOf(ctx, dir);
  if (checkout === null) return { root: null, commits: [], hasMore: false };
  const safeLimit = Math.min(Math.max(1, Number(limit) || LOG_LIMIT), 200);
  const safeSkip = Math.max(0, Number(skip) || 0);
  const args = [
    "log", "--topo-order", "--date=short",
    ...(all ? ["--all"] : []),
    "-n", String(safeLimit + 1),
    `--skip=${safeSkip}`,
    `--pretty=format:${LOG_FORMAT}`,
  ];
  const result = await git(ctx, dir, args);
  const parsed = result.code === 0 ? parseLog(result.text) : [];
  return { root: checkout.root, commits: parsed.slice(0, safeLimit), hasMore: parsed.length > safeLimit };
}

/** Memoize an async fact per directory with bounded capacity; rejected promises are evicted immediately. */
function memoize(compute, ttlMs = CACHE_MS, maxEntries = 200) {
  const cache = new Map();
  const read = async (dir) => {
    const now = Date.now();
    const hit = cache.get(dir);
    if (hit !== undefined && now - hit.at < ttlMs) return hit.value;
    if (cache.size >= maxEntries) {
      for (const [k, v] of cache) {
        if (now - v.at >= ttlMs) cache.delete(k);
      }
      while (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    const promise = Promise.resolve().then(() => compute(dir));
    const entry = { at: now, value: promise };
    cache.set(dir, entry);
    promise.catch(() => { if (cache.get(dir) === entry) cache.delete(dir); });
    return promise;
  };
  read.invalidate = (dir) => { cache.delete(dir); };
  read.clear = () => { cache.clear(); };
  return read;
}

// ───────── session operations ─────────

/** The live Session and Agent a route acts on, or the refusal to answer with. */
function liveSession(ctx, sessionId) {
  const session = ctx.sessions.get(sessionId);
  if (session === undefined) return { error: { ok: false, message: "会话不存在" } };
  const agent = ctx.agents.get(sessionId);
  if (agent === undefined) return { error: NOT_LOADED };
  return { session, agent };
}

/**
 * Run `work` as Agent maintenance, so a running turn is never interrupted.
 * @returns null once `work` fulfilled, else `{ ok: false, message }` for a busy Agent or a failed `work`.
 */
async function maintained(agent, work) {
  let task;
  try {
    task = agent.runMaintenance(work);
  } catch {
    return BUSY;
  }
  try {
    await task;
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  return null;
}

/**
 * Move `agent`'s Session into `target`, a worktree listed under `main`.
 * A worktree inside the pool goes through the worktree service so the Session
 * log records the entry and `exit_worktree` works; any other worktree, or a
 * missing service, moves the directory directly.
 */
async function moveTo(ctx, agent, main, target, signal) {
  const name = poolName(main, target);
  const worktrees = ctx.get("worktrees");
  if (name !== null && worktrees !== undefined) {
    try {
      return await worktrees.enter(agent, { name }, signal);
    } catch (error) {
      // The service refuses a name its pool does not hold; the directory move still can.
      if (error?.code !== "WORKTREE_INVALID_ARGUMENT" && error?.code !== "WORKTREE_NOT_FOUND") throw error;
    }
  }
  return await ctx.workingDirectory.set(agent, target, signal);
}

/** Refuse a worktree that Git did not list for this Session's checkout, or that is the checkout itself. */
function listedWorktree(facts, target) {
  if (typeof target !== "string" || !path.isAbsolute(target)) return null;
  return facts.worktrees.find((item) => item.path === target && item.path !== facts.root) ?? null;
}

/** Whether `cwd` lies inside `root` (true for single-repo sessions; false when operating on a sub-repo from a parent folder). */
function insideCheckout(cwd, root) {
  if (root === null) return false;
  const rel = path.relative(root, cwd);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Resolve the target repository directory: either `cwd` itself or one of the sub-repos discovered under `cwd`. */
async function resolveTargetDir(cwd, headOf, repo) {
  if (repo === undefined || repo === null || repo === "" || repo === cwd) return { dir: cwd };
  if (typeof repo !== "string" || !path.isAbsolute(repo) || headOf === null) {
    return { error: { ok: false, message: "目标不是当前目录下的 Git 仓库" } };
  }
  const head = await headOf(cwd);
  if (head.root === repo || head.repos?.some((item) => item.path === repo)) return { dir: repo };
  return { error: { ok: false, message: "目标不是当前目录下的 Git 仓库" } };
}

/**
 * Move the Session into `target` as Agent maintenance.
 * @returns `{ ok, path }`, or `{ ok: false, message }` for an unknown Session, a busy Agent, an unlisted worktree, or a Git failure.
 */
export async function enter(ctx, branchesOf, sessionId, target, repo = null, headOf = null) {
  const live = liveSession(ctx, sessionId);
  if (live.error !== undefined) return live.error;
  const cwd = ctx.workingDirectory.get(live.session);
  const resolved = await resolveTargetDir(cwd, headOf, repo);
  if (resolved.error !== undefined) return resolved.error;
  branchesOf.invalidate?.(resolved.dir);
  const facts = await branchesOf(resolved.dir);
  const worktree = listedWorktree(facts, target);
  if (worktree === null) return { ok: false, message: "目标不是本仓库的工作树" };
  if (worktree.prunable || worktree.bare) return { ok: false, message: "该工作树不可进入" };
  const mainRoot = facts.worktrees[0]?.path ?? facts.root;
  const inside = insideCheckout(cwd, facts.root);
  const refused = await maintained(live.agent, (signal) => inside
    ? moveTo(ctx, live.agent, mainRoot, worktree.path, signal)
    : ctx.workingDirectory.set(live.agent, worktree.path, signal));
  return refused ?? { ok: true, path: worktree.path };
}

/**
 * Switch the Session's checkout to a listed branch, as IDEA's branch popup does: a local branch is
 * checked out, a remote one tracked as a new local branch, and a local branch another worktree
 * already has checked out moves the Session there instead of failing as Git would.
 * @returns `{ ok, ref }`, or `{ ok: false, message }`.
 */
export async function switchRef(ctx, branchesOf, headOf, sessionId, ref, repo = null) {
  const live = liveSession(ctx, sessionId);
  if (live.error !== undefined) return live.error;
  const cwd = ctx.workingDirectory.get(live.session);
  const resolved = await resolveTargetDir(cwd, headOf, repo);
  if (resolved.error !== undefined) return resolved.error;
  branchesOf.invalidate?.(resolved.dir);
  const facts = await branchesOf(resolved.dir);
  const local = facts.local.find((branch) => branch.name === ref);
  const remote = local === undefined && facts.remote.some((branch) => branch.name === ref);
  // Only a branch Git listed for this Session's checkout: the route must not hand Git arbitrary arguments.
  if (local === undefined && !remote) return { ok: false, message: "目标不是本仓库的分支" };
  if (remote) {
    const slash = ref.indexOf("/");
    const localName = slash === -1 ? ref : ref.slice(slash + 1);
    if (facts.local.some((branch) => branch.name === localName)) {
      return { ok: false, message: `本地已存在分支 ${localName}，请直接切换该本地分支` };
    }
  }
  const mainRoot = facts.worktrees[0]?.path ?? facts.root;
  const inside = insideCheckout(cwd, facts.root);
  let refused;
  if (local !== undefined && local.worktree !== null && local.worktree !== facts.root) {
    refused = await maintained(live.agent, (signal) => inside
      ? moveTo(ctx, live.agent, mainRoot, local.worktree, signal)
      : ctx.workingDirectory.set(live.agent, local.worktree, signal));
  } else if (local !== undefined && local.worktree === facts.root) {
    return { ok: true, ref };
  } else {
    refused = await maintained(live.agent, async () => {
      const result = await git(ctx, facts.root, remote ? ["switch", "--track", ref] : ["switch", ref]);
      if (result.code !== 0) throw new Error(gitFailure(result));
    });
  }
  if (refused !== null) return refused;
  branchesOf.clear();
  headOf.clear();
  return { ok: true, ref };
}

/** Full ref name the worktree service takes as a base: `refs/heads/x` or `refs/remotes/origin/x`. */
function fullRef(facts, name) {
  if (name === null) return null;
  if (facts.local.some((branch) => branch.name === name)) return `refs/heads/${name}`;
  if (facts.remote.some((branch) => branch.name === name)) return `refs/remotes/${name}`;
  return undefined;
}

/**
 * Create a worktree for the Session on branch `name`, from `from` (a listed branch) or HEAD, and move
 * the Session there. A new branch goes through the worktree service, which records the creation;
 * an existing branch is checked out into the new worktree directly, as IDEA's New Working Tree does.
 * @returns `{ ok, path }`, or `{ ok: false, message }`.
 */
export async function create(ctx, branchesOf, headOf, sessionId, from, name, repo = null) {
  const live = liveSession(ctx, sessionId);
  if (live.error !== undefined) return live.error;
  // `git check-ref-format` below decides the name; this only keeps it inside the pool directory.
  if (typeof name !== "string" || name === "" || name.startsWith("/") || name.split("/").includes("..") || name.includes("\\")) {
    return { ok: false, message: "分支名无效" };
  }
  const cwd = ctx.workingDirectory.get(live.session);
  const resolved = await resolveTargetDir(cwd, headOf, repo);
  if (resolved.error !== undefined) return resolved.error;
  branchesOf.invalidate?.(resolved.dir);
  const facts = await branchesOf(resolved.dir);
  const base = fullRef(facts, from);
  if (base === undefined) return { ok: false, message: "基准不是本仓库的分支" };
  if (facts.root === null) return { ok: false, message: "当前目录不是 Git 仓库" };
  const mainRoot = facts.worktrees[0]?.path ?? facts.root;
  const matched = facts.local.find((branch) => branch.name === name);
  const exists = matched !== undefined;
  const pool = path.join(mainRoot, POOL_DIR);
  const target = path.join(pool, name);
  if (facts.worktrees.some((item) => item.path === target)) return { ok: false, message: "同名工作树已存在" };
  if (exists && matched.worktree !== null) return { ok: false, message: `分支 ${name} 已在工作树中检出` };
  const inside = insideCheckout(cwd, facts.root);
  const refused = await maintained(live.agent, async (signal) => {
    const check = await git(ctx, mainRoot, ["check-ref-format", "--branch", name]);
    if (check.code !== 0) throw new Error("分支名无效");
    if (!exists && inside) {
      const worktrees = ctx.get("worktrees");
      if (worktrees === undefined) throw new Error("worktree 服务未挂载");
      await worktrees.create(live.agent, { name, ...(base === null ? {} : { from: base }) }, signal);
      return;
    }
    await mkdir(pool, { recursive: true });
    await writeFile(path.join(pool, ".gitignore"), "*\n", { flag: "wx" }).catch(() => {});
    const args = exists
      ? ["worktree", "add", "--", target, name]
      : base === null
        ? ["worktree", "add", "-b", name, "--", target]
        : ["worktree", "add", "-b", name, "--", target, base];
    const added = await git(ctx, mainRoot, args);
    if (added.code !== 0) throw new Error(gitFailure(added));
    await ctx.workingDirectory.set(live.agent, target, signal);
  });
  if (refused !== null) return refused;
  branchesOf.clear();
  headOf.clear();
  return { ok: true, path: target };
}

/**
 * Remove a listed worktree that is neither the main checkout nor in use by this or another active Session.
 * Git refuses a worktree with uncommitted changes, and nothing here forces it.
 * @returns `{ ok }`, or `{ ok: false, message }`.
 */
export async function remove(ctx, branchesOf, headOf, sessionId, target, repo = null) {
  const live = liveSession(ctx, sessionId);
  if (live.error !== undefined) return live.error;
  const cwd = ctx.workingDirectory.get(live.session);
  const resolved = await resolveTargetDir(cwd, headOf, repo);
  if (resolved.error !== undefined) return resolved.error;
  branchesOf.invalidate?.(resolved.dir);
  const facts = await branchesOf(resolved.dir);
  const worktree = listedWorktree(facts, target);
  if (worktree === null) return { ok: false, message: "目标不是本仓库的工作树" };
  const mainRoot = facts.worktrees[0]?.path ?? facts.root;
  if (worktree.path === mainRoot) return { ok: false, message: "不能删除主检出目录" };
  if (insideCheckout(cwd, worktree.path)) return { ok: false, message: "不能删除当前会话所在的工作树" };
  for (const other of ctx.sessions.list?.() ?? []) {
    if (other.id === sessionId) continue;
    const otherCwd = ctx.workingDirectory.get(other);
    if (typeof otherCwd === "string" && insideCheckout(otherCwd, worktree.path)) {
      return { ok: false, message: "不能删除其他会话正在使用的工作树" };
    }
  }
  const result = await git(ctx, mainRoot, ["worktree", "remove", "--", worktree.path]);
  if (result.code !== 0) return { ok: false, message: gitFailure(result) };
  branchesOf.clear();
  headOf.clear();
  return { ok: true };
}

/**
 * Fetch remote updates (`git fetch --prune`) for the Session's repository or selected sub-repo.
 * @returns `{ ok }`, or `{ ok: false, message }`.
 */
export async function fetchRemote(ctx, branchesOf, headOf, sessionId, repo = null) {
  const live = liveSession(ctx, sessionId);
  if (live.error !== undefined) return live.error;
  const cwd = ctx.workingDirectory.get(live.session);
  const resolved = await resolveTargetDir(cwd, headOf, repo);
  if (resolved.error !== undefined) return resolved.error;
  const facts = await branchesOf(resolved.dir);
  if (facts.root === null) return { ok: false, message: "当前目录不是 Git 仓库" };
  const result = await git(ctx, facts.root, ["fetch", "--prune"], FETCH_TIMEOUT_MS);
  if (result.code !== 0) return { ok: false, message: gitFailure(result) };
  branchesOf.clear();
  headOf.clear();
  return { ok: true };
}

/**
 * Return a Session from a linked worktree back to its main checkout.
 * @returns `{ ok, path }`, or `{ ok: false, message }`.
 */
export async function exitWorktree(ctx, branchesOf, headOf, sessionId) {
  const live = liveSession(ctx, sessionId);
  if (live.error !== undefined) return live.error;
  const cwd = ctx.workingDirectory.get(live.session);
  branchesOf.invalidate?.(cwd);
  const facts = await branchesOf(cwd);
  const mainRoot = facts.worktrees[0]?.path ?? null;
  if (facts.root === null || mainRoot === null || mainRoot === facts.root) {
    return { ok: false, message: "当前不在独立工作树中" };
  }
  const refused = await maintained(live.agent, async (signal) => {
    const worktrees = ctx.get("worktrees");
    if (worktrees !== undefined && typeof worktrees.exit === "function") {
      try {
        await worktrees.exit(live.agent, signal);
        return;
      } catch (error) {
        if (error?.code !== "WORKTREE_NOT_ENTERED") throw error;
      }
    }
    await ctx.workingDirectory.set(live.agent, mainRoot, signal);
  });
  if (refused !== null) return refused;
  branchesOf.clear();
  headOf.clear();
  return { ok: true, path: mainRoot };
}

// ───────── session work target (deferred until first turn + prompt context) ─────────

/**
 * Format a Session's pinned Git target as runtime context for the model.
 * @param target - pinned target record or null.
 * @returns literal context paragraph (empty string when unset).
 */
export function formatTargetContext(target) {
  if (target == null) return "";
  const repoDesc = target.repoRel ? `${target.repo}（子仓库 ${target.repoRel}）` : target.repo;
  const branchDesc = target.ref ?? "分离头指针 (HEAD)";
  if (target.status === "failed") {
    return [
      `用户为本会话指定了 Git 工作目标（仓库: ${repoDesc}，分支: ${branchDesc}，目录: ${target.path ?? target.repo}），但自动切换/创建工作树失败：${target.error ?? "未知错误"}。`,
      "在修改任何文件前，请先向用户说明该失败原因并确认后续操作。",
    ].join("\n");
  }
  const kindLabel = target.kind === "worktree" || target.kind === "create" ? "独立工作树" : "仓库检出目录";
  return [
    `用户已显式指定本会话的 Git 工作目标：`,
    `- 目标仓库：${repoDesc}`,
    `- 目标分支：${branchDesc}`,
    `- ${kindLabel}：${target.path ?? target.repo}`,
    "请严格在该目标仓库、分支和目录上开展所有读取、修改与 Git 操作；除非用户明确要求，否则不要切换到其他分支或操作其他工作树。",
  ].join("\n");
}

/**
 * Validate and store a Session's Git work target (`branch`, `worktree`, or `create`).
 * Works even on a blank Session whose Agent is not loaded yet; actual checkout / worktree
 * creation runs right before the Session's first message enters its turn.
 */
export async function setSessionTarget(ctx, branchesOf, headOf, targets, body = {}) {
  const { sessionId, kind, repo = null, ref = null, path: wtPath = null, from = null } = body;
  if (typeof sessionId !== "string" || sessionId === "") {
    return { ok: false, message: "缺少会话标识" };
  }
  const session = ctx.sessions.get(sessionId);
  const effectiveCwd = typeof body.cwd === "string" && body.cwd !== ""
    ? body.cwd
    : (session !== undefined ? ctx.workingDirectory.get(session) : undefined);
  if (typeof effectiveCwd !== "string" || effectiveCwd === "") {
    return { ok: false, message: "缺少会话目录" };
  }
  const resolved = await resolveTargetDir(effectiveCwd, headOf, repo);
  if (resolved.error !== undefined) return resolved.error;
  branchesOf.invalidate?.(resolved.dir);
  const facts = await branchesOf(resolved.dir);
  if (facts.root === null) return { ok: false, message: "当前目录不是 Git 仓库" };
  const head = await headOf(effectiveCwd);
  const repoRel = head.repos?.find((item) => item.path === facts.root)?.rel ?? null;
  const mainRoot = facts.worktrees[0]?.path ?? facts.root;
  let next;

  if (kind === "worktree") {
    const wt = typeof wtPath === "string" && path.isAbsolute(wtPath)
      ? facts.worktrees.find((item) => item.path === wtPath) ?? null
      : null;
    if (wt === null) return { ok: false, message: "目标不是本仓库的工作树" };
    if (wt.prunable || wt.bare) return { ok: false, message: "该工作树不可进入" };
    next = {
      kind: "worktree",
      repo: mainRoot,
      repoRel,
      ref: wt.branch,
      path: wt.path,
      from: null,
      isRemote: false,
      cwd: effectiveCwd,
      status: wt.path === effectiveCwd ? "applied" : "pending",
      error: null,
      updatedAt: Date.now(),
    };
  } else if (kind === "branch") {
    const local = facts.local.find((branch) => branch.name === ref);
    const isRemote = local === undefined && facts.remote.some((branch) => branch.name === ref);
    if (local === undefined && !isRemote) return { ok: false, message: "目标不是本仓库的分支" };
    if (isRemote) {
      const slash = ref.indexOf("/");
      const localName = slash === -1 ? ref : ref.slice(slash + 1);
      if (facts.local.some((branch) => branch.name === localName)) {
        return { ok: false, message: `本地已存在分支 ${localName}，请直接选择该本地分支` };
      }
    }
    const otherWorktree = local !== undefined && local.worktree !== null && local.worktree !== facts.root;
    const targetPath = otherWorktree ? local.worktree : facts.root;
    const alreadyActive = otherWorktree
      ? local.worktree === effectiveCwd
      : (local !== undefined && local.worktree === facts.root);
    next = {
      kind: "branch",
      repo: facts.root,
      repoRel,
      ref,
      path: targetPath,
      from: null,
      isRemote,
      cwd: effectiveCwd,
      status: alreadyActive ? "applied" : "pending",
      error: null,
      updatedAt: Date.now(),
    };
  } else if (kind === "create") {
    const name = ref ?? body.name;
    if (typeof name !== "string" || name === "" || name.startsWith("/") || name.split("/").includes("..") || name.includes("\\")) {
      return { ok: false, message: "分支名无效" };
    }
    const base = fullRef(facts, from);
    if (base === undefined) return { ok: false, message: "基准不是本仓库的分支" };
    const check = await git(ctx, mainRoot, ["check-ref-format", "--branch", name]);
    if (check.code !== 0) return { ok: false, message: "分支名无效" };
    const matched = facts.local.find((branch) => branch.name === name);
    const targetPath = path.join(mainRoot, POOL_DIR, name);
    if (facts.worktrees.some((item) => item.path === targetPath)) return { ok: false, message: "同名工作树已存在" };
    if (matched !== undefined && matched.worktree !== null) return { ok: false, message: `分支 ${name} 已在工作树中检出` };
    next = {
      kind: "create",
      repo: mainRoot,
      repoRel,
      ref: name,
      path: targetPath,
      from,
      isRemote: false,
      cwd: effectiveCwd,
      status: "pending",
      error: null,
      updatedAt: Date.now(),
    };
  } else {
    return { ok: false, message: "不支持的目标类型" };
  }

  targets.set(sessionId, next);
  return { ok: true, target: next };
}

/**
 * Apply a `pending` target inside an Agent maintenance window right before the first turn starts.
 * Never throws: failures are recorded as `status: "failed"` so the prompt context warns the model.
 */
export async function applyPendingTarget(ctx, branchesOf, headOf, targets, agent, signal) {
  const sessionId = agent?.session?.id;
  if (!sessionId) return { ok: true, skipped: true };
  const target = targets.get(sessionId);
  if (target === undefined || target.status !== "pending") return { ok: true, skipped: true };

  let nextRef = target.ref;
  let nextPath = target.path;
  try {
    const cwd = ctx.workingDirectory.get(agent.session);
    branchesOf.invalidate?.(target.repo);
    const facts = await branchesOf(target.repo);
    if (facts.root === null) throw new Error("目标目录不再是 Git 仓库");
    const mainRoot = facts.worktrees[0]?.path ?? facts.root;
    const inside = insideCheckout(cwd, facts.root);

    if (target.kind === "worktree") {
      if (inside) await moveTo(ctx, agent, mainRoot, target.path, signal);
      else await ctx.workingDirectory.set(agent, target.path, signal);
    } else if (target.kind === "branch") {
      const local = facts.local.find((branch) => branch.name === target.ref);
      const isRemote = local === undefined && facts.remote.some((branch) => branch.name === target.ref);
      if (local === undefined && !isRemote) throw new Error("目标分支已不存在");
      if (local !== undefined && local.worktree !== null && local.worktree !== facts.root) {
        nextPath = local.worktree;
        if (inside) await moveTo(ctx, agent, mainRoot, local.worktree, signal);
        else await ctx.workingDirectory.set(agent, local.worktree, signal);
      } else if (local === undefined || local.worktree !== facts.root) {
        if (isRemote) {
          const slash = target.ref.indexOf("/");
          const localName = slash === -1 ? target.ref : target.ref.slice(slash + 1);
          if (facts.local.some((branch) => branch.name === localName)) {
            throw new Error(`本地已存在分支 ${localName}`);
          }
          const result = await git(ctx, facts.root, ["switch", "--track", target.ref]);
          if (result.code !== 0) throw new Error(gitFailure(result));
          nextRef = localName;
        } else {
          const result = await git(ctx, facts.root, ["switch", target.ref]);
          if (result.code !== 0) throw new Error(gitFailure(result));
        }
      }
    } else if (target.kind === "create") {
      const base = fullRef(facts, target.from);
      if (base === undefined) throw new Error("基准分支已不存在");
      const matched = facts.local.find((branch) => branch.name === target.ref);
      const exists = matched !== undefined;
      const pool = path.join(mainRoot, POOL_DIR);
      const wtTarget = path.join(pool, target.ref);
      nextPath = wtTarget;
      if (facts.worktrees.some((item) => item.path === wtTarget)) {
        if (inside) await moveTo(ctx, agent, mainRoot, wtTarget, signal);
        else await ctx.workingDirectory.set(agent, wtTarget, signal);
      } else {
        if (exists && matched.worktree !== null) throw new Error(`分支 ${target.ref} 已在工作树中检出`);
        if (!exists && inside) {
          const worktrees = ctx.get("worktrees");
          if (worktrees === undefined) throw new Error("worktree 服务未挂载");
          await worktrees.create(agent, { name: target.ref, ...(base === null ? {} : { from: base }) }, signal);
        } else {
          await mkdir(pool, { recursive: true });
          await writeFile(path.join(pool, ".gitignore"), "*\n", { flag: "wx" }).catch(() => {});
          const args = exists
            ? ["worktree", "add", "--", wtTarget, target.ref]
            : base === null
              ? ["worktree", "add", "-b", target.ref, "--", wtTarget]
              : ["worktree", "add", "-b", target.ref, "--", wtTarget, base];
          const added = await git(ctx, mainRoot, args);
          if (added.code !== 0) throw new Error(gitFailure(added));
          await ctx.workingDirectory.set(agent, wtTarget, signal);
        }
      }
    }

    const updated = {
      ...target,
      ref: nextRef,
      path: nextPath,
      isRemote: false,
      status: "applied",
      error: null,
      updatedAt: Date.now(),
    };
    targets.set(sessionId, updated);
    branchesOf.clear();
    headOf.clear();
    return { ok: true, target: updated };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failed = { ...target, status: "failed", error: message, updatedAt: Date.now() };
    targets.set(sessionId, failed);
    return { ok: false, message, target: failed };
  }
}

// ───────── routes ─────────

function json(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > 64_000) {
        settled = true;
        req.destroy();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

export function apply(ctx) {
  const discoverMemo = memoize((dir) => discoverRepos(ctx, dir), DISCOVER_CACHE_MS, 100);
  const headOf = memoize((dir) => checkoutFacts(ctx, dir, discoverMemo));
  const branchesOf = memoize((dir) => branchFacts(ctx, dir));
  const invalidateAll = () => {
    branchesOf.clear();
    headOf.clear();
    discoverMemo.clear();
  };
  const withClear = {
    invalidate: (dir) => branchesOf.invalidate(dir),
    clear: invalidateAll,
  };
  const headWithClear = Object.assign((dir) => headOf(dir), {
    invalidate: (dir) => { headOf.invalidate(dir); discoverMemo.invalidate(dir); },
    clear: invalidateAll,
  });
  const branchesWithClear = Object.assign((dir) => branchesOf(dir), withClear);
  const targets = new Map();
  const holding = new Set();

  const syncTarget = (sessionId, patch) => {
    const existing = targets.get(sessionId);
    if (existing === undefined) return;
    targets.set(sessionId, { ...existing, ...patch, status: "applied", error: null, updatedAt: Date.now() });
  };

  if (typeof ctx.on === "function") {
    ctx.effect(() => ctx.on("agent/inbox/inserted", ({ agent, message }) => {
      if (!agent?.inbox?.nextTurn?.some((queued) => queued.id === message.id)) return;
      const sessionId = agent.session?.id;
      if (!sessionId || holding.has(sessionId)) return;
      const target = targets.get(sessionId);
      if (target === undefined || target.status !== "pending") return;
      holding.add(sessionId);
      try {
        const task = agent.runMaintenance(async (signal) => {
          await Promise.resolve();
          try {
            await applyPendingTarget(ctx, branchesWithClear, headWithClear, targets, agent, signal);
          } finally {
            holding.delete(sessionId);
          }
        });
        void Promise.resolve(task).catch(() => { holding.delete(sessionId); });
      } catch {
        holding.delete(sessionId);
      }
    }), "idea-git-tool: hold target");

    ctx.effect(() => ctx.on("session/disposed", (session) => {
      if (session?.id) {
        targets.delete(session.id);
        holding.delete(session.id);
      }
    }), "idea-git-tool: dispose target");
  }

  if (typeof ctx.inject === "function") {
    ctx.inject(["systemPrompt"], (scope) => {
      scope.effect(() => scope.systemPrompt.context({
        name: "idea-git-tool:target",
        order: 250,
        interpolate: false,
        required: true,
        text: (context) => {
          const session = context?.session ?? context?.agent?.session;
          if (!session?.id) return "";
          return formatTargetContext(targets.get(session.id) ?? null);
        },
      }), "idea-git-tool: target context");
    });
  }

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      const cwd = url.searchParams.get("cwd") ?? undefined;
      const repo = url.searchParams.get("repo") ?? undefined;

      if (req.method === "GET" && pathname === `${PREFIX}/checkout`) {
        if (url.searchParams.get("fresh") === "1" && cwd !== undefined) headWithClear.invalidate(cwd);
        json(res, 200, { ok: true, ...(cwd === undefined ? { root: null, branch: null, repos: [] } : await headOf(cwd)) });
        return;
      }
      if (req.method === "GET" && pathname === `${PREFIX}/branches`) {
        if (cwd === undefined) {
          json(res, 400, { ok: false, message: "cwd is required" });
          return;
        }
        if (url.searchParams.get("fresh") === "1") {
          headWithClear.invalidate(cwd);
          branchesOf.invalidate(cwd);
          if (repo !== undefined) {
            headWithClear.invalidate(repo);
            branchesOf.invalidate(repo);
          }
        }
        const resolved = await resolveTargetDir(cwd, headOf, repo);
        if (resolved.error !== undefined) {
          json(res, 200, resolved.error);
          return;
        }
        const head = await headOf(cwd);
        if (head.root === null && resolved.dir === cwd) {
          json(res, 200, { ok: true, ...NO_BRANCHES, repos: head.repos });
          return;
        }
        const facts = await branchesOf(resolved.dir);
        json(res, 200, { ok: true, ...facts, repos: head.repos ?? [] });
        return;
      }
      if (req.method === "GET" && pathname === `${PREFIX}/log`) {
        if (cwd === undefined) {
          json(res, 400, { ok: false, message: "cwd is required" });
          return;
        }
        const resolved = await resolveTargetDir(cwd, headOf, repo);
        if (resolved.error !== undefined) {
          json(res, 200, resolved.error);
          return;
        }
        const all = url.searchParams.get("all") === "1";
        const limit = url.searchParams.get("limit");
        const skip = url.searchParams.get("skip");
        json(res, 200, { ok: true, ...(await logFacts(ctx, resolved.dir, { all, limit, skip })) });
        return;
      }

      if (req.method === "GET" && pathname === `${PREFIX}/target`) {
        const sessionId = url.searchParams.get("sessionId") ?? "";
        json(res, 200, { ok: true, target: sessionId ? (targets.get(sessionId) ?? null) : null });
        return;
      }
      if (req.method === "DELETE" && pathname === `${PREFIX}/target`) {
        const sessionId = url.searchParams.get("sessionId") ?? "";
        if (sessionId) targets.delete(sessionId);
        json(res, 200, { ok: true });
        return;
      }

      const post = (action) => async () => {
        const body = JSON.parse((await readBody(req)) || "{}");
        json(res, 200, await action(body));
      };
      if (req.method === "POST" && pathname === `${PREFIX}/checkout/batch`) {
        return await post(async (body) => {
          const raw = Array.isArray(body.cwds) ? body.cwds : [];
          const unique = [...new Set(raw.filter((item) => typeof item === "string" && item !== ""))].slice(0, 100);
          const fresh = body.fresh === true;
          const entries = await Promise.all(unique.map(async (dir) => {
            if (fresh) headWithClear.invalidate(dir);
            return [dir, await headOf(dir)];
          }));
          return { ok: true, results: Object.fromEntries(entries) };
        })();
      }
      if (req.method === "POST" && pathname === `${PREFIX}/target`) {
        return await post((body) => setSessionTarget(ctx, branchesWithClear, headWithClear, targets, body))();
      }
      if (req.method === "POST" && pathname === `${PREFIX}/target/clear`) {
        return await post((body) => {
          if (typeof body.sessionId === "string" && body.sessionId !== "") targets.delete(body.sessionId);
          return { ok: true };
        })();
      }
      if (req.method === "POST" && pathname === `${PREFIX}/enter`) {
        return await post(async (body) => {
          const result = await enter(ctx, branchesWithClear, body.sessionId, body.path, body.repo ?? null, headWithClear);
          if (result.ok) syncTarget(body.sessionId, { kind: "worktree", path: result.path });
          return result;
        })();
      }
      if (req.method === "POST" && pathname === `${PREFIX}/switch`) {
        return await post(async (body) => {
          const result = await switchRef(ctx, branchesWithClear, headWithClear, body.sessionId, body.ref, body.repo ?? null);
          if (result.ok) {
            const localName = result.ref.includes("/") && targets.get(body.sessionId)?.isRemote ? result.ref.slice(result.ref.indexOf("/") + 1) : result.ref;
            syncTarget(body.sessionId, { kind: "branch", ref: localName, isRemote: false });
          }
          return result;
        })();
      }
      if (req.method === "POST" && pathname === `${PREFIX}/create`) {
        return await post(async (body) => {
          const result = await create(ctx, branchesWithClear, headWithClear, body.sessionId, body.from ?? null, body.name, body.repo ?? null);
          if (result.ok) syncTarget(body.sessionId, { kind: "worktree", ref: body.name, path: result.path });
          return result;
        })();
      }
      if (req.method === "POST" && pathname === `${PREFIX}/remove`) return await post((body) => remove(ctx, branchesWithClear, headWithClear, body.sessionId, body.path, body.repo ?? null))();
      if (req.method === "POST" && pathname === `${PREFIX}/fetch`) return await post((body) => fetchRemote(ctx, branchesWithClear, headWithClear, body.sessionId, body.repo ?? null))();
      if (req.method === "POST" && pathname === `${PREFIX}/exit`) {
        return await post(async (body) => {
          const result = await exitWorktree(ctx, branchesWithClear, headWithClear, body.sessionId);
          if (result.ok && typeof body.sessionId === "string") targets.delete(body.sessionId);
          return result;
        })();
      }

      json(res, 404, { ok: false, message: "not found" });
    } catch (error) {
      json(res, 200, { ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  };
  ctx.effect(() => ctx.webServer.register({ kind: "prefix", path: PREFIX, handler }), "idea-git-tool: routes");
}
