/**
 * Đo tiếp xúc tay–vật của tương tác đẩy/kéo ĐỘC LẬP với đích IK nội bộ (dùng cho test Lượt 1 và báo cáo).
 *
 * Hai nguồn đo tách biệt:
 *  - Thế giới: contactWorld(grip) của pose cuối cùng ↔ bao lồi từng nét SVG thật của đạo cụ đặt theo pose vật đã bake.
 *  - Sprite đã render: anchor `grip` trên sprite bàn tay của SceneFrame ↔ nét SVG của sprite đạo cụ (spriteToScreen),
 *    quy về px thế giới bằng tỷ lệ màn hình/thế giới của chính sprite đạo cụ.
 * Mốc thời gian đo từ dữ liệu bake, không từ thông số nội bộ: chạm đầu tiên (tay ≤ 1 px nét thật), vật bắt đầu chạy
 * (lệch > 0,01 px hoặc vx ≠ 0 — nhiễu f32 Rapier ~4e-3 px), nhả (tay rời > 1 px sau khi hết lực).
 */
import type { Film } from '../schema/film.ts';
import { interactionBake } from './interact.ts';
import { contactWorld } from '../motion/character.ts';
import { svgOutlinePaths } from '../core/outline.ts';
import { convexHull } from '../core/hull.ts';
import { propAngle, propPivot } from '../motion/props.ts';
import { artToLocal, rotate, type V2 } from '../core/space.ts';
import { sampleFrame, spriteToScreen } from '../scene/sample.ts';

export const distToPolygon = (pt: V2, poly: readonly V2[]): number => {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(pt[0] - a[0] - t * dx, pt[1] - a[1] - t * dy));
  }
  return best;
};
export const distToInk = (pt: V2, ink: readonly (readonly V2[])[]): number => Math.min(...ink.map((poly) => distToPolygon(pt, poly)));

/** Các nét mực thật của đạo cụ (mỗi đường SVG → bao lồi) ở không gian art. */
export function propInkArt(film: Film, propId: string): V2[][] {
  const p = film.data.props.find((x) => x.id === propId)!;
  const a = film.assets.get(p.asset)!;
  return svgOutlinePaths(a.absPath).map((path) => convexHull(path)).filter((h) => h.length >= 3);
}

/** Nét mực thật của đạo cụ ở thế giới theo pose đã bake tại frame. */
export function propInkWorld(film: Film, propId: string, fr: number): V2[][] {
  const p = film.data.props.find((x) => x.id === propId)!;
  const a = film.assets.get(p.asset)!;
  const piv = propPivot(film, propId, fr, (ci, ct) => contactWorld(film, ci, fr, ct));
  const ang = propAngle(film, propId, fr);
  return propInkArt(film, propId).map((h) => h.map((q) => {
    const l = artToLocal(q, a.pivot);
    const r = rotate([l[0] * p.scale, l[1] * p.scale], ang);
    return [piv[0] + r[0], piv[1] + r[1]] as V2;
  }));
}

export interface ContactTrace {
  start: number;
  attachFrame: number;
  end: number;
  /** Frame đầu tiên mọi tay chạm nét thật (≤ 1 px thế giới). */
  firstContactFrame: number;
  /** Frame đầu tiên vật rời chỗ (đo từ pose đã bake). */
  forceStartFrame: number;
  /** Frame đầu tiên sau khi hết lực mà tay rời nét thật > 1 px. */
  releaseFrame: number;
  /** Sai số lớn nhất trong pha lực [attachFrame, end): pose (thế giới) và sprite đã render (quy về px thế giới). */
  maxWorld: number;
  maxWorldFrame: number;
  maxSprite: number;
  maxSpriteFrame: number;
  /** Khoảng cách tay–nét ở frame bắt đầu (pha vươn). */
  reachStartDist: number;
  posture: { squatRatio: number; leanScale: number };
  blockedFrame: number;
}

export function traceContact(film: Film, id: string): ContactTrace {
  const b = interactionBake(film, id);
  const spec = film.data.interactions!.find((x) => x.id === id)!;
  if (spec.type !== 'push' && spec.type !== 'pull') throw new Error(`${id} is not push/pull`);
  const info = b.push!;
  const ci = film.data.characters.findIndex((c) => c.id === spec.character);
  const c = film.data.characters[ci]!;
  const p = film.data.props.find((x) => x.id === spec.prop)!;
  const rig = film.rigs.get(c.pack)!;
  const contacts = info.contacts.map((x) => x.contact);
  const inkArt = propInkArt(film, p.id);
  const N = film.data.output.durationFrames;
  let firstContactFrame = -1, forceStartFrame = -1, releaseFrame = -1;
  let maxWorld = 0, maxWorldFrame = -1, maxSprite = 0, maxSpriteFrame = -1, reachStartDist = NaN;
  const last = Math.min(N, info.controlEnd + 2);
  for (let fr = spec.start; fr < last; fr++) {
    const ink = propInkWorld(film, p.id, fr);
    const dW = Math.max(...contacts.map((ct) => distToInk(contactWorld(film, ci, fr, ct), ink)));
    if (fr === spec.start) reachStartDist = dW;
    if (firstContactFrame < 0 && dW <= 1) firstContactFrame = fr;
    const q = b.propPoses[fr]!;
    if (forceStartFrame < 0 && (Math.abs(q.x - p.x) > 0.01 || q.vx !== 0)) forceStartFrame = fr;
    if (releaseFrame < 0 && fr >= info.end && dW > 1) releaseFrame = fr;
    if (fr >= info.attachFrame && fr < info.end) {
      if (dW > maxWorld) { maxWorld = dW; maxWorldFrame = fr; }
      const sf = sampleFrame(film, fr);
      const ps = sf.sprites.find((s) => s.id === p.id)!;
      const k = Math.abs(ps.scale / p.scale); // px màn hình / px thế giới ở độ sâu của vật
      const inkS = inkArt.map((h) => h.map((pt) => spriteToScreen(ps, pt)));
      for (const ct of contacts) {
        const def = rig.data.contacts[ct]!;
        const hs = sf.sprites.find((s) => s.id === `${c.id}/${def.bone}`)!;
        const grip = film.assets.get(hs.asset)!.anchors[def.anchor]!;
        const dS = distToInk(spriteToScreen(hs, grip), inkS) / k;
        if (dS > maxSprite) { maxSprite = dS; maxSpriteFrame = fr; }
      }
    }
  }
  return {
    start: spec.start, attachFrame: info.attachFrame, end: info.end, firstContactFrame, forceStartFrame, releaseFrame,
    maxWorld, maxWorldFrame, maxSprite, maxSpriteFrame, reachStartDist, posture: info.posture, blockedFrame: info.blockedFrame,
  };
}
