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
import { characterState } from '../motion/character.ts';
import { forwardKinematics } from '../rig/pose.ts';
import { svgOutlinePoints } from '../core/outline.ts';
import { intersects } from './hits.ts';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '../core/hash.ts';
import { loadArtPack } from '../schema/art-pack.ts';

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

/**
 * Chồng hình thân–vật trong [start, controlEnd): bao lồi nét SVG của từng phần cơ thể (đặt như renderer, cùng phép biến đổi
 * với hits.ts bodyParts) giao bao lồi một nét SVG của vật (SAT, diện tích chung > 0). Bỏ qua chuỗi tay đang bám (upper,
 * lower, end). Trả về `bone×pathK` → các frame.
 */
export function bodyPropOverlaps(film: Film, id: string): Map<string, number[]> {
  const spec = film.data.interactions!.find((x) => x.id === id)!;
  if (spec.type !== 'push' && spec.type !== 'pull') throw new Error(`${id} is not push/pull`);
  const info = interactionBake(film, id).push!;
  const ci = film.data.characters.findIndex((c) => c.id === spec.character);
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const pack = film.packs.get(c.pack)!;
  const skip = new Set<string>();
  for (const ct of info.contacts) {
    const ch = Object.values(rig.data.ik ?? {}).find((q) => q.contact === ct.contact);
    if (ch) for (const bn of [ch.upper, ch.lower, ch.end]) skip.add(bn);
  }
  const hulls = new Map<string, V2[]>();
  const hits = new Map<string, number[]>();
  for (let fr = spec.start; fr < Math.min(film.data.output.durationFrames, info.controlEnd); fr++) {
    const st = characterState(film, ci, fr);
    const parts = forwardKinematics(rig, pack, c.character, { angle: (bn) => st.angles.get(bn)!, variant: (bn) => st.variants.get(bn) ?? 'default' });
    const sign = st.fx >= 0 ? 1 : -1, paper = Math.abs(st.fx), s = c.scale;
    const ink = propInkWorld(film, spec.prop, fr);
    for (const part of parts) {
      if (skip.has(part.bone)) continue;
      const a = part.asset;
      if (!hulls.has(a.id)) hulls.set(a.id, convexHull(svgOutlinePoints(a.absPath)));
      const P: V2 = [st.root[0] + st.fx * part.pos[0] * s, st.root[1] + part.pos[1] * s];
      const sq = st.squash.get(part.bone) ?? 1;
      const poly = hulls.get(a.id)!.map((q0) => {
        const q = artToLocal(q0, a.pivot);
        const r = rotate([sign * sq * s * q[0], s * q[1]], sign * part.angle);
        return [P[0] + paper * r[0], P[1] + r[1]] as V2;
      });
      ink.forEach((ip, k) => {
        if (intersects(poly, ip)) {
          const key = `${part.bone}×path${k}`;
          hits.set(key, [...(hits.get(key) ?? []), fr]);
        }
      });
    }
  }
  return hits;
}
export const describeOverlaps = (hits: Map<string, number[]>): string =>
  hits.size === 0 ? 'none' : [...hits].map(([k, v]) => `${k} f${v[0]}–${v[v.length - 1]} (${v.length})`).join('; ');

// ---------------------------------------------------------------------------------------------------------------------
// Đo theo ĐA GIÁC THẬT của từng vòng SVG (tô kín, chẵn–lẻ), không theo bao lồi: chỗ lõm/khoảng rỗng trong bao lồi không
// được tính là vật liệu. Cài đặt riêng ở đây (không dùng hàm kiểm của src/physics/interact.ts) để phép đo độc lập.

/** Khoảng cách từ điểm tới vòng tô kín: 0 nếu ở trong (chẵn–lẻ), ngược lại khoảng cách tới cạnh gần nhất. */
export function distToFilledRing(pt: V2, ring: readonly V2[]): number {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!, b = ring[j]!;
    if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside ? 0 : distToPolygon(pt, ring);
}
export const distToRings = (pt: V2, rings: readonly (readonly V2[])[]): number => Math.min(...rings.map((r) => distToFilledRing(pt, r)));

/** Các vòng SVG gốc của đạo cụ (không bao lồi) đặt theo pose đã bake tại frame. */
export function propRingsWorld(film: Film, propId: string, fr: number): V2[][] {
  const p = film.data.props.find((x) => x.id === propId)!;
  const a = film.assets.get(p.asset)!;
  const piv = propPivot(film, propId, fr, (ci, ct) => contactWorld(film, ci, fr, ct));
  const ang = propAngle(film, propId, fr);
  return svgOutlinePaths(a.absPath).map((ring) => ring.map((q) => {
    const l = artToLocal(q, a.pivot);
    const r = rotate([l[0] * p.scale, l[1] * p.scale], ang);
    return [piv[0] + r[0], piv[1] + r[1]] as V2;
  }));
}

export interface RingTrace {
  attachFrame: number;
  end: number;
  /** Frame đầu tiên mọi tay (anchor `grip` trên sprite bàn tay của SceneFrame) cách nét SVG gốc ≤ 1 px thế giới. */
  firstTouchFrame: number;
  /** Frame đầu tiên vật rời chỗ theo pose đã bake (lệch > 0,01 px hoặc vx ≠ 0). */
  propMoveFrame: number;
  /** Sai số lớn nhất tay–nét SVG gốc (sprite đã render, quy về px thế giới) trên mọi frame có lực [attachFrame, end). */
  maxForceGap: number;
  maxForceGapFrame: number;
  /** Frame đầu tiên sau hết lực mà tay rời nét > 1 px. */
  releaseFrame: number;
}

