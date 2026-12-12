/**
 * Đo tiếp xúc bàn chân với mặt đỡ (M3 mở rộng, đợt 1) — QA, ĐỘC LẬP với lời giải tạo dáng: chỉ dùng SceneFrame (hợp đồng
 * renderer: sprite + spriteToScreen), phép chiếu camera đảo ngược và hình học mặt đỡ từ dữ liệu (src/core/terrain.ts).
 * Không gọi characterState/IK. Phân loại pha trụ lấy từ KẾ HOẠCH bước (walkState: độ dời dọc mặt của chân không đổi so với
 * frame trước; ngoài lúc đi: cả hai chân trụ) — kế hoạch, không phải pose đã giải.
 *
 * Trong mỗi pha trụ của một chân:
 *  - normal: khoảng cách có dấu từ anchor `sole` (art của xương bàn chân, đặt bằng sprite) tới đường gấp khúc của mặt,
 *    theo pháp tuyến của đoạn gần nhất (dương = trên mặt); báo |normal| lớn nhất và frame;
 *  - slip: tổng |Δ chiều dài cung| của hình chiếu anchor lên mặt giữa các frame liên tiếp của pha;
 *  - gap (đế nhìn thấy): khoảng hở theo phương đứng giữa nét giày vẽ ra và mặt, xét TOÀN BỘ CẠNH của từng vòng khép kín
 *    (src/core/outline.ts). Thuật toán KHÁC solver (src/motion/footprint.ts ringClearance): duyệt từng CẶP (cạnh giày,
 *    đoạn mặt), trên khoảng x chồng nhau hiệu hai đường thẳng là tuyến tính ⇒ cực tiểu ở hai đầu khoảng. Báo nhỏ nhất
 *    (âm = lún) và lớn nhất của giá trị nhỏ nhất theo frame, cùng frame và x.
 * Đơn vị: px thế giới; `screenPerWorld` để quy ra px ảnh 1080p.
 */
import { join } from 'node:path';
import { fail } from '../core/errors.ts';
import type { V2 } from '../core/space.ts';
import { terrainOf } from '../core/terrain.ts';
import { svgOutlinePaths } from '../core/outline.ts';
import type { Film } from '../schema/film.ts';
import { cameraAt, sampleFrame, spriteToScreen, type SceneFrame } from '../scene/sample.ts';
import { legsOf } from './character.ts';
import { walkState } from './walk.ts';

export interface StancePhase {
  character: string;
  contact: string;
  from: number;
  to: number;
  maxNormal: number;
  maxNormalFrame: number;
  slip: number;
  /** Frame cuối của bước trượt lớn nhất trong pha và độ lớn bước đó. */
  maxStepSlip: number;
  maxStepSlipFrame: number;
  gapMin: number;
  gapMinFrame: number;
  /** x thế giới của điểm hở nhỏ nhất. */
  gapMinX: number;
  gapMax: number;
  gapMaxFrame: number;
  /** Khoảng cách Euclid có dấu cạnh–cạnh nhỏ nhất trong pha trụ (px thế giới). */
  edgeGapMin: number;
  legPx: number;
  screenPerWorld: number;
}

/** Khoảng cách có dấu tới đường gấp khúc và chiều dài cung của hình chiếu (đoạn gần nhất). */
export function projectOnPolyline(points: V2[], p: V2): { normal: number; arc: number } {
  let best = { d: Infinity, normal: 0, arc: 0 }, acc = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (L * L)));
    const d = Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
    if (d < best.d) best = { d, normal: ((p[0] - a[0]) * -dy + (p[1] - a[1]) * dx) / L, arc: acc + t * L };
    acc += L;
  }
  return { normal: best.normal, arc: best.arc };
}

/**
 * Khoảng hở nhỏ nhất theo phương đứng giữa các vòng khép kín (thế giới) và đường gấp khúc `points` của mặt — theo cặp
 * (cạnh, đoạn mặt); cạnh đứng: điểm thấp hơn. Trả {gap, at} (Infinity nếu không chồng).
 */
