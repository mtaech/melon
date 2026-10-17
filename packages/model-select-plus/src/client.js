/**
 * dsh-model-select-plus — Client half.
 *
 * Replaces the composer's default model affordance (`conversation.input.model`
 * single seat) at `priority: -1` (lower than the shipped occupant's `0`, and
 * the slot renders the lowest-priority entry).
 *
 * Persistent-plugin transport (no `host`/`styles` builtins): data rides the
 * host webserver via `fetch`, and the popup CSS is injected as a `<style>` tag
 * through `document` (the `plugin-dashboard` / `skin-material-you` pattern).
 *
 * Layout intent (quiet / native / scannable): the popup borrows the shipped
 * Menu / Input vocabulary from `dsh-client-ui-primitives` so it reads as the
 * same material as every other DSH dropdown:
 *   - translucent menu surface + prominent elevation, 16px card radius, 4px pad
 *   - 13/20 trigger with ellipsis label and a caption-tone effort, 28px tall
 *     (matches the sibling permission / plan controls in the composer row)
 *   - one 32px search field; provider jump tags ride a single horizontally
 *     scrolling rail (no wrapped wall of chips, no duplicated counts)
 *   - sticky 11/16 provider headings; the scanning order is search → jump →
 *     grouped models, with the current model repeated in a pinned footer
 *   - model row: 20px star column, 13/20 name + trailing check, 12/16
 *     two-line description, 20px reasoning-effort chips
 *   - all icons are authored SVG (no text glyphs standing in for icons)
 *
 * Data comes from the Host half at `/plugins/dsh-model-select-plus/api`.
 * The seat passes `locked` (owner prop) and we inject `sessionId`.
 */

import React from "react";

export const name = "dsh-model-select-plus";
export const inject = ["slots"];

const API = "/plugins/dsh-model-select-plus/api";
const STYLE_TAG = "dsh-model-select-plus/style";
const FAVS_KEY = "__favorites__";