/**
 * Mốc tiếp xúc đo qua SceneFrame thật: grip = anchor `grip` trên sprite bàn tay (spriteToScreen), nét = các vòng SVG gốc của
 * sprite đạo cụ (spriteToScreen, tô kín chẵn–lẻ trên màn hình), quy về px thế giới bằng tỷ lệ của chính sprite đạo cụ.
 * Không đọc đích tay (handTargets) hay anchor đạo cụ của tương tác.
 */
export function traceRingContact(film: Film, id: string): RingTrace {
  const b = interactionBake(film, id);
  const spec = film.data.interactions!.find((x) => x.id === id)!;
  if (spec.type !== 'push' && spec.type !== 'pull') throw new Error(`${id} is not push/pull`);
  const info = b.push!;
  const c = film.data.characters.find((x) => x.id === spec.character)!;
  const rig = film.rigs.get(c.pack)!;
  const p = film.data.props.find((x) => x.id === spec.prop)!;
  const rings = svgOutlinePaths(film.assets.get(p.asset)!.absPath);
  let firstTouchFrame = -1, propMoveFrame = -1, releaseFrame = -1, maxForceGap = 0, maxForceGapFrame = -1;
  const last = Math.min(film.data.output.durationFrames, info.controlEnd + 2);
  for (let fr = spec.start; fr < last; fr++) {
    const sf = sampleFrame(film, fr);
    const ps = sf.sprites.find((s) => s.id === p.id)!;
    const k = Math.abs(ps.scale / p.scale);
    const ringsS = rings.map((r) => r.map((pt) => spriteToScreen(ps, pt)));
    const d = Math.max(...info.contacts.map((x) => {
      const def = rig.data.contacts[x.contact]!;
      const hs = sf.sprites.find((s) => s.id === `${c.id}/${def.bone}`)!;
      return distToRings(spriteToScreen(hs, film.assets.get(hs.asset)!.anchors[def.anchor]!), ringsS) / k;
    }));
    if (firstTouchFrame < 0 && d <= 1) firstTouchFrame = fr;
    const q = b.propPoses[fr]!;
    if (propMoveFrame < 0 && (Math.abs(q.x - p.x) > 0.01 || q.vx !== 0)) propMoveFrame = fr;
    if (fr >= info.attachFrame && fr < info.end && d > maxForceGap) { maxForceGap = d; maxForceGapFrame = fr; }
    if (releaseFrame < 0 && fr >= info.end && d > 1) releaseFrame = fr;
  }
  return { attachFrame: info.attachFrame, end: info.end, firstTouchFrame, propMoveFrame, maxForceGap, maxForceGapFrame, releaseFrame };
}

/**
 * Fixture anchor đạo cụ (phiếu 03-12-2026): bản sao tạm của toàn bộ assets/, pack sample-m0 thêm anchor cho bàn và một
 * thùng hình chữ C (lõm quay sang trái: bao lồi phủ cả khoảng rỗng). Trả assetsRoot và SHA manifest mới để ghim vào phim.
 * Anchor được tính theo scale đích để thử sát ngưỡng hai phía (CONTACT_TOL_PX = 1 px thế giới).
 */
export function makeAnchorFixture(repo = '.'): { assetsRoot: string; manifestSha256: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ps-anchor-'));
  cpSync(join(repo, 'assets'), dir, { recursive: true });
  const packDir = join(dir, 'sample-m0');
  const mf = join(packDir, 'manifest.json');
  const m = JSON.parse(readFileSync(mf, 'utf8')) as { assets: { id: string; anchors: Record<string, [number, number]> }[] };
  const table = m.assets.find((a) => a.id === 'table')!;
  // Cạnh trái thân chịu lực của bàn: đỉnh (29.5, 61). Lệch ngang ra ngoài d/1.15 art ⇒ d px thế giới ở scale 1,15.
  table.anchors = { ...table.anchors, air: [0, 72], edge: [29.5, 61], in115: [29.5 - 0.9 / 1.15, 61], out115: [29.5 - 1.1 / 1.15, 61], 'edge-r': [389.1, 61], 'air-r': [420, 72] };
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 220" width="120" height="220"><path d="M0 0 L120 0 L120 220 L0 220 L0 150 L16 150 L16 40 L0 40 Z" fill="#7c4a31"/></svg>';
  writeFileSync(join(packDir, 'prop', 'c-crate.svg'), svg);
  (m.assets as unknown[]).push({
    id: 'c-crate', file: 'prop/c-crate.svg', width: 120, height: 220, pivot: [60, 220],
    anchors: { notch: [0, 95], back: [16, 95], lip: [0, 20] }, category: 'prop', sha256: sha256Hex(svg),
  });
  writeFileSync(mf, `${JSON.stringify(m, null, 2)}\n`);
  return { assetsRoot: dir, manifestSha256: loadArtPack(packDir).manifestSha256 };
}