export function pairwiseClearance(points: V2[], rings: V2[][]): { gap: number; at: number } {
  let best = { gap: Infinity, at: NaN };
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const P = ring[i]!, Q = ring[(i + 1) % ring.length]!;
      const lo = Math.min(P[0], Q[0]), hi = Math.max(P[0], Q[0]);
      const shoeY = (x: number) => (hi === lo ? Math.min(P[1], Q[1]) : P[1] + ((x - P[0]) / (Q[0] - P[0])) * (Q[1] - P[1]));
      for (let j = 0; j + 1 < points.length; j++) {
        const A = points[j]!, B = points[j + 1]!;
        const a = Math.max(lo, A[0]), b = Math.min(hi, B[0]);
        if (a > b) continue;
        for (const x of [a, b]) {
          const g = shoeY(x) - (A[1] + ((x - A[0]) / (B[0] - A[0])) * (B[1] - A[1]));
          if (g < best.gap) best = { gap: g, at: x };
        }
      }
    }
  }
  return best;
}

/**
 * Khoảng cách Euclid 2D có dấu giữa từng cạnh khép kín của đế giày và từng đoạn của đường gấp khúc mặt đỡ:
 *  - Nếu có vùng lún (`pairwiseClearance.gap < 0`): trả độ lún theo pháp tuyến đoạn mặt `Δy · cos(θ) < 0` và `at = x`;
 *  - Ngược lại: trả khoảng cách đoạn–đoạn 2D nhỏ nhất trên miền ngang `[x0, x1]` của mặt đỡ.
 */
export function edgeToEdgeClearance(points: V2[], rings: V2[][]): { gap: number; at: number } {
  const vert = pairwiseClearance(points, rings);
  if (!Number.isFinite(vert.gap)) return vert;
  if (vert.gap < 0) {
    let best = { gap: Infinity, at: vert.at };
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const P = ring[i]!, Q = ring[(i + 1) % ring.length]!;
        const lo = Math.min(P[0], Q[0]), hi = Math.max(P[0], Q[0]);
        const shoeY = (x: number) => (hi === lo ? Math.min(P[1], Q[1]) : P[1] + ((x - P[0]) / (Q[0] - P[0])) * (Q[1] - P[1]));
        for (let j = 0; j + 1 < points.length; j++) {
          const A = points[j]!, B = points[j + 1]!;
          const a = Math.max(lo, A[0]), b = Math.min(hi, B[0]);
          if (a > b) continue;
          const cosSlope = (B[0] - A[0]) / Math.hypot(B[0] - A[0], B[1] - A[1]);
          for (const x of [a, b]) {
            const g = (shoeY(x) - (A[1] + ((x - A[0]) / (B[0] - A[0])) * (B[1] - A[1]))) * cosSlope;
            if (g < best.gap) best = { gap: g, at: x };
          }
        }
      }
    }
    return best;
  }
  const ptSeg = (pt: V2, a: V2, b: V2): { d: number; x: number } => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / l2));
    const qx = a[0] + t * dx, qy = a[1] + t * dy;
    return { d: Math.hypot(pt[0] - qx, pt[1] - qy), x: 0.5 * (pt[0] + qx) };
  };
  const xMin = points[0]![0], xMax = points.at(-1)![0];
  let best = { gap: Infinity, at: vert.at };
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const P = ring[i]!, Q = ring[(i + 1) % ring.length]!;
      if (Math.max(P[0], Q[0]) < xMin || Math.min(P[0], Q[0]) > xMax) continue;
      for (let j = 0; j + 1 < points.length; j++) {
        const A = points[j]!, B = points[j + 1]!;
        for (const cand of [ptSeg(P, A, B), ptSeg(Q, A, B), ptSeg(A, P, Q), ptSeg(B, P, Q)]) {
          if (cand.d < best.gap) best = { gap: cand.d, at: cand.x };
        }
      }
    }
  }
  return best;
}

