/**
 * dsh-idea-git-tool — Client half.
 *
 * Additive entries only; nothing shipped is replaced:
 *   - `sidebar.session.row.trailing`: the branch name of the Session's checkout, after Forge's row
 *     icons, and a button that opens the branches popup for that Session (IDEA's branch widget).
 *   - `conversation.hero.options` (new Session): the same popup, anchored in the hero row.
 *   - a `contextMenus` contribution for the checkout's directory rows: "分支与工作树…", which opens
 *     the popup at the pointer through a `shell.overlay` entry.
 *   - a right-sidebar "Git" page: the checkout's branches, remote branches, worktrees and commit log.
 *
 * Persistent-plugin transport (the `plugin-dashboard` / `model-select-plus` pattern):
 * data rides the host webserver via `fetch`; CSS is a `<style>` tag. The shipped
 * `Menu`, `Modal` and icons come from `@deepseek-ai/dsh-client-ui-primitives` through
 * the ModuleLoader's `require`, as `worksop-plus` does.
 */
import {
  IconBranch, IconChevron, Menu, basename, getJson, h, projectionValue, selectSessionDirectory, store, useCheckout, useEffect, useState, useSyncExternalStore,
} from "./shared.js";
import { BranchPopup, GitTab, GitTabTitle } from "./branch-popup.js";

export const name = "dsh-idea-git-tool";
export const inject = ["slots", "sessions", "contextMenus", "sidebarRightTabs"];

const STYLE_TAG = "dsh-idea-git-tool/style";
const TAB_ID = "idea-git-tool";
const TAB_KIND = "idea-git-tool.git";

