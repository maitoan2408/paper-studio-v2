/**
 * Bao lồi 2D (chuỗi đơn điệu Andrew) — DÙNG CHUNG cho mọi nơi coi một danh sách điểm là hình lồi: kiểm diện tích hull của
 * validator (src/schema/film.ts) và đa giác collider của phép kiểm vật rơi trúng nhân vật (src/physics/hits.ts), khớp với
 * Rapier (ColliderDesc.convexHull dựng bao lồi từ các điểm, không theo thứ tự nhập). Tất định, không phụ thuộc thứ tự
 * nhập; trả đỉnh ngược chiều kim đồng hồ (y-lên), bỏ điểm trong và điểm thẳng hàng trên cạnh.
 */
export function convexHull<P extends readonly [number, number]>(points: readonly P[]): P[] {
  const ps = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: P, a: P, b: P) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list: P[]) => {
    const h: P[] = [];
    for (const p of list) {
      while (h.length >= 2 && cross(h[h.length - 2]!, h[h.length - 1]!, p) <= 0) h.pop();
      h.push(p);
    }
    return h.slice(0, -1);
  };
  return [...half(ps), ...half([...ps].reverse())];
}

export function polygonArea(poly: readonly (readonly [number, number])[]): number {
  let a2 = 0;
  for (let k = 0; k < poly.length; k++) { const p = poly[k]!, q = poly[(k + 1) % poly.length]!; a2 += p[0] * q[1] - q[0] * p[1]; }
  return Math.abs(a2) / 2;
}

/**
 * Khoảng cách từ điểm tới đa giác TÔ KÍN (vòng khép, có thể lõm; quy tắc chẵn–lẻ): 0 nếu điểm ở trong, ngược lại khoảng
 * cách tới cạnh gần nhất. Khác bao lồi: khoảng rỗng trong chỗ lõm không phải vật liệu.
 */
export function distToFilledPolygon(pt: readonly [number, number], poly: readonly (readonly [number, number])[]): number {
  let inside = false;
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
    const dx = a[0] - b[0], dy = a[1] - b[1];
    const t = Math.max(0, Math.min(1, ((pt[0] - b[0]) * dx + (pt[1] - b[1]) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(pt[0] - b[0] - t * dx, pt[1] - b[1] - t * dy));
  }
  return inside ? 0 : best;
}

/**
 * Khoảng cách từ điểm tới một phần tử `<path>` phức hợp có thể chứa lỗ thủng subpath (`M…Z M…Z`, quy tắc tô chẵn–lẻ):
 * 0 nếu điểm thuộc miền đặc (tổng số giao cắt tia lẻ trên mọi subpath), ngược lại khoảng cách tới cạnh gần nhất (vỏ ngoài hoặc thành lỗ).
 */
export function distToCompoundPolygon(
  pt: readonly [number, number],
  subpaths: readonly (readonly (readonly [number, number])[])[],
): number {
  let inside = false;
  let best = Infinity;
  for (const poly of subpaths) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i]!, b = poly[j]!;
      if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
      const dx = a[0] - b[0], dy = a[1] - b[1];
      const t = Math.max(0, Math.min(1, ((pt[0] - b[0]) * dx + (pt[1] - b[1]) * dy) / (dx * dx + dy * dy || 1)));
      best = Math.min(best, Math.hypot(pt[0] - b[0] - t * dx, pt[1] - b[1] - t * dy));
    }
  }
  return inside ? 0 : best;
}

/** Khoảng cách từ điểm tới hợp (union) của nhiều phần tử `<path>` tô kín (mỗi phần tử trừ đúng các lỗ thủng subpath của nó). */
export function distToFilledShape(
  pt: readonly [number, number],
  elements: readonly (readonly (readonly (readonly [number, number])[])[])[],
): number {
  let best = Infinity;
  for (const subpaths of elements) {
    const d = distToCompoundPolygon(pt, subpaths);
    if (d === 0) return 0;
    if (d < best) best = d;
  }
  return best;
}