const CSS = `
  .mdsl-root, .mdsl-root *, .mdsl-root *::before, .mdsl-root *::after { box-sizing: border-box; }
  .mdsl-root { position: relative; display: inline-flex; align-items: center; min-width: 0; max-width: 100%; }
  .mdsl-backdrop { position: fixed; inset: 0; z-index: 35; }

  /* Trigger: same 28px chip as the composer's sibling permission / plan
     controls, so the row does not jump when this plugin replaces the seat. */
  .mdsl-trigger { display: flex; align-items: center; gap: 4px; min-width: 0; max-width: 220px; max-width: min(360px, 45cqw); height: 28px; padding: 0 4px 0 8px; border: 0; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 13px; line-height: 20px; font-weight: 400; cursor: pointer; outline: none; transition: background .14s ease; }
  .mdsl-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
  .mdsl-trigger:focus-visible { box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
  .mdsl-trigger:disabled { color: var(--dsw-alias-label-dimmed); cursor: default; }
  .mdsl-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The effort absorbs the deficit first: it ellipsizes to nothing before the
     model name loses a pixel, and the chevron stays snug. */
  .mdsl-effort { flex-shrink: 1000; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-caption); }
  .mdsl-chevron { flex: none; display: inline-flex; color: var(--dsw-alias-label-caption); transition: transform .12s ease; }
  .mdsl-chevron-open { transform: rotate(180deg); }

  /* Card: the shipped menu material (translucent fill + blur + prominent
     elevation stroke) so every DSH dropdown reads the same. */
  .mdsl-menu { position: fixed; z-index: 40; display: flex; flex-direction: column; width: 384px; max-width: calc(100vw - 24px); max-height: min(480px, calc(100vh - 120px)); padding: 4px; background: var(--dsw-menu-surface-fill, var(--dsw-alias-bg-overlay)); -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px) saturate(140%)); backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px) saturate(140%)); border: 0; border-radius: var(--dsw-radius-lg, 16px); --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); box-shadow: var(--dsw-elevation-prominent, 0 10px 36px rgba(0,0,0,.14)); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); overflow: hidden; animation: mdsl-in .16s cubic-bezier(.22, 1, .36, 1); transform-origin: bottom right; }
  body[data-ds-dark-theme] .mdsl-menu { --dsw-elevation-stroke-color: var(--dsw-alias-border-l3); }
  @keyframes mdsl-in { from { opacity: 0; transform: translateY(4px) scale(.99); } to { opacity: 1; transform: none; } }
  @media (prefers-reduced-motion: reduce) { .mdsl-menu { animation: none; } }

  /* Header: one search field + one jump rail. Everything else belongs to the
     scrolling body, so the fixed chrome stays ~74px instead of a wrapped tag
     wall that ate a third of the card. */
  .mdsl-header { flex: none; display: flex; flex-direction: column; gap: 6px; padding: 4px 4px 6px; }
  .mdsl-search-wrap { position: relative; display: flex; align-items: center; }
  .mdsl-search-icon { position: absolute; left: 9px; display: flex; color: var(--dsw-alias-label-tertiary); pointer-events: none; }
  .mdsl-search { width: 100%; height: 32px; padding: 0 30px 0 29px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; line-height: 20px; outline: none; transition: border-color .14s ease; }
  .mdsl-search::placeholder { color: var(--dsw-alias-label-tertiary); }
  .mdsl-search:focus { border-color: var(--dsw-alias-state-business-primary); }
  .mdsl-search-clear { position: absolute; right: 5px; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
  .mdsl-search-clear:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .mdsl-search-clear:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-alias-state-business-primary); }

  /* Provider jump rail: single row, horizontal scroll. Counts live on the
     sticky group headings only — the old rail repeated them in parentheses. */
  .mdsl-tags { display: flex; align-items: center; gap: 6px; overflow-x: auto; overflow-y: hidden; padding: 1px 0; scrollbar-width: none; -ms-overflow-style: none; -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 16px), transparent); mask-image: linear-gradient(to right, #000 calc(100% - 16px), transparent); }
  .mdsl-tags::-webkit-scrollbar { display: none; }
  .mdsl-tag { flex: none; display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 9px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 11px; line-height: 16px; cursor: pointer; user-select: none; transition: border-color .12s ease, color .12s ease, background .12s ease; }
  .mdsl-tag:hover { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .mdsl-tag:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-alias-state-business-primary); }
  .mdsl-tag-current { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); font-weight: 500; }
  .mdsl-tag-icon { display: inline-flex; margin-left: -2px; color: var(--dsw-alias-brand-primary); }
  .mdsl-tag-name { white-space: nowrap; }

  .mdsl-body { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 0 2px 2px; scrollbar-width: thin; scrollbar-color: var(--dsh-scrollbar-thumb, var(--dsw-alias-scrollbar-bg-l2)) transparent; }
  .mdsl-body::-webkit-scrollbar { width: 8px; }
  .mdsl-body::-webkit-scrollbar-thumb { background: var(--dsh-scrollbar-thumb, var(--dsw-alias-scrollbar-bg-l2)); border: 2px solid transparent; border-radius: 999px; background-clip: content-box; }
  .mdsl-body::-webkit-scrollbar-thumb:hover { background: var(--dsh-scrollbar-thumb-hover, var(--dsw-alias-scrollbar-hover-l2)); border: 2px solid transparent; background-clip: content-box; }

  /* Group headings stick while their rows scroll, painted with the shipped
     menu-group fill so rows never bleed through. Normal case (text-transform:
     uppercase mangles mixed CJK/Latin provider names). */
  .mdsl-group { display: flex; flex-direction: column; gap: 1px; }
  .mdsl-group + .mdsl-group { margin-top: 3px; }
  .mdsl-group-title { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 5px; padding: 4px 7px 3px; background-color: var(--dsw-alias-bg-overlay); background-image: linear-gradient(var(--dsw-alias-menu-group-header-fill, transparent), var(--dsw-alias-menu-group-header-fill, transparent)); color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; font-weight: 500; cursor: pointer; user-select: none; transition: color .12s ease; }
  .mdsl-group-title:hover { color: var(--dsw-alias-label-secondary); }
  .mdsl-group-title:focus-visible { outline: none; color: var(--dsw-alias-label-primary); }
  .mdsl-group-chevron { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 10px; height: 10px; color: currentColor; transform: rotate(90deg); transition: transform .14s ease; }
  .mdsl-group-collapsed .mdsl-group-chevron { transform: none; }
  .mdsl-group-icon { flex: none; display: inline-flex; color: var(--dsw-alias-brand-primary); }
  .mdsl-group-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mdsl-group-count { flex: none; margin-left: auto; color: var(--dsw-alias-label-caption); font-variant-numeric: tabular-nums; }

  .mdsl-row { display: flex; align-items: flex-start; gap: 7px; padding: 6px 8px; border-radius: var(--dsw-radius-md, 12px); cursor: pointer; transition: background .12s ease; }
  .mdsl-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
  .mdsl-row-current, .mdsl-row-current:hover { background: var(--dsw-alias-interactive-bg-active); }
  .mdsl-row:focus-visible { outline: none; box-shadow: inset 0 0 0 2px var(--dsw-alias-state-business-primary); }
  .mdsl-star { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; margin: 0 0 0 -2px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; transition: color .12s ease, background .12s ease; }
  .mdsl-star:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .mdsl-star:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-alias-state-business-primary); }
  .mdsl-star-on { color: var(--dsw-alias-brand-primary); }
  .mdsl-row-main { flex: 1; min-width: 0; }
  .mdsl-row-head { display: flex; align-items: center; gap: 6px; min-width: 0; min-height: 20px; }
  .mdsl-row-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; font-weight: 500; }
  .mdsl-check { flex: none; display: inline-flex; margin-left: auto; color: var(--dsw-alias-brand-primary); }
  .mdsl-row-desc { margin-top: 1px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 16px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .mdsl-row-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px; }
  .mdsl-chip { height: 20px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 11px; line-height: 18px; cursor: pointer; transition: border-color .12s ease, color .12s ease, background .12s ease; }
  .mdsl-chip:hover { border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); }
  .mdsl-chip:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-alias-state-business-primary); }
  .mdsl-chip-on { border-color: var(--dsw-alias-brand-primary); background: transparent; color: var(--dsw-alias-label-primary); font-weight: 500; }

  .mdsl-empty { padding: 18px 10px; text-align: center; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
  .mdsl-empty-sub { margin-top: 2px; color: var(--dsw-alias-label-caption); font-size: 11px; line-height: 16px; }
  .mdsl-error { margin: 4px 2px; padding: 6px 8px; border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); font-size: 11px; line-height: 16px; }

  /* Pinned footer: repeats the current selection while the body is scrolled
     into some other provider, plus the only keyboard shortcut worth naming. */
  .mdsl-footer { flex: none; display: flex; align-items: center; gap: 6px; margin-top: 2px; padding: 5px 6px 3px; border-top: 0.5px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
  .mdsl-footer-dot { flex: none; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-brand-primary); }
  .mdsl-footer-current { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-secondary); }
  .mdsl-footer-hint { flex: none; color: var(--dsw-alias-label-caption); font-variant-numeric: tabular-nums; }
`;