const CSS = `
  .bt-badge { display: inline-flex; align-items: center; gap: 3px; height: 20px; min-width: 0; max-width: 112px; padding: 0 5px; border: 0; border-radius: var(--dsw-radius-xs, 4px); background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent); color: var(--dsw-alias-label-tertiary); font-family: var(--ds-font-family-code); font-size: 12px; line-height: 16px; white-space: nowrap; cursor: default; }
  .bt-badge[data-detached] { font-style: italic; }
  .bt-badge svg { flex: none; opacity: 0.8; }
  .bt-badge-name { overflow: hidden; text-overflow: ellipsis; }

  .bt-hover-git { display: flex; align-items: flex-start; gap: 6px; min-width: 0; font-size: 12px; line-height: 16px; color: var(--dsw-alias-hovercard-label-secondary, var(--dsw-alias-label-secondary)); }
  .bt-hover-git svg { flex: none; margin-top: 2px; color: var(--dsw-alias-hovercard-label-tertiary, var(--dsw-alias-label-tertiary)); }
  .bt-hover-git-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .bt-hover-git-main { font-family: var(--ds-font-family-code); color: var(--dsw-alias-hovercard-label-primary, var(--dsw-alias-label-primary)); overflow-wrap: anywhere; }
  .bt-hover-git-sub { font-family: var(--ds-font-family-code); font-size: 11.5px; color: var(--dsw-alias-hovercard-label-tertiary, var(--dsw-alias-label-tertiary)); overflow-wrap: anywhere; }

  .bt-hero { display: inline-flex; align-items: center; gap: 5px; height: 28px; min-width: 0; max-width: 240px; padding: 0 6px 0 8px; border: 0.5px solid transparent; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; font-weight: 500; line-height: 20px; white-space: nowrap; cursor: pointer; transition: background 120ms ease, color 120ms ease, border-color 120ms ease; }
  .bt-hero:hover, .bt-hero[aria-expanded="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .bt-hero[data-targeted] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 28%, transparent); color: var(--dsw-alias-state-business-primary); }
  .bt-hero[data-targeted] .bt-hero-icon, .bt-hero[data-targeted] .bt-hero-chevron { color: var(--dsw-alias-state-business-primary); }
  .bt-hero[data-target-error] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent); color: var(--dsw-alias-state-error-primary); }
  .bt-hero[data-target-error] .bt-hero-icon, .bt-hero[data-target-error] .bt-hero-chevron { color: var(--dsw-alias-state-error-primary); }
  .bt-hero svg { flex: none; }
  .bt-hero-icon { color: var(--dsw-alias-label-tertiary); transition: color 120ms ease; }
  .bt-hero:hover .bt-hero-icon, .bt-hero[aria-expanded="true"] .bt-hero-icon { color: var(--dsw-alias-label-secondary); }
  .bt-hero-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-family: var(--ds-font-family-code); font-size: 12.5px; }
  .bt-hero-chevron { color: var(--dsw-alias-label-tertiary); transition: transform 120ms ease; }
  .bt-hero[aria-expanded="true"] .bt-hero-chevron { transform: rotate(180deg); }

  .bt-hero:focus-visible, .bt-icon:focus-visible, .bt-sec-btn:focus-visible, .bt-act:focus-visible, .bt-act-icon:focus-visible, .bt-search-clear:focus-visible, .bt-repo-item:focus-visible, .bt-card-exit:focus-visible, .bt-target-clear:focus-visible, .bt-log-toggle:focus-visible, .bt-log-more:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }

  .bt-menu { min-width: min(296px, calc(100vw - 24px)); max-width: min(380px, calc(100vw - 24px)); }
  .bt-back-label { font-family: var(--dsw-font-family); font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
  .bt-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-width: 0; }
  .bt-row-main { min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code); font-size: 12.5px; line-height: 18px; }
  .bt-row-meta { display: inline-flex; align-items: center; gap: 5px; flex: 0 1 auto; min-width: 0; max-width: 52%; }
  .bt-row-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-tertiary); font-family: var(--ds-font-family-code); font-size: 11px; line-height: 16px; }
  .bt-ref-prefix { color: var(--dsw-alias-label-tertiary); }
  .bt-ref-leaf { color: inherit; }
  .bt-icon-accent { display: inline-flex; align-items: center; color: var(--dsw-alias-state-business-primary); }
  .bt-menu-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; }

  .bt-tag { display: inline-flex; align-items: center; flex: none; height: 18px; padding: 0 6px; border-radius: 999px; font-family: var(--dsw-font-family); font-size: 10.5px; font-weight: 500; line-height: 1; white-space: nowrap; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
  .bt-tag[data-tone="current"] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); color: var(--dsw-alias-state-business-primary); }
  .bt-tag[data-tone="worktree"] { background: color-mix(in srgb, var(--dsw-alias-state-done-primary, var(--dsw-static-violet-600)) 10%, transparent); color: var(--dsw-alias-state-done-primary, var(--dsw-static-violet-600)); }
  .bt-tag[data-tone="warn"] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); color: var(--dsw-alias-state-warn-primary); }
  .bt-tag[data-tone="synced"] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); color: var(--dsw-alias-state-success-primary); }

  .bt-deltas { display: inline-flex; align-items: center; gap: 4px; flex: none; font-family: var(--ds-font-family-code); font-size: 11px; font-weight: 500; font-variant-numeric: tabular-nums; line-height: 16px; }
  .bt-delta { display: inline-flex; align-items: center; height: 18px; padding: 0 5px; border-radius: var(--dsw-radius-xs, 4px); }
  .bt-delta-ahead { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 11%, transparent); color: var(--dsw-alias-state-business-primary); }
  .bt-delta-behind { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); color: var(--dsw-alias-state-warn-primary); }

  .bt-dialog { display: flex; flex-direction: column; gap: 8px; padding: 2px 0 0; }
  .bt-dialog-base { display: flex; align-items: center; gap: 6px; min-width: 0; margin-bottom: 2px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
  .bt-dialog-base-ref { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; height: 22px; padding: 0 8px; border-radius: var(--dsw-radius-xs, 4px); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font-family: var(--ds-font-family-code); font-size: 12px; }
  .bt-dialog-base-ref svg { flex: none; }
  .bt-dialog-base-ref span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bt-dialog label { font-size: 12.5px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
  .bt-input { box-sizing: border-box; width: 100%; }
  .bt-input input { font-family: var(--ds-font-family-code); font-size: 13px; }
  .bt-input.bt-input-invalid, .bt-input.bt-input-invalid:focus-within { border-color: var(--dsw-alias-state-error-primary); }
  .bt-dialog-msg { margin: 0; min-height: 36px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
  .bt-dialog-msg.bt-error { color: var(--dsw-alias-state-error-primary); }
  .bt-confirm-lead { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
  .bt-confirm-card { display: flex; flex-direction: column; gap: 3px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-module-platform); min-width: 0; }
  .bt-confirm-title { display: flex; align-items: center; gap: 6px; min-width: 0; font-family: var(--ds-font-family-code); font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); }
  .bt-confirm-title svg { flex: none; color: var(--dsw-alias-label-tertiary); }
  .bt-confirm-title span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bt-confirm-path { font-family: var(--ds-font-family-code); font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
  .bt-confirm-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
  button.bt-btn-danger.bt-btn-danger { background: var(--dsw-static-red-600, var(--dsw-alias-state-error-primary)); color: var(--dsw-alias-label-on-color); }
  button.bt-btn-danger.bt-btn-danger:hover:not(:disabled) { filter: brightness(0.92); }

  .bt-title-icon { display: inline-flex; flex: none; color: var(--dsw-alias-label-secondary); }
  .bt-title-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bt-tab { display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); font-size: var(--dsh-content-font-size-secondary, 13px); line-height: 1.45; }
  .bt-tab-head { display: flex; flex: none; align-items: center; gap: 6px; box-sizing: border-box; height: 38px; padding: 0 8px 0 14px; border-bottom: 0.5px solid var(--dsw-alias-border-l3); }
  .bt-tab-repo-icon { display: inline-flex; flex: none; color: var(--dsw-alias-label-tertiary); }
  .bt-tab-repo { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 600; }
  .bt-tab-head-actions { display: inline-flex; flex: none; align-items: center; gap: 2px; }
  .bt-icon { width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center; padding: 0; border: 0; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; transition: background 120ms ease, color 120ms ease; }
  .bt-icon:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .bt-icon:disabled { opacity: .4; cursor: default; }
  .bt-tab-search { flex: none; padding: 8px 10px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
  .bt-tab-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; margin-right: 2px; padding: 10px 8px 16px 10px; display: flex; flex-direction: column; gap: 10px; }
  .bt-repos { display: flex; flex-direction: column; gap: 4px; }
  .bt-repos-head { display: flex; align-items: center; padding: 0 6px; font-size: 11.5px; font-weight: 500; color: var(--dsw-alias-label-tertiary); }
  .bt-repo-list { display: flex; flex-direction: column; gap: 2px; max-height: 152px; overflow-y: auto; }
  .bt-repo-item { display: flex; align-items: center; gap: 7px; width: 100%; min-height: 28px; padding: 3px 8px; border: 0.5px solid transparent; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; text-align: left; cursor: pointer; transition: background 100ms ease, border-color 100ms ease; }
  .bt-repo-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
  .bt-repo-item[data-active] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 8%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 24%, transparent); }
  .bt-repo-item-icon { display: inline-flex; flex: none; color: var(--dsw-alias-label-tertiary); }
  .bt-repo-item[data-active] .bt-repo-item-icon { color: var(--dsw-alias-state-business-primary); }
  .bt-repo-item-name { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code); font-size: 12px; line-height: 18px; }
  .bt-repo-item[data-active] .bt-repo-item-name { font-weight: 600; }
  .bt-repo-single { display: flex; align-items: center; gap: 6px; padding: 0 2px; min-width: 0; }
  .bt-repo-single-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code); font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }
  .bt-card { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform); }
  .bt-card-top { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .bt-card-branch { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code); font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
  .bt-card-sub { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }
  .bt-card-upstream { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code); font-size: 11px; }
  .bt-card-exit { margin-left: auto; height: 20px; padding: 0 7px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-xs, 4px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; font-weight: 500; cursor: pointer; transition: background 100ms ease, color 100ms ease; }
  .bt-card-exit:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .bt-card-exit:disabled { opacity: 0.45; cursor: default; }
  .bt-target-bar { display: flex; align-items: center; gap: 6px; padding: 6px 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-module-platform); min-width: 0; }
  .bt-target-text { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code); font-size: 12px; color: var(--dsw-alias-label-primary); }
  .bt-target-clear { flex: none; height: 20px; padding: 0 6px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; cursor: pointer; }
  .bt-target-clear:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .bt-target-clear:disabled { opacity: 0.45; cursor: default; }
  .bt-search { display: flex; align-items: center; gap: 6px; box-sizing: border-box; height: 30px; padding: 0 4px 0 9px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-tertiary); transition: border-color 120ms ease; }
  .bt-search:focus-within { border-color: var(--dsw-alias-state-business-primary); }
  .bt-search svg { flex: none; }
  .bt-search input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; font: inherit; font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-primary); }
  .bt-search input::placeholder { color: var(--dsw-alias-label-tertiary); }
  .bt-search-clear { width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center; padding: 0; border: 0; border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }
  .bt-search-clear:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .bt-tab-sec-group { display: flex; flex-direction: column; gap: 1px; }
  .bt-sec-btn { display: flex; align-items: center; gap: 5px; width: 100%; height: 26px; padding: 0 6px; border: 0; border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 11.5px; font-weight: 500; text-align: left; cursor: pointer; transition: background 120ms ease, color 120ms ease; }
  .bt-sec-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
  .bt-sec-chevron { flex: none; transition: transform 120ms ease; }
  .bt-sec-btn[aria-expanded="true"] .bt-sec-chevron { transform: rotate(90deg); }
  .bt-sec-count { margin-left: auto; font-family: var(--ds-font-family-code); font-size: 11px; font-variant-numeric: tabular-nums; opacity: 0.85; }
  .bt-tab-list { display: flex; flex-direction: column; gap: 1px; }
  .bt-tab-row { display: flex; align-items: center; gap: 7px; min-height: 30px; padding: 4px 8px; border-radius: var(--dsw-radius-sm, 8px); transition: background 100ms ease; }
  .bt-tab-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
  .bt-tab-row[data-current] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 7%, transparent); }
  .bt-tab-row[data-current]:hover { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 11%, transparent); }
  .bt-tab-row-icon { display: inline-flex; flex: none; align-items: center; color: var(--dsw-alias-label-tertiary); }
  .bt-tab-row[data-current] .bt-tab-row-icon { color: var(--dsw-alias-state-business-primary); }
  .bt-tab-main { display: flex; flex-direction: column; gap: 1px; flex: 1 1 0; min-width: 0; }
  .bt-tab-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code); font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-primary); }
  .bt-tab-row[data-current] .bt-tab-name { font-weight: 600; }
  .bt-tab-sub { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code); font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); }
  .bt-tab-meta { display: inline-flex; align-items: center; gap: 5px; flex: 0 1 auto; min-width: 0; max-width: 48%; }
  .bt-tab-note { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code); font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
  .bt-tab-actions { display: none; align-items: center; gap: 4px; flex: none; }
  @media (hover: hover) {
    .bt-tab-row[data-actionable]:hover .bt-tab-meta,
    .bt-tab-row[data-actionable]:focus-within .bt-tab-meta { display: none; }
    .bt-tab-row:hover .bt-tab-actions,
    .bt-tab-row:focus-within .bt-tab-actions { display: inline-flex; }
  }
  @media (hover: none) {
    .bt-tab-actions { display: inline-flex; }
  }
  .bt-act { height: 22px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-xs, 6px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 11px; font-weight: 500; line-height: 1; white-space: nowrap; cursor: pointer; transition: background 100ms ease, border-color 100ms ease; }
  .bt-act:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-solid); border-color: var(--dsw-alias-border-l4); }
  .bt-act:disabled, .bt-act-icon:disabled { opacity: .45; cursor: default; }
  .bt-act-icon { width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center; padding: 0; border: 0; border-radius: var(--dsw-radius-xs, 6px); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; transition: background 100ms ease, color 100ms ease; }
  .bt-act-icon:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .bt-act-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); }
  .bt-tab-empty { display: inline-flex; align-items: center; gap: 6px; padding: 10px 8px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
  .bt-tab-state { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 28px 20px; text-align: center; color: var(--dsw-alias-label-secondary); }
  .bt-tab-state-icon { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; border-radius: 50%; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-tertiary); margin-bottom: 2px; }
  .bt-tab-state-title { margin: 0; font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); }
  .bt-tab-state-desc { margin: 0; max-width: 240px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
  .bt-tab-empty-filter { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 28px 16px; text-align: center; font-size: 12px; color: var(--dsw-alias-label-tertiary); }

  .bt-log { display: flex; flex-direction: column; }
  .bt-log-tools { display: flex; align-items: center; justify-content: flex-end; padding: 2px 6px 4px; }
  .bt-log-toggle { height: 20px; padding: 0 7px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 11px; cursor: pointer; transition: background 100ms ease, color 100ms ease, border-color 100ms ease; }
  .bt-log-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .bt-log-toggle[data-active] { border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); color: var(--dsw-alias-state-business-primary); }
  .bt-log-more { margin: 6px auto 2px; height: 24px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11.5px; cursor: pointer; transition: background 100ms ease, color 100ms ease; }
  .bt-log-more:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
  .bt-log-more:disabled { opacity: 0.45; cursor: default; }
  .bt-log-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 8px; height: 30px; padding: 0 8px 0 4px; border-radius: var(--dsw-radius-sm, 8px); transition: background 100ms ease; }
  .bt-log-row[data-clickable] { cursor: pointer; }
  .bt-log-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
  .bt-log-graph { display: block; flex: none; overflow: visible; }
  .bt-log-graph path { fill: none; stroke-width: 1.75; stroke-linecap: round; }
  .bt-lane-node { stroke: none; }
  .bt-log-cell { display: flex; align-items: center; gap: 5px; min-width: 0; }
  .bt-log-subject { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-primary); }
  .bt-log-ref { flex: none; display: inline-block; max-width: 82px; height: 18px; padding: 0 5px; box-sizing: border-box; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xs, 4px); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font-family: var(--ds-font-family-code); font-size: 10.5px; font-weight: 500; line-height: 17px; }
  .bt-log-ref[data-kind="head"] { border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); color: var(--dsw-alias-state-business-primary); }
  .bt-log-ref[data-kind="tag"] { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); color: var(--dsw-alias-state-warn-primary); }
  .bt-log-meta { display: inline-flex; align-items: center; gap: 5px; flex: 0 1 auto; max-width: 96px; overflow: hidden; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; white-space: nowrap; }
  .bt-log-author { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .bt-log-date { flex: none; font-family: var(--ds-font-family-code); font-variant-numeric: tabular-nums; opacity: 0.85; }
  .bt-lane-0 { stroke: var(--dsw-alias-chart-messages, var(--dsw-alias-state-business-primary)); fill: var(--dsw-alias-chart-messages, var(--dsw-alias-state-business-primary)); }
  .bt-lane-1 { stroke: var(--dsw-alias-chart-tools, var(--dsw-alias-state-business-primary)); fill: var(--dsw-alias-chart-tools, var(--dsw-alias-state-business-primary)); }
  .bt-lane-2 { stroke: var(--dsw-alias-state-success-primary); fill: var(--dsw-alias-state-success-primary); }
  .bt-lane-3 { stroke: var(--dsw-alias-state-warn-primary); fill: var(--dsw-alias-state-warn-primary); }
  .bt-lane-4 { stroke: var(--dsw-alias-chart-system, var(--dsw-alias-label-tertiary)); fill: var(--dsw-alias-chart-system, var(--dsw-alias-label-tertiary)); }

  @keyframes btSpin { to { transform: rotate(360deg); } }
  .bt-spin { animation: btSpin 900ms linear infinite; }
  @media (prefers-reduced-motion: reduce) {
    .bt-hero, .bt-hero-icon, .bt-hero-chevron, .bt-icon, .bt-search, .bt-sec-btn, .bt-sec-chevron, .bt-tab-row, .bt-act, .bt-act-icon, .bt-log-row, .bt-card-exit, .bt-log-toggle, .bt-log-more { transition: none; }
    .bt-spin { animation: none; }
  }
`;

