/**
 * Tư thế bàn chân trên mặt đỡ cong (M3 mở rộng, đợt 1) — dựa vào FOOTPRINT vẽ ra của art bàn chân.
 *
 * Quy tắc: anchor `sole` (điểm chịu tải của rig) đặt ĐÚNG trên mặt tại x của nó; góc thế giới φ của bàn chân chọn để
 * KHOẢNG HỞ của nét giày là LỚN NHẤT (max–min). Khoảng hở = min theo x của (đáy nét giày tại x − mặt tại x), xét TOÀN BỘ
 * CẠNH của từng vòng khép kín của nét giày (src/core/outline.ts), không chỉ đỉnh: với hai đường tuyến tính từng đoạn, cực
 * tiểu của hiệu theo phương đứng nằm ở (a) đỉnh giày, (b) x của một đỉnh mặt nằm giữa hai đầu một cạnh giày, (c) mép
 * x0/x1 của mặt cắt qua một cạnh. Phần nằm ngoài [x0, x1] của mặt không tính (mép).
 * Trên mặt phẳng và dốc đều: φ = độ dốc (nét giày như trên mặt phẳng, hở bằng NỀN = khoảng hở của art ở góc phẳng);
 * vòm lồi: tiếp tuyến; mối nối lõm / gờ nhỏ: góc dung hòa. Vùng ảnh hưởng hữu hạn = chiều dài giày.
 * Tìm φ: lưới 1° trong ±45° quanh độ dốc đoạn dưới anchor, rồi lưới 0,02° trong ±1° quanh điểm tốt nhất — tất định.
 * Kết quả nhớ theo (mặt, art, tỉ lệ, hướng, độ co giấy, x của anchor): chân trụ đứng yên nên giải một lần cho cả pha.
 */
import { rotate, type V2 } from '../core/space.ts';
import type { Terrain } from '../core/terrain.ts';

/** Dung sai khoảng hở nét giày: chấp nhận [−FOOT_GAP_TOL_PX, nền + FOOT_GAP_TOL_PX] (px thế giới). */
export const FOOT_GAP_TOL_PX = 0.5;

const memo = new WeakMap<Terrain, Map<string, { phi: number; gap: number; at: number }>>();
const xsMemo = new WeakMap<Terrain, number[]>();
const baseMemo = new WeakMap<V2[][], Map<number, number>>();

/**
 * Khoảng hở theo phương đứng giữa các vòng khép kín `rings` (tọa độ thế giới) và mặt T — xét từng cạnh với các điểm ứng
 * viên (a)(b)(c) ở đầu file. Trả giá trị nhỏ nhất và x tại đó (Infinity nếu không cạnh nào nằm trên mặt).
 */
export function ringClearance(T: Terrain, rings: V2[][]): { gap: number; at: number } {
  let xs = xsMemo.get(T);
  if (!xs) xsMemo.set(T, (xs = T.points.map((p) => p[0])));
  let best = { gap: Infinity, at: NaN };
  const at = (P: V2, Q: V2, x: number) => {
    if (x < T.x0 || x > T.x1) return;
    const y = Q[0] === P[0] ? Math.min(P[1], Q[1]) : P[1] + ((x - P[0]) / (Q[0] - P[0])) * (Q[1] - P[1]);
    const g = y - T.height(x);
    if (g < best.gap) best = { gap: g, at: x };
  };
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const P = ring[i]!, Q = ring[(i + 1) % ring.length]!;
      at(P, Q, P[0]); // (a) đỉnh (đầu Q được xét ở cạnh kế tiếp của cùng vòng)
      const lo = Math.min(P[0], Q[0]), hi = Math.max(P[0], Q[0]);
      if (hi === lo) continue;
      // (b) đỉnh mặt trong (lo, hi): tìm đỉnh đầu tiên > lo
      let a = 0, b = xs.length;
      while (a < b) { const m = (a + b) >> 1; if (xs[m]! <= lo) a = m + 1; else b = m; }
      for (let k = a; k < xs.length && xs[k]! < hi; k++) at(P, Q, xs[k]!);
      // (c) mép mặt cắt qua cạnh
      if (T.x0 > lo && T.x0 < hi) at(P, Q, T.x0);
      if (T.x1 > lo && T.x1 < hi) at(P, Q, T.x1);
    }
  }
  return best;
}

/**
 * `rings`: các vòng nét giày quanh anchor sole, hệ local y-lên, ĐÃ nhân scale và gương theo hướng nhìn (px thế giới,
 * chưa xoay). `paper`: độ co ngang khi lật như tờ giấy (1 khi đi). Trả góc thế giới φ (độ), khoảng hở nhỏ nhất (px) và x.
 */
export function footAngleOn(T: Terrain, rings: V2[][], key: string, paper: number, x: number, base: number): { phi: number; gap: number; at: number } {
  let m = memo.get(T);
  if (!m) memo.set(T, (m = new Map()));
  const k = `${key}|${paper}|${x}|${base}`;
  const hit = m.get(k);
  if (hit) return hit;
  const y = T.height(x);
  const gapAt = (phi: number) => ringClearance(T, rings.map((ring) => ring.map((o): V2 => { const r = rotate(o, phi); return [x + paper * r[0], y + r[1]]; })));
  const c = base + T.segmentDeg(x);
  let best = { phi: c, ...gapAt(c) };
  for (let d = -45; d <= 45; d++) {
    const phi = c + d, g = gapAt(phi);
    if (g.gap > best.gap) best = { phi, ...g };
  }
  const c2 = best.phi;
  for (let d = -50; d <= 50; d++) {
    const phi = c2 + d * 0.02, g = gapAt(phi);
    if (g.gap > best.gap) best = { phi, ...g };
  }
  m.set(k, best);
  return best;
}

/** Khoảng hở NỀN của art: nét giày trên mặt phẳng ở góc phẳng `base` (đáy nét − anchor), px thế giới. */
export function baseClearance(rings: V2[][], base: number): number {
  let m = baseMemo.get(rings);
  if (!m) baseMemo.set(rings, (m = new Map()));
  let v = m.get(base);
  if (v === undefined) m.set(base, (v = Math.min(...rings.flat().map((o) => rotate(o, base)[1]))));
  return v;
}
