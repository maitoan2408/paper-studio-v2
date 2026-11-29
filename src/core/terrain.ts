/**
 * Hình học mặt đỡ (M3 đề xuất mở rộng, đợt 1) — MỘT nguồn cho mọi phép dùng: độ cao/độ dốc dưới bàn chân, lập bước theo
 * chiều dài mặt, collider Rapier và hình vẽ mặt cầu. Mọi thứ suy ra từ dữ liệu `film.stage.surfaces[i]`:
 *  - mặt phẳng `{y, x0, x1}`: như trước — các hàm dưới đây trả ĐÚNG giá trị cũ (độ cao y, độ dốc 0, chiều dài cung = x),
 *    không qua phép tính số thực nào khác ⇒ phim cũ giữ nguyên từng bit;
 *  - cầu cong cứng `arch: {from, to, rise}`: trên [from, to] độ cao y + rise·sin(π·t), t = (x − from)/(to − from); ngoài
 *    đoạn đó là mặt phẳng y. Rời rạc hóa thành ĐƯỜNG GẤP KHÚC chia đều n đoạn — chính đường gấp khúc này là hình học của
 *    mặt (truy vấn, collider, hình vẽ), không phải đường cong giải tích. n CHẴN (đỉnh vòm t = ½ luôn là một đỉnh của đường
 *    gấp khúc, đúng độ cao y + rise), mỗi đoạn ≤ SEGMENT_PX, và lệch khỏi vòm giải tích ≤ ARCH_DEVIATION_PX (cận độ võng
 *    dây cung: κ·h²/8 với κ = |rise|·π²/span² là độ cong lớn nhất).
 * Hệ tọa độ thế giới: px, y hướng lên. Góc độ dốc: độ, ngược chiều kim đồng hồ (dương = đi lên khi x tăng).
 */
import type { V2 } from './space.ts';

/** Độ dài tối đa (px thế giới) của một đoạn khi rời rạc hóa cầu cong — độ phân giải hình học, không phải ngưỡng QA. */
export const SEGMENT_PX = 4;
/** Lệch tối đa (px) giữa đường gấp khúc và vòm giải tích. */
export const ARCH_DEVIATION_PX = 0.05;

export interface SurfaceData {
  id: string;
  y: number;
  x0: number;
  x1: number;
  arch?: { from: number; to: number; rise: number };
}

export interface Terrain {
  id: string;
  /** Mặt phẳng (không arch): mọi truy vấn trả đúng hằng số cũ. */
  flat: boolean;
  x0: number;
  x1: number;
  /** Đường gấp khúc (x tăng nghiêm ngặt) — phẳng: [[x0, y], [x1, y]]. */
  points: V2[];
  /** Độ cao thấp nhất của mặt. */
  minY: number;
  /** Độ cao mặt tại x ∈ [x0, x1] (nội suy tuyến tính trên đoạn chứa x). */
  height(x: number): number;
  /** Độ dốc THẬT (độ) của đoạn đường gấp khúc đỡ điểm x — không làm mượt; đúng tại một đỉnh: đoạn kề dốc hơn. Mặt phẳng: 0. */
  segmentDeg(x: number): number;
  /** Chiều dài cung từ x0 tới x (phẳng: trả đúng x — chỉ dùng hiệu hai giá trị). */
  arc(x: number): number;
  /** Nghịch đảo của arc (phẳng: trả đúng u). */
  xAt(u: number): number;
}

const cache = new WeakMap<SurfaceData, Terrain>();

export function terrainOf(s: SurfaceData): Terrain {
  const hit = cache.get(s);
  if (hit) return hit;
  const t = s.arch ? curved(s, s.arch) : flat(s);
  cache.set(s, t);
  return t;
}

function flat(s: SurfaceData): Terrain {
  return {
    id: s.id, flat: true, x0: s.x0, x1: s.x1, points: [[s.x0, s.y], [s.x1, s.y]], minY: s.y,
    height: () => s.y, segmentDeg: () => 0, arc: (x) => x, xAt: (u) => u,
  };
}

function curved(s: SurfaceData, a: { from: number; to: number; rise: number }): Terrain {
  const span = a.to - a.from;
  const kappa = (Math.abs(a.rise) * Math.PI * Math.PI) / (span * span);
  const hMax = Math.min(SEGMENT_PX, Math.sqrt((8 * ARCH_DEVIATION_PX) / kappa));
  const half = Math.max(1, Math.ceil(span / hMax / 2));
  const n = 2 * half; // chẵn: đỉnh vòm i = n/2
  const pts: V2[] = [];
  if (s.x0 < a.from) pts.push([s.x0, s.y]);
  for (let i = 0; i <= n; i++) {
    const x = i === n ? a.to : a.from + (span * i) / n;
    pts.push([x, i === 0 || i === n ? s.y : i === half ? s.y + a.rise : s.y + a.rise * Math.sin((Math.PI * i) / n)]);
  }
  if (a.to < s.x1) pts.push([s.x1, s.y]);
  const segDeg = pts.slice(1).map((q, i) => (Math.atan2(q[1] - pts[i]![1], q[0] - pts[i]![0]) * 180) / Math.PI);
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]));
  /** Chỉ số đoạn i (pts[i] → pts[i+1]) chứa x (x ngoài miền: kẹp về đoạn đầu/cuối — bên gọi kiểm miền). */
  const seg = (x: number) => {
    let lo = 0, hi = pts.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (pts[mid]![0] <= x) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const frac = (i: number, x: number) => (x - pts[i]![0]) / (pts[i + 1]![0] - pts[i]![0]);
  return {
    id: s.id, flat: false, x0: s.x0, x1: s.x1, points: pts, minY: Math.min(...pts.map((p) => p[1])),
    height(x) {
      const i = seg(x), u = frac(i, x);
      return pts[i]![1] + u * (pts[i + 1]![1] - pts[i]![1]);
    },
    segmentDeg(x) {
      const i = seg(x);
      // đúng trên một đỉnh trong: hai đoạn kề cùng đỡ ⇒ lấy đoạn dốc hơn
      if (x === pts[i]![0] && i > 0) return Math.abs(segDeg[i - 1]!) > Math.abs(segDeg[i]!) ? segDeg[i - 1]! : segDeg[i]!;
      if (x === pts[i + 1]![0] && i + 2 < pts.length) return Math.abs(segDeg[i + 1]!) > Math.abs(segDeg[i]!) ? segDeg[i + 1]! : segDeg[i]!;
      return segDeg[i]!;
    },
    arc(x) {
      const i = seg(x), u = frac(i, x);
      return cum[i]! + u * (cum[i + 1]! - cum[i]!);
    },
    xAt(v) {
      let lo = 0, hi = pts.length - 2;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cum[mid]! <= v) lo = mid;
        else hi = mid - 1;
      }
      const u = (v - cum[lo]!) / (cum[lo + 1]! - cum[lo]!);
      return pts[lo]![0] + u * (pts[lo + 1]![0] - pts[lo]![0]);
    },
  };
}
