/**
 * Tư thế bàn chân trên mặt đỡ cong (M3 mở rộng, đợt 1) — dựa vào FOOTPRINT vẽ ra của art bàn chân.
 *
 * Quy tắc: anchor `sole` (điểm chịu tải của rig) đặt ĐÚNG trên mặt tại x của nó; góc thế giới φ của bàn chân chọn để
 * khoảng hở NHỎ NHẤT theo phương đứng giữa đường viền giày (đỉnh path SVG của art, src/core/outline.ts) và mặt ngay dưới
 * mỗi đỉnh là LỚN NHẤT (max–min). Trên mặt phẳng và dốc đều: φ = độ dốc (nét giày nằm đúng như trên mặt phẳng, hở bằng
 * độ lệch art giữa anchor và đáy nét); trên vòm lồi: tiếp tuyến; ở mối nối lõm: góc dung hòa để cả gót lẫn mũi không lún.
 * Vùng ảnh hưởng hữu hạn = chiều dài giày. Đỉnh nằm ngoài [x0, x1] của mặt không tính (mép).
 * Tìm φ: lưới 1° trong ±45° quanh độ dốc đoạn dưới anchor, rồi lưới 0,02° trong ±1° quanh điểm tốt nhất — tất định.
 * Kết quả nhớ theo (mặt, art, tỉ lệ, hướng, độ co giấy, x của anchor): chân trụ đứng yên nên giải một lần cho cả pha.
 */
import { rotate, type V2 } from '../core/space.ts';
import type { Terrain } from '../core/terrain.ts';

const memo = new WeakMap<Terrain, Map<string, { phi: number; gap: number }>>();

/**
 * `outline`: đỉnh đường viền giày quanh anchor sole, hệ local y-lên, ĐÃ nhân scale và gương theo hướng nhìn (px thế giới,
 * chưa xoay). `paper`: độ co ngang khi lật như tờ giấy (1 khi đi). Trả góc thế giới φ (độ) và khoảng hở nhỏ nhất (px).
 */
export function footAngleOn(T: Terrain, outline: V2[], key: string, paper: number, x: number, base: number): { phi: number; gap: number } {
  let m = memo.get(T);
  if (!m) memo.set(T, (m = new Map()));
  const k = `${key}|${paper}|${x}|${base}`;
  const hit = m.get(k);
  if (hit) return hit;
  const y = T.height(x);
  const gapAt = (phi: number) => {
    let g = Infinity;
    for (const o of outline) {
      const r = rotate(o, phi);
      const px = x + paper * r[0];
      if (px < T.x0 || px > T.x1) continue;
      g = Math.min(g, y + r[1] - T.height(px));
    }
    return g;
  };
  const c = base + T.segmentDeg(x);
  let best = { phi: c, gap: gapAt(c) };
  for (let d = -45; d <= 45; d++) {
    const phi = c + d, g = gapAt(phi);
    if (g > best.gap) best = { phi, gap: g };
  }
  const c2 = best.phi;
  for (let d = -50; d <= 50; d++) {
    const phi = c2 + d * 0.02, g = gapAt(phi);
    if (g > best.gap) best = { phi, gap: g };
  }
  m.set(k, best);
  return best;
}
