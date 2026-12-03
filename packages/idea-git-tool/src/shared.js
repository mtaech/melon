/**
 * Shared by the client halves: the Host API, the shipped primitives, Session-directory
 * readers, the per-directory checkout cache, and the recent-branch memory.
 */
import React from "react";

export const API = "/plugins/dsh-idea-git-tool/api";
export const REFRESH_MIN_MS = 10_000;
export const RECENT_KEY = "dsh-idea-git-tool:recent";
export const RECENT_LIMIT = 5;
export const h = React.createElement;
export const { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } = React;

// shortcut: no fallback UI without the shipped primitives; every DSH web build ships them.
export const primitives = (() => {
  try {
    return typeof require === "function" ? require("@deepseek-ai/dsh-client-ui-primitives") : undefined;
  } catch (error) {
    console.warn("idea-git-tool: shipped primitives unavailable", error);
    return undefined;
  }
})();
export const Menu = primitives?.Menu;
export const Modal = primitives?.Modal;
export const Input = primitives?.Input;
export const Button = primitives?.Button;
export const Tooltip = primitives?.Tooltip;
export const IconBranch = primitives?.IconBranchOutlineRegular;
export const IconChevron = primitives?.IconChevronDownOutlineRegular;
export const IconChevronLeft = primitives?.IconChevronLeftOutlineRegular;
export const IconChevronRight = primitives?.IconChevronRightOutlineRegular;
export const IconCheck = primitives?.IconCheckOutlineRegular;
export const IconPlus = primitives?.IconPlusOutlineRegular;
export const IconRefresh = primitives?.IconRefreshOutlineRegular;
export const IconSearch = primitives?.IconSearchOutlineRegular;
export const IconClose = primitives?.IconCloseFillRegular;
export const IconTrash = primitives?.IconTrashOutlineRegular;
export const IconFolder = primitives?.IconFolderOpenOutlineRegular;
export const IconGlobe = primitives?.IconGlobeOutlineRegular;
export const IconWorktree = primitives?.IconWorkspaceTreeOutlineRegular;
export const IconClock = primitives?.IconClockOutlineRegular;
export const IconLoading = primitives?.IconLoadingOutlineRegular;
export const IconWarning = primitives?.IconWarningTriangleOutlineRegular;
export const IconDownload = primitives?.IconDownloadOutlineRegular;
export const IconCopy = primitives?.IconCopyOutlineRegular;
export const IconDiff = primitives?.IconFilesDiffOutlineRegular;

async function readJson(res) {
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = null; }
  if (!res.ok) throw new Error(data?.message ?? `HTTP ${res.status}`);
  if (data === null) throw new Error("服务器返回了无效 JSON");
  return data;
}