function injectStyle() {
  if (typeof document === "undefined") return () => {};
  if (document.querySelector(`style[data-plugin="${STYLE_TAG}"]`)) return () => {};
  const tag = document.createElement("style");
  tag.dataset.plugin = STYLE_TAG;
  tag.textContent = CSS;
  document.head.appendChild(tag);
  return () => { tag.remove(); };
}

const star = (filled) => React.createElement(
  "svg",
  { width: 14, height: 14, viewBox: "0 0 24 24", fill: filled ? "currentColor" : "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
  React.createElement("path", { d: "M12 2.6l2.86 5.8 6.4.94-4.63 4.5 1.1 6.37L12 17.02 6.27 20.2l1.1-6.37-4.63-4.5 6.4-.94L12 2.6z", stroke: "currentColor", strokeWidth: 1.5, strokeLinejoin: "round" }),
);

const chevron = () => React.createElement(
  "svg",
  { width: 10, height: 10, viewBox: "0 0 10 10", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
  React.createElement("path", { d: "M3.5 2.5L6.5 5l-3 2.5", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", strokeLinejoin: "round" }),
);

const chevronDown = () => React.createElement(
  "svg",
  { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
  React.createElement("path", { d: "M3 4.75L6 7.75l3-3", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", strokeLinejoin: "round" }),
);

const check = () => React.createElement(
  "svg",
  { width: 14, height: 14, viewBox: "0 0 14 14", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
  React.createElement("path", { d: "M2.8 7.4l2.6 2.6 5.8-6.4", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }),
);

const closeIcon = () => React.createElement(
  "svg",
  { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
  React.createElement("path", { d: "M3 3l6 6M9 3L3 9", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }),
);

const searchIcon = () => React.createElement(
  "span",
  { className: "mdsl-search-icon" },
  React.createElement(
    "svg",
    { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
    React.createElement("circle", { cx: 7, cy: 7, r: 5, stroke: "currentColor", strokeWidth: 1.4 }),
    React.createElement("line", { x1: 10.8, y1: 10.8, x2: 14, y2: 14, stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }),
  ),
);

function ModelSelectLite(props) {
  const sessionId = props.sessionId;
  const locked = props.locked === true;
  const bodyRef = React.useRef(null);
  const triggerRef = React.useRef(null);
  const searchRef = React.useRef(null);
  const tagRailRef = React.useRef(null);
  const [placement, setPlacement] = React.useState(null);
  const [open, setOpen] = React.useState(false);
  const [data, setData] = React.useState({ status: "idle", groups: [], failures: [], current: null, error: null });
  const [query, setQuery] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [, bump] = React.useState(0);
  // Manual overrides for group fold state (id -> boolean). By default, only
  // the group containing the currently selected model is expanded; all other
  // groups default to collapsed. Searching force-expands every group.
  const [userToggled, setUserToggled] = React.useState(() => new Map());

  const load = () => {
    setData((d) => ({ ...d, status: "loading", error: null }));
    const url = `${API}/catalog?sessionId=${encodeURIComponent(sessionId)}`;
    fetch(url)
      .then((res) => res.json())
      .then((res) => {
        if (res === null || (res && res.error !== undefined)) {
          setData({ status: "error", groups: [], failures: [], current: null, error: (res && res.error) || "加载失败" });
          return;
        }
        setData({ status: "ready", groups: res.groups || [], failures: res.failures || [], current: res.current || null, error: null });
      })
      .catch((err) => {
        setData({ status: "error", groups: [], failures: [], current: null, error: String((err && err.message) || err) });
      });
  };

  // Load on mount (and when the session changes) so the trigger shows the
  // current model immediately instead of the "选择模型" placeholder.
  React.useEffect(() => {
    if (sessionId !== undefined) {
      setUserToggled(new Map());
      load();
    }
  }, [sessionId]);

  // Opening the menu focuses the search field: typing filters immediately and
  // Escape lands on the menu's key handler for free.
  React.useEffect(() => {
    if (!open || placement === null) return;
    const el = searchRef.current;
    // preventScroll: the card is already placed inside the viewport; letting
    // focus chase the input would scroll the page and push the card's top row
    // out of view on short windows.
    if (el) el.focus({ preventScroll: true });
  }, [open, placement]);

  // Keep the current provider's jump tag in view inside the scroll rail.
  React.useEffect(() => {
    if (!open) return;
    const rail = tagRailRef.current;
    if (!rail) return;
    const current = rail.querySelector('[data-current="true"]');
    if (!current) return;
    const left = current.offsetLeft - (rail.clientWidth - current.offsetWidth) / 2;
    rail.scrollTo({ left: Math.max(0, left), behavior: "smooth" });
  }, [open, data.current, data.status]);

  // Measure the room around the trigger before painting: open upward while it
  // fits, flip downward when the window is short, clamp inside the viewport,
  // and cap the card height so the scrolling body always keeps the footer.
  const placeMenu = () => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 12;
    const gap = 6;
    const width = Math.min(384, window.innerWidth - margin * 2);
    const spaceAbove = rect.top - gap - margin;
    const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
    const side = spaceAbove >= spaceBelow ? "top" : "bottom";
    const maxHeight = Math.max(160, Math.min(480, side === "top" ? spaceAbove : spaceBelow));
    const left = Math.min(Math.max(margin, rect.right - width), window.innerWidth - width - margin);
    setPlacement({
      side,
      maxHeight,
      width,
      left,
      bottom: window.innerHeight - rect.top + gap,
      top: rect.bottom + gap,
    });
  };

  React.useLayoutEffect(() => {
    if (open) placeMenu();
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    const reposition = () => placeMenu();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  const focusTrigger = () => {
    const el = triggerRef.current;
    if (el) el.focus({ preventScroll: true });
  };
  const openMenu = () => { setOpen(true); load(); };
  const closeMenu = () => {
    setOpen(false);
    setQuery("");
    setPlacement(null);
    focusTrigger();
  };

  const selectSelection = (sel) => {
    if (busy) return;
    setBusy(true);
    fetch(`${API}/select`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        provider: sel.provider,
        model: sel.model,
        ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
      }),
    })
      .then((res) => res.json())
      .then((res) => {
        setBusy(false);
        if (res && res.ok === true) {
          setData((d) => ({ ...d, current: res.selected, error: null }));
          setUserToggled(new Map());
          closeMenu();
        } else {
          setData((d) => ({ ...d, error: (res && res.message) || "选择失败" }));
        }
      })
      .catch((err) => {
        setBusy(false);
        setData((d) => ({ ...d, error: String((err && err.message) || err) }));
      });
  };

  const toggleFav = (g, m, ev) => {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    const key = `${g}/${m}`;
    const next = new Set(favorites);
    if (next.has(key)) next.delete(key); else next.add(key);
    favorites = next;
    bump((x) => x + 1);
  };

  const isGroupCollapsed = (gid) => {
    if (query.trim() !== "") return false;
    if (userToggled.has(gid)) return userToggled.get(gid);
    const cur = data.current;
    const isCurrentGroup = gid === FAVS_KEY
      ? (cur !== null && favorites.has(cur.provider + "/" + cur.model))
      : (cur !== null && cur.provider === gid);
    return !isCurrentGroup;
  };

  const toggleCollapse = (gid) => {
    const nextState = !isGroupCollapsed(gid);
    setUserToggled((prev) => {
      const next = new Map(prev);
      next.set(gid, nextState);
      return next;
    });
  };

  const scrollToGroup = (gid) => {
    if (query !== "") setQuery("");
    setUserToggled((prev) => {
      // 点击 Tag：只展开目标组，收藏组与其余模型组全部折叠
      const next = new Map();
      if (data.groups) {
        for (const g of data.groups) next.set(g.id, true);
      }
      next.set(FAVS_KEY, true);
      next.set(gid, false);
      return next;
    });
    setTimeout(() => {
      if (!bodyRef.current) return;
      const el = bodyRef.current.querySelector('[data-group-id="' + gid + '"]');
      if (el) {
        const bodyRect = bodyRef.current.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        const targetScrollTop = bodyRef.current.scrollTop + (elRect.top - bodyRect.top);
        bodyRef.current.scrollTo({ top: Math.max(0, targetScrollTop - 2), behavior: "smooth" });
      }
    }, 40);
  };

  const current = data.current;
  const curGroup = current ? data.groups.find((g) => g.id === current.provider) : undefined;
  const curModel = curGroup ? curGroup.models.find((mm) => mm.id === current.model) : undefined;
  // trigger 按钮显示“供应商/模型”，供应商取组的显示名，找不到组时回退 provider id。
  const providerName = curGroup ? curGroup.name : (current ? current.provider : "");
  const modelName = (curModel && curModel.name) || (current ? current.model : "选择模型");
  const triggerLabel = current ? (providerName + "/" + modelName) : "选择模型";
  const effEffort = current
    ? (current.reasoningEffort !== undefined ? current.reasoningEffort : (curModel && curModel.reasoning ? curModel.reasoning.defaultEffort : undefined))
    : undefined;
  const effMatch = effEffort && curModel && curModel.reasoning ? curModel.reasoning.efforts.find((e) => e.id === effEffort) : undefined;
  const effLabel = effMatch ? effMatch.name : (effEffort ? effEffort : (curModel && curModel.reasoning ? "默认" : undefined));

  const allChoices = [];
  if (data.groups) {
    for (const g of data.groups) {
      for (const m of g.models) {
        allChoices.push({ g, m, selected: current !== null && current.provider === g.id && current.model === m.id });
      }
    }
  }

  const q = query.trim().toLowerCase();
  const filtered = q === "" ? allChoices : allChoices.filter((c) => (c.m.name + " " + (c.m.description || "") + " " + c.g.name).toLowerCase().includes(q));
  const favs = filtered.filter((c) => favorites.has(`${c.g.id}/${c.m.id}`));
  const nonFavs = filtered.filter((c) => !favorites.has(`${c.g.id}/${c.m.id}`));
  const favsCollapsed = isGroupCollapsed(FAVS_KEY);

  const tagList = [];
  if (favorites.size > 0) {
    const isCurrent = current !== null && favorites.has(current.provider + "/" + current.model);
    tagList.push({ id: FAVS_KEY, name: "收藏", isCurrent });
  }
  if (data.groups) {
    for (const g of data.groups) {
      if (g.models && g.models.length > 0) {
        const isCurrent = current !== null && current.provider === g.id;
        tagList.push({ id: g.id, name: g.name, isCurrent });
      }
    }
  }

  // Group header doubles as a collapse toggle (Enter/Space work too); while
  // searching it is inert and every group renders expanded.
  const groupTitle = (gid, name, count, isCollapsed, interactive, icon) => React.createElement(
    "div",
    {
      className: "mdsl-group-title",
      role: "button",
      tabIndex: 0,
      "aria-expanded": isCollapsed ? false : true,
      title: (isCollapsed ? "展开：" : "折叠：") + name,
      onClick: interactive ? () => toggleCollapse(gid) : undefined,
      onKeyDown: interactive ? (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggleCollapse(gid); } } : undefined,
    },
    React.createElement("span", { className: "mdsl-group-chevron" }, chevron()),
    icon ? React.createElement("span", { className: "mdsl-group-icon" }, icon) : null,
    React.createElement("span", { className: "mdsl-group-name" }, name),
    React.createElement("span", { className: "mdsl-group-count" }, count),
  );

  const renderRow = (c) => {
    const hasEfforts = c.m.reasoning && c.m.reasoning.efforts && c.m.reasoning.efforts.length;
    const effEff = current !== null && current.provider === c.g.id && current.model === c.m.id ? effEffort : (hasEfforts ? c.m.reasoning.defaultEffort : undefined);
    const isFav = favorites.has(`${c.g.id}/${c.m.id}`);
    const chips = [];
    if (hasEfforts) {
      chips.push(React.createElement("button", { key: "default", type: "button", className: "mdsl-chip" + (effEff === undefined ? " mdsl-chip-on" : ""), "aria-pressed": effEff === undefined, onClick: (ev) => { ev.stopPropagation(); selectSelection({ provider: c.g.id, model: c.m.id }); } }, "默认"));
      for (const e of c.m.reasoning.efforts) {
        chips.push(React.createElement("button", { key: e.id, type: "button", className: "mdsl-chip" + (effEff === e.id ? " mdsl-chip-on" : ""), "aria-pressed": effEff === e.id, title: e.description || e.name, onClick: (ev) => { ev.stopPropagation(); selectSelection({ provider: c.g.id, model: c.m.id, reasoningEffort: e.id }); } }, e.name));
      }
    }
    const selectRow = () => selectSelection({ provider: c.g.id, model: c.m.id, ...(hasEfforts && c.m.reasoning.defaultEffort !== undefined ? { reasoningEffort: c.m.reasoning.defaultEffort } : {}) });
    return React.createElement("div", {
      key: `${c.g.id}/${c.m.id}`,
      className: "mdsl-row" + (c.selected ? " mdsl-row-current" : ""),
      role: "button",
      tabIndex: 0,
      "aria-pressed": c.selected,
      onClick: selectRow,
      onKeyDown: (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); selectRow(); } },
    },
      React.createElement("button", { type: "button", className: "mdsl-star" + (isFav ? " mdsl-star-on" : ""), "aria-label": isFav ? "取消收藏" : "收藏", "aria-pressed": isFav, onClick: (ev) => toggleFav(c.g.id, c.m.id, ev) }, star(isFav)),
      React.createElement("div", { className: "mdsl-row-main" },
        React.createElement("div", { className: "mdsl-row-head" },
          React.createElement("span", { className: "mdsl-row-name" }, c.m.name),
          c.selected ? React.createElement("span", { className: "mdsl-check" }, check()) : null,
        ),
        c.m.description ? React.createElement("div", { className: "mdsl-row-desc" }, c.m.description) : null,
        chips.length ? React.createElement("div", { className: "mdsl-row-chips" }, chips) : null,
      ),
    );
  };

  const renderGroup = (g) => {
    const items = nonFavs.filter((c) => c.g.id === g.id);
    if (items.length === 0) return null;
    const isCollapsed = isGroupCollapsed(g.id);
    return React.createElement("div", {
      className: "mdsl-group" + (isCollapsed ? " mdsl-group-collapsed" : ""),
      key: g.id,
      "data-group-id": g.id,
    },
      groupTitle(g.id, g.name, items.length, isCollapsed, q === ""),
      isCollapsed ? null : items.map(renderRow),
    );
  };

  const noMatch = data.status === "ready" && q !== "" && filtered.length === 0;
  const currentEffortText = effLabel && effLabel !== "默认" ? effLabel : "";

  return React.createElement("div", { className: "mdsl-root" },
    React.createElement("button", {
      ref: triggerRef,
      type: "button",
      className: "mdsl-trigger",
      onClick: () => { if (open) closeMenu(); else openMenu(); },
      disabled: locked,
      title: triggerLabel + (effLabel ? " · " + effLabel : ""),
      "aria-haspopup": "dialog",
      "aria-expanded": open,
    },
      React.createElement("span", { className: "mdsl-label" }, triggerLabel),
      effLabel ? React.createElement("span", { className: "mdsl-effort" }, effLabel) : null,
      React.createElement("span", { className: "mdsl-chevron" + (open ? " mdsl-chevron-open" : "") }, chevronDown()),
    ),
    open ? React.createElement("div", { className: "mdsl-backdrop", onClick: closeMenu }) : null,
    open && placement !== null ? React.createElement("div", {
      className: "mdsl-menu",
      style: {
        left: placement.left + "px",
        width: placement.width + "px",
        maxWidth: placement.width + "px",
        maxHeight: placement.maxHeight + "px",
        ...(placement.side === "top"
          ? { top: "auto", bottom: placement.bottom + "px" }
          : { top: placement.top + "px", bottom: "auto" }),
        transformOrigin: placement.side === "top" ? "bottom right" : "top right",
      },
      role: "dialog",
      "aria-label": "选择模型",
      onKeyDown: (ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); closeMenu(); } },
    },
      React.createElement("div", { className: "mdsl-header" },
        React.createElement("div", { className: "mdsl-search-wrap" },
          searchIcon(),
          React.createElement("input", {
            ref: searchRef,
            className: "mdsl-search",
            "aria-label": "搜索模型",
            placeholder: "搜索模型、描述或提供商…",
            value: query,
            onChange: (ev) => setQuery(ev.target.value),
          }),
          query !== "" ? React.createElement("button", { type: "button", className: "mdsl-search-clear", "aria-label": "清除搜索", onClick: () => setQuery("") }, closeIcon()) : null,
        ),
        q === "" && tagList.length > 0 ? React.createElement("div", { className: "mdsl-tags", ref: tagRailRef },
          tagList.map((tag) => React.createElement("button", {
            key: tag.id,
            type: "button",
            className: "mdsl-tag" + (tag.isCurrent ? " mdsl-tag-current" : ""),
            "data-current": tag.isCurrent ? "true" : undefined,
            title: "跳转至 " + tag.name,
            onClick: () => scrollToGroup(tag.id),
          },
            tag.id === FAVS_KEY ? React.createElement("span", { className: "mdsl-tag-icon" }, star(tag.isCurrent)) : null,
            React.createElement("span", { className: "mdsl-tag-name" }, tag.name),
          )),
        ) : null,
      ),
      data.status === "error" ? React.createElement("div", { className: "mdsl-error" }, data.error || "加载失败") : null,
      data.failures && data.failures.length ? React.createElement("div", { className: "mdsl-error" }, data.failures.map((f) => f.name + ": " + f.message).join("；")) : null,
      React.createElement("div", { className: "mdsl-body", ref: bodyRef, role: "group", "aria-label": "模型列表" },
        data.status === "loading" ? React.createElement("div", { className: "mdsl-empty" }, "加载中…") : null,
        data.status === "ready" && allChoices.length === 0 ? React.createElement("div", { className: "mdsl-empty" }, "暂无可用模型") : null,
        noMatch ? React.createElement("div", { className: "mdsl-empty" },
          "没有匹配的模型",
          React.createElement("div", { className: "mdsl-empty-sub" }, "换个关键词试试"),
        ) : null,
        favs.length ? React.createElement("div", {
          className: "mdsl-group" + (favsCollapsed ? " mdsl-group-collapsed" : ""),
          key: FAVS_KEY,
          "data-group-id": FAVS_KEY,
          role: "group",
          "aria-label": "收藏",
        },
          groupTitle(FAVS_KEY, "收藏", favs.length, favsCollapsed, q === "", star(true)),
          favsCollapsed ? null : favs.map(renderRow),
        ) : null,
        (data.groups || []).map(renderGroup),
      ),
      React.createElement("div", { className: "mdsl-footer" },
        React.createElement("span", { className: "mdsl-footer-dot" }),
        React.createElement("span", { className: "mdsl-footer-current" }, current
          ? (modelName + (currentEffortText ? " · " + currentEffortText : ""))
          : "未选择模型"),
        React.createElement("span", { className: "mdsl-footer-hint" }, "Esc"),
      ),
    ) : null,
  );
}

// Favorites kept across the plugin lifetime (module scope; the bundle reloads per generation).
let favorites = new Set();

export function apply(ctx) {
  const disposeCss = injectStyle();
  ctx.effect(() => disposeCss, "dsh-model-select-plus: style");
  const slots = ctx.get("slots");
  if (slots === undefined) return;
  ctx.effect(() => slots.inject("conversation.input.model", () => slots.register(
    { name: "conversation.input.model", priority: -1, inject: (sessionId) => ({ sessionId }) },
    ModelSelectLite,
  )), "dsh-model-select-plus: slot");
}