function injectStyle() {
  if (typeof document === "undefined") return () => {};
  const existing = document.querySelector(`style[data-plugin="${STYLE_TAG}"]`);
  if (existing) { existing.textContent = CSS; return () => {}; }
  const tag = document.createElement("style");
  tag.dataset.plugin = STYLE_TAG;
  tag.textContent = CSS;
  document.head.appendChild(tag);
  return () => { tag.remove(); };
}

/** Summarize checkout state for compact Session row & Hero badges (handles single repo and nested sub-repos). */
function checkoutLabel(info) {
  if (info == null) return null;
  if (info.root != null) {
    return {
      text: info.branch ?? "HEAD",
      title: info.branch === null ? "分离头指针 (HEAD)" : `分支 ${info.branch}`,
      detached: info.branch === null,
      multi: false,
    };
  }
  const repos = info.repos ?? [];
  if (repos.length === 0) return null;
  if (repos.length === 1) {
    const repo = repos[0];
    const branch = repo.branch ?? "HEAD";
    return {
      text: `${repo.name}:${branch}`,
      title: `子仓库 ${repo.rel} · 分支 ${branch}`,
      detached: repo.branch === null,
      multi: false,
    };
  }
  const preview = repos.slice(0, 6).map((r) => `${r.rel} (${r.branch ?? "HEAD"})`).join("\n");
  return {
    text: `${repos.length} 仓库`,
    title: repos.length > 6 ? `${preview}\n…共 ${repos.length} 个子仓库` : preview,
    detached: false,
    multi: true,
  };
}

