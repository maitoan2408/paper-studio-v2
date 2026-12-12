/**
 * Pha 2.1 — Bộ kiểm chồng lấn & xuyên hình độc lập trên đầu ra từng frame (`SceneFrame` + SVG gốc).
 *
 * Phạm vi độc lập với bộ mô phỏng:
 *  - Oracle chỉ dùng `sampleFrame` (đầu ra `SceneFrame` cần chấm) cùng dữ liệu khai báo `film.data` + manifest/SVG/action JSON
 *    và ngưỡng trong `config/overlap-oracle.json`; KHÔNG dùng collider, bake hay solver của engine (`src/physics/*`, `src/motion/*`,
 *    `src/rig/*`, `src/core/hull.ts`, `src/core/outline.ts`, `src/core/triangulate.ts`).
 *  - Tự cài đặt riêng trình đọc `<path>` SVG có lỗ chẵn–lẻ (`fill ≠ "none"`), thuật toán nối lỗ + cắt tai (ear-clipping),
 *    phép chiếu điểm sprite lên màn hình, và phép đo độ lún SAT (`penetrationPx` quy về px thế giới).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { sampleFrame, type Camera, type SceneFrame, type Sprite } from '../scene/sample.ts';
import type { Film } from '../schema/film.ts';

type Pt = [number, number];
type Tri = [Pt, Pt, Pt];

export const OverlapOracleConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    maxPropObstaclePenetrationPx: z.number().nonnegative(),
    maxPropSurfacePenetrationPx: z.number().nonnegative(),
    maxCharObstaclePenetrationPx: z.number().nonnegative(),
    maxCharSurfacePenetrationPx: z.number().nonnegative(),
    maxPropPropPenetrationPx: z.number().nonnegative(),
    maxStaticPropPropPenetrationPx: z.number().nonnegative(),
    maxUndeclaredCharPropPenetrationPx: z.number().nonnegative(),
    maxPushBodyPropPenetrationPx: z.number().nonnegative(),
    maxPostRestImpactPenetrationPx: z.number().nonnegative(),
    minUnsupportedOverhangPx: z.number().nonnegative(),
    minUnsupportedClearancePx: z.number().nonnegative(),
    maxJointLimitSlackDeg: z.number().nonnegative(),
    hangingRestFrames: z.number().int().min(2),
  })
  .strict();

export type OverlapOracleConfig = z.output<typeof OverlapOracleConfigSchema>;

export interface OverlapViolation {
  frame: number;
  kind:
    | 'PROP_OBSTACLE'
    | 'PROP_SURFACE'
    | 'CHAR_OBSTACLE'
    | 'CHAR_SURFACE'
    | 'HELD_PROP_OBSTACLE'
    | 'HELD_PROP_SURFACE'
    | 'PROP_PROP'
    | 'BYSTANDER_CHAR_PROP'
    | 'PUSH_BODY_PROP'
    | 'POST_REST_IMPACT'
    | 'RELEASER_POST_SEPARATION'
    | 'UNSUPPORTED_HANGING_SEGMENT';
  a: string;
  b: string;
  plane: string;
  penetrationPx: number;
  limitPx: number;
}

export interface OverlapWarning {
  frame: number;
  kind: 'RELEASER_PRE_SEPARATION';
  prop: string;
  character: string;
  bone: string;
  penetrationPx: number;
}

export interface OverlapOracleReport {
  filmId: string;
  framesChecked: number;
  passed: boolean;
  maxPenetrationByKind: Record<string, number>;
  violations: OverlapViolation[];
  warnings: OverlapWarning[];
}

export function loadOverlapOracleConfig(path = 'config/overlap-oracle.json'): OverlapOracleConfig {
  return OverlapOracleConfigSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

// ─── 1. Trình đọc SVG tô kín & cắt tai có lỗ độc lập ─────────────────────────────────────────────────────────────────

function signedRingArea(ring: readonly Pt[]): number {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s * 0.5;
}

function dedupRing(raw: readonly Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of raw) {
    const prev = out.at(-1);
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-5) {
      out.push([p[0], p[1]]);
    }
  }
  while (out.length >= 2 && Math.hypot(out[0]![0] - out.at(-1)![0], out[0]![1] - out.at(-1)![1]) <= 1e-5) {
    out.pop();
  }
  return out;
}

function ptInRingEvenOdd(pt: Pt, ring: readonly Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!;
    const b = ring[j]!;
    if (a[1] > pt[1] !== b[1] > pt[1] && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) {
      inside = !inside;
    }
  }
  return inside;
}

function parseSvgElementsIndependent(svgFile: string, bodyPaths?: readonly number[]): Pt[][][] {
  const text = readFileSync(svgFile, 'utf8');
  const allPathElements: Pt[][][] = [];

  for (const m of text.matchAll(/<path\b([^>]*)>/gi)) {
    const attrs = m[1]!;
    if (/\bfill\s*=\s*["']none["']/i.test(attrs) || /\bfill\s*:\s*none\b/i.test(attrs)) continue;
    const dm = attrs.match(/\bd\s*=\s*["']([^"']+)["']/i);
    if (!dm) continue;
    const tokens = dm[1]!.match(/[A-Za-z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) ?? [];
    const subpaths: Pt[][] = [];
    let cmd = '';
    let idx = 0;
    let cur: Pt = [0, 0];
    let ring: Pt[] | null = null;
    while (idx < tokens.length) {
      const tk = tokens[idx]!;
      if (/[A-Za-z]/.test(tk)) {
        cmd = tk;
        idx++;
        if (cmd === 'Z' || cmd === 'z') {
          if (ring) {
            const clean = dedupRing(ring);
            if (clean.length >= 3 && Math.abs(signedRingArea(clean)) >= 0.25) subpaths.push(clean);
          }
          ring = null;
          continue;
        }
      }
      if (cmd === 'M') {
        cur = [Number(tokens[idx]), Number(tokens[idx + 1])];
        idx += 2;
        ring = [cur];
        cmd = 'L';
      } else if (cmd === 'L') {
        cur = [Number(tokens[idx]), Number(tokens[idx + 1])];
        idx += 2;
        ring?.push(cur);
      } else if (cmd === 'H') {
        cur = [Number(tokens[idx]), cur[1]];
        idx += 1;
        ring?.push(cur);
      } else if (cmd === 'V') {
        cur = [cur[0], Number(tokens[idx])];
        idx += 1;
        ring?.push(cur);
      } else if (cmd === 'Q') {
        const cx = Number(tokens[idx]);
        const cy = Number(tokens[idx + 1]);
        const ex = Number(tokens[idx + 2]);
        const ey = Number(tokens[idx + 3]);
        idx += 4;
        const [sx, sy] = cur;
        for (let k = 1; k <= 4; k++) {
          const u = k / 4;
          const mu = 1 - u;
          cur = [mu * mu * sx + 2 * mu * u * cx + u * u * ex, mu * mu * sy + 2 * mu * u * cy + u * u * ey];
          ring?.push(cur);
        }
      } else if (cmd === 'C') {
        const c1x = Number(tokens[idx]);
        const c1y = Number(tokens[idx + 1]);
        const c2x = Number(tokens[idx + 2]);
        const c2y = Number(tokens[idx + 3]);
        const ex = Number(tokens[idx + 4]);
        const ey = Number(tokens[idx + 5]);
        idx += 6;
        const [sx, sy] = cur;
        for (let k = 1; k <= 6; k++) {
          const u = k / 6;
          const mu = 1 - u;
          cur = [
            mu * mu * mu * sx + 3 * mu * mu * u * c1x + 3 * mu * u * u * c2x + u * u * u * ex,
            mu * mu * mu * sy + 3 * mu * mu * u * c1y + 3 * mu * u * u * c2y + u * u * u * ey,
          ];
          ring?.push(cur);
        }
      } else {
        break;
      }
    }
    if (subpaths.length > 0) allPathElements.push(subpaths);
  }

  if (bodyPaths && bodyPaths.length > 0) {
    return bodyPaths.filter((i) => i >= 0 && i < allPathElements.length).map((i) => allPathElements[i]!);
  }
  return allPathElements;
}

function cross2(o: Pt, a: Pt, b: Pt): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function ptStrictlyInTri(p: Pt, a: Pt, b: Pt, c: Pt): boolean {
  const c1 = cross2(a, b, p);
  const c2 = cross2(b, c, p);
  const c3 = cross2(c, a, p);
  return c1 > -1e-7 && c2 > -1e-7 && c3 > -1e-7;
}

/** Nối lỗ thủng vào vòng ngoài bằng cầu nối Eberly rồi cắt tai (ear-clipping) hoàn toàn độc lập. */
function earClipWithHoles(outerRaw: readonly Pt[], holesRaw: readonly (readonly Pt[])[]): Tri[] {
  let poly = [...outerRaw];
  if (signedRingArea(poly) < 0) poly.reverse(); // CCW trong mặt phẳng số học

  const holes = holesRaw
    .map((h) => {
      const c = [...h];
      if (signedRingArea(c) > 0) c.reverse(); // CW cho lỗ thủng
      return c;
    })
    .sort((a, b) => Math.max(...b.map((p) => p[0])) - Math.max(...a.map((p) => p[0])));

  for (const hole of holes) {
    let hIdx = 0;
    for (let i = 1; i < hole.length; i++) {
      if (hole[i]![0] > hole[hIdx]![0]) hIdx = i;
    }
    const M = hole[hIdx]!;
    let bestT = Infinity;
    let bestEdgeIdx = -1;
    let intersectPt: Pt = M;

    for (let i = 0; i < poly.length; i++) {
      const A = poly[i]!;
      const B = poly[(i + 1) % poly.length]!;
      if ((A[1] > M[1]) === (B[1] > M[1]) && A[1] !== M[1] && B[1] !== M[1]) continue;
      if (A[1] === B[1]) continue;
      const u = (M[1] - A[1]) / (B[1] - A[1]);
      if (u < -1e-9 || u > 1 + 1e-9) continue;
      const ix = A[0] + u * (B[0] - A[0]);
      if (ix >= M[0] - 1e-7 && ix - M[0] < bestT) {
        bestT = ix - M[0];
        bestEdgeIdx = A[0] >= B[0] ? i : (i + 1) % poly.length;
        intersectPt = [ix, M[1]];
      }
    }
    if (bestEdgeIdx < 0) continue;

    // Chọn đỉnh nhìn thấy hợp lệ trên vòng ngoài trong tam giác phản xạ (M, intersectPt, P_edge).
    let bridgeIdx = bestEdgeIdx;
    const P = poly[bestEdgeIdx]!;
    let bestAngle = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const V = poly[i]!;
      if (V[0] < M[0] - 1e-7) continue;
      const triArea = cross2(M, intersectPt, P);
      const insideMip =
        triArea >= 0 ? ptStrictlyInTri(V, M, intersectPt, P) : ptStrictlyInTri(V, M, P, intersectPt);
      if (i === bestEdgeIdx || insideMip) {
        const ang = Math.abs(Math.atan2(V[1] - M[1], V[0] - M[0]));
        if (ang < bestAngle) {
          bestAngle = ang;
          bridgeIdx = i;
        }
      }
    }

    const orderedHole: Pt[] = [];
    for (let k = 0; k < hole.length; k++) orderedHole.push(hole[(hIdx + k) % hole.length]!);
    poly = [
      ...poly.slice(0, bridgeIdx + 1),
      ...orderedHole,
      orderedHole[0]!,
      poly[bridgeIdx]!,
      ...poly.slice(bridgeIdx + 1),
    ];
  }

  const tris: Tri[] = [];
  const verts = [...poly];
  let guard = verts.length * verts.length + 32;
  while (verts.length > 3 && guard-- > 0) {
    const n = verts.length;
    let clipped = false;
    for (let i = 0; i < n; i++) {
      const prev = verts[(i + n - 1) % n]!;
      const cur = verts[i]!;
      const next = verts[(i + 1) % n]!;
      const cr = cross2(prev, cur, next);
      if (cr <= 1e-6) continue;
      let anyInside = false;
      for (let j = 0; j < n; j++) {
        if (j === (i + n - 1) % n || j === i || j === (i + 1) % n) continue;
        const vj = verts[j]!;
        if (
          Math.hypot(vj[0] - prev[0], vj[1] - prev[1]) <= 1e-5 ||
          Math.hypot(vj[0] - cur[0], vj[1] - cur[1]) <= 1e-5 ||
          Math.hypot(vj[0] - next[0], vj[1] - next[1]) <= 1e-5
        ) {
          continue;
        }
        if (ptStrictlyInTri(vj, prev, cur, next)) {
          anyInside = true;
          break;
        }
      }
      if (!anyInside) {
        tris.push([prev, cur, next]);
        verts.splice(i, 1);
        clipped = true;
        break;
      }
    }
    if (!clipped) {
      // Khử đỉnh suy biến thẳng hàng nếu có
      let removedCollinear = false;
      for (let i = 0; i < verts.length; i++) {
        const prev = verts[(i + verts.length - 1) % verts.length]!;
        const cur = verts[i]!;
        const next = verts[(i + 1) % verts.length]!;
        if (Math.abs(cross2(prev, cur, next)) <= 1e-4) {
          verts.splice(i, 1);
          removedCollinear = true;
          break;
        }
      }
      if (!removedCollinear) break;
    }
  }
  if (verts.length === 3 && Math.abs(cross2(verts[0]!, verts[1]!, verts[2]!)) > 1e-5) {
    tris.push([verts[0]!, verts[1]!, verts[2]!]);
  }
  return tris;
}

