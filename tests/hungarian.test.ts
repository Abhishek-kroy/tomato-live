import { describe, expect, it } from 'vitest';
import { hungarian, INFEASIBLE } from '../src/dispatch/hungarian.js';

const total = (cost: number[][], a: number[]) => a.reduce((s, j, i) => s + (j >= 0 ? cost[i][j] : 0), 0);

describe('hungarian', () => {
  it('finds the minimum-cost assignment, not the greedy one', () => {
    // Greedy (row 0 takes its cheapest, column 0) gives 1 + 100 = 101. Optimal is 2 + 3 = 5.
    const cost = [
      [1, 2],
      [3, 100],
    ];
    const a = hungarian(cost);
    expect(a).toEqual([1, 0]);
    expect(total(cost, a)).toBe(5);
  });

  it('handles more orders than riders', () => {
    const a = hungarian([[5], [1], [3]]);
    expect(a.filter((j) => j === 0)).toHaveLength(1);
    expect(a[1]).toBe(0);
  });

  it('never uses an infeasible pair', () => {
    const a = hungarian([
      [INFEASIBLE, INFEASIBLE],
      [4, INFEASIBLE],
    ]);
    expect(a).toEqual([-1, 0]);
  });

  it('matches brute force on random matrices', () => {
    const perms = (n: number): number[][] =>
      n === 1 ? [[0]] : perms(n - 1).flatMap((p) => Array.from({ length: n }, (_, k) => [...p.slice(0, k), n - 1, ...p.slice(k)]));
    for (let trial = 0; trial < 50; trial++) {
      const n = 5;
      const cost = Array.from({ length: n }, () => Array.from({ length: n }, () => Math.floor(Math.random() * 100)));
      const best = Math.min(...perms(n).map((p) => total(cost, p)));
      expect(total(cost, hungarian(cost))).toBe(best);
    }
  });
});