export const getJson = async (path, options) => readJson(await fetch(`${API}${path}`, options?.signal ? { signal: options.signal } : undefined));
export const postJson = async (path, body, options) => readJson(await fetch(`${API}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
  ...(options?.signal ? { signal: options.signal } : {}),
}));

/** A projected value of a listed Session by key, from the live projections first; undefined when absent. */
export function projectionValue(state, sessionId, key) {
  const read = (values) => (values === undefined ? undefined : Reflect.get(values, key));
  return read(state.projectionsBySession?.[sessionId]?.values) ?? read(state.byId[sessionId]?.projectionValues);
}

/** The directory a Session works in, from the Session list snapshot (`dsh-api-session-controller/client/directories`, inlined). */
export function selectSessionDirectory(state, sessionId) {
  const projected = projectionValue(state, sessionId, "workingDirectory");
  return typeof projected === "string" ? projected : state.byId[sessionId]?.cwd;
}

/** Path shown beside a worktree: relative to the main checkout under it, absolute elsewhere. */
export function displayPath(item, root) {
  return item.path.startsWith(`${root}/`) ? item.path.slice(root.length + 1) : item.path;
}

/** Split a remote branch ref (`origin/feat/x`) into `{ prefix, name }` for dimmed remote prefixes. */
export function splitRemote(ref) {
  const slash = ref.indexOf("/");
  return slash === -1 ? { prefix: "", name: ref } : { prefix: ref.slice(0, slash + 1), name: ref.slice(slash + 1) };
}

/** A path under the account home shortened to `~`; shortcut: other home layouts keep their full path. */
export function shortPath(p) {
  return p.replace(/^\/(?:home|Users)\/[^/]+\//, "~/");
}

/** Human-readable path note for a worktree relative to the main checkout when nested under it. */
export function worktreeSubtitle(wt, mainRoot) {
  if (mainRoot !== null && wt.path.startsWith(`${mainRoot}/`)) return wt.path.slice(mainRoot.length + 1);
  return wt.inPool ? `.agents/worktrees/${wt.name}` : shortPath(wt.path);
}

/** Attach a DSH Tooltip when available, falling back to a native title attribute. */
export function Tip({ label, side = "bottom", align = "center", disabled = false, children }) {
  if (!label || disabled) return children;
  if (Tooltip !== undefined) return h(Tooltip, { label, side, align, delayMs: 500, portal: true }, children);
  return React.cloneElement(children, { title: children.props.title ?? label });
}

const basename = (p) => p.slice(p.lastIndexOf("/") + 1);
export { basename };

/**
 * Checkout facts by directory, fetched once per directory and re-fetched when
 * the window regains focus, at most every {@link REFRESH_MIN_MS}; the Session
 * list asks for every row at once.
 */
function createCheckoutStore() {
  const entries = new Map();
  const listeners = new Map();
  let refreshedAt;
  const notify = (cwd) => { for (const listener of listeners.get(cwd) ?? []) listener(); };
  const fetchInto = (cwd, fresh = false) => getJson(`/checkout?cwd=${encodeURIComponent(cwd)}${fresh ? "&fresh=1" : ""}`)
    .then((value) => { entries.set(cwd, { value }); notify(cwd); })
    .catch(() => { if (entries.get(cwd)?.value === undefined) entries.delete(cwd); });
  const load = (cwd) => {
    let entry = entries.get(cwd);
    if (entry !== undefined) return entry;
    entry = { promise: fetchInto(cwd) };
    entries.set(cwd, entry);
    return entry;
  };
  const pruneIdle = () => {
    if (entries.size <= 150) return;
    for (const key of entries.keys()) {
      if (entries.size <= 150) break;
      if ((listeners.get(key)?.size ?? 0) === 0) entries.delete(key);
    }
  };
  return {
    get: (cwd) => entries.get(cwd)?.value,
    subscribe(cwd, listener) {
      let set = listeners.get(cwd);
      if (set === undefined) listeners.set(cwd, set = new Set());
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(cwd);
      };
    },
    load,
    refresh(force = false) {
      const manual = force === true;
      const now = Date.now();
      if (!manual && refreshedAt !== undefined && now - refreshedAt < REFRESH_MIN_MS) return;
      refreshedAt = now;
      const activeCwds = [...listeners.entries()].filter(([, set]) => set.size > 0).map(([cwd]) => cwd);
      if (activeCwds.length === 0) return;
      pruneIdle();
      // Batch active row directories in one request; keep existing badge values until results land.
      void postJson("/checkout/batch", { cwds: activeCwds, fresh: manual })
        .then((res) => {
          if (res?.ok !== true || res.results == null) return;
          for (const [cwd, fact] of Object.entries(res.results)) {
            entries.set(cwd, { value: { ok: true, ...fact } });
            notify(cwd);
          }
        })
        .catch(() => {});
    },
  };
}
export const store = createCheckoutStore();

export function useCheckout(cwd) {
  const value = useSyncExternalStore((listener) => store.subscribe(cwd, listener), () => store.get(cwd));
  useEffect(() => { if (cwd !== undefined) store.load(cwd); }, [cwd]);
  return value;
}

/** The branches popup's memory of recently switched branches, per repository root. */
export const recent = {
  all() {
    try { return JSON.parse(localStorage.getItem(RECENT_KEY) ?? "{}"); } catch { return {}; }
  },
  load(root) {
    const names = this.all()[root];
    return Array.isArray(names) ? names : [];
  },
  push(root, name) {
    const all = this.all();
    all[root] = [name, ...(all[root] ?? []).filter((entry) => entry !== name)].slice(0, RECENT_LIMIT);
    localStorage.setItem(RECENT_KEY, JSON.stringify(all));
  },
};