/** Non-interactive branch pill on a Session row: shown only for the active session or when branch differs from workspace cwd. */
function BranchBadge({ sessionId, useSessions }) {
  const cwd = useSessions((state) => selectSessionDirectory(state, sessionId));
  const baseCwd = useSessions((state) => state.byId[sessionId]?.cwd);
  const isActive = useSessions((state) => (state.byId[sessionId]?.retainedBy?.mainView ?? 0) > 0);
  // Forge draws its own branch glyph while the Session works in a worktree it created; then only the name is added.
  const forgeWorktree = useSessions((state) => projectionValue(state, sessionId, "forgeWorktree") ?? null);
  const info = useCheckout(cwd);
  const baseInfo = useCheckout(baseCwd !== undefined && baseCwd !== cwd ? baseCwd : undefined);
  const badge = checkoutLabel(info);
  if (badge === null) return null;
  const baseBadge = baseCwd !== undefined && baseCwd !== cwd ? checkoutLabel(baseInfo) : null;
  const differsFromWorkspace = baseCwd !== undefined && cwd !== baseCwd && (baseBadge === null || baseBadge.text !== badge.text);
  if (!isActive && !differsFromWorkspace && forgeWorktree === null) return null;
  return h("span", {
    className: "bt-badge",
    title: badge.title,
    "data-idea-git-tool": "",
    "data-detached": badge.detached ? "" : undefined,
  },
    forgeWorktree === null && IconBranch && h(IconBranch, { size: 12 }),
    h("span", { className: "bt-badge-name" }, badge.text));
}

