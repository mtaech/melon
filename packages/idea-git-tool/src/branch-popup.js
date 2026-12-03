/**
 * The branches popup for one Session (IDEA's branch popup, mapped onto Sessions), the
 * new-worktree dialog it and the Worktrees page share, and that right-sidebar page.
 * Supports both single-repository checkouts and parent folders containing nested Git repositories.
 */
import React from "react";
import {
  Button, IconBranch, IconCheck, IconChevronLeft, IconChevronRight, IconClock, IconClose, IconDownload, IconFolder,
  IconGlobe, IconLoading, IconPlus, IconRefresh, IconSearch, IconTrash, IconWarning, IconWorktree, Input, Menu,
  Modal, Tip, basename, getJson, h, postJson, recent, selectSessionDirectory, shortPath, splitRemote, store,
  useEffect, useId, useMemo, useRef, useState, worktreeSubtitle,
} from "./shared.js";
import { CommitLog } from "./commit-log.js";
import { graphRows } from "./lanes.js";

/** Split a row id: `wt:<path>`, `repo:<path>`, or `<lb|rb>:<branch>:<action>`. */
export function parseId(id) {
  const [kind, ...rest] = id.split(":");
  const action = kind === "wt" || kind === "repo" ? undefined : rest.pop();
  return { kind, name: rest.join(":"), action };
}

/** Render a branch or remote ref name, dimming the `<remote>/` prefix when `remote` is true. */
function RefName({ name, remote = false }) {
  if (!remote) return h("span", { className: "bt-ref-leaf" }, name);
  const parts = splitRemote(name);
  return h(React.Fragment, null,
    parts.prefix !== "" && h("span", { className: "bt-ref-prefix" }, parts.prefix),
    h("span", { className: "bt-ref-leaf" }, parts.name));
}

/** Inline pill badge for current/worktree/warn/synced status markers. */
function TagChip({ text, tone = "neutral" }) {
  return h("span", { className: "bt-tag", "data-tone": tone }, text);
}

/** `↑7 ↓2` ahead/behind pills; optional synced pill when level with upstream. */
function AheadBehindBadges({ ahead, behind, showSynced = false }) {
  const up = ahead !== null && ahead > 0;
  const down = behind !== null && behind > 0;
  if (!up && !down) {
    return showSynced && ahead === 0 && behind === 0 ? h(TagChip, { text: "已同步", tone: "synced" }) : null;
  }
  return h("span", { className: "bt-deltas", "aria-label": aheadBehind(ahead ?? 0, behind ?? 0) ?? undefined },
    up && h("span", { className: "bt-delta bt-delta-ahead", title: `领先远端 ${ahead} 个提交` }, `↑${ahead}`),
    down && h("span", { className: "bt-delta bt-delta-behind", title: `落后远端 ${behind} 个提交` }, `↓${behind}`));
}

const menuRow = (main, meta) => h("span", { className: "bt-row" },
  h("span", { className: "bt-row-main" }, main),
  meta != null && h("span", { className: "bt-row-meta" }, meta));

const branchIcon = IconBranch && h(IconBranch, { size: 14 });
const worktreeIcon = (IconWorktree ?? IconFolder) && h(IconWorktree ?? IconFolder, { size: 14 });
const remoteIcon = (IconGlobe ?? IconBranch) && h(IconGlobe ?? IconBranch, { size: 14 });
const recentIcon = (IconClock ?? IconBranch) && h(IconClock ?? IconBranch, { size: 14 });
const folderIcon = IconFolder && h(IconFolder, { size: 14 });

const branchesUrl = (cwd, repo, fresh = false) =>
  `/branches?cwd=${encodeURIComponent(cwd)}${repo ? `&repo=${encodeURIComponent(repo)}` : ""}${fresh ? "&fresh=1" : ""}`;

/**
 * The popup: current branch with ahead/behind, recent branches, the checkout's other
 * worktrees, local branches (switch, or enter the worktree that has one checked out),
 * remote branches (track as a new local branch), and "新建工作树…" in the footer.
 * When `cwd` is a non-Git parent directory holding nested Git repos, lets the user pick a repo first.
 */