interface ElementPoly2 {
  tris: Tri[];
  edges: [Pt, Pt][];
}

function ringEdges(ring: readonly Pt[]): [Pt, Pt][] {
  const out: [Pt, Pt][] = [];
  for (let i = 0; i < ring.length; i++) {
    out.push([ring[i]!, ring[(i + 1) % ring.length]!]);
  }
  return out;
}

function triangulateSvgElementsIndependent(elements: readonly (readonly (readonly Pt[])[])[]): ElementPoly2[] {
  const out: ElementPoly2[] = [];
  for (const subpaths of elements) {
    if (subpaths.length === 0) continue;
    if (subpaths.length === 1) {
      const tris = earClipWithHoles(subpaths[0]!, []);
      if (tris.length > 0) out.push({ tris, edges: ringEdges(subpaths[0]!) });
      continue;
    }
    const areas = subpaths.map((r) => Math.abs(signedRingArea(r)));
    const depths = subpaths.map((r, i) => {
      let d = 0;
      for (let j = 0; j < subpaths.length; j++) {
        if (i === j || areas[j]! <= areas[i]!) continue;
        if (ptInRingEvenOdd(r[0]!, subpaths[j]!)) d++;
      }
      return d;
    });
    const outers = subpaths
      .map((r, i) => ({ ring: r, area: areas[i]!, holes: [] as Pt[][] }))
      .filter((_, i) => depths[i]! % 2 === 0);
    for (let i = 0; i < subpaths.length; i++) {
      if (depths[i]! % 2 === 0) continue;
      let best: (typeof outers)[number] | undefined;
      for (const o of outers) {
        if (o.area <= areas[i]!) continue;
        if (ptInRingEvenOdd(subpaths[i]![0]!, o.ring)) {
          if (!best || o.area < best.area) best = o;
        }
      }
      best?.holes.push([...subpaths[i]!]);
    }
    for (const o of outers) {
      const tris = earClipWithHoles(o.ring, o.holes);
      if (tris.length > 0) {
        const edges = [...ringEdges(o.ring), ...o.holes.flatMap((h) => ringEdges(h))];
        out.push({ tris, edges });
      }
    }
  }
  return out;
}

// ─── 2. Biến đổi màn hình & độ lún SAT + biên thực độc lập ────────────────────────────────────────────────────────────

function mapSpriteArtToScreen(s: Sprite, pt: Pt): Pt {
  const vx = (pt[0] - s.pivot[0]) * s.scaleX;
  const vy = (pt[1] - s.pivot[1]) * s.scale;
  const r = (s.rot * Math.PI) / 180;
  const cs = Math.cos(r);
  const sn = Math.sin(r);
  return [s.x + (s.paperX ?? 1) * (vx * cs - vy * sn), s.y + vx * sn + vy * cs];
}

function projectWorldPointIndependent(
  W: number,
  H: number,
  cam0: { x: number; y: number; zoom: number },
  cam: Camera,
  wx: number,
  wy: number,
  depth: number,
): { sx: number; sy: number; zoomL: number } {
  const p = 1 / (1 + depth);
  const zoomL = cam0.zoom * (1 + (cam.zoom / cam0.zoom - 1) * p);
  const dx = wx - cam0.x - (cam.x - cam0.x) * p;
  const dy = wy - cam0.y - (cam.y - cam0.y) * p;
  return { sx: W / 2 + dx * zoomL, sy: H / 2 - dy * zoomL, zoomL };
}

interface ScreenElement {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  tris: Tri[];
  edges: [Pt, Pt][];
  verts: Pt[];
}

interface ScreenMesh {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  elems: ScreenElement[];
}

