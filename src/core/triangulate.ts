/**
 * Tam giác hóa chính xác các phần tử `<path>` tô kín có lỗ thủng chẵn–lẻ (`M…Z M…Z`) sang danh sách tam giác `[V2, V2, V2]`.
 *
 * Bảo toàn:
 *  - Chỗ lõm của đa giác (như thùng chữ C, gầm bàn giữa hai chân);
 *  - Lỗ thủng subpath bên trong phần tử `<path>` theo quy tắc chẵn–lẻ của SVG (`even-odd`);
 *  - Khử đỉnh trùng liên tiếp trong dữ liệu đường cong SVG trước khi earcut.
 */
import { ShapeUtils, Vector2 } from 'three';
import { polygonArea } from './hull.ts';
import type { V2 } from './space.ts';

export type Tri2 = [V2, V2, V2];

function cleanRing(ring: readonly V2[]): V2[] {
  const out: V2[] = [];
  for (const p of ring) {
    const prev = out.at(-1);
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-6) {
      out.push([p[0], p[1]]);
    }
  }
  while (out.length >= 2 && Math.hypot(out[0]![0] - out.at(-1)![0], out[0]![1] - out.at(-1)![1]) <= 1e-6) {
    out.pop();
  }
  return out;
}

function pointInRing(pt: V2, ring: readonly V2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!, b = ring[j]!;
    if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) {
      inside = !inside;
    }
  }
  return inside;
}

export function triangleArea(a: V2, b: V2, c: V2): number {
  return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * 0.5;
}

/** Đảm bảo tam giác định hướng ngược chiều kim đồng hồ (diện tích có dấu dương trong hệ phải). */
export function ensureCcwTri(a: V2, b: V2, c: V2): Tri2 {
  const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return cross >= 0 ? [a, b, c] : [a, c, b];
}

/**
 * Tam giác hóa danh sách phần tử `<path>` tô kín (mỗi phần tử gồm các subpath `V2[][]`, quy tắc chẵn–lẻ).
 * Bỏ qua các mảnh suy biến diện tích < `minArea`.
 */
export function triangulateFilledElements(
  elements: readonly (readonly (readonly V2[])[])[],
  minArea = 0.25,
): Tri2[] {
  const tris: Tri2[] = [];

  for (const subpaths of elements) {
    const rings = subpaths
      .map((r) => cleanRing(r))
      .filter((r) => r.length >= 3)
      .map((r) => ({ ring: r, area: polygonArea(r) }))
      .filter((r) => r.area >= minArea);

    if (rings.length === 0) continue;

    if (rings.length === 1) {
      const contour = rings[0]!.ring.map(([x, y]) => new Vector2(x, y));
      const faces = ShapeUtils.triangulateShape(contour, []);
      for (const f of faces) {
        const a: V2 = [contour[f[0]!]!.x, contour[f[0]!]!.y];
        const b: V2 = [contour[f[1]!]!.x, contour[f[1]!]!.y];
        const c: V2 = [contour[f[2]!]!.x, contour[f[2]!]!.y];
        if (triangleArea(a, b, c) >= minArea) tris.push(ensureCcwTri(a, b, c));
      }
      continue;
    }

    // Phân loại vòng bao ngoài (độ sâu lồng chẵn) và lỗ thủng (độ sâu lồng lẻ) theo quy tắc chẵn–lẻ.
    const depths = rings.map((ri, i) => {
      let d = 0;
      for (let j = 0; j < rings.length; j++) {
        if (i === j || rings[j]!.area <= ri.area) continue;
        if (pointInRing(ri.ring[0]!, rings[j]!.ring)) d++;
      }
      return d;
    });

    const outers = rings
      .map((r, i) => ({ ...r, idx: i, holes: [] as V2[][] }))
      .filter((_, i) => depths[i]! % 2 === 0);

    for (let i = 0; i < rings.length; i++) {
      if (depths[i]! % 2 === 0) continue;
      const holeRing = rings[i]!.ring;
      let bestOuter: (typeof outers)[number] | undefined;
      for (const o of outers) {
        if (o.area <= rings[i]!.area) continue;
        if (pointInRing(holeRing[0]!, o.ring)) {
          if (!bestOuter || o.area < bestOuter.area) bestOuter = o;
        }
      }
      if (bestOuter) bestOuter.holes.push(holeRing);
    }

    for (const o of outers) {
      const contour = o.ring.map(([x, y]) => new Vector2(x, y));
      const holes = o.holes.map((hr) => hr.map(([x, y]) => new Vector2(x, y)));
      const faces = ShapeUtils.triangulateShape(contour, holes);
      const pts = [...contour, ...holes.flat()];
      for (const f of faces) {
        const a: V2 = [pts[f[0]!]!.x, pts[f[0]!]!.y];
        const b: V2 = [pts[f[1]!]!.x, pts[f[1]!]!.y];
        const c: V2 = [pts[f[2]!]!.x, pts[f[2]!]!.y];
        if (triangleArea(a, b, c) >= minArea) tris.push(ensureCcwTri(a, b, c));
      }
    }
  }

  return tris;
}
