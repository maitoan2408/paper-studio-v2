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
const terrainMemo = new WeakMap<Terrain, { xs: number[]; ys: number[] }>();
const baseMemo = new WeakMap<V2[][], Map<number, number>>();
const workMemo = new WeakMap<V2[][], [number, number][][]>();

function terrainTables(T: Terrain): { xs: number[]; ys: number[] } {
  let t = terrainMemo.get(T);
  if (!t) {
    t = { xs: T.points.map((p) => p[0]), ys: T.points.map((p) => p[1]) };
    terrainMemo.set(T, t);
  }
  return t;
}

function cleanRot(v: number): number {
  const r = Math.round(v * 1e9) / 1e9;
  return r === 0 ? 0 : r;
}

/** Độ cao lớn nhất của mặt T trên miền ngang [loX, hiX] ∩ [T.x0, T.x1] (−Infinity nếu miền rỗng). */
export function terrainMaxYInSpan(T: Terrain, loX: number, hiX: number): number {
  const aX = Math.max(T.x0, loX), bX = Math.min(T.x1, hiX);
  if (aX > bX) return -Infinity;
  if (T.flat) return T.points[0]![1];
  const { xs, ys } = terrainTables(T);
  let maxY = Math.max(T.height(aX), T.height(bX));
  let a = 0, b = xs.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (xs[m]! <= aX) a = m + 1;
    else b = m;
  }
  for (let k = a; k < xs.length && xs[k]! < bX; k++) {
    if (ys[k]! > maxY) maxY = ys[k]!;
  }
  return maxY;
}

/**
 * Khoảng hở theo phương đứng giữa các vòng khép kín `rings` (tọa độ thế giới) và mặt T — xét từng cạnh với các điểm ứng
 * viên (a)(b)(c) ở đầu file. Trả giá trị nhỏ nhất và x tại đó (Infinity nếu không cạnh nào nằm trên mặt).
 */
export function ringClearance(T: Terrain, rings: V2[][]): { gap: number; at: number } {
  const { xs, ys } = terrainTables(T);
  const lastIdx = xs.length - 1;
  let bestGap = Infinity;
  let bestAt = NaN;
  const at = (P: V2, Q: V2, x: number, knownY?: number) => {
    if (x < T.x0 || x > T.x1) return;
    const y = Q[0] === P[0] ? Math.min(P[1], Q[1]) : P[1] + ((x - P[0]) / (Q[0] - P[0])) * (Q[1] - P[1]);
    const g = y - (knownY !== undefined ? knownY : T.height(x));
    if (g < bestGap) {
      bestGap = g;
      bestAt = x;
    }
  };
  for (let ri = 0; ri < rings.length; ri++) {
    const ring = rings[ri]!;
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const P = ring[i]!, Q = ring[i + 1 < n ? i + 1 : 0]!;
      at(P, Q, P[0]); // (a) đỉnh (đầu Q được xét ở cạnh kế tiếp của cùng vòng)
      const lo = P[0] < Q[0] ? P[0] : Q[0];
      const hi = P[0] < Q[0] ? Q[0] : P[0];
      if (hi === lo) continue;
      // (b) đỉnh mặt trong (lo, hi): tìm đỉnh đầu tiên > lo; với k < lastIdx, T.height(xs[k]) === ys[k] chính xác từng bit
      let a = 0, b = xs.length;
      while (a < b) { const m = (a + b) >> 1; if (xs[m]! <= lo) a = m + 1; else b = m; }
      for (let k = a; k < xs.length && xs[k]! < hi; k++) {
        at(P, Q, xs[k]!, k < lastIdx ? ys[k]! : undefined);
      }
      // (c) mép mặt cắt qua cạnh
      if (T.x0 > lo && T.x0 < hi) at(P, Q, T.x0);
      if (T.x1 > lo && T.x1 < hi) at(P, Q, T.x1);
    }
  }
  return { gap: bestGap, at: bestAt };
}

/** Xoay `rings` tại chỗ vào bộ đệm tái sử dụng (trùng từng bit với `rotate(o, phi)`) rồi đo `ringClearance`. */
export function ringClearanceRotated(
  T: Terrain,
  rings: V2[][],
  x: number,
  y: number,
  paper: number,
  phi: number,
): { gap: number; at: number } {
  let work = workMemo.get(rings);
  if (!work) {
    work = rings.map((ring) => ring.map((): [number, number] => [0, 0]));
    workMemo.set(rings, work);
  }
  const rad = (phi * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  for (let ri = 0; ri < rings.length; ri++) {
    const src = rings[ri]!;
    const dst = work[ri]!;
    for (let vi = 0; vi < src.length; vi++) {
      const o = src[vi]!;
      const p = dst[vi]!;
      p[0] = x + paper * cleanRot(o[0] * c - o[1] * s);
      p[1] = y + cleanRot(o[0] * s + o[1] * c);
    }
  }
  return ringClearance(T, work);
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
  const gapAt = (phi: number) => ringClearanceRotated(T, rings, x, y, paper, phi);
  const c = base + T.segmentDeg(x);
  let best = { phi: c, ...gapAt(c) };
  for (let d = -45; d <= 45; d++) {
    const phi = c + d, g = gapAt(phi);
    if (Number.isFinite(g.gap) && (!Number.isFinite(best.gap) || g.gap > best.gap)) best = { phi, ...g };
  }
  const c2 = best.phi;
  for (let d = -50; d <= 50; d++) {
    const phi = c2 + d * 0.02, g = gapAt(phi);
    if (Number.isFinite(g.gap) && (!Number.isFinite(best.gap) || g.gap > best.gap)) best = { phi, ...g };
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