function makeScreenMesh(rawElems: ElementPoly2[]): ScreenMesh {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const elems: ScreenElement[] = [];
  for (const el of rawElems) {
    let eMinX = Infinity, eMaxX = -Infinity, eMinY = Infinity, eMaxY = -Infinity;
    const verts: Pt[] = [];
    for (const [a] of el.edges) {
      verts.push(a);
      if (a[0] < eMinX) eMinX = a[0];
      if (a[0] > eMaxX) eMaxX = a[0];
      if (a[1] < eMinY) eMinY = a[1];
      if (a[1] > eMaxY) eMaxY = a[1];
    }
    for (const t of el.tris) {
      for (const [x, y] of t) {
        if (x < eMinX) eMinX = x;
        if (x > eMaxX) eMaxX = x;
        if (y < eMinY) eMinY = y;
        if (y > eMaxY) eMaxY = y;
      }
    }
    if (eMinX < minX) minX = eMinX;
    if (eMaxX > maxX) maxX = eMaxX;
    if (eMinY < minY) minY = eMinY;
    if (eMaxY > maxY) maxY = eMaxY;
    elems.push({ minX: eMinX, maxX: eMaxX, minY: eMinY, maxY: eMaxY, tris: el.tris, edges: el.edges, verts });
  }
  return { minX, maxX, minY, maxY, elems };
}

function satTriangleDepthScreen(a: Tri, b: Tri): number {
  let minOverlap = Infinity;
  for (const tri of [a, b]) {
    for (let i = 0; i < 3; i++) {
      const p0 = tri[i]!;
      const p1 = tri[(i + 1) % 3]!;
      const ex = p1[0] - p0[0];
      const ey = p1[1] - p0[1];
      const len = Math.hypot(ex, ey);
      if (len <= 1e-8) return 0;
      const nx = -ey / len;
      const ny = ex / len;
      let aLo = Infinity, aHi = -Infinity;
      for (const v of a) {
        const pr = v[0] * nx + v[1] * ny;
        if (pr < aLo) aLo = pr;
        if (pr > aHi) aHi = pr;
      }
      let bLo = Infinity, bHi = -Infinity;
      for (const v of b) {
        const pr = v[0] * nx + v[1] * ny;
        if (pr < bLo) bLo = pr;
        if (pr > bHi) bHi = pr;
      }
      const ov = Math.min(aHi, bHi) - Math.max(aLo, bLo);
      if (ov <= 0) return 0;
      if (ov < minOverlap) minOverlap = ov;
    }
  }
  return Number.isFinite(minOverlap) ? minOverlap : 0;
}

function ptInAnyTriSigned(p: Pt, tris: readonly Tri[]): boolean {
  for (const [a, b, c] of tris) {
    const c1 = cross2(a, b, p);
    const c2 = cross2(b, c, p);
    const c3 = cross2(c, a, p);
    if ((c1 >= -1e-6 && c2 >= -1e-6 && c3 >= -1e-6) || (c1 <= 1e-6 && c2 <= 1e-6 && c3 <= 1e-6)) {
      return true;
    }
  }
  return false;
}

function distPtToEdges(p: Pt, edges: readonly [Pt, Pt][]): number {
  let best = Infinity;
  for (const [a, b] of edges) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
    const d = Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
    if (d < best) best = d;
  }
  return Number.isFinite(best) ? best : 0;
}

function elementPenetrationScreen(eA: ScreenElement, eB: ScreenElement): number {
  if (eA.maxX <= eB.minX || eA.minX >= eB.maxX || eA.maxY <= eB.minY || eA.minY >= eB.maxY) return 0;
  let worst = 0;
  for (const tA of eA.tris) {
    const aMinX = Math.min(tA[0][0], tA[1][0], tA[2][0]);
    const aMaxX = Math.max(tA[0][0], tA[1][0], tA[2][0]);
    const aMinY = Math.min(tA[0][1], tA[1][1], tA[2][1]);
    const aMaxY = Math.max(tA[0][1], tA[1][1], tA[2][1]);
    if (aMaxX <= eB.minX || aMinX >= eB.maxX || aMaxY <= eB.minY || aMinY >= eB.maxY) continue;
    for (const tB of eB.tris) {
      const d = satTriangleDepthScreen(tA, tB);
      if (d > worst) worst = d;
    }
  }
  if (worst <= 0) return 0;
  for (const v of eA.verts) {
    if (v[0] < eB.minX || v[0] > eB.maxX || v[1] < eB.minY || v[1] > eB.maxY) continue;
    if (ptInAnyTriSigned(v, eB.tris)) {
      const d = distPtToEdges(v, eB.edges);
      if (d > worst) worst = d;
    }
  }
  for (const w of eB.verts) {
    if (w[0] < eA.minX || w[0] > eA.maxX || w[1] < eA.minY || w[1] > eA.maxY) continue;
    if (ptInAnyTriSigned(w, eA.tris)) {
      const d = distPtToEdges(w, eA.edges);
      if (d > worst) worst = d;
    }
  }
  return worst;
}

function meshPenetrationScreen(mA: ScreenMesh, mB: ScreenMesh): number {
  if (mA.maxX <= mB.minX || mA.minX >= mB.maxX || mA.maxY <= mB.minY || mA.minY >= mB.maxY) return 0;
  let worst = 0;
  for (const eA of mA.elems) {
    for (const eB of mB.elems) {
      const d = elementPenetrationScreen(eA, eB);
      if (d > worst) worst = d;
    }
  }
  return worst;
}

function wrapDeg180(a: number): number {
  let r = ((a + 180) % 360 + 360) % 360 - 180;
  if (r <= -180) r += 360;
  return r;
}

function meshDistanceScreenBounded(mA: ScreenMesh, mB: ScreenMesh, maxScreenDist: number): number {
  const gapX = Math.max(0, mA.minX - mB.maxX, mB.minX - mA.maxX);
  const gapY = Math.max(0, mA.minY - mB.maxY, mB.minY - mA.maxY);
  if (Math.hypot(gapX, gapY) > maxScreenDist) return Infinity;
  if (meshPenetrationScreen(mA, mB) > 0) return 0;
  let best = Infinity;
  for (const eA of mA.elems) {
    for (const eB of mB.elems) {
      const egX = Math.max(0, eA.minX - eB.maxX, eB.minX - eA.maxX);
      const egY = Math.max(0, eA.minY - eB.maxY, eB.minY - eA.maxY);
      if (Math.hypot(egX, egY) >= Math.min(best, maxScreenDist + 1e-6)) continue;
      for (const v of eA.verts) {
        const d = distPtToEdges(v, eB.edges);
        if (d < best) best = d;
      }
      for (const w of eB.verts) {
        const d = distPtToEdges(w, eA.edges);
        if (d < best) best = d;
      }
    }
  }
  return best;
}

// ─── 3. Giải mã vòng đời cầm/thả & mặt phẳng khai báo độc lập từ JSON phim + action ──────────────────────────────────

interface DeclaredPropFrameInfo {
  holders: { charId: string; contact: string }[];
  activeDropId?: string;
  releaserCharId?: string;
  plane: string;
  enteredPhysics: boolean;
}

