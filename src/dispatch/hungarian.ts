// Minimum-cost assignment (Hungarian / Kuhn-Munkres algorithm, O(n^3) with row/column potentials).
// Input: cost[i][j] = cost of giving job i to worker j. Rectangular matrices are padded internally.
// Returns, for each row i, the column it is assigned to, or -1 when its only options were INFEASIBLE.

export const INFEASIBLE = 1e12;

export function hungarian(cost: number[][]): number[] {
  const rows = cost.length;
  if (rows === 0) return [];
  const cols = cost[0].length;
  const n = Math.max(rows, cols);
  // 1-indexed square matrix, padded with INFEASIBLE.
  const a = (i: number, j: number) => (i <= rows && j <= cols ? cost[i - 1][j - 1] : INFEASIBLE);

  const u = new Array<number>(n + 1).fill(0); // row potentials
  const v = new Array<number>(n + 1).fill(0); // column potentials
  const p = new Array<number>(n + 1).fill(0); // p[j] = row matched to column j
  const way = new Array<number>(n + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(n + 1).fill(Infinity);
    const used = new Array<boolean>(n + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = a(i0, j) - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0);
  }

  const result = new Array<number>(rows).fill(-1);
  for (let j = 1; j <= n; j++) {
    const i = p[j];
    if (i >= 1 && i <= rows && j <= cols && cost[i - 1][j - 1] < INFEASIBLE) result[i - 1] = j - 1;
  }
  return result;
}
