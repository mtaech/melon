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
 * Layout (one column, native menu measures):
 *   - card 420 x 440: the native menu ceiling, and the width a name plus its
 *     levels need on one line; shipped menu material, 16px radius
 *   - one 34px search line with a 0.5px rule; no jump rail, no chips
 *   - rows at the native 34px height: name, inline effort chips, star, check.
 *     A level chip commits model + level in one click; the name commits the
 *     provider default, which is the chip drawn in the weight-only state
 *   - selection is a 6% fill plus the trailing check; only the current row
 *     expands, and only for its two-line description
 *   - provider headings are 11px labels that paint their group-header fill only
 *     while stuck to the top; static groups stay flat
 *   - favorites stay pinned in their own top group, and their rows carry the
 *     provider name because the same model exists under several providers
 *   - the trigger shows provider/model (the provider ellipsizes first); the
 *     effort level lives in the tooltip and on the row chips
 *   - re-opening centers the current model instead of resetting to the top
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

const h = React.createElement;

const CSS = `
  .mdsl-root, .mdsl-root *, .mdsl-root *::before, .mdsl-root *::after { box-sizing: border-box; }
  .mdsl-root { position: relative; display: inline-flex; align-items: center; min-width: 0; max-width: 100%; }
  .mdsl-backdrop { position: fixed; inset: 0; z-index: 35; }

  /* Trigger: the composer's 28px chip, same as the sibling permission / plan
     controls, so the row does not jump when this plugin replaces the seat. */
  .mdsl-trigger { display: flex; align-items: center; gap: 4px; min-width: 0; max-width: 260px; max-width: min(260px, 45cqw); height: 28px; padding: 0 4px 0 8px; border: 0; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 13px; line-height: 20px; font-weight: 400; cursor: pointer; outline: none; }
  .mdsl-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
  .mdsl-trigger:focus-visible { box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
  .mdsl-trigger:disabled { color: var(--dsw-alias-label-dimmed); cursor: default; }
  .mdsl-label { flex-shrink: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The provider is context, the model is the subject: on overflow the level
     collapses first, then the provider, and the model name stays whole. */
  .mdsl-trigger-provider { flex-shrink: 100; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-tertiary); }
  .mdsl-effort { flex-shrink: 1000; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-caption); }
  .mdsl-chevron { flex: none; display: inline-flex; color: var(--dsw-alias-label-caption); }
  .mdsl-chevron-open { transform: rotate(180deg); }

  /* Card: the shipped menu material. 420px is the native menu ceiling; the
     extra width is what keeps names whole once every row carries its levels. */
  .mdsl-menu { position: fixed; z-index: 40; display: flex; flex-direction: column; width: 420px; max-width: calc(100vw - 24px); max-height: min(440px, calc(100vh - 120px)); padding: 4px; background: var(--dsw-menu-surface-fill, var(--dsw-alias-bg-overlay)); -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px) saturate(140%)); backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px) saturate(140%)); border: 0; border-radius: var(--dsw-radius-lg, 16px); --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); box-shadow: var(--dsw-elevation-prominent, 0 10px 36px rgba(0,0,0,.14)); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); overflow: hidden; animation: mdsl-in .16s cubic-bezier(.22, 1, .36, 1); transform-origin: bottom right; }
  body[data-ds-dark-theme] .mdsl-menu { --dsw-elevation-stroke-color: var(--dsw-alias-border-l3); }
  @keyframes mdsl-in { from { opacity: 0; transform: translateY(4px) scale(.99); } to { opacity: 1; transform: none; } }
  @media (prefers-reduced-motion: reduce) { .mdsl-menu { animation: none; } }

  /* One search line with a 0.5px rule. No jump rail: 18 models are cheap to
     scroll, and the second navigation layer only repeated the headings. */
  .mdsl-search-wrap { position: relative; flex: none; display: flex; align-items: center; height: 34px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
  .mdsl-search-wrap:focus-within { border-bottom-color: var(--dsw-alias-state-business-primary); }
  .mdsl-search-icon { position: absolute; left: 8px; display: flex; color: var(--dsw-alias-label-tertiary); pointer-events: none; }
  .mdsl-search-wrap:focus-within .mdsl-search-icon { color: var(--dsw-alias-label-primary); }
  .mdsl-search { width: 100%; height: 100%; padding: 0 28px 0 30px; border: 0; border-radius: 0; background: transparent; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; line-height: 20px; outline: none; }
  .mdsl-search::placeholder { color: var(--dsw-alias-label-caption); }
  .mdsl-search-clear { position: absolute; right: 4px; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
  .mdsl-search-clear:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .mdsl-search-clear:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-alias-state-business-primary); }

  .mdsl-body { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 0 2px 2px; scrollbar-width: thin; scrollbar-color: var(--dsh-scrollbar-thumb, var(--dsw-alias-scrollbar-bg-l2)) transparent; }
  .mdsl-body::-webkit-scrollbar { width: 8px; }
  .mdsl-body::-webkit-scrollbar-thumb { background: var(--dsh-scrollbar-thumb, var(--dsw-alias-scrollbar-bg-l2)); border: 2px solid transparent; border-radius: 999px; background-clip: content-box; }
  .mdsl-body::-webkit-scrollbar-thumb:hover { background: var(--dsh-scrollbar-thumb-hover, var(--dsw-alias-scrollbar-hover-l2)); border: 2px solid transparent; background-clip: content-box; }

  /* Sections: 10px of air between groups; a 22px heading that paints its
     header fill only while stuck to the top, so static groups stay flat
     instead of drawing a grey band each. */
  .mdsl-group { position: relative; }
  .mdsl-group + .mdsl-group { margin-top: 10px; }
  .mdsl-group-title { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 4px; padding: 4px 8px 2px; background: transparent; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; font-weight: 500; }
  .mdsl-group-title[data-stuck] { background: var(--dsw-alias-menu-group-header-fill, var(--dsw-alias-bg-overlay)); box-shadow: 0 0.5px 0 var(--dsw-alias-border-l1); }
  .mdsl-group-icon { display: inline-flex; color: var(--dsw-alias-brand-primary); }
  .mdsl-group-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  /* Row: 34px, the native menu row height. Selection is a 6% fill plus the
     trailing check; the 10% block read as a disabled row. */
  .mdsl-item { border-radius: var(--dsw-radius-md, 12px); }
  .mdsl-item:hover, .mdsl-item-current { background: var(--dsw-alias-interactive-bg-hover); }
  .mdsl-row { display: flex; align-items: center; gap: 6px; height: 34px; padding: 0 8px; border-radius: var(--dsw-radius-md, 12px); cursor: pointer; }
  .mdsl-row:focus-visible { outline: none; box-shadow: inset 0 0 0 2px var(--dsw-alias-state-business-primary); }
  .mdsl-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; }
  .mdsl-item-current .mdsl-name { font-weight: 500; }
  .mdsl-prov { flex: none; color: var(--dsw-alias-label-caption); font-size: 11px; line-height: 16px; }
  .mdsl-check { flex: none; display: inline-flex; color: var(--dsw-alias-label-primary); }
  .mdsl-star { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary); opacity: 0; cursor: pointer; }
  .mdsl-item:hover .mdsl-star, .mdsl-star-on, .mdsl-star:focus-visible { opacity: 1; }
  .mdsl-star:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .mdsl-star:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-alias-state-business-primary); }
  .mdsl-star-on { color: var(--dsw-alias-brand-primary); }

  /* Effort lives on the row: one click commits model + level. The provider
     default is the weight-only chip; the current row's pinned level gets a
     fill as well. Only the description still expands under the current row. */
  .mdsl-chips { display: flex; align-items: center; gap: 2px; flex: none; }
  .mdsl-chip { height: 20px; padding: 0 5px; border: 0; border-radius: 4px; background: transparent; color: var(--dsw-alias-label-tertiary); font-family: inherit; font-size: 11px; line-height: 20px; cursor: pointer; }
  .mdsl-chip:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .mdsl-chip:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-alias-state-business-primary); }
  .mdsl-chip-eff { color: var(--dsw-alias-label-secondary); font-weight: 500; }
  .mdsl-chip-on { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); font-weight: 500; }

  .mdsl-sub { padding: 2px 8px 8px; }
  .mdsl-desc { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 16px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }

  .mdsl-empty { padding: 16px 8px; text-align: center; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
  .mdsl-error { margin: 4px 2px; padding: 6px 8px; border-radius: 8px; background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); font-size: 11px; line-height: 16px; }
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

const star = (filled) => h(
  "svg",
  { width: 14, height: 14, viewBox: "0 0 24 24", fill: filled ? "currentColor" : "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
  h("path", { d: "M12 2.6l2.86 5.8 6.4.94-4.63 4.5 1.1 6.37L12 17.02 6.27 20.2l1.1-6.37-4.63-4.5 6.4-.94L12 2.6z", stroke: "currentColor", strokeWidth: 1.5, strokeLinejoin: "round" }),
);

const check = () => h(
  "svg",
  { width: 14, height: 14, viewBox: "0 0 14 14", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
  h("path", { d: "M2.8 7.4l2.6 2.6 5.8-6.4", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }),
);

const chevronDown = () => h(
  "svg",
  { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
  h("path", { d: "M3 4.75L6 7.75l3-3", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", strokeLinejoin: "round" }),
);

const closeIcon = () => h(
  "svg",
  { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
  h("path", { d: "M3 3l6 6M9 3L3 9", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }),
);

const searchIcon = () => h(
  "span",
  { className: "mdsl-search-icon" },
  h(
    "svg",
    { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true" },
    h("circle", { cx: 7, cy: 7, r: 5, stroke: "currentColor", strokeWidth: 1.4 }),
    h("line", { x1: 10.8, y1: 10.8, x2: 14, y2: 14, stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }),
  ),
);

function ModelSelectLite(props) {
  const sessionId = props.sessionId;
  const locked = props.locked === true;
  const triggerRef = React.useRef(null);
  const bodyRef = React.useRef(null);
  const searchRef = React.useRef(null);
  const [placement, setPlacement] = React.useState(null);
  const [open, setOpen] = React.useState(false);
  const [data, setData] = React.useState({ status: "idle", groups: [], failures: [], current: null, error: null });
  const [query, setQuery] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [, bump] = React.useState(0);

  const load = () => {
    // Keep the previous rows on screen while a re-open refreshes the catalog;
    // only a cold load shows the loading state (no flash on every open).
    setData((d) => (d.groups.length > 0 ? { ...d, error: null } : { ...d, status: "loading", error: null }));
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
    if (sessionId !== undefined) load();
  }, [sessionId]);

  // Opening the menu focuses the search field: typing filters immediately and
  // Escape lands on the menu's key handler for free. Focus lands once per open
  // — a resize or page scroll that re-places the card must not pull the caret
  // back out of the row the keyboard is on.
  const focusedForOpen = React.useRef(false);
  React.useEffect(() => {
    if (!open) {
      focusedForOpen.current = false;
      return;
    }
    if (placement === null || focusedForOpen.current) return;
    focusedForOpen.current = true;
    const el = searchRef.current;
    if (el) el.focus({ preventScroll: true });
  }, [open, placement]);

  // Measure the room around the trigger before painting: open upward while it
  // fits, flip downward when the window is short, clamp inside the viewport,
  // and cap the card height so the scrolling body always keeps its last row.
  const placeMenu = () => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 12;
    const gap = 6;
    const width = Math.min(420, window.innerWidth - margin * 2);
    const spaceAbove = rect.top - gap - margin;
    const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
    const side = spaceAbove >= spaceBelow ? "top" : "bottom";
    const maxHeight = Math.max(180, Math.min(440, side === "top" ? spaceAbove : spaceBelow));
    const left = Math.min(Math.max(margin, rect.right - width), window.innerWidth - width - margin);
    // Keep the placement object stable when nothing moved: every identity change
    // would re-run the sticky sync and could steal focus back to the search.
    setPlacement((prev) => {
      const next = {
        side,
        maxHeight,
        width,
        left,
        bottom: window.innerHeight - rect.top + gap,
        top: rect.bottom + gap,
      };
      if (
        prev !== null
        && prev.side === next.side
        && prev.maxHeight === next.maxHeight
        && prev.width === next.width
        && prev.left === next.left
        && prev.bottom === next.bottom
        && prev.top === next.top
      ) return prev;
      return next;
    });
  };

  React.useLayoutEffect(() => {
    if (open) placeMenu();
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    const reposition = (ev) => {
      // Scrolling the menu's own body must not re-anchor the card.
      const body = bodyRef.current;
      if (ev && ev.target instanceof Node && body !== null && body.contains(ev.target)) return;
      placeMenu();
    };
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  // Sticky headings paint their fill only while pinned to the top edge of the
  // scrolling body; a heading that merely sits at the top of its group stays
  // flat. rAF-throttled because the body scrolls at pointer speed.
  React.useEffect(() => {
    if (!open) return;
    const body = bodyRef.current;
    if (!body) return;
    let raf = 0;
    const sync = () => {
      raf = 0;
      const top = body.getBoundingClientRect().top;
      const heads = body.querySelectorAll(".mdsl-group-title");
      for (const head of heads) {
        if (head.getBoundingClientRect().top <= top + 1) head.setAttribute("data-stuck", "");
        else head.removeAttribute("data-stuck");
      }
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(sync); };
    body.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      body.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [open, placement, data.status, data.current, query]);

  // Re-opening lands on the current model instead of the top of the list.
  // useLayoutEffect so the jump happens before the card is painted.
  const locatedForOpen = React.useRef(false);
  React.useLayoutEffect(() => {
    if (!open) { locatedForOpen.current = false; return; }
    if (locatedForOpen.current || placement === null) return;
    if (data.status !== "ready" || query !== "") return;
    const body = bodyRef.current;
    if (!body) return;
    const item = body.querySelector('[data-current="true"]');
    if (item === null) { locatedForOpen.current = true; return; }
    const bodyRect = body.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    const delta = itemRect.top - bodyRect.top - (body.clientHeight - itemRect.height) / 2;
    body.scrollTop = Math.max(0, body.scrollTop + delta);
    locatedForOpen.current = true;
  }, [open, placement, data.status, query]);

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

  const selectSelection = (sel, keepOpen) => {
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
          setData((d) => ({ ...d, current: res.selected || null, error: null }));
          if (keepOpen) return;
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

  const toggleFav = (gid, mid) => {
    const key = `${gid}/${mid}`;
    const next = new Set(favorites);
    if (next.has(key)) next.delete(key); else next.add(key);
    favorites = next;
    bump((x) => x + 1);
  };

  const choose = (g, m) => {
    const effort = m.reasoning ? m.reasoning.defaultEffort : undefined;
    selectSelection({ provider: g.id, model: m.id, ...(effort === undefined ? {} : { reasoningEffort: effort }) }, false);
  };

  const chooseEffort = (g, m, effort) => {
    // Changing the level of the model already in use keeps the card open so
    // the user can compare levels; picking a level on another model commits
    // model + level in one click and closes.
    const sameModel = current !== null && current !== undefined
      && current.provider === g.id && current.model === m.id;
    selectSelection({ provider: g.id, model: m.id, ...(effort === undefined ? {} : { reasoningEffort: effort }) }, sameModel);
  };

  const current = data.current;
  const curGroup = current ? data.groups.find((g) => g.id === current.provider) : undefined;
  const curModel = curGroup ? curGroup.models.find((mm) => mm.id === current.model) : undefined;
  const providerName = curGroup ? curGroup.name : (current ? current.provider : "");
  const modelName = (curModel && curModel.name) || (current ? current.model : "");
  const pinnedEffort = current ? current.reasoningEffort : undefined;

  // Trigger effort: the pinned level, else the provider default, else "默认".
  let effortLabel;
  if (curModel && curModel.reasoning) {
    const shown = pinnedEffort !== undefined ? pinnedEffort : curModel.reasoning.defaultEffort;
    if (shown !== undefined) {
      const hit = (curModel.reasoning.efforts || []).find((e) => e.id === shown);
      effortLabel = hit ? hit.name : shown;
    } else {
      effortLabel = "默认";
    }
  }

  const q = query.trim().toLowerCase();
  const matches = (g, m) => q === "" || (m.name + " " + (m.description || "") + " " + g.name).toLowerCase().includes(q);

  let total = 0;
  const favEntries = [];
  const filteredGroups = [];
  for (const g of data.groups || []) {
    const models = [];
    for (const m of g.models || []) {
      total += 1;
      if (!matches(g, m)) continue;
      // Favorites move to the pinned top group instead of rendering twice.
      if (favorites.has(`${g.id}/${m.id}`)) favEntries.push({ g, m });
      else models.push(m);
    }
    if (models.length > 0) filteredGroups.push({ id: g.id, name: g.name, models });
  }
  const noMatch = data.status === "ready" && q !== "" && filteredGroups.length === 0 && favEntries.length === 0;

  const isCurrentModel = (g, m) => current !== null && current !== undefined && current.provider === g.id && current.model === m.id;

  const heading = (label, icon) => h(
    "div",
    { className: "mdsl-group-title" },
    icon ? h("span", { className: "mdsl-group-icon" }, icon) : null,
    h("span", { className: "mdsl-group-name" }, label),
  );

  const renderRow = (g, m, showProvider) => {
    const selected = isCurrentModel(g, m);
    const fav = favorites.has(`${g.id}/${m.id}`);
    const hasEfforts = !!(m.reasoning && m.reasoning.efforts && m.reasoning.efforts.length);
    const desc = typeof m.description === "string" && m.description !== "" ? m.description : undefined;
    // The level a click would commit: the pinned one on the current row, the
    // provider default on every other row.
    const rowEffort = selected ? pinnedEffort : (m.reasoning ? m.reasoning.defaultEffort : undefined);
    const stop = (ev) => { if (ev.key === "Enter" || ev.key === " ") ev.stopPropagation(); };
    const row = h(
      "div",
      {
        className: "mdsl-row",
        role: "button",
        tabIndex: 0,
        "aria-pressed": selected,
        title: desc,
        onClick: () => choose(g, m),
        onKeyDown: (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            choose(g, m);
          }
        },
      },
      h("span", { className: "mdsl-name" }, m.name),
      showProvider ? h("span", { className: "mdsl-prov" }, g.name) : null,
      hasEfforts
        ? h(
          "span",
          { className: "mdsl-chips", role: "group", "aria-label": "推理等级" },
          m.reasoning.efforts.map((e) => h(
            "button",
            {
              key: e.id,
              type: "button",
              title: e.description || e.name,
              "aria-pressed": rowEffort === e.id,
              className: "mdsl-chip" + (rowEffort === e.id ? (selected ? " mdsl-chip-on" : " mdsl-chip-eff") : ""),
              onClick: (ev) => {
                ev.stopPropagation();
                chooseEffort(g, m, e.id);
              },
              // A real button fires click on Enter/Space; keep the row's own
              // keyboard handler out of the way so the level wins.
              onKeyDown: stop,
            },
            e.name,
          )),
        )
        : null,
      h(
        "button",
        {
          type: "button",
          className: "mdsl-star" + (fav ? " mdsl-star-on" : ""),
          "aria-label": fav ? "取消收藏" : "收藏",
          "aria-pressed": fav,
          onClick: (ev) => {
            ev.stopPropagation();
            toggleFav(g.id, m.id);
          },
          onKeyDown: stop,
        },
        star(fav),
      ),
      selected ? h("span", { className: "mdsl-check" }, check()) : null,
    );

    const sub = selected && desc !== undefined
      ? h("div", { className: "mdsl-sub" }, h("div", { className: "mdsl-desc" }, desc))
      : null;

    return h(
      "div",
      {
        key: `${g.id}/${m.id}`,
        className: "mdsl-item" + (selected ? " mdsl-item-current" : ""),
        "data-current": selected ? "true" : undefined,
      },
      row,
      sub,
    );
  };

  const onMenuKeyDown = (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu();
      return;
    }
    if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
    const body = bodyRef.current;
    if (!body) return;
    const rows = Array.from(body.querySelectorAll(".mdsl-row"));
    if (rows.length === 0) return;
    ev.preventDefault();
    const at = rows.indexOf(document.activeElement);
    const step = ev.key === "ArrowDown" ? 1 : -1;
    const next = at === -1
      ? (step > 0 ? 0 : rows.length - 1)
      : (at + step + rows.length) % rows.length;
    rows[next].focus();
  };

  const triggerTitle = current
    ? (providerName ? providerName + " / " + modelName : modelName) + (effortLabel ? " / " + effortLabel : "")
    : "选择模型";

  return h(
    "div",
    { className: "mdsl-root" },
    h(
      "button",
      {
        ref: triggerRef,
        type: "button",
        className: "mdsl-trigger",
        onClick: () => { if (open) closeMenu(); else openMenu(); },
        disabled: locked,
        title: triggerTitle,
        "aria-haspopup": "dialog",
        "aria-expanded": open,
      },
      current && providerName ? h("span", { className: "mdsl-trigger-provider" }, providerName + "/") : null,
      h("span", { className: "mdsl-label" }, current ? modelName : "选择模型"),
      effortLabel ? h("span", { className: "mdsl-effort" }, effortLabel) : null,
      h("span", { className: "mdsl-chevron" + (open ? " mdsl-chevron-open" : "") }, chevronDown()),
    ),
    open ? h("div", { className: "mdsl-backdrop", onClick: closeMenu }) : null,
    open && placement !== null ? h(
      "div",
      {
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
        onKeyDown: onMenuKeyDown,
      },
      h(
        "div",
        { className: "mdsl-search-wrap" },
        searchIcon(),
        h("input", {
          ref: searchRef,
          className: "mdsl-search",
          type: "text",
          "aria-label": "搜索模型",
          placeholder: "搜索模型",
          value: query,
          onChange: (ev) => setQuery(ev.target.value),
        }),
        query !== ""
          ? h("button", {
            type: "button",
            className: "mdsl-search-clear",
            "aria-label": "清除搜索",
            onClick: () => {
              setQuery("");
              const el = searchRef.current;
              if (el) el.focus({ preventScroll: true });
            },
          }, closeIcon())
          : null,
      ),
      data.status === "error" ? h("div", { className: "mdsl-error" }, data.error || "加载失败") : null,
      data.failures && data.failures.length
        ? h("div", { className: "mdsl-error" }, data.failures.map((f) => f.name + ": " + f.message).join("；"))
        : null,
      h(
        "div",
        { className: "mdsl-body", ref: bodyRef, role: "group", "aria-label": "模型列表" },
        data.status === "loading" ? h("div", { className: "mdsl-empty" }, "加载中…") : null,
        data.status === "ready" && total === 0 ? h("div", { className: "mdsl-empty" }, "暂无可用模型") : null,
        noMatch ? h("div", { className: "mdsl-empty" }, "没有匹配的模型") : null,
        favEntries.length > 0
          ? h(
            "div",
            { className: "mdsl-group", key: FAVS_KEY },
            heading("收藏", star(true)),
            favEntries.map(({ g, m }) => renderRow(g, m, true)),
          )
          : null,
        filteredGroups.map((g) => h(
          "div",
          { className: "mdsl-group", key: g.id },
          heading(g.name),
          g.models.map((m) => renderRow(g, m, false)),
        )),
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