function buildDeclaredPropSchedules(film: Film): Map<string, DeclaredPropFrameInfo[]> {
  const N = film.data.output.durationFrames;
  const surfPlane = new Map(film.data.stage.surfaces.map((s) => [s.id, s.plane ?? 'main']));

  interface RawEv {
    frame: number;
    item: number;
    order: number;
    kind: 'grip' | 'release';
    charId: string;
    contact: string;
    prop?: string;
    placeSurface?: string;
  }
  const evs: RawEv[] = [];
  film.data.timeline.forEach((it, item) => {
    const ch = film.data.characters.find((c) => c.id === it.character)!;
    const packDir = film.packs.get(ch.pack)!.dir;
    const clipJson = JSON.parse(readFileSync(join(packDir, 'actions', `${it.clip}.json`), 'utf8')) as {
      events?: { type: string; t: number; contact?: string; target?: string }[];
    };
    (clipJson.events ?? []).forEach((e, order) => {
      if (e.type !== 'grip' && e.type !== 'release') return;
      const contact = it.bind.active && e.contact ? e.contact.replace('.@active', `.${it.bind.active}`) : (e.contact ?? '');
      const frame = it.start + Math.round(e.t * (it.durationFrames - 1));
      if (e.type === 'grip') {
        const prop = e.target ? it.bind.roles?.[e.target] : undefined;
        if (prop) evs.push({ frame, item, order, kind: 'grip', charId: it.character, contact, prop });
      } else {
        evs.push({
          frame,
          item,
          order,
          kind: 'release',
          charId: it.character,
          contact,
          ...(it.bind.place ? { placeSurface: it.bind.place.surface } : {}),
        });
      }
    });
  });
  evs.sort((a, b) => a.frame - b.frame || a.item - b.item || a.order - b.order);

  const out = new Map<string, DeclaredPropFrameInfo[]>();
  const holdingByHand = new Map<string, string>();
  const curHolders = new Map<string, { charId: string; contact: string }[]>();
  const curDrop = new Map<string, { id: string; releaser: string; plane: string } | undefined>();
  const curPlane = new Map<string, string>();
  const enteredPhys = new Map<string, boolean>();

  const pushPullList = (film.data.interactions ?? []).filter(
    (it): it is Extract<typeof it, { type: 'push' | 'pull' }> => it.type === 'push' || it.type === 'pull',
  );
  const firstPushFrame = pushPullList.length > 0 ? Math.min(...pushPullList.map((it) => it.start)) : Infinity;

  for (const p of film.data.props) {
    curHolders.set(p.id, []);
    curDrop.set(p.id, undefined);
    enteredPhys.set(p.id, false);
    let p0 = p.on ? (surfPlane.get(p.on) ?? 'main') : 'main';
    const imp0 = (film.data.interactions ?? []).find((it) => it.type === 'impact' && it.prop === p.id);
    if (!p.on && imp0 && imp0.type === 'impact') {
      p0 = imp0.plane ?? surfPlane.get(imp0.onto) ?? 'main';
    }
    curPlane.set(p.id, p0);
    out.set(p.id, new Array(N));
  }

  let evCursor = 0;
  for (let fr = 0; fr < N; fr++) {
    while (evCursor < evs.length && evs[evCursor]!.frame === fr) {
      const e = evs[evCursor++]!;
      const hKey = `${e.charId}/${e.contact}`;
      if (e.kind === 'grip' && e.prop) {
        holdingByHand.set(hKey, e.prop);
        curHolders.set(e.prop, [...(curHolders.get(e.prop) ?? []), { charId: e.charId, contact: e.contact }]);
        curDrop.set(e.prop, undefined);
      } else if (e.kind === 'release') {
        const pid = holdingByHand.get(hKey);
        holdingByHand.delete(hKey);
        if (pid) {
          const rem = (curHolders.get(pid) ?? []).filter((h) => !(h.charId === e.charId && h.contact === e.contact));
          curHolders.set(pid, rem);
          if (rem.length === 0) {
            const dSpec = film.data.physics.find((d) => d.release === e.item && d.prop === pid);
            if (dSpec) {
              const pl = surfPlane.get(dSpec.onto) ?? 'main';
              curDrop.set(pid, { id: dSpec.id, releaser: e.charId, plane: pl });
              curPlane.set(pid, pl);
              enteredPhys.set(pid, true);
            } else if (e.placeSurface) {
              curPlane.set(pid, surfPlane.get(e.placeSurface) ?? 'main');
            }
          }
        }
      }
    }
    for (const p of film.data.props) {
      let pl = curPlane.get(p.id) ?? 'main';
      for (const it of film.data.interactions ?? []) {
        if (it.type === 'impact' && it.prop === p.id && fr >= it.launchFrame) {
          pl = it.plane ?? surfPlane.get(it.onto) ?? 'main';
          enteredPhys.set(p.id, true);
        }
        if ((it.type === 'push' || it.type === 'pull') && it.prop === p.id && fr >= it.start) {
          enteredPhys.set(p.id, true);
        }
      }
      if (fr >= firstPushFrame && p.massKg !== undefined && p.on) {
        enteredPhys.set(p.id, true);
      }
      const dr = curDrop.get(p.id);
      out.get(p.id)![fr] = {
        holders: [...(curHolders.get(p.id) ?? [])],
        ...(dr ? { activeDropId: dr.id, releaserCharId: dr.releaser } : {}),
        plane: pl,
        enteredPhysics: enteredPhys.get(p.id) ?? false,
      };
    }
  }
  return out;
}

function buildCharacterPlanes(film: Film): {
  planes: Map<string, string[]>;
  candidateSurfs: Map<string, Set<string>>;
} {
  const N = film.data.output.durationFrames;
  const surfPlane = new Map(film.data.stage.surfaces.map((s) => [s.id, s.plane ?? 'main']));
  const planes = new Map<string, string[]>();
  const candidateSurfs = new Map<string, Set<string>>();
  for (const c of film.data.characters) {
    const arr = new Array<string>(N);
    let curSurf = c.on;
    const cSurfs = new Set<string>([c.on]);
    const jumps = [...(film.data.jumps ?? [])].filter((j) => j.character === c.id).sort((a, b) => a.start - b.start);
    for (const j of jumps) {
      cSurfs.add(j.toSurface);
      if (j.fallOnto) cSurfs.add(j.fallOnto);
    }
    for (const it of film.data.interactions ?? []) {
      if (it.type === 'impact' && it.target === c.id) cSurfs.add(it.onto);
    }
    let jIdx = 0;
    for (let fr = 0; fr < N; fr++) {
      while (jIdx < jumps.length && fr >= jumps[jIdx]!.start) {
        curSurf = jumps[jIdx]!.mode === 'allowEdgeFall' && jumps[jIdx]!.fallOnto ? jumps[jIdx]!.fallOnto! : jumps[jIdx]!.toSurface;
        jIdx++;
      }
      arr[fr] = surfPlane.get(curSurf) ?? 'main';
    }
    planes.set(c.id, arr);
    candidateSurfs.set(c.id, cSurfs);
  }
  return { planes, candidateSurfs };
}

// ─── 4. Hàm kiểm toàn phim `auditFilmOverlaps` ───────────────────────────────────────────────────────────────────────

const artTriCache = new Map<string, ElementPoly2[]>();

function getAssetTrisIndependent(svgPath: string, cacheKey: string, bodyPaths?: readonly number[]): ElementPoly2[] {
  const hit = artTriCache.get(cacheKey);
  if (hit) return hit;
  const elems = triangulateSvgElementsIndependent(parseSvgElementsIndependent(svgPath, bodyPaths));
  artTriCache.set(cacheKey, elems);
  return elems;
}

function surfaceArchPolylineIndependent(s: Film['data']['stage']['surfaces'][number]): Pt[] {
  if (!s.arch) return [[s.x0, s.y], [s.x1, s.y]];
  const { from, to, rise } = s.arch;
  const pts: Pt[] = [];
  if (s.x0 < from) pts.push([s.x0, s.y]);
  const NSEG = 32;
  for (let i = 0; i <= NSEG; i++) {
    const u = i / NSEG;
    const x = from + (to - from) * u;
    const y = s.y + rise * 4 * u * (1 - u);
    pts.push([x, y]);
  }
  if (s.x1 > to) pts.push([s.x1, s.y]);
  return pts;
}

function unprojectScreenPointIndependent(
  W: number,
  H: number,
  cam0: { x: number; y: number; zoom: number },
  cam: Camera,
  sx: number,
  sy: number,
  depth: number,
): Pt {
  const p = 1 / (1 + depth);
  const zoomL = cam0.zoom * (1 + (cam.zoom / cam0.zoom - 1) * p);
  const dx = (sx - W / 2) / zoomL;
  const dy = (H / 2 - sy) / zoomL;
  return [dx + cam0.x + (cam.x - cam0.x) * p, dy + cam0.y + (cam.y - cam0.y) * p];
}