/** Màn hình → thế giới cho một depth (đảo phép chiếu của src/scene/sample.ts). */
export function screenToWorld(film: Film, frame: number, depth: number, s: V2): V2 {
  const { width: W, height: H } = film.data.output;
  const cam = cameraAt(film, frame), cam0 = film.data.camera.keys[0]!;
  const p = 1 / (1 + depth), z = cam0.zoom * (1 + (cam.zoom / cam0.zoom - 1) * p);
  return [(s[0] - W / 2) / z + cam0.x + (cam.x - cam0.x) * p, -(s[1] - H / 2) / z + cam0.y + (cam.y - cam0.y) * p];
}

/** Đường gấp khúc mặt đỡ lấy trực tiếp từ `sf.shapes` trong SceneFrame (nếu mặt có `look`), rơi về `terrainOf` khi không vẽ dải. */
export function surfacePointsFromFrame(film: Film, sf: SceneFrame, surfId: string): V2[] {
  const surf = film.data.stage.surfaces.find((s) => s.id === surfId)!;
  const shape = sf.shapes?.find((sh) => sh.id === surfId);
  if (shape && shape.points.length >= 4 && shape.points.length % 2 === 0) {
    const depth = surf.look?.depth ?? 1;
    return shape.points.slice(0, shape.points.length / 2).map((pt) => screenToWorld(film, sf.frame, depth, pt));
  }
  return terrainOf(surf).points;
}

/** Anchor sole và đường viền giày (thế giới) của chân `contact` lấy từ sprite trong SceneFrame. */
export function footFromFrame(film: Film, sf: SceneFrame, ci: number, contact: string): { sole: V2; outline: V2[][]; zoom: number } {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const ct = rig.data.contacts[contact]!;
  const sp = sf.sprites.find((s) => s.id === `${c.id}/${ct.bone}`);
  if (!sp) return fail('FOOTING_SPRITE', `${c.id}/${ct.bone} frame ${sf.frame}`, 'foot sprite not in SceneFrame');
  const pack = film.packs.get(c.pack)!;
  const asset = [...pack.assets.values()].find((a) => a.sha256 === sp.assetSha256)!;
  const toW = (q: V2) => screenToWorld(film, sf.frame, c.depth, spriteToScreen(sp, q));
  return { sole: toW(asset.anchors[ct.anchor]!), outline: svgOutlinePaths(join(pack.dir, asset.file)).map((r) => r.map(toW)), zoom: sp.scale / c.scale };
}

export interface FlightPhase {
  character: string;
  from: number;
  to: number;
  /** Khoảng hở nhỏ nhất của CẢ HAI đế giày vẽ trên SceneFrame so với mặt đỡ trong pha bay (px thế giới, > 0 = rời đất thật). */
  minClearance: number;
  minClearanceFrame: number;
  maxClearance: number;
  maxClearanceFrame: number;
}