/** Git checkout summary inside the Session row's hover card. */
function BranchHoverInfo({ sessionId, useSessions }) {
  const cwd = useSessions((state) => selectSessionDirectory(state, sessionId));
  const info = useCheckout(cwd);
  const badge = checkoutLabel(info);
  if (badge === null) return null;
  const repos = info.repos ?? [];
  return h("div", { className: "bt-hover-git", "data-idea-git-tool-hover": "" },
    IconBranch && h(IconBranch, { size: 12 }),
    h("div", { className: "bt-hover-git-body" },
      h("span", { className: "bt-hover-git-main" }, badge.multi ? `${repos.length} 个子仓库` : badge.text),
      badge.multi && repos.slice(0, 3).map((r) => h("span", { key: r.path, className: "bt-hover-git-sub" }, `${r.rel} (${r.branch ?? "HEAD"})`)),
      badge.multi && repos.length > 3 && h("span", { className: "bt-hover-git-sub" }, `…共 ${repos.length} 个子仓库`)));
}

/** New Session: pick and pin a branch or worktree target for this Session before the first turn. */
function HeroBranches({ sessionId, useProjection, useSessions, notify }) {
  const projected = useProjection("workingDirectory");
  const listed = useSessions((state) => selectSessionDirectory(state, sessionId));
  const cwd = projected ?? listed;
  const info = useCheckout(cwd);
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState(null);

  useEffect(() => {
    if (!sessionId) { setTarget(null); return; }
    const ac = new AbortController();
    void getJson(`/target?sessionId=${encodeURIComponent(sessionId)}`, { signal: ac.signal })
      .then((res) => { if (!ac.signal.aborted && res.ok === true) setTarget(res.target ?? null); })
      .catch(() => {});
    return () => { ac.abort(); };
  }, [sessionId, cwd]);

  const badge = Menu === undefined ? null : checkoutLabel(info);
  if (badge === null) return null;
  const targetText = target === null
    ? null
    : target.kind === "create"
      ? `新建工作树: ${target.ref}`
      : target.kind === "worktree"
        ? `工作树: ${target.ref ?? basename(target.path)}`
        : `分支: ${target.ref}`;
  const targetTitle = target === null
    ? badge.title
    : [
      `已指定工作目标: ${targetText}`,
      `仓库: ${target.repoRel ?? target.repo}`,
      target.path ? `目录: ${target.path}` : null,
      target.status === "failed"
        ? `切换失败: ${target.error ?? "未知错误"}`
        : target.status === "applied"
          ? "状态: 已生效"
          : "状态: 发送首条消息时自动生效",
    ].filter(Boolean).join("\n");
  const anchor = h("button", {
    type: "button", className: "bt-hero", "aria-haspopup": "menu", "aria-expanded": open,
    "aria-label": "分支与工作树", title: targetTitle,
    "data-targeted": target !== null ? "" : undefined,
    "data-target-error": target?.status === "failed" ? "" : undefined,
    onClick: () => { setOpen(!open); },
  },
    IconBranch && h(IconBranch, { size: 14, className: "bt-hero-icon" }),
    h("span", { className: "bt-hero-name" }, targetText ?? (badge.multi ? `${info.repos.length} 个仓库` : badge.text)),
    IconChevron && h(IconChevron, { size: 12, className: "bt-hero-chevron" }));
  return h(BranchPopup, {
    open, onClose: () => setOpen(false), sessionId, cwd, notify, anchor,
    mode: "target", target, onTargetChange: setTarget,
  });
}