export function auditFilmOverlaps(
  film: Film,
  cfg: OverlapOracleConfig = loadOverlapOracleConfig(),
  sampleFrameFn: (film: Film, frame: number) => SceneFrame = sampleFrame,
): OverlapOracleReport {
  const N = film.data.output.durationFrames;
  const W = film.data.output.width;
  const H = film.data.output.height;
  const cam0 = film.data.camera.keys[0]!;
  const propSchedules = buildDeclaredPropSchedules(film);
  const { planes: charPlanes, candidateSurfs: charCandidateSurfs } = buildCharacterPlanes(film);

  interface RigBoneMeta {
    id: string;
    parent: string | null;
    limits: { min: number; max: number };
    descendants: string[];
  }
  interface CharRigMeta {
    rootBoneId: string | undefined;
    bonesById: Map<string, RigBoneMeta>;
  }

  // Tra cứu cây xương, giới hạn khớp và chuỗi xương tay bám của từng nhân vật trực tiếp từ rig.json (không hardcode tên xương).
  const pushArmBonesByChar = new Map<string, Map<string, Set<string>>>();
  const charRigMeta = new Map<string, CharRigMeta>();
  for (const c of film.data.characters) {
    const rigJson = JSON.parse(readFileSync(join(film.packs.get(c.pack)!.dir, 'rig.json'), 'utf8')) as {
      bones?: { id: string; parent: string | null; limits: { min: number; max: number } }[];
      ground?: string[];
      ik?: Record<string, { upper: string; lower: string; end: string; contact: string }>;
    };
    const groundContacts = new Set(rigJson.ground ?? []);
    const byHand = new Map<string, Set<string>>();
    for (const ch of Object.values(rigJson.ik ?? {})) {
      if (groundContacts.has(ch.contact)) continue;
      const m = /\.([lr])$/.exec(ch.contact);
      if (m) byHand.set(m[1]!, new Set([ch.upper, ch.lower, ch.end]));
    }
    pushArmBonesByChar.set(c.id, byHand);

    const rawBones = rigJson.bones ?? [];
    const childrenMap = new Map<string, string[]>();
    let rootBoneId: string | undefined;
    for (const b of rawBones) {
      if (b.parent === null) rootBoneId = b.id;
      else {
        const list = childrenMap.get(b.parent) ?? [];
        list.push(b.id);
        childrenMap.set(b.parent, list);
      }
    }
    const collectDesc = (id: string): string[] => {
      const out: string[] = [];
      const stack = [...(childrenMap.get(id) ?? [])];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        out.push(cur);
        for (const nxt of childrenMap.get(cur) ?? []) stack.push(nxt);
      }
      return out;
    };
    const bonesById = new Map<string, RigBoneMeta>();
    for (const b of rawBones) {
      bonesById.set(b.id, {
        id: b.id,
        parent: b.parent,
        limits: b.limits,
        descendants: collectDesc(b.id),
      });
    }
    charRigMeta.set(c.id, { rootBoneId, bonesById });
  }

  // Tiền giải mẫu SceneFrame toàn phim 1 lượt để biết chính xác đạo cụ và từng đốt xương nào đang chuyển động thực trong thế giới.
  const sceneFrames: SceneFrame[] = new Array(N);
  const propWorldPoseByFrame = new Map<string, ({ wx: number; wy: number; rot: number } | undefined)[]>();
  const charBonePoseByFrame = new Map<string, ({ wx: number; wy: number; rot: number; scaleX: number } | undefined)[]>();
  for (const p of film.data.props) propWorldPoseByFrame.set(p.id, new Array(N));
  for (let fr = 0; fr < N; fr++) {
    const sf = sampleFrameFn(film, fr);
    sceneFrames[fr] = sf;
    for (const p of film.data.props) {
      const sp = sf.sprites.find((s) => s.id === p.id);
      if (!sp) continue;
      const [wx, wy] = unprojectScreenPointIndependent(W, H, cam0, sf.camera, sp.x, sp.y, p.depth);
      propWorldPoseByFrame.get(p.id)![fr] = { wx, wy, rot: sp.rot };
    }
    for (const c of film.data.characters) {
      for (const sp of sf.sprites) {
        if (!sp.id.startsWith(`${c.id}/`)) continue;
        let arr = charBonePoseByFrame.get(sp.id);
        if (!arr) {
          arr = new Array(N);
          charBonePoseByFrame.set(sp.id, arr);
        }
        const [wx, wy] = unprojectScreenPointIndependent(W, H, cam0, sf.camera, sp.x, sp.y, c.depth);
        arr[fr] = { wx, wy, rot: sp.rot, scaleX: sp.scaleX };
      }
    }
  }

  const isBoneStationaryFor = (charId: string, boneId: string, fr: number, restFrames: number): boolean => {
    if (fr < restFrames - 1) return false;
    const arr = charBonePoseByFrame.get(`${charId}/${boneId}`);
    if (!arr) return false;
    for (let k = fr - restFrames + 2; k <= fr; k++) {
      const prev = arr[k - 1];
      const cur = arr[k];
      if (!prev || !cur) return false;
      if (Math.hypot(cur.wx - prev.wx, cur.wy - prev.wy) > 0.5 || Math.abs(wrapDeg180(cur.rot - prev.rot)) > 0.5) {
        return false;
      }
    }
    return true;
  };

  const isPropMovingWorld = (propId: string, fr: number): boolean => {
    const poses = propWorldPoseByFrame.get(propId)!;
    const sched = propSchedules.get(propId)!;
    const cur = poses[fr];
    if (!cur || sched[fr]!.holders.length > 0) return false;
    const checkNeighbor = (nb: number): boolean => {
      if (nb < 0 || nb >= N) return false;
      if (sched[nb]!.holders.length > 0) return false;
      const q = poses[nb];
      if (!q) return false;
      return Math.hypot(cur.wx - q.wx, cur.wy - q.wy) > 0.05 || Math.abs(cur.rot - q.rot) > 0.05;
    };
    return checkNeighbor(fr - 1) || checkNeighbor(fr + 1);
  };

  const isPropAirborneDrop = (propId: string, fr: number, propMesh: ScreenMesh, surfMeshes: { plane: string; mesh: ScreenMesh }[], plane: string, zoomL: number): boolean => {
    const poses = propWorldPoseByFrame.get(propId)!;
    const cur = poses[fr];
    if (!cur) return false;
    // Kiểm khoảng hở theo chiều dọc màn hình (y màn hình hướng xuống) tới mặt đỡ cùng mặt phẳng ngay bên dưới.
    let supportedNearSurface = false;
    for (const sm of surfMeshes) {
      if (sm.plane !== plane) continue;
      if (propMesh.maxX <= sm.mesh.minX || propMesh.minX >= sm.mesh.maxX) continue;
      const verticalGapPx = (sm.mesh.minY - propMesh.maxY) / zoomL;
      if (verticalGapPx <= 1.5 && propMesh.maxY <= sm.mesh.maxY) {
        supportedNearSurface = true;
        break;
      }
    }
    if (!supportedNearSurface) return true;
    const prev = fr > 0 ? poses[fr - 1] : undefined;
    const next = fr + 1 < N ? poses[fr + 1] : undefined;
    const vyPrev = prev ? Math.abs(cur.wy - prev.wy) : 0;
    const vyNext = next ? Math.abs(next.wy - cur.wy) : 0;
    return Math.max(vyPrev, vyNext) > 0.85;
  };

  const violations: OverlapViolation[] = [];
  const warnings: OverlapWarning[] = [];
  const maxPenetrationByKind: Record<string, number> = {};
  const bumpMax = (kind: string, val: number) => {
    if (val > (maxPenetrationByKind[kind] ?? 0)) maxPenetrationByKind[kind] = val;
  };

  const dropTargetSurfIds = new Set(film.data.physics.map((d) => d.onto));
  for (const d of film.data.physics) {
    const pr = film.data.props.find((x) => x.id === d.prop);
    if (pr?.on && (pr.outlineCollider || d.body.collider?.type === 'outline')) dropTargetSurfIds.add(pr.on);
  }

  const dropSeparatedFromReleaser = new Set<string>();
  const reportedReleaserWarnKey = new Set<string>();
  const releaseOverlapPrev = new Map<string, number>();

  for (let fr = 0; fr < N; fr++) {
    const sf: SceneFrame = sceneFrames[fr]!;
    const cam = sf.camera;

    // 1. Dựng mesh màn hình cho các mặt đỡ & vật cản tĩnh theo từng mặt phẳng.
    const surfaceMeshes: { id: string; plane: string; zoomL: number; mesh: ScreenMesh }[] = [];
    for (const s of film.data.stage.surfaces) {
      const plane = s.plane ?? 'main';
      const depth = s.look?.depth ?? 1;
      const zoomL = projectWorldPointIndependent(W, H, cam0, cam, s.x0, s.y, depth).zoomL;
      const shapeInSf = sf.shapes?.find((sh) => sh.id === s.id);
      const topPts = surfaceArchPolylineIndependent(s);
      const slabThickness = 48;
      const ringWorld: Pt[] = [
        ...topPts,
        ...topPts
          .slice()
          .reverse()
          .map((p): Pt => [p[0], p[1] - slabThickness]),
      ];
      const ringScreen: Pt[] = shapeInSf && !s.arch && (s.look?.thickness ?? 48) <= 60
        ? shapeInSf.points.map((p): Pt => [p[0], p[1]])
        : ringWorld.map((p): Pt => {
            const q = projectWorldPointIndependent(W, H, cam0, cam, p[0], p[1], depth);
            return [q.sx, q.sy];
          });
      const tris = earClipWithHoles(ringScreen, []);
      if (tris.length > 0) surfaceMeshes.push({ id: s.id, plane, zoomL, mesh: makeScreenMesh([{ tris, edges: ringEdges(ringScreen) }]) });
    }

    const obstacleMeshes: { id: string; plane: string; zoomL: number; mesh: ScreenMesh }[] = [];
    for (const o of film.data.stage.obstacles ?? []) {
      const plane = o.plane ?? 'main';
      if (plane === 'deco') continue;
      const depth = o.look?.depth ?? 1;
      const zoomL = projectWorldPointIndependent(W, H, cam0, cam, o.x0, o.y0, depth).zoomL;
      const shapeInSf = sf.shapes?.find((sh) => sh.id === `obstacle:${o.id}`);
      const ptsScreen: Pt[] = shapeInSf
        ? shapeInSf.points.map((p): Pt => [p[0], p[1]])
        : (
            [
              [o.x0, o.y0],
              [o.x1, o.y0],
              [o.x1, o.y1],
              [o.x0, o.y1],
            ] as Pt[]
          ).map((p) => {
            const q = projectWorldPointIndependent(W, H, cam0, cam, p[0], p[1], depth);
            return [q.sx, q.sy];
          });
      const tris = earClipWithHoles(ptsScreen, []);
      if (tris.length > 0) obstacleMeshes.push({ id: o.id, plane, zoomL, mesh: makeScreenMesh([{ tris, edges: ringEdges(ptsScreen) }]) });
    }

    // 2. Dựng mesh màn hình cho từng đạo cụ xuất hiện trong SceneFrame.
    interface PropFrameMesh {
      id: string;
      plane: string;
      zoomL: number;
      mesh: ScreenMesh;
      info: DeclaredPropFrameInfo;
      enteredPhysics: boolean;
      movingWorld: boolean;
    }
    const propMeshes = new Map<string, PropFrameMesh>();
    for (const p of film.data.props) {
      const sp = sf.sprites.find((s) => s.id === p.id);
      if (!sp) continue;
      const asset = film.assets.get(sp.asset)!;
      const wanted = p.bodyPaths ?? asset.bodyPaths;
      const key = `${asset.sha256}:${wanted ? wanted.join(',') : 'all'}`;
      const artElems = getAssetTrisIndependent(asset.absPath, key, wanted);
      if (artElems.length === 0) continue;
      const sElems: ElementPoly2[] = artElems.map((el) => ({
        tris: el.tris.map(([a, b, c]) => [mapSpriteArtToScreen(sp, a), mapSpriteArtToScreen(sp, b), mapSpriteArtToScreen(sp, c)]),
        edges: el.edges.map(([a, b]) => [mapSpriteArtToScreen(sp, a), mapSpriteArtToScreen(sp, b)]),
      }));
      const zoomL = Math.max(1e-6, Math.abs(sp.scale / p.scale));
      const info = propSchedules.get(p.id)![fr]!;
      const movingWorld = isPropMovingWorld(p.id, fr);
      propMeshes.set(p.id, {
        id: p.id,
        plane: info.plane,
        zoomL,
        mesh: makeScreenMesh(sElems),
        info,
        enteredPhysics: info.enteredPhysics,
        movingWorld,
      });
    }

    // 3. Dựng mesh màn hình cho từng xương của từng nhân vật.
    interface CharBoneMesh {
      bone: string;
      mesh: ScreenMesh;
    }
    interface CharFrameMesh {
      id: string;
      plane: string;
      activeSurfId: string | undefined;
      zoomL: number;
      minX: number;
      maxX: number;
      minY: number;
      maxY: number;
      bones: CharBoneMesh[];
    }
    const charMeshes = new Map<string, CharFrameMesh>();
    for (const c of film.data.characters) {
      const bones: CharBoneMesh[] = [];
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      let zoomL = 1;
      let rootSp: Sprite | undefined;
      const rootBoneId = charRigMeta.get(c.id)?.rootBoneId;
      for (const sp of sf.sprites) {
        if (!sp.id.startsWith(`${c.id}/`)) continue;
        const bone = sp.id.slice(c.id.length + 1);
        if (!rootSp || bone === rootBoneId) rootSp = sp;
        const asset = film.assets.get(sp.asset)!;
        const artElems = getAssetTrisIndependent(asset.absPath, `${asset.sha256}:all`);
        if (artElems.length === 0) continue;
        const sElems: ElementPoly2[] = artElems.map((el) => ({
          tris: el.tris.map(([a, b, d]) => [mapSpriteArtToScreen(sp, a), mapSpriteArtToScreen(sp, b), mapSpriteArtToScreen(sp, d)]),
          edges: el.edges.map(([a, b]) => [mapSpriteArtToScreen(sp, a), mapSpriteArtToScreen(sp, b)]),
        }));
        const m = makeScreenMesh(sElems);
        if (m.minX < minX) minX = m.minX;
        if (m.maxX > maxX) maxX = m.maxX;
        if (m.minY < minY) minY = m.minY;
        if (m.maxY > maxY) maxY = m.maxY;
        zoomL = Math.max(1e-6, Math.abs(sp.scale / c.scale));
        bones.push({ bone, mesh: m });
      }
      if (bones.length > 0 && rootSp) {
        const [pelvisWx, pelvisWy] = unprojectScreenPointIndependent(W, H, cam0, cam, rootSp.x, rootSp.y, c.depth);
        const cSurfs = charCandidateSurfs.get(c.id)!;
        let activeSurfId: string | undefined;
        let bestTopY = -Infinity;
        for (const s of film.data.stage.surfaces) {
          if (!cSurfs.has(s.id)) continue;
          if (pelvisWx < s.x0 || pelvisWx > s.x1) continue;
          let topY = s.y;
          if (s.arch && pelvisWx >= s.arch.from && pelvisWx <= s.arch.to) {
            const u = (pelvisWx - s.arch.from) / (s.arch.to - s.arch.from);
            topY = s.y + s.arch.rise * 4 * u * (1 - u);
          }
          if (topY <= pelvisWy + 24 && topY > bestTopY) {
            bestTopY = topY;
            activeSurfId = s.id;
          }
        }
        charMeshes.set(c.id, {
          id: c.id,
          plane: charPlanes.get(c.id)![fr]!,
          activeSurfId,
          zoomL,
          minX,
          maxX,
          minY,
          maxY,
          bones,
        });
      }
    }

    // 4a. Kiểm Đạo cụ ↔ Vật cản tĩnh & Mặt đỡ cùng mặt phẳng.
    //     Khi đạo cụ đang được cầm (holders > 0), coi là phần nối dài cơ thể người cầm: kiểm với mọi vật cản cùng plane (R1)
    //     và hợp các mặt đỡ activeSurfId cùng plane đang đứng dưới chân người cầm (R2–R3).
    for (const pm of propMeshes.values()) {
      if (pm.info.holders.length > 0) {
        for (const om of obstacleMeshes) {
          if (om.plane !== pm.plane) continue;
          const penPx = meshPenetrationScreen(pm.mesh, om.mesh) / pm.zoomL;
          bumpMax('HELD_PROP_OBSTACLE', penPx);
          if (penPx > cfg.maxCharObstaclePenetrationPx) {
            violations.push({
              frame: fr,
              kind: 'HELD_PROP_OBSTACLE',
              a: pm.id,
              b: `obstacle:${om.id}`,
              plane: pm.plane,
              penetrationPx: Number(penPx.toFixed(3)),
              limitPx: cfg.maxCharObstaclePenetrationPx,
            });
          }
        }
        const holderActiveSurfIds = new Set<string>();
        for (const h of pm.info.holders) {
          const hSurf = charMeshes.get(h.charId)?.activeSurfId;
          if (hSurf) holderActiveSurfIds.add(hSurf);
        }
        if (holderActiveSurfIds.size > 0) {
          for (const sm of surfaceMeshes) {
            if (!holderActiveSurfIds.has(sm.id)) continue;
            if (sm.plane !== pm.plane) continue;
            const penPx = meshPenetrationScreen(pm.mesh, sm.mesh) / pm.zoomL;
            bumpMax('HELD_PROP_SURFACE', penPx);
            if (penPx > cfg.maxCharSurfacePenetrationPx) {
              violations.push({
                frame: fr,
                kind: 'HELD_PROP_SURFACE',
                a: pm.id,
                b: `surface:${sm.id}`,
                plane: pm.plane,
                penetrationPx: Number(penPx.toFixed(3)),
                limitPx: cfg.maxCharSurfacePenetrationPx,
              });
            }
          }
        }
        continue;
      }
      for (const om of obstacleMeshes) {
        if (om.plane !== pm.plane) continue;
        const penPx = meshPenetrationScreen(pm.mesh, om.mesh) / pm.zoomL;
        bumpMax('PROP_OBSTACLE', penPx);
        if (penPx > cfg.maxPropObstaclePenetrationPx) {
          violations.push({
            frame: fr,
            kind: 'PROP_OBSTACLE',
            a: pm.id,
            b: `obstacle:${om.id}`,
            plane: pm.plane,
            penetrationPx: Number(penPx.toFixed(3)),
            limitPx: cfg.maxPropObstaclePenetrationPx,
          });
        }
      }
      if (pm.enteredPhysics) {
        const hasInteractionOnProp = (film.data.interactions ?? []).some(
          (it) =>
            (it.type === 'impact' && it.prop === pm.id && fr >= it.launchFrame) ||
            ((it.type === 'push' || it.type === 'pull') && fr >= it.start),
        );
        for (const sm of surfaceMeshes) {
          if (sm.plane !== pm.plane) continue;
          if (!hasInteractionOnProp && pm.info.activeDropId && !dropTargetSurfIds.has(sm.id)) continue;
          const penPx = meshPenetrationScreen(pm.mesh, sm.mesh) / pm.zoomL;
          bumpMax('PROP_SURFACE', penPx);
          if (penPx > cfg.maxPropSurfacePenetrationPx) {
            violations.push({
              frame: fr,
              kind: 'PROP_SURFACE',
              a: pm.id,
              b: `surface:${sm.id}`,
              plane: pm.plane,
              penetrationPx: Number(penPx.toFixed(3)),
              limitPx: cfg.maxPropSurfacePenetrationPx,
            });
          }
        }
      }
    }

    // 4b. Kiểm Nhân vật ↔ Vật cản tĩnh & Mặt đỡ đang đứng dưới chân cùng mặt phẳng.
    for (const cm of charMeshes.values()) {
      for (const om of obstacleMeshes) {
        if (om.plane !== cm.plane) continue;
        if (cm.maxX <= om.mesh.minX || cm.minX >= om.mesh.maxX || cm.maxY <= om.mesh.minY || cm.minY >= om.mesh.maxY) continue;
        for (const bm of cm.bones) {
          const penPx = meshPenetrationScreen(bm.mesh, om.mesh) / cm.zoomL;
          bumpMax('CHAR_OBSTACLE', penPx);
          if (penPx > cfg.maxCharObstaclePenetrationPx) {
            violations.push({
              frame: fr,
              kind: 'CHAR_OBSTACLE',
              a: `${cm.id}/${bm.bone}`,
              b: `obstacle:${om.id}`,
              plane: cm.plane,
              penetrationPx: Number(penPx.toFixed(3)),
              limitPx: cfg.maxCharObstaclePenetrationPx,
            });
          }
        }
      }
      if (cm.activeSurfId) {
        for (const sm of surfaceMeshes) {
          if (sm.id !== cm.activeSurfId) continue;
          if (cm.maxX <= sm.mesh.minX || cm.minX >= sm.mesh.maxX || cm.maxY <= sm.mesh.minY || cm.minY >= sm.mesh.maxY) continue;
          for (const bm of cm.bones) {
            const penPx = meshPenetrationScreen(bm.mesh, sm.mesh) / cm.zoomL;
            bumpMax('CHAR_SURFACE', penPx);
            if (penPx > cfg.maxCharSurfacePenetrationPx) {
              violations.push({
                frame: fr,
                kind: 'CHAR_SURFACE',
                a: `${cm.id}/${bm.bone}`,
                b: `surface:${sm.id}`,
                plane: cm.plane,
                penetrationPx: Number(penPx.toFixed(3)),
                limitPx: cfg.maxCharSurfacePenetrationPx,
              });
            }
          }
        }
      }
    }

    // 4c. Kiểm Đạo cụ tự do ↔ Đạo cụ tự do cùng mặt phẳng khi ít nhất 1 vật đã bước vào mô phỏng vật lý (bắt L1 xuyên chân bàn / đạo cụ khác).
    //     Cập nhật cả cặp đang cầm ở fr-1 để nhận diện chồng hình tiền cảnh 2.5D sẵn có lúc vừa buông tay (phải giảm đơn điệu tới khi tách hẳn).
    for (let i = 0; i < film.data.props.length; i++) {
      for (let j = i + 1; j < film.data.props.length; j++) {
        const idA = film.data.props[i]!.id;
        const idB = film.data.props[j]!.id;
        const mA = propMeshes.get(idA);
        const mB = propMeshes.get(idB);
        if (!mA || !mB || mA.plane !== mB.plane) continue;
        const pairKey = `${idA}|${idB}`;
        const scalePx = Math.min(mA.zoomL, mB.zoomL);
        const eitherHeld = mA.info.holders.length > 0 || mB.info.holders.length > 0;
        if (eitherHeld) {
          const heldPen = meshPenetrationScreen(mA.mesh, mB.mesh) / scalePx;
          if (heldPen > 0.05) releaseOverlapPrev.set(pairKey, heldPen);
          else releaseOverlapPrev.delete(pairKey);
          continue;
        }
        if (!mA.enteredPhysics && !mB.enteredPhysics) continue;
        const penPx = meshPenetrationScreen(mA.mesh, mB.mesh) / scalePx;
        const prevRelPen = releaseOverlapPrev.get(pairKey);
        if (prevRelPen !== undefined) {
          if (penPx <= 0.05) {
            releaseOverlapPrev.delete(pairKey);
          } else if (penPx <= prevRelPen + 0.1) {
            releaseOverlapPrev.set(pairKey, penPx);
            continue;
          } else {
            releaseOverlapPrev.delete(pairKey);
          }
        }
        bumpMax('PROP_PROP', penPx);
        if (penPx > cfg.maxPropPropPenetrationPx) {
          violations.push({
            frame: fr,
            kind: 'PROP_PROP',
            a: mA.id,
            b: mB.id,
            plane: mA.plane,
            penetrationPx: Number(penPx.toFixed(3)),
            limitPx: cfg.maxPropPropPenetrationPx,
          });
        }
      }
    }

    // 4d. Kiểm Đạo cụ động/phóng ↔ Nhân vật cùng mặt phẳng (bắt L1 xuyên người đứng giữa, thân lấn vật khi đẩy, và chồng lấn sau ngã).
    for (const pm of propMeshes.values()) {
      if (pm.info.holders.length > 0) continue;
      if (!pm.enteredPhysics) continue;

      const activeImpact = (film.data.interactions ?? []).find(
        (it): it is Extract<typeof it, { type: 'impact' }> =>
          it.type === 'impact' && it.prop === pm.id && fr >= it.launchFrame,
      );
      const pushReleaseFrames = Math.round(film.data.output.fps * 0.5);
      const activePush = (film.data.interactions ?? []).find(
        (it): it is Extract<typeof it, { type: 'push' | 'pull' }> =>
          (it.type === 'push' || it.type === 'pull') &&
          it.prop === pm.id &&
          fr >= it.start &&
          fr < it.start + it.durationFrames + pushReleaseFrames,
      );

      for (const cm of charMeshes.values()) {
        if (cm.plane !== pm.plane) continue;
        const boxDisjoint =
          pm.mesh.maxX <= cm.minX || pm.mesh.minX >= cm.maxX || pm.mesh.maxY <= cm.minY || pm.mesh.minY >= cm.maxY;

        // Trường hợp 1: Vật đang rơi tự do trên không và nhân vật là người vừa buông vật (`releaser`).
        if (pm.info.activeDropId && pm.info.releaserCharId === cm.id) {
          if (!pm.movingWorld) continue;
          if (!isPropAirborneDrop(pm.id, fr, pm.mesh, surfaceMeshes, pm.plane, pm.zoomL)) continue;
          let maxRelPen = 0;
          let maxRelBone = '';
          if (!boxDisjoint) {
            for (const bm of cm.bones) {
              const pen = meshPenetrationScreen(pm.mesh, bm.mesh) / pm.zoomL;
              if (pen > maxRelPen) {
                maxRelPen = pen;
                maxRelBone = bm.bone;
              }
            }
          }
          if (maxRelPen <= 0.05) {
            dropSeparatedFromReleaser.add(pm.info.activeDropId);
          } else if (dropSeparatedFromReleaser.has(pm.info.activeDropId)) {
            bumpMax('RELEASER_POST_SEPARATION', maxRelPen);
            if (maxRelPen > cfg.maxUndeclaredCharPropPenetrationPx) {
              violations.push({
                frame: fr,
                kind: 'RELEASER_POST_SEPARATION',
                a: pm.id,
                b: `${cm.id}/${maxRelBone}`,
                plane: pm.plane,
                penetrationPx: Number(maxRelPen.toFixed(3)),
                limitPx: cfg.maxUndeclaredCharPropPenetrationPx,
              });
            }
          } else {
            const wKey = `${pm.info.activeDropId}:${cm.id}:${maxRelBone}`;
            if (!reportedReleaserWarnKey.has(wKey)) {
              reportedReleaserWarnKey.add(wKey);
              warnings.push({
                frame: fr,
                kind: 'RELEASER_PRE_SEPARATION',
                prop: pm.id,
                character: cm.id,
                bone: maxRelBone,
                penetrationPx: Number(maxRelPen.toFixed(3)),
              });
            }
          }
          continue;
        }

        if (boxDisjoint) continue;

        // Trường hợp 2: Tương tác đẩy/kéo khai báo giữa `activePush.character` và `pm.id`.
        if (activePush && activePush.character === cm.id) {
          const handMap = pushArmBonesByChar.get(cm.id);
          const allowedBones = new Set<string>();
          if (activePush.hand === 'both') {
            for (const s of handMap?.values() ?? []) for (const bn of s) allowedBones.add(bn);
          } else {
            for (const bn of handMap?.get(activePush.hand ?? 'r') ?? []) allowedBones.add(bn);
          }
          for (const bm of cm.bones) {
            if (allowedBones.has(bm.bone)) continue;
            const penPx = meshPenetrationScreen(pm.mesh, bm.mesh) / pm.zoomL;
            bumpMax('PUSH_BODY_PROP', penPx);
            if (penPx > cfg.maxPushBodyPropPenetrationPx) {
              violations.push({
                frame: fr,
                kind: 'PUSH_BODY_PROP',
                a: pm.id,
                b: `${cm.id}/${bm.bone}`,
                plane: pm.plane,
                penetrationPx: Number(penPx.toFixed(3)),
                limitPx: cfg.maxPushBodyPropPenetrationPx,
              });
            }
          }
          continue;
        }

        // Trường hợp 3: Tương tác va chạm khai báo `activeImpact` mà `cm.id` chính là `target`.
        if (activeImpact && activeImpact.target === cm.id) {
          if (!pm.movingWorld && fr >= N - 4) {
            for (const bm of cm.bones) {
              const penPx = meshPenetrationScreen(pm.mesh, bm.mesh) / pm.zoomL;
              bumpMax('POST_REST_IMPACT', penPx);
              if (penPx > cfg.maxPostRestImpactPenetrationPx) {
                violations.push({
                  frame: fr,
                  kind: 'POST_REST_IMPACT',
                  a: pm.id,
                  b: `${cm.id}/${bm.bone}`,
                  plane: pm.plane,
                  penetrationPx: Number(penPx.toFixed(3)),
                  limitPx: cfg.maxPostRestImpactPenetrationPx,
                });
              }
            }
          }
          continue;
        }

        // Trường hợp 4: Khi đạo cụ đang thực sự chuyển động trong thế giới (bay/nảy/trượt), kiểm mọi nhân vật khác cùng mặt phẳng!
        if (!pm.movingWorld) continue;
        if (pm.info.activeDropId && !isPropAirborneDrop(pm.id, fr, pm.mesh, surfaceMeshes, pm.plane, pm.zoomL)) continue;
        for (const bm of cm.bones) {
          const penPx = meshPenetrationScreen(pm.mesh, bm.mesh) / pm.zoomL;
          bumpMax('BYSTANDER_CHAR_PROP', penPx);
          if (penPx > cfg.maxUndeclaredCharPropPenetrationPx) {
            violations.push({
              frame: fr,
              kind: 'BYSTANDER_CHAR_PROP',
              a: pm.id,
              b: `${cm.id}/${bm.bone}`,
              plane: pm.plane,
              penetrationPx: Number(penPx.toFixed(3)),
              limitPx: cfg.maxUndeclaredCharPropPenetrationPx,
            });
          }
        }
      }
    }

    // 4e. Kiểm đoạn cơ thể thò qua mép mặt đỡ mà không có vật đỡ bên dưới, đứng yên và khớp gốc CHƯA chạm giới hạn rig.json (`UNSUPPORTED_HANGING_SEGMENT`).
    for (const c of film.data.characters) {
      const cm = charMeshes.get(c.id);
      const rigMeta = charRigMeta.get(c.id);
      if (!cm || !rigMeta || !rigMeta.rootBoneId) continue;
      const rootPose = charBonePoseByFrame.get(`${c.id}/${rigMeta.rootBoneId}`)?.[fr];
      if (!rootPose || Math.abs(wrapDeg180(-rootPose.rot)) < 45) continue;

      const clearScreenBound = cfg.minUnsupportedClearancePx * cm.zoomL;
      const boneMeshById = new Map(cm.bones.map((bm) => [bm.bone, bm.mesh]));
      const boneClearanceCache = new Map<string, number>();
      const minClearanceOfBone = (boneId: string): number => {
        const hit = boneClearanceCache.get(boneId);
        if (hit !== undefined) return hit;
        const bMesh = boneMeshById.get(boneId);
        if (!bMesh) return Infinity;
        let bestPx = Infinity;
        for (const sm of surfaceMeshes) {
          if (sm.plane !== cm.plane) continue;
          const d = meshDistanceScreenBounded(bMesh, sm.mesh, clearScreenBound) / cm.zoomL;
          if (d < bestPx) bestPx = d;
        }
        if (bestPx > cfg.minUnsupportedClearancePx) {
          for (const om of obstacleMeshes) {
            if (om.plane !== cm.plane) continue;
            const d = meshDistanceScreenBounded(bMesh, om.mesh, clearScreenBound) / cm.zoomL;
            if (d < bestPx) bestPx = d;
          }
        }
        if (bestPx > cfg.minUnsupportedClearancePx) {
          for (const pm of propMeshes.values()) {
            if (pm.plane !== cm.plane || pm.info.holders.length > 0) continue;
            const d = meshDistanceScreenBounded(bMesh, pm.mesh, clearScreenBound) / cm.zoomL;
            if (d < bestPx) bestPx = d;
          }
        }
        boneClearanceCache.set(boneId, bestPx);
        return bestPx;
      };

      // Xác định dải ngang [suppMinX, suppMaxX] của các mặt đỡ thực sự đang đỡ cơ thể nhân vật.
      let suppMinX = Infinity;
      let suppMaxX = -Infinity;
      for (const s of film.data.stage.surfaces) {
        if ((s.plane ?? 'main') !== cm.plane) continue;
        const sm = surfaceMeshes.find((m) => m.id === s.id);
        if (!sm) continue;
        const supportsAnyBone = cm.bones.some(
          (bm) => meshDistanceScreenBounded(bm.mesh, sm.mesh, Math.max(clearScreenBound, 8 * cm.zoomL)) / cm.zoomL <= Math.max(cfg.minUnsupportedClearancePx, 8),
        );
        if (supportsAnyBone) {
          if (s.x0 < suppMinX) suppMinX = s.x0;
          if (s.x1 > suppMaxX) suppMaxX = s.x1;
        }
      }
      if (!Number.isFinite(suppMinX) || !Number.isFinite(suppMaxX)) continue;

      for (const bm of cm.bones) {
        const boneDef = rigMeta.bonesById.get(bm.bone);
        if (!boneDef || boneDef.parent === null) continue;
        const bPose = charBonePoseByFrame.get(`${c.id}/${bm.bone}`)?.[fr];
        const pPose = charBonePoseByFrame.get(`${c.id}/${boneDef.parent}`)?.[fr];
        if (!bPose || !pPose) continue;

        // Đo cực trị ngang thế giới và tâm khối diện tích của đốt xương từ mesh màn hình.
        let wMinX = Infinity;
        let wMaxX = -Infinity;
        let areaSum = 0;
        let centWxSum = 0;
        for (const el of bm.mesh.elems) {
          for (const v of el.verts) {
            const [wx] = unprojectScreenPointIndependent(W, H, cam0, cam, v[0], v[1], c.depth);
            if (wx < wMinX) wMinX = wx;
            if (wx > wMaxX) wMaxX = wx;
          }
          for (const [ta, tb, tc] of el.tris) {
            const area2 = Math.abs((tb[0] - ta[0]) * (tc[1] - ta[1]) - (tc[0] - ta[0]) * (tb[1] - ta[1]));
            if (area2 <= 1e-6) continue;
            const [cwx] = unprojectScreenPointIndependent(
              W,
              H,
              cam0,
              cam,
              (ta[0] + tb[0] + tc[0]) / 3,
              (ta[1] + tb[1] + tc[1]) / 3,
              c.depth,
            );
            areaSum += area2;
            centWxSum += cwx * area2;
          }
        }
        if (areaSum <= 1e-6 || !Number.isFinite(wMinX)) continue;

        const centWx = centWxSum / areaSum;
        const overhangPx =
          centWx < suppMinX ? Math.max(0, suppMinX - wMinX) : centWx > suppMaxX ? Math.max(0, wMaxX - suppMaxX) : 0;
        if (overhangPx < cfg.minUnsupportedOverhangPx) continue;

        // Nếu chính đốt này hoặc bất kỳ đốt con nối tiếp nào có điểm tựa trong ngưỡng clearance thì chuỗi đã được đỡ.
        let subtreeClearance = minClearanceOfBone(bm.bone);
        if (subtreeClearance > cfg.minUnsupportedClearancePx) {
          for (const descId of boneDef.descendants) {
            const dc = minClearanceOfBone(descId);
            if (dc < subtreeClearance) subtreeClearance = dc;
            if (subtreeClearance <= cfg.minUnsupportedClearancePx) break;
          }
        }
        if (subtreeClearance <= cfg.minUnsupportedClearancePx) continue;

        if (!isBoneStationaryFor(c.id, bm.bone, fr, cfg.hangingRestFrames)) continue;

        const leverDx = centWx - bPose.wx;
        if (Math.abs(leverDx) < 3.0) continue;

        const sign = Math.sign(bPose.scaleX) || 1;
        const localDeg = wrapDeg180(sign * wrapDeg180(-bPose.rot - -pPose.rot));
        const tauWorldSign = -Math.sign(leverDx);
        const localTorqueSign = sign * tauWorldSign;
        const slackDeg = localTorqueSign > 0 ? boneDef.limits.max - localDeg : localDeg - boneDef.limits.min;
        bumpMax('UNSUPPORTED_HANGING_SEGMENT', Math.max(0, slackDeg));
        if (slackDeg > cfg.maxJointLimitSlackDeg) {
          violations.push({
            frame: fr,
            kind: 'UNSUPPORTED_HANGING_SEGMENT',
            a: `${c.id}/${bm.bone}`,
            b: `joint-limit:[${boneDef.limits.min},${boneDef.limits.max}]`,
            plane: cm.plane,
            penetrationPx: Number(slackDeg.toFixed(3)),
            limitPx: cfg.maxJointLimitSlackDeg,
          });
        }
      }
    }
  }

  return {
    filmId: film.data.id,
    framesChecked: N,
    passed: violations.length === 0,
    maxPenetrationByKind,
    violations,
    warnings,
  };
}