/** Các pha trụ của mọi chân chạm đất của nhân vật ci trong [from, to). */
export function stancePhases(film: Film, ci: number, from = 0, to = film.data.output.durationFrames): StancePhase[] {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const gait = rig.data.gait;
  if (!gait) return fail('ACTION_PRECONDITION', `footing(${c.id})`, `rig ${rig.data.id} has no gait`);
  const legs = legsOf(rig, film.packs.get(c.pack)!, c.character);
  const frames = new Map<number, SceneFrame>();
  const frameAt = (fr: number) => { let f = frames.get(fr); if (!f) frames.set(fr, (f = sampleFrame(film, fr))); return f; };
  const out: StancePhase[] = [];
  legs.forEach((leg, k) => {
    let cur: StancePhase | null = null, lastArc = 0, lastShift: number | null = null, lastSurfId: string | null = null;
    for (let fr = from; fr < to; fr++) {
      const w = walkState(film, ci, fr, leg.L, gait.liftRatio, gait.swingRatio);
      const surfId = w.surfaceId ?? c.on;
      if (Math.abs(w.fx) < 1 || w.jump?.airborne) {
        if (cur) out.push(cur);
        cur = null;
        lastShift = null;
        lastSurfId = null;
        continue;
      }
      if (lastSurfId !== null && surfId !== lastSurfId) {
        if (cur) out.push(cur);
        cur = null;
        lastShift = null;
      }
      const shift = w.step ? w.step.shift[k]! : null;
      const planted = w.dynamic
        ? !w.step || w.step.lift[k]! <= 1e-9
        : !w.step || lastShift === null || Math.abs(shift! - lastShift) < 1e-9;
      lastShift = shift;
      lastSurfId = surfId;
      if (!planted) { if (cur) out.push(cur); cur = null; continue; }
      const sf = frameAt(fr);
      const surfPts = surfacePointsFromFrame(film, sf, surfId);
      const ft = footFromFrame(film, sf, ci, leg.contact);
      const pr = projectOnPolyline(surfPts, ft.sole);
      const { gap, at } = pairwiseClearance(surfPts, ft.outline);
      const eGap = edgeToEdgeClearance(surfPts, ft.outline).gap;
      if (!cur) {
        cur = { character: c.id, contact: leg.contact, from: fr, to: fr, maxNormal: Math.abs(pr.normal), maxNormalFrame: fr, slip: 0, maxStepSlip: 0, maxStepSlipFrame: fr, gapMin: gap, gapMinFrame: fr, gapMinX: at, gapMax: gap, gapMaxFrame: fr, edgeGapMin: eGap, legPx: leg.L * c.scale, screenPerWorld: ft.zoom };
      } else {
        const ds = Math.abs(pr.arc - lastArc);
        cur.to = fr;
        cur.slip += ds;
        if (ds > cur.maxStepSlip) { cur.maxStepSlip = ds; cur.maxStepSlipFrame = fr; }
        if (Math.abs(pr.normal) > cur.maxNormal) { cur.maxNormal = Math.abs(pr.normal); cur.maxNormalFrame = fr; }
        if (gap < cur.gapMin) { cur.gapMin = gap; cur.gapMinFrame = fr; cur.gapMinX = at; }
        if (gap > cur.gapMax) { cur.gapMax = gap; cur.gapMaxFrame = fr; }
        if (eGap < cur.edgeGapMin) cur.edgeGapMin = eGap;
      }
      lastArc = pr.arc;
    }
    if (cur) out.push(cur);
  });
  return out.sort((a, b) => a.from - b.from || (a.contact < b.contact ? -1 : 1));
}

/** Các pha bay (cả hai bàn chân cùng rời mặt đất) của nhân vật ci, đo khoảng hở độc lập trên SceneFrame. */
export function flightPhases(film: Film, ci: number, from = 0, to = film.data.output.durationFrames): FlightPhase[] {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const gait = rig.data.gait;
  if (!gait) return fail('ACTION_PRECONDITION', `footing(${c.id})`, `rig ${rig.data.id} has no gait`);
  const legs = legsOf(rig, film.packs.get(c.pack)!, c.character);
  const out: FlightPhase[] = [];
  let cur: FlightPhase | null = null;
  for (let fr = from; fr < to; fr++) {
    const w = walkState(film, ci, fr, legs[0]!.L, gait.liftRatio, gait.swingRatio);
    const airborne = Boolean(w.jump?.airborne || (w.step && w.step.lift[0]! > 1e-9 && w.step.lift[1]! > 1e-9));
    if (!airborne) {
      if (cur) out.push(cur);
      cur = null;
      continue;
    }
    const surfId = w.surfaceId ?? c.on;
    const T = terrainOf(film.data.stage.surfaces.find((s) => s.id === surfId)!);
    const sf = sampleFrame(film, fr);
    const clearances = legs.map((leg) => pairwiseClearance(T.points, footFromFrame(film, sf, ci, leg.contact).outline).gap);
    const lo = Math.min(...clearances);
    const hi = Math.max(...clearances);
    if (!cur) {
      cur = { character: c.id, from: fr, to: fr, minClearance: lo, minClearanceFrame: fr, maxClearance: hi, maxClearanceFrame: fr };
    } else {
      cur.to = fr;
      if (lo < cur.minClearance) { cur.minClearance = lo; cur.minClearanceFrame = fr; }
      if (hi > cur.maxClearance) { cur.maxClearance = hi; cur.maxClearanceFrame = fr; }
    }
  }
  if (cur) out.push(cur);
  return out;
}
