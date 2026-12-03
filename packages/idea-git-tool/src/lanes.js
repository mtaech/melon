/**
 * Lane layout for a commit list in `git log --topo-order` order, the shape the Git page's
 * graph draws. Pure: no React and no DOM, so node:test covers it directly.
 *
 * A lane holds the hash Git will list next in that column. Each row records the lanes
 * entering it from above, the commit's own column, the columns its parents continue in,
 * and the lanes leaving it below. A commit enters an existing lane when some parent put
 * it there, otherwise it starts a new column.
 */

/**
 * Lay out one commit list.
 * @param commits - `{ hash, parents }` in Git's topological order, newest first.
 * @returns `{ rows, width }`: one row per commit and the widest lane count.
 */
export function graphRows(commits) {
  const lanes = [];
  const rows = [];
  let width = 0;
  for (const commit of commits) {
    let column = lanes.indexOf(commit.hash);
    const top = lanes.map((hash) => hash !== null);
    if (column === -1) {
      column = lanes.indexOf(null);
      if (column === -1) { column = lanes.length; lanes.push(null); }
    } else {
      lanes[column] = null;
    }
    const parents = commit.parents.map((hash, idx) => {
      let at = lanes.indexOf(hash);
      if (at === -1) {
        if (idx === 0 && lanes[column] === null) {
          at = column;
        } else {
          at = lanes.indexOf(null);
          if (at === -1) { at = lanes.length; lanes.push(null); }
        }
        lanes[at] = hash;
      }
      return at;
    });
    const bottom = lanes.map((hash) => hash !== null);
    width = Math.max(width, top.length, bottom.length, column + 1);
    rows.push({ commit, column, parents, top, bottom });
  }
  return { rows, width };
}