export function BranchPopup({ open, onClose, sessionId, cwd, notify, anchor = null, anchorPoint, contextual = false, initialRepo = null, mode = "immediate", target = null, onTargetChange = null }) {
  const [selectedRepo, setSelectedRepo] = useState(initialRepo);
  const [facts, setFacts] = useState(null);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createFrom, setCreateFrom] = useState(null);
  const reloadAbortRef = useRef(null);
  const isTargetMode = mode === "target";

  const reload = async (repo = selectedRepo) => {
    reloadAbortRef.current?.abort();
    const ac = new AbortController();
    reloadAbortRef.current = ac;
    try {
      const value = await getJson(branchesUrl(cwd, repo), { signal: ac.signal });
      if (ac.signal.aborted) return;
      if (value.ok !== true) { setError(value.message); return; }
      if (value.root === null && repo == null && value.repos?.length === 1) {
        const only = value.repos[0].path;
        setSelectedRepo(only);
        const sub = await getJson(branchesUrl(cwd, only), { signal: ac.signal });
        if (ac.signal.aborted) return;
        if (sub.ok === true) { setFacts(sub); setError(null); } else setError(sub.message);
        return;
      }
      setFacts(value);
      setError(null);
    } catch (err) {
      if (err?.name === "AbortError" || ac.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (open && cwd !== undefined) {
      setSelectedRepo(initialRepo);
      setFacts(null);
      setError(null);
      void reload(initialRepo);
    }
    if (!open) {
      reloadAbortRef.current?.abort();
      setQuery("");
      setSelectedRepo(initialRepo);
    }
    return () => { reloadAbortRef.current?.abort(); };
  }, [open, cwd, initialRepo]);

  if (Menu === undefined || cwd === undefined) return null;
  const close = () => { onClose(); };
  const repoParam = selectedRepo ? { repo: selectedRepo } : {};

  /** Run one Host request; failures toast, successes refresh the row badges and this popup. */
  const run = async (request) => {
    setBusy(true);
    try {
      const result = await request();
      if (result.ok !== true) notify(result.message);
      else { store.refresh(true); void reload(); }
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onSelect = (id) => {
    if (id === "__new") { setCreateFrom(null); setCreating(true); return; }
    if (id === "__clear_target") {
      void run(async () => {
        const res = await postJson("/target/clear", { sessionId });
        if (res.ok === true) {
          onTargetChange?.(null);
          notify("已取消指定工作目标");
          close();
        }
        return res;
      });
      return;
    }
    if (id === "__back_repos") {
      setSelectedRepo(null);
      setQuery("");
      setFacts(null);
      void reload(null);
      return;
    }
    if (id === "__current") return;
    const { kind, name, action } = parseId(id);
    if (kind === "repo") {
      setSelectedRepo(name);
      setQuery("");
      setFacts(null);
      void reload(name);
      return;
    }
    if (isTargetMode) {
      if (kind === "wt") {
        return void run(async () => {
          const res = await postJson("/target", { sessionId, cwd, kind: "worktree", path: name, ...repoParam });
          if (res.ok === true) {
            onTargetChange?.(res.target);
            notify(res.target.status === "applied" ? `已锁定工作树 ${basename(name)}` : `已指定工作树 ${basename(name)}（发送首条消息时生效）`);
            close();
          }
          return res;
        });
      }
      if (action === "new") { setCreateFrom(name); setCreating(true); return; }
      if (action === "checkout" || action === "enter" || action === "target") {
        return void run(async () => {
          const res = await postJson("/target", { sessionId, cwd, kind: "branch", ref: name, ...repoParam });
          if (res.ok === true) {
            onTargetChange?.(res.target);
            notify(res.target.status === "applied" ? `已锁定分支 ${name}` : `已指定分支 ${name}（发送首条消息时生效）`);
            close();
          }
          return res;
        });
      }
      return;
    }
    if (kind === "wt") return void run(() => postJson("/enter", { sessionId, path: name, ...repoParam }));
    if (action === "new") { setCreateFrom(name); setCreating(true); return; }
    if (action === "checkout") return void run(() => postJson("/switch", { sessionId, ref: name, ...repoParam }).then((r) => r.ok && facts !== null ? (recent.push(facts.root, name), r) : r));
    if (action === "enter") {
      const worktree = facts?.local.find((branch) => branch.name === name)?.worktree;
      if (worktree !== undefined && worktree !== null) void run(() => postJson("/enter", { sessionId, path: worktree, ...repoParam }));
    }
  };

  const needle = query.trim().toLowerCase();
  const hit = (text) => needle === "" || text.toLowerCase().includes(needle);
  const repos = facts?.repos ?? [];
  const pickingRepo = facts !== null && facts.root === null;

  const items = [];
  if (facts === null) {
    items.push({
      id: "__loading",
      icon: error !== null
        ? IconWarning && h(IconWarning, { size: 14 })
        : IconLoading && h(IconLoading, { size: 14, className: "bt-spin" }),
      label: error !== null ? h("span", { className: "bt-menu-error" }, error) : "正在读取分支…",
      disabled: true,
    });
  } else if (pickingRepo) {
    const matchedRepos = repos.filter((repo) => hit(`${repo.rel} ${repo.branch ?? ""}`));
    if (repos.length === 0) {
      items.push({ id: "__empty", icon: IconWarning && h(IconWarning, { size: 14 }), label: "未发现 Git 仓库", disabled: true });
    } else if (matchedRepos.length > 0) {
      items.push({ type: "label", id: "l-repos", text: `子仓库 (${matchedRepos.length})` });
      for (const repo of matchedRepos) {
        items.push({
          id: `repo:${repo.path}`,
          icon: folderIcon ?? branchIcon,
          disabled: busy,
          label: menuRow(
            h(RefName, { name: repo.rel }),
            h(TagChip, { text: repo.branch ?? "HEAD", tone: repo.branch === null ? "warn" : "neutral" }),
          ),
        });
      }
    }
  } else {
    const root = facts.root;
    const mainRoot = facts.worktrees[0]?.path ?? root;
    const local = facts.local ?? [];
    const activeRepoRel = repos.find((r) => r.path === root)?.rel ?? basename(root);

    if (isTargetMode && target !== null && needle === "") {
      const targetDesc = target.kind === "create"
        ? `新建工作树: ${target.ref}`
        : target.kind === "worktree"
          ? `工作树: ${target.ref ?? basename(target.path)}`
          : `分支: ${target.ref}`;
      const statusText = target.status === "failed" ? "失败" : target.status === "applied" ? "已锁定" : "待生效";
      const statusTone = target.status === "failed" ? "warn" : target.status === "applied" ? "current" : "worktree";
      items.push({ type: "label", id: "l-target", text: "当前工作目标" });
      items.push({
        id: "__clear_target",
        icon: IconClose && h(IconClose, { size: 14 }),
        disabled: busy,
        label: menuRow(
          h("span", null, `取消指定（${targetDesc}）`),
          h(TagChip, { text: statusText, tone: statusTone }),
        ),
      });
    }

    if (selectedRepo !== null && repos.length > 1) {
      items.push({
        id: "__back_repos",
        icon: IconChevronLeft && h(IconChevronLeft, { size: 14 }),
        disabled: busy,
        label: menuRow(h("span", { className: "bt-back-label" }, "切换仓库"), h("span", { className: "bt-row-path" }, activeRepoRel)),
      });
    } else if (selectedRepo !== null && repos.length === 1 && needle === "") {
      items.push({ type: "label", id: "l-subrepo", text: `子仓库 · ${activeRepoRel}` });
    }

    const localRow = (branch, icon = branchIcon) => {
      const inOtherWorktree = branch.worktree !== null && branch.worktree !== root;
      return {
        id: `lb:${branch.name}`, icon, disabled: busy,
        label: menuRow(
          h(RefName, { name: branch.name }),
          inOtherWorktree
            ? h(TagChip, { text: `工作树 · ${basename(branch.worktree)}`, tone: "worktree" })
            : branch.upstream === null ? null : h("span", { className: "bt-row-path" }, `→ ${branch.upstream}`),
        ),
        submenu: [
          inOtherWorktree
            ? { id: `lb:${branch.name}:enter`, icon: folderIcon, label: isTargetMode ? `在工作树 ${basename(branch.worktree)} 中工作` : `进入工作树 ${basename(branch.worktree)}` }
            : { id: `lb:${branch.name}:checkout`, icon: IconCheck && h(IconCheck, { size: 14 }), label: isTargetMode ? "在此分支工作" : "切换到此分支" },
          { id: `lb:${branch.name}:new`, icon: IconPlus && h(IconPlus, { size: 14 }), label: "基于此分支新建工作树…" },
        ],
      };
    };

    if (facts.branch != null && hit(facts.branch)) {
      if (items.length > 0 && items[items.length - 1].type !== "label") items.push({ type: "separator", id: "sep-cur" });
      items.push({
        id: "__current",
        icon: IconBranch && h("span", { className: "bt-icon-accent" }, h(IconBranch, { size: 14 })),
        disabled: busy,
        label: menuRow(
          h(RefName, { name: facts.branch }),
          h(React.Fragment, null,
            h(AheadBehindBadges, { ahead: facts.ahead, behind: facts.behind }),
            h(TagChip, { text: "当前", tone: "current" })),
        ),
        submenu: [
          ...(isTargetMode ? [{ id: `lb:${facts.branch}:target`, icon: IconCheck && h(IconCheck, { size: 14 }), label: "锁定在此分支工作" }] : []),
          { id: `lb:${facts.branch}:new`, icon: IconPlus && h(IconPlus, { size: 14 }), label: "基于当前分支新建工作树…" },
        ],
      });
    } else if (facts.branch === null && hit("HEAD 分离头指针")) {
      if (items.length > 0 && items[items.length - 1].type !== "label") items.push({ type: "separator", id: "sep-cur" });
      items.push({
        id: "__current",
        icon: branchIcon,
        disabled: busy,
        label: menuRow(h(RefName, { name: "HEAD" }), h(TagChip, { text: "分离头指针", tone: "warn" })),
        submenu: [{ id: "__new", icon: IconPlus && h(IconPlus, { size: 14 }), label: "基于当前 HEAD 新建工作树…" }],
      });
    }

    const section = (id, text, rows) => {
      if (rows.length === 0) return;
      if (items.length > 0) items.push({ type: "separator", id: `sep-${id}` });
      items.push({ type: "label", id, text }, ...rows);
    };
    section("l-recent", "最近", recent.load(root).filter((name) => name !== facts.branch)
      .map((name) => local.find((branch) => branch.name === name)).filter((branch) => branch !== undefined && hit(branch.name))
      .map((branch) => localRow(branch, recentIcon)));
    section("l-wt", "工作树", (facts.worktrees ?? []).filter((wt) => wt.path !== root && !wt.prunable && !wt.bare && hit(`${wt.branch ?? ""} ${wt.name} ${wt.path}`))
      .map((wt) => ({
        id: `wt:${wt.path}`, icon: worktreeIcon, disabled: busy,
        label: menuRow(
          h(RefName, { name: wt.branch ?? wt.name }),
          h(React.Fragment, null,
            wt.branch === null && h(TagChip, { text: "分离", tone: "warn" }),
            wt.path === mainRoot && h(TagChip, { text: "主检出", tone: "neutral" }),
            h("span", { className: "bt-row-path" }, worktreeSubtitle(wt, mainRoot))),
        ),
      })));
    section("l-local", "本地分支", local.filter((branch) => branch.name !== facts.branch && hit(branch.name)).map((branch) => localRow(branch)));
    section("l-remote", "远端分支", (facts.remote ?? []).filter((branch) => hit(branch.name)).map((branch) => ({
      id: `rb:${branch.name}`, icon: remoteIcon, disabled: busy,
      label: menuRow(h(RefName, { name: branch.name, remote: true }), null),
      submenu: [
        { id: `rb:${branch.name}:checkout`, icon: IconCheck && h(IconCheck, { size: 14 }), label: isTargetMode ? "检出并在此分支工作" : "检出为新分支" },
        { id: `rb:${branch.name}:new`, icon: IconPlus && h(IconPlus, { size: 14 }), label: "基于此分支新建工作树…" },
      ],
    })));
  }

  return h(React.Fragment, null,
    h(Menu, {
      open, onClose: close, anchor, anchorPoint, contextual, portal: true, side: "bottom", align: "end", dense: true,
      listClassName: "bt-menu", maxVisibleRows: 12,
      search: {
        label: pickingRepo ? "搜索子仓库…" : "搜索分支或工作树…",
        clearLabel: "清除搜索",
        emptyMessage: pickingRepo ? "没有匹配的子仓库" : "没有匹配的分支或工作树",
        value: query, onChange: setQuery, skipAutoFocusOnTouch: true,
      },
      items,
      footer: facts !== null && facts.root !== null
        ? [{ id: "__new", icon: IconPlus && h(IconPlus, { size: 14 }), label: "新建工作树…", disabled: busy }]
        : undefined,
      onSelect,
    }),
    creating && facts !== null && facts.root !== null && h(NewWorktreeDialog, {
      from: createFrom, local: facts.local, remote: facts.remote, sessionId, cwd, repo: selectedRepo, mode,
      close: () => setCreating(false),
      onCreated: () => { setCreating(false); store.refresh(true); void reload(); },
      onTargeted: (nextTarget) => {
        setCreating(false);
        onTargetChange?.(nextTarget);
        notify(`已指定新建工作树 ${nextTarget.ref}（发送首条消息时创建并进入）`);
        close();
      },
    }));
}

/**
 * IDEA's New Working Tree dialog: one branch-name field. A name that already exists
 * checks that branch out into the new worktree; otherwise a new branch is created
 * from `from` (a listed branch) or HEAD, and the Session moves there either way.
 */
export function NewWorktreeDialog({ from, local, remote = [], sessionId, cwd, repo = null, mode = "immediate", close, onCreated, onTargeted }) {
  const isRemoteFrom = from !== null && remote.some((branch) => branch.name === from);
  const [value, setValue] = useState(isRemoteFrom ? splitRemote(from).name : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const inputId = useId();
  const msgId = useId();
  const isTargetMode = mode === "target";
  const matchedLocal = local.find((branch) => branch.name === value);
  const exists = matchedLocal !== undefined;
  const checkedOutElsewhere = matchedLocal?.worktree != null;
  const base = from ?? "当前 HEAD";
  const hint = value === ""
    ? (isTargetMode ? `将在发送首条消息时基于 ${base} 创建新工作树` : `将基于 ${base} 创建新工作树`)
    : checkedOutElsewhere
      ? `分支 ${value} 已在工作树中检出，请换一个名称`
      : exists
        ? (isTargetMode ? `将在发送首条消息时检出已有分支 ${value} 到新工作树` : `将检出已有分支 ${value} 到新工作树`)
        : (isTargetMode ? `将在发送首条消息时基于 ${base} 创建新分支 ${value} 与工作树` : `将基于 ${base} 创建新分支 ${value}`);
  const invalid = error !== null || checkedOutElsewhere;
  const send = async () => {
    if (value === "" || busy || checkedOutElsewhere) return;
    setBusy(true);
    try {
      if (isTargetMode) {
        const result = await postJson("/target", { sessionId, cwd, kind: "create", from, ref: value, ...(repo ? { repo } : {}) });
        if (result.ok === true) onTargeted?.(result.target); else setError(result.message);
      } else {
        const result = await postJson("/create", { sessionId, from, name: value, ...(repo ? { repo } : {}) });
        if (result.ok === true) onCreated(); else setError(result.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return h(Modal, { open: true, onClose: close, title: isTargetMode ? "指定新建工作树" : "新建工作树", closeLabel: "关闭", footer: [
    h(Button, { variant: "outline", disabled: busy, onClick: close }, "取消"),
    h(Button, { variant: "primary", disabled: busy || value === "" || checkedOutElsewhere, onClick: send },
      busy ? (isTargetMode ? "提交中…" : "创建中…") : (isTargetMode ? "指定" : "创建")),
  ] },
    h("div", { className: "bt-dialog" },
      h("div", { className: "bt-dialog-base" },
        h("span", { className: "bt-dialog-base-label" }, "基于"),
        h("span", { className: "bt-dialog-base-ref", title: base },
          IconBranch && h(IconBranch, { size: 12 }),
          h("span", null, base))),
      h("label", { htmlFor: inputId }, "分支名称"),
      h(Input, {
        id: inputId, value, className: invalid ? "bt-input bt-input-invalid" : "bt-input",
        placeholder: "例如：feat/login", "data-modal-autofocus": "", spellCheck: false, autoCapitalize: "off", autoComplete: "off",
        "aria-invalid": invalid, "aria-describedby": msgId,
        onChange: (event) => { setValue(event.target.value); setError(null); },
        onKeyDown: (event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } },
      }),
      h("p", { id: msgId, className: invalid ? "bt-dialog-msg bt-error" : "bt-dialog-msg", role: invalid ? "alert" : undefined }, error ?? hint)));
}

/** Confirmation modal before removing a worktree, styled with DSH's warning header tone. */
function ConfirmDialog({ worktree, busy, onCancel, onConfirm }) {
  return h(Modal, {
    open: true, onClose: onCancel, title: "删除工作树", tone: "warning", closeLabel: "关闭",
    footer: [
      h(Button, { variant: "outline", disabled: busy, onClick: onCancel }, "取消"),
      h(Button, { variant: "primary", className: "bt-btn-danger", disabled: busy, onClick: onConfirm }, busy ? "删除中…" : "删除"),
    ],
  },
    h("div", { className: "bt-dialog" },
      h("p", { className: "bt-confirm-lead" }, "确定要删除以下工作树吗？"),
      h("div", { className: "bt-confirm-card" },
        h("div", { className: "bt-confirm-title" },
          worktreeIcon,
          h("span", null, worktree.name),
          worktree.branch !== null && h(TagChip, { text: worktree.branch, tone: "neutral" })),
        h("span", { className: "bt-confirm-path" }, shortPath(worktree.path))),
      h("p", { className: "bt-confirm-note" }, "存在未提交改动时，Git 会拒绝删除以保护本地修改。")));
}

/** `↑7 ↓2`, dropping a zero side; null when the branch is level with its upstream. */
export const aheadBehind = (ahead, behind) => [ahead > 0 ? `↑${ahead}` : null, behind > 0 ? `↓${behind}` : null].filter((part) => part !== null).join(" ") || null;

/** Collapsible section inside the right-sidebar Git tab. */
function SectionGroup({ title, count, total, open, onToggle, children, hideEmpty = true }) {
  if (hideEmpty && (total === 0 || count === 0)) return null;
  return h("div", { className: "bt-tab-sec-group" },
    h("button", { type: "button", className: "bt-sec-btn", "aria-expanded": open, onClick: onToggle },
      IconChevronRight && h(IconChevronRight, { size: 12, className: "bt-sec-chevron" }),
      h("span", null, title),
      count !== null && h("span", { className: "bt-sec-count" }, total !== null && count !== total ? `${count}/${total}` : String(count))),
    open && h("div", { className: "bt-tab-list" }, children));
}

/**
 * The right-sidebar "Git" page, as IDEA's Git tool window lists a repository: sub-repository
 * switcher when `cwd` is a non-Git parent folder, current checkout summary card, inline filter,
 * collapsible branches / remote / worktrees groups (with hover actions), and a default-collapsed
 * commit graph section at the bottom.
 */
export function GitTab({ sessionId, useProjection, useSessions, notify }) {
  // The pane slot may come without the projection hook; the list snapshot then answers alone.
  const projected = typeof useProjection === "function" ? useProjection("workingDirectory") : undefined;
  const listed = useSessions((state) => selectSessionDirectory(state, sessionId));
  const cwd = projected ?? listed;
  const [selectedRepo, setSelectedRepo] = useState(null);
  const [facts, setFacts] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState({ commits: true });
  const [log, setLog] = useState(null);
  const [logAll, setLogAll] = useState(false);
  const [logHasMore, setLogHasMore] = useState(false);
  const [logLoadingMore, setLogLoadingMore] = useState(false);
  const [dialog, setDialog] = useState(null);
  const [sessionTarget, setSessionTarget] = useState(null);
  const reloadAbortRef = useRef(null);
  const logAbortRef = useRef(null);

  const loadLog = async (repo = selectedRepo, { all = logAll, append = false } = {}) => {
    if (cwd === undefined) return;
    logAbortRef.current?.abort();
    const ac = new AbortController();
    logAbortRef.current = ac;
    if (append) setLogLoadingMore(true);
    try {
      const skip = append && Array.isArray(log) ? log.length : 0;
      const value = await getJson(
        `/log?cwd=${encodeURIComponent(cwd)}${repo ? `&repo=${encodeURIComponent(repo)}` : ""}&all=${all ? "1" : "0"}&skip=${skip}`,
        { signal: ac.signal },
      );
      if (ac.signal.aborted) return;
      const next = value.ok === true ? (value.commits ?? []) : [];
      setLog((prev) => (append && Array.isArray(prev) ? [...prev, ...next] : next));
      setLogHasMore(value.ok === true && value.hasMore === true);
    } catch (err) {
      if (err?.name === "AbortError" || ac.signal.aborted) return;
      if (!append) { setLog([]); setLogHasMore(false); }
    } finally {
      if (append) setLogLoadingMore(false);
    }
  };

  const reload = async (fresh = false, repo = selectedRepo) => {
    if (cwd === undefined) return;
    reloadAbortRef.current?.abort();
    const ac = new AbortController();
    reloadAbortRef.current = ac;
    if (fresh) setRefreshing(true);
    try {
      const [first, targetRes] = await Promise.all([
        getJson(branchesUrl(cwd, repo, fresh), { signal: ac.signal }),
        getJson(`/target?sessionId=${encodeURIComponent(sessionId)}`, { signal: ac.signal }).catch(() => null),
      ]);
      if (ac.signal.aborted) return;
      if (targetRes !== null) setSessionTarget(targetRes.ok === true ? targetRes.target : null);
      if (first.ok === true && first.root === null && repo == null && first.repos?.length > 0) {
        const nextRepo = first.repos[0].path;
        setSelectedRepo(nextRepo);
        const requests = [getJson(branchesUrl(cwd, nextRepo, fresh), { signal: ac.signal })];
        if (collapsed.commits !== true) {
          requests.push(getJson(`/log?cwd=${encodeURIComponent(cwd)}&repo=${encodeURIComponent(nextRepo)}&all=${logAll ? "1" : "0"}`, { signal: ac.signal }));
        }
        const [sub, logValue] = await Promise.all(requests);
        if (ac.signal.aborted) return;
        setFacts(sub.ok === true ? sub : first);
        if (logValue !== undefined) {
          setLog(logValue.ok === true ? (logValue.commits ?? []) : []);
          setLogHasMore(logValue.ok === true && logValue.hasMore === true);
        }
        return;
      }
      setFacts(first.ok === true ? first : null);
      if (fresh && collapsed.commits !== true && first.ok === true && first.root !== null) {
        await loadLog(repo, { all: logAll });
      }
    } catch (err) {
      if (err?.name === "AbortError" || ac.signal.aborted) return;
      setFacts((prev) => prev ?? null);
    } finally {
      if (fresh) setRefreshing(false);
    }
  };

  useEffect(() => {
    setSelectedRepo(null);
    setFacts(undefined);
    setLog(null);
    setLogHasMore(false);
    void reload(false, null);
    return () => {
      reloadAbortRef.current?.abort();
      logAbortRef.current?.abort();
    };
  }, [cwd]);

  useEffect(() => {
    if (cwd !== undefined && collapsed.commits !== true && log === null && facts?.root != null) {
      void loadLog(selectedRepo, { all: logAll });
    }
  }, [cwd, collapsed.commits, log, facts?.root, selectedRepo]);

  const needle = query.trim().toLowerCase();
  const hit = (...texts) => needle === "" || texts.some((text) => (text ?? "").toLowerCase().includes(needle));
  const visibleCommits = useMemo(() => {
    if (log === null) return null;
    if (needle === "") return log;
    return log.filter((c) => hit(c.subject, c.author, c.hash, c.refs.map((r) => r.name).join(" ")));
  }, [log, needle]);
  const logLayout = useMemo(() => (visibleCommits ? graphRows(visibleCommits) : null), [visibleCommits]);

  const act = async (request) => {
    setBusy(true);
    try {
      const result = await request();
      setDialog(null);
      if (result.ok !== true) notify(result.message);
      else { store.refresh(true); void reload(true, selectedRepo); }
    } catch (err) {
      setDialog(null);
      notify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const repoParam = selectedRepo ? { repo: selectedRepo } : {};
  const doFetch = async () => {
    setFetching(true);
    try {
      const result = await postJson("/fetch", { sessionId, ...repoParam });
      if (result.ok !== true) notify(result.message);
      else {
        notify("已拉取远端更新");
        store.refresh(true);
        void reload(true, selectedRepo);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    } finally {
      setFetching(false);
    }
  };
  const switchTo = (name) => act(() => postJson("/switch", { sessionId, ref: name, ...repoParam }).then((result) => {
    if (result.ok && facts !== null) recent.push(facts.root, name);
    return result;
  }));
  const enter = (path) => act(() => postJson("/enter", { sessionId, path, ...repoParam }));
  const selectRepo = (repoPath) => {
    if (repoPath === selectedRepo) return;
    logAbortRef.current?.abort();
    setSelectedRepo(repoPath);
    setLog(null);
    setLogHasMore(false);
    setQuery("");
    void reload(false, repoPath);
  };

  if (facts === undefined || cwd === undefined) {
    return h("div", { className: "bt-tab" },
      h("div", { className: "bt-tab-state" },
        IconLoading && h("div", { className: "bt-tab-state-icon" }, h(IconLoading, { size: 20, className: "bt-spin" })),
        h("p", { className: "bt-tab-state-title" }, "正在加载仓库信息…")));
  }
  if (facts === null || (facts.root === null && (facts.repos?.length ?? 0) === 0)) {
    return h("div", { className: "bt-tab" },
      h("div", { className: "bt-tab-head" },
        IconFolder && h("span", { className: "bt-tab-repo-icon" }, h(IconFolder, { size: 15 })),
        h("span", { className: "bt-tab-repo", title: cwd }, basename(cwd)),
        h("div", { className: "bt-tab-head-actions" },
          h(Tip, { label: "重新扫描仓库", align: "end", disabled: refreshing },
            h("button", {
              type: "button", className: "bt-icon", "aria-label": "刷新",
              disabled: refreshing, onClick: () => { store.refresh(true); void reload(true, null); },
            }, IconRefresh && h(IconRefresh, { size: 15, className: refreshing ? "bt-spin" : undefined }))))),
      h("div", { className: "bt-tab-state" },
        IconBranch && h("div", { className: "bt-tab-state-icon" }, h(IconBranch, { size: 22 })),
        h("p", { className: "bt-tab-state-title" }, "当前目录不是 Git 仓库"),
        h("p", { className: "bt-tab-state-desc" }, "当前目录及其子目录下未发现 Git 仓库。进入 Git 仓库目录后可在此管理分支与工作树。")));
  }

  const repos = facts.repos ?? [];
  const mainWorktree = facts.worktrees[0] ?? null;
  const mainRoot = mainWorktree?.path ?? facts.root;
  const inLinkedWorktree = mainWorktree !== null && mainWorktree.path !== facts.root;
  const currentBranch = facts.local.find((branch) => branch.current) ?? null;
  const createFor = (from) => setDialog({ kind: "create", from });
  const isOpen = (key) => needle !== "" || collapsed[key] !== true;
  const toggleGroup = (key) => {
    const willOpen = collapsed[key] === true;
    setCollapsed((prev) => ({ ...prev, [key]: prev[key] !== true }));
    if (key === "commits" && willOpen && log === null) void loadLog(selectedRepo, { all: logAll });
  };

  const filteredLocal = facts.local.filter((branch) => hit(branch.name, branch.upstream));
  const filteredRemote = facts.remote.filter((branch) => hit(branch.name));
  const filteredWorktrees = facts.worktrees.filter((wt) => hit(wt.name, wt.branch, wt.path));
  const noMatches = needle !== "" && filteredLocal.length === 0 && filteredRemote.length === 0 && filteredWorktrees.length === 0 && (visibleCommits === null || visibleCommits.length === 0);

  const branchRow = (branch) => {
    const inOtherWorktree = branch.worktree !== null && branch.worktree !== facts.root;
    const actionable = !branch.current;
    return h("div", {
      key: branch.name, className: "bt-tab-row",
      "data-current": branch.current ? "" : undefined,
      "data-actionable": actionable ? "" : undefined,
    },
      h("span", { className: "bt-tab-row-icon" }, branchIcon),
      h("div", { className: "bt-tab-main" },
        h("span", { className: "bt-tab-name", title: branch.name }, h(RefName, { name: branch.name }))),
      h("span", { className: "bt-tab-meta" },
        branch.current && h(AheadBehindBadges, { ahead: facts.ahead, behind: facts.behind }),
        branch.current && h(TagChip, { text: "当前", tone: "current" }),
        !branch.current && inOtherWorktree && h(TagChip, { text: `工作树 · ${basename(branch.worktree)}`, tone: "worktree" }),
        !inOtherWorktree && branch.upstream !== null && h("span", { className: "bt-tab-note", title: branch.upstream }, `→ ${branch.upstream}`)),
      actionable && h("span", { className: "bt-tab-actions" },
        inOtherWorktree
          ? h("button", { type: "button", className: "bt-act", disabled: busy, onClick: () => enter(branch.worktree) }, "进入")
          : h("button", { type: "button", className: "bt-act", disabled: busy, onClick: () => switchTo(branch.name) }, "切换"),
        h(Tip, { label: "基于此分支新建工作树…", align: "end", disabled: busy },
          h("button", {
            type: "button", className: "bt-act-icon", "aria-label": `基于 ${branch.name} 新建工作树`,
            disabled: busy, onClick: () => createFor(branch.name),
          }, IconPlus && h(IconPlus, { size: 13 })))));
  };

  const worktreeRow = (wt, index) => {
    const isCurrent = wt.path === facts.root;
    const isMain = index === 0;
    const unusable = Boolean(wt.prunable || wt.bare);
    const actionable = !isCurrent && (!unusable || !isMain);
    return h("div", {
      key: wt.path, className: "bt-tab-row",
      "data-current": isCurrent ? "" : undefined,
      "data-actionable": actionable ? "" : undefined,
    },
      h("span", { className: "bt-tab-row-icon" }, worktreeIcon),
      h("div", { className: "bt-tab-main" },
        h("span", { className: "bt-tab-name", title: wt.branch ?? wt.name }, h(RefName, { name: wt.branch ?? wt.name })),
        h("span", { className: "bt-tab-sub", title: wt.path }, worktreeSubtitle(wt, mainRoot))),
      h("span", { className: "bt-tab-meta" },
        wt.prunable && h(TagChip, { text: "已失效", tone: "warn" }),
        wt.locked && h(TagChip, { text: "已锁定", tone: "neutral" }),
        wt.branch === null && h(TagChip, { text: "分离", tone: "warn" }),
        isMain && h(TagChip, { text: "主检出", tone: "neutral" }),
        isCurrent && h(TagChip, { text: "当前", tone: "current" })),
      actionable && h("span", { className: "bt-tab-actions" },
        !unusable && h("button", { type: "button", className: "bt-act", disabled: busy, onClick: () => enter(wt.path) }, "进入"),
        !isMain && h(Tip, { label: "删除工作树", align: "end", disabled: busy },
          h("button", {
            type: "button", className: "bt-act-icon bt-act-danger", "aria-label": `删除工作树 ${wt.name}`,
            disabled: busy, onClick: () => setDialog({ kind: "remove", worktree: wt }),
          }, IconTrash && h(IconTrash, { size: 13 })))));
  };

  const remoteRow = (branch) => h("div", {
    key: branch.name, className: "bt-tab-row", "data-actionable": "",
  },
    h("span", { className: "bt-tab-row-icon" }, remoteIcon),
    h("div", { className: "bt-tab-main" },
      h("span", { className: "bt-tab-name", title: branch.name }, h(RefName, { name: branch.name, remote: true }))),
    h("span", { className: "bt-tab-actions" },
      h("button", { type: "button", className: "bt-act", disabled: busy, onClick: () => switchTo(branch.name) }, "检出"),
      h(Tip, { label: "基于此分支新建工作树…", align: "end", disabled: busy },
        h("button", {
          type: "button", className: "bt-act-icon", "aria-label": `基于 ${branch.name} 新建工作树`,
          disabled: busy, onClick: () => createFor(branch.name),
        }, IconPlus && h(IconPlus, { size: 13 })))));

  const headTitle = selectedRepo !== null ? basename(cwd) : (mainWorktree?.name ?? basename(facts.root));
  const headTooltip = selectedRepo !== null ? cwd : mainRoot;

  return h("div", { className: "bt-tab" },
    h("div", { className: "bt-tab-head" },
      IconFolder && h("span", { className: "bt-tab-repo-icon" }, h(IconFolder, { size: 15 })),
      h("span", { className: "bt-tab-repo", title: headTooltip }, headTitle),
      selectedRepo !== null && repos.length > 1 && h(TagChip, { text: `${repos.length} 仓库`, tone: "neutral" }),
      h("div", { className: "bt-tab-head-actions" },
        h(Tip, { label: "拉取远端更新 (git fetch --prune)", align: "end", disabled: busy || fetching || facts.root === null },
          h("button", {
            type: "button", className: "bt-icon", "aria-label": "拉取远端",
            disabled: busy || fetching || facts.root === null, onClick: () => { void doFetch(); },
          }, (IconDownload ?? IconRefresh) && h(IconDownload ?? IconRefresh, { size: 15, className: fetching ? "bt-spin" : undefined }))),
        h(Tip, { label: "刷新分支、工作树与提交", align: "end", disabled: busy || refreshing },
          h("button", {
            type: "button", className: "bt-icon", "aria-label": "刷新",
            disabled: busy || refreshing, onClick: () => { store.refresh(true); void reload(true, selectedRepo); },
          }, IconRefresh && h(IconRefresh, { size: 15, className: refreshing ? "bt-spin" : undefined }))),
        h(Tip, { label: "新建工作树…", align: "end", disabled: busy || facts.root === null },
          h("button", {
            type: "button", className: "bt-icon", "aria-label": "新建工作树",
            disabled: busy || facts.root === null, onClick: () => createFor(null),
          }, IconPlus && h(IconPlus, { size: 15 }))))),

    facts.root !== null && h("div", { className: "bt-tab-search" },
      h("div", { className: "bt-search" },
        IconSearch && h(IconSearch, { size: 14 }),
        h("input", {
          type: "text", value: query, placeholder: "搜索分支或工作树…", "aria-label": "搜索分支或工作树",
          spellCheck: false,
          onChange: (event) => setQuery(event.target.value),
          onKeyDown: (event) => { if (event.key === "Escape" && query !== "") { event.stopPropagation(); setQuery(""); } },
        }),
        query !== "" && h("button", {
          type: "button", className: "bt-search-clear", "aria-label": "清除搜索", onClick: () => setQuery(""),
        }, IconClose && h(IconClose, { size: 13 })))),

    h("div", { className: "bt-tab-scroll" },
      selectedRepo !== null && repos.length > 1 && h("div", { className: "bt-repos" },
        h("div", { className: "bt-repos-head" },
          h("span", null, "子仓库"),
          h("span", { className: "bt-sec-count" }, String(repos.length))),
        h("div", { className: "bt-repo-list", role: "listbox", "aria-label": "选择子仓库" },
          repos.map((repo) => {
            const active = repo.path === facts.root;
            return h("button", {
              key: repo.path, type: "button", className: "bt-repo-item",
              role: "option", "aria-selected": active, "data-active": active ? "" : undefined,
              title: repo.path, onClick: () => selectRepo(repo.path),
            },
              IconFolder && h("span", { className: "bt-repo-item-icon" }, h(IconFolder, { size: 13 })),
              h("span", { className: "bt-repo-item-name" }, repo.rel),
              h(TagChip, { text: repo.branch ?? "HEAD", tone: repo.branch === null ? "warn" : active ? "current" : "neutral" }));
          }))),

      selectedRepo !== null && repos.length === 1 && h("div", { className: "bt-repo-single", title: repos[0].path },
        h(TagChip, { text: "子仓库", tone: "neutral" }),
        h("span", { className: "bt-repo-single-path" }, repos[0].rel)),

      facts.root !== null && h(React.Fragment, null,
        h("div", { className: "bt-card" },
          h("div", { className: "bt-card-top" },
            IconBranch && h("span", { className: "bt-icon-accent" }, h(IconBranch, { size: 15 })),
            h("span", { className: "bt-card-branch", title: facts.branch ?? "HEAD" }, facts.branch ?? "HEAD"),
            h(AheadBehindBadges, { ahead: facts.ahead, behind: facts.behind, showSynced: true })),
          h("div", { className: "bt-card-sub" },
            h(TagChip, { text: inLinkedWorktree ? `工作树 · ${basename(facts.root)}` : "主检出", tone: inLinkedWorktree ? "worktree" : "neutral" }),
            facts.branch === null && h(TagChip, { text: "分离头指针", tone: "warn" }),
            (facts.dirty ?? 0) > 0 && h(TagChip, { text: `${facts.dirty} 处改动`, tone: "warn" }),
            currentBranch?.upstream != null && h("span", { className: "bt-card-upstream", title: currentBranch.upstream }, `→ ${currentBranch.upstream}`),
            inLinkedWorktree && selectedRepo === null && h("button", {
              type: "button", className: "bt-card-exit", disabled: busy || fetching,
              onClick: () => act(() => postJson("/exit", { sessionId })),
            }, "退出工作树"))),

        sessionTarget !== null && h("div", { className: "bt-target-bar", "data-status": sessionTarget.status },
          h(TagChip, {
            text: sessionTarget.status === "failed" ? "目标失败" : sessionTarget.status === "applied" ? "已锁定目标" : "待生效目标",
            tone: sessionTarget.status === "failed" ? "warn" : sessionTarget.status === "applied" ? "current" : "worktree",
          }),
          h("span", {
            className: "bt-target-text",
            title: sessionTarget.error ?? `${sessionTarget.repo} (${sessionTarget.path ?? sessionTarget.ref})`,
          }, sessionTarget.kind === "create"
            ? `新建工作树: ${sessionTarget.ref}`
            : sessionTarget.kind === "worktree"
              ? `工作树: ${sessionTarget.ref ?? basename(sessionTarget.path)}`
              : `分支: ${sessionTarget.ref}`),
          h("button", {
            type: "button", className: "bt-target-clear", disabled: busy || fetching,
            onClick: () => act(async () => {
              const res = await postJson("/target/clear", { sessionId });
              if (res.ok === true) setSessionTarget(null);
              return res;
            }),
          }, "取消")),

        noMatches
          ? h("div", { className: "bt-tab-empty-filter" },
            h("span", null, `没有匹配 “${query.trim()}” 的分支、工作树或提交`),
            h(Button, { size: "sm", variant: "outline", onClick: () => setQuery("") }, "清除筛选"))
          : h(React.Fragment, null,
            h(SectionGroup, {
              title: "分支", count: filteredLocal.length, total: facts.local.length,
              open: isOpen("local"), onToggle: () => toggleGroup("local"),
            }, filteredLocal.map(branchRow)),
            h(SectionGroup, {
              title: "远端分支", count: filteredRemote.length, total: facts.remote.length,
              open: isOpen("remote"), onToggle: () => toggleGroup("remote"),
            }, filteredRemote.map(remoteRow)),
            h(SectionGroup, {
              title: "工作树", count: filteredWorktrees.length, total: facts.worktrees.length,
              open: isOpen("worktree"), onToggle: () => toggleGroup("worktree"),
            }, filteredWorktrees.map((wt) => worktreeRow(wt, facts.worktrees.indexOf(wt)))),
            h(SectionGroup, {
              title: "提交", count: visibleCommits === null ? null : visibleCommits.length, total: log === null ? null : log.length,
              open: isOpen("commits"), onToggle: () => toggleGroup("commits"), hideEmpty: needle !== "",
            }, log === null
              ? h("div", { className: "bt-tab-empty" },
                IconLoading && h(IconLoading, { size: 13, className: "bt-spin" }),
                h("span", null, "正在读取提交历史…"))
              : h(React.Fragment, null,
                h("div", { className: "bt-log-tools" },
                  h("button", {
                    type: "button", className: "bt-log-toggle",
                    "data-active": logAll ? "" : undefined,
                    onClick: () => {
                      const nextAll = !logAll;
                      setLogAll(nextAll);
                      setLog(null);
                      setLogHasMore(false);
                      void loadLog(selectedRepo, { all: nextAll });
                    },
                  }, logAll ? "当前视图：全部分支" : "当前视图：当前 HEAD")),
                h(CommitLog, {
                  commits: visibleCommits ?? [],
                  layout: logLayout,
                  onSelectCommit: (commit) => {
                    const shortHash = commit.hash.slice(0, 7);
                    void navigator.clipboard?.writeText(shortHash);
                    notify(`已复制 ${shortHash}`);
                  },
                }),
                logHasMore && needle === "" && h("button", {
                  type: "button", className: "bt-log-more", disabled: logLoadingMore,
                  onClick: () => { void loadLog(selectedRepo, { all: logAll, append: true }); },
                }, logLoadingMore ? "正在加载…" : "加载更多提交")))))),

    dialog?.kind === "create" && facts.root !== null && h(NewWorktreeDialog, {
      from: dialog.from, local: facts.local, remote: facts.remote, sessionId, repo: selectedRepo, close: () => setDialog(null),
      onCreated: () => { setDialog(null); store.refresh(true); void reload(true, selectedRepo); },
    }),
    dialog?.kind === "remove" && h(ConfirmDialog, {
      worktree: dialog.worktree, busy, onCancel: () => setDialog(null),
      onConfirm: () => act(() => postJson("/remove", { sessionId, path: dialog.worktree.path, ...repoParam })),
    }));
}

export const GitTabTitle = () => h(React.Fragment, null,
  IconBranch && h("span", { className: "bt-title-icon" }, h(IconBranch, { size: 16 })),
  h("span", { className: "bt-title-text" }, "Git"));