// The context-menu entry opens the popup at the pointer: one request shared with the overlay entry.
const lastPointer = { x: 0, y: 0 };
const popupRequest = {
  current: null,
  listeners: new Set(),
  open(sessionId, repo = null) { this.current = { sessionId, repo, x: lastPointer.x, y: lastPointer.y }; for (const listener of this.listeners) listener(); },
  close() { if (this.current === null) return; this.current = null; for (const listener of this.listeners) listener(); },
};

/** The popup the context-menu entry opens, anchored at the pointer. */
function PointerPopup({ notify, cwdOf }) {
  const request = useSyncExternalStore(
    (listener) => { popupRequest.listeners.add(listener); return () => { popupRequest.listeners.delete(listener); }; },
    () => popupRequest.current,
  );
  if (request === null) return null;
  return h(BranchPopup, {
    open: true, onClose: () => popupRequest.close(), sessionId: request.sessionId, cwd: cwdOf(request.sessionId),
    notify, anchorPoint: request, contextual: true, initialRepo: request.repo ?? null,
  });
}

export function apply(ctx) {
  ctx.effect(() => injectStyle(), "idea-git-tool: style");
  const notify = (message) => ctx.contextMenus.notify(message, false);
  ctx.effect(() => ctx.slots.inject("sidebar.session.row.trailing", () => ctx.slots.register(
    { name: "sidebar.session.row.trailing", id: "idea-git-tool", order: 20 },
    BranchBadge,
  )), "idea-git-tool: row badge");
  ctx.effect(() => ctx.slots.inject("sidebar.session.row.hover", () => ctx.slots.register(
    { name: "sidebar.session.row.hover", id: "idea-git-tool", order: 20 },
    BranchHoverInfo,
  )), "idea-git-tool: row hover");
  ctx.effect(() => ctx.slots.inject("conversation.hero.options", () => ctx.slots.register(
    { name: "conversation.hero.options", id: "idea-git-tool", order: 10, inject: () => ({ notify }) },
    HeroBranches,
  )), "idea-git-tool: hero option");
  ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register(
    { name: "shell.overlay", id: "idea-git-tool.popup", inject: () => ({ notify, cwdOf: (sessionId) => selectSessionDirectory(ctx.sessions.list.getSnapshot(), sessionId) }) },
    PointerPopup,
  )), "idea-git-tool: pointer popup");
  // The checkout's own rows, or a parent directory holding nested Git repos (and those sub-repo rows themselves).
  ctx.effect(() => ctx.contextMenus.register({
    id: "idea-git-tool.directory", target: "directory", order: 110,
    resolve: async ({ sessionId, path }, signal) => {
      if (Menu === undefined) return [];
      const cwd = selectSessionDirectory(ctx.sessions.list.getSnapshot(), sessionId);
      if (cwd === undefined) return [];
      const info = await getJson(`/checkout?cwd=${encodeURIComponent(cwd)}`, { signal });
      signal.throwIfAborted();
      if (info.ok !== true) return [];
      if (info.root !== null) {
        if (path !== info.root && path !== cwd) return [];
        return [{ id: "branches", label: "分支与工作树…", separatorBefore: true, run: () => popupRequest.open(sessionId, null) }];
      }
      const repos = info.repos ?? [];
      if (repos.length === 0) return [];
      const matched = repos.find((r) => r.path === path);
      if (matched === undefined && path !== cwd) return [];
      return [{ id: "branches", label: "分支与工作树…", separatorBefore: true, run: () => popupRequest.open(sessionId, matched?.path ?? null) }];
    },
  }), "idea-git-tool: directory menu");
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: TAB_ID, kind: TAB_KIND, priority: "extension", multiple: false, title: () => "Git",
    guide: [{ id: TAB_KIND, order: 32, title: () => "Git", description: () => "分支、远端分支、工作树与提交", ...(IconBranch ? { icon: IconBranch } : {}) }],
  }), "idea-git-tool: tab type");
  ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register(
    { name: "sidebar.right.pane.tab", key: TAB_ID, inject: () => ({ notify }) },
    GitTab,
  )), "idea-git-tool: tab body");
  ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register(
    { name: "sidebar.right.pane.tab.title", key: TAB_ID },
    GitTabTitle,
  )), "idea-git-tool: tab title");

  const onPointer = (event) => { lastPointer.x = event.clientX; lastPointer.y = event.clientY; };
  const onVisible = () => { if (document.visibilityState === "visible") store.refresh(); };
  document.addEventListener("pointerdown", onPointer, true);
  document.addEventListener("contextmenu", onPointer, true);
  window.addEventListener("focus", store.refresh);
  document.addEventListener("visibilitychange", onVisible);
  ctx.effect(() => () => {
    document.removeEventListener("pointerdown", onPointer, true);
    document.removeEventListener("contextmenu", onPointer, true);
    window.removeEventListener("focus", store.refresh);
    document.removeEventListener("visibilitychange", onVisible);
  }, "idea-git-tool: listeners");
}
