/**
 * The Git page's commit list: IDEA's graph column, the subject with its ref badges,
 * and the author with the date. Layout comes from `lanes.js`.
 */
import { h } from "./shared.js";
import { graphRows } from "./lanes.js";

const CELL = 12;
const ROW = 30;
const MID = ROW / 2;
const LANES = 5;
const x = (column) => column * CELL + CELL / 2;
const lane = (column) => `bt-lane-${column % LANES}`;

/**
 * Render the newest commits as graph rows.
 * @param commits - `{ hash, parents, author, date, refs, subject }` in topological order.
 * @returns the list; empty hint for an empty list.
 */
export function CommitLog({ commits, layout, onSelectCommit }) {
  if (commits.length === 0) return h("div", { className: "bt-tab-empty" }, "暂无提交记录");
  const { rows, width } = layout ?? graphRows(commits);
  return h("div", { className: "bt-log" }, rows.map(({ commit, column, parents, top, bottom }) => {
    const edges = [];
    for (let i = 0; i < Math.max(top.length, bottom.length); i += 1) {
      if (i !== column && top[i] === true && bottom[i] === true) {
        edges.push(h("path", { key: `s${i}`, className: lane(i), d: `M${x(i)} 0V${ROW}` }));
      }
    }
    if (top[column] === true) {
      edges.push(h("path", { key: `in${column}`, className: lane(column), d: `M${x(column)} 0V${MID}` }));
    }
    for (const parent of parents) {
      if (parent === column) {
        edges.push(h("path", { key: `out${parent}`, className: lane(column), d: `M${x(column)} ${MID}V${ROW}` }));
      } else {
        edges.push(h("path", {
          key: `p${parent}`,
          className: lane(parent),
          d: `M${x(column)} ${MID}C${x(column)} ${MID + 8} ${x(parent)} ${MID + 8} ${x(parent)} ${ROW}`,
        }));
      }
    }
    const shortHash = commit.hash.slice(0, 7);
    const title = `${shortHash} · ${commit.author} · ${commit.date}\n${commit.subject}${onSelectCommit ? "\n点击复制短哈希" : ""}`;
    return h("div", {
      key: commit.hash, className: "bt-log-row",
      "data-clickable": onSelectCommit ? "" : undefined,
      title,
      onClick: onSelectCommit ? () => onSelectCommit(commit) : undefined,
    },
      h("svg", { className: "bt-log-graph", width: Math.max(1, width) * CELL, height: ROW, "aria-hidden": "true" },
        edges,
        h("circle", { className: `bt-lane-node ${lane(column)}`, cx: x(column), cy: MID, r: 3.2 })),
      h("span", { className: "bt-log-cell" },
        h("span", { className: "bt-log-subject" }, commit.subject),
        commit.refs.map((ref) => h("span", { key: `${ref.kind}:${ref.name}`, className: "bt-log-ref", "data-kind": ref.kind, title: ref.name }, ref.name))),
      h("span", { className: "bt-log-meta" },
        h("span", { className: "bt-log-author" }, commit.author),
        h("span", { className: "bt-log-date" }, commit.date.length === 10 ? commit.date.slice(5) : commit.date)));
  }));
}
