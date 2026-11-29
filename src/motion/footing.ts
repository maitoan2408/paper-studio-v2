/**
 * Đo tiếp xúc bàn chân với mặt đỡ (M3 mở rộng, đợt 1) — chẩn đoán/QA, không tham gia dựng pose.
 *
 * Pha trụ của một bàn chân: chuỗi frame liên tiếp mà bàn chân đó KHÔNG bước (walkState: độ dời dọc mặt không đổi so với
 * frame trước — frame chạm đất đầu tiên thuộc pha từ frame kế; đứng yên/quay tại chỗ: cả hai chân trụ). Trong mỗi pha:
 *  - normal: khoảng cách CÓ DẤU từ điểm contact (anchor `sole` của rig) tới đường gấp khúc của mặt đỡ, theo pháp tuyến
 *    của đoạn gần nhất (dương = phía trên mặt);
 *  - slip: tổng |Δ chiều dài cung| của hình chiếu điểm đó lên mặt giữa các frame liên tiếp (trượt tiếp tuyến tích lũy);
 *  - visibleGap: khoảng hở theo phương đứng giữa điểm THẤP NHẤT của hình giày vẽ ra (mọi đỉnh của các path SVG của art
 *    bàn chân, biến đổi đúng như renderer) và mặt đỡ ngay dưới điểm đó — "đế nhìn thấy", khác anchor `sole`.
 * Đơn vị: px thế giới; kèm tỉ lệ theo chiều dài chân (hông→cổ chân × scale) để so giữa các tỉ lệ nhân vật.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fail } from '../core/errors.ts';
import { artToLocal, rotate, type V2 } from '../core/space.ts';
import { terrainOf } from '../core/terrain.ts';
import type { Film } from '../schema/film.ts';
import { forwardKinematics } from '../rig/pose.ts';
import { characterState, contactWorld, legsOf } from './character.ts';
import { walkState } from './walk.ts';

export interface StancePhase {
  character: string;
  contact: string;
  from: number;
  to: number;
  /** |normal| lớn nhất trong pha và frame đó. */
  maxNormal: number;
  maxNormalFrame: number;
  /** Trượt tiếp tuyến tích lũy trong pha. */
  slip: number;
  /** Khoảng hở đế nhìn thấy: nhỏ nhất / lớn nhất trong pha (âm = hình giày lún dưới mặt). */
  gapMin: number;
  gapMinFrame: number;
  gapMax: number;
  gapMaxFrame: number;
  /** Chiều dài chân (px thế giới) để quy đổi tỉ lệ. */
  legPx: number;
}

/** Đỉnh các path (chỉ lệnh M/L/H/V/Z tuyệt đối) của một SVG art — đủ cho art cắt giấy của repo; lệnh khác ⇒ lỗi rõ. */
export function svgOutlinePoints(file: string): V2[] {
  const svg = readFileSync(file, 'utf8');
  const out: V2[] = [];
  for (const m of svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)) {
    const toks = m[1]!.match(/[A-Za-z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) ?? [];
    let cmd = '', i = 0, cur: V2 = [0, 0];
    while (i < toks.length) {
      const t = toks[i]!;
      if (/[A-Za-z]/.test(t)) { cmd = t; i++; if (cmd === 'Z' || cmd === 'z') continue; }
      if (cmd === 'M' || cmd === 'L') { cur = [Number(toks[i]), Number(toks[i + 1])]; i += 2; }
      else if (cmd === 'H') { cur = [Number(toks[i]), cur[1]]; i += 1; }
      else if (cmd === 'V') { cur = [cur[0], Number(toks[i])]; i += 1; }
      else return fail('FOOTING_SVG', file, `path command "${cmd}" not supported by the outline reader`);
      out.push(cur);
    }
  }
  if (out.length === 0) fail('FOOTING_SVG', file, 'no path points');
  return out;
}

/** Điểm art (px SVG) của xương `bone` → thế giới, đúng phép biến đổi sprite của renderer (src/scene/sample.ts puppet). */
function artToWorld(film: Film, ci: number, frame: number, bone: string, art: V2[]): V2[] {
  const c = film.data.characters[ci]!;
  const st = characterState(film, ci, frame);
  const parts = forwardKinematics(film.rigs.get(c.pack)!, film.packs.get(c.pack)!, c.character, { angle: (b) => st.angles.get(b)!, variant: (b) => st.variants.get(b) ?? 'default' });
  const part = parts.find((p) => p.bone === bone)!;
  const sign = st.fx >= 0 ? 1 : -1, paper = Math.abs(st.fx), s = c.scale, sq = st.squash.get(bone) ?? 1;
  const P: V2 = [st.root[0] + st.fx * part.pos[0] * s, st.root[1] + part.pos[1] * s];
  return art.map((q) => {
    const l = artToLocal(q, part.asset.pivot);
    const r = rotate([sign * sq * s * l[0], s * l[1]], sign * part.angle);
    return [P[0] + paper * r[0], P[1] + r[1]];
  });
}

/** Khoảng cách có dấu từ p tới đường gấp khúc (đoạn gần nhất), và chiều dài cung của hình chiếu. */
function project(points: V2[], p: V2): { normal: number; arc: number } {
  let best = { d: Infinity, normal: 0, arc: 0 }, acc = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (L * L)));
    const q: V2 = [a[0] + t * dx, a[1] + t * dy];
    const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (d < best.d) best = { d, normal: ((p[0] - a[0]) * -dy + (p[1] - a[1]) * dx) / L, arc: acc + t * L };
    acc += L;
  }
  return { normal: best.normal, arc: best.arc };
}

/** Các pha trụ của mọi chân chạm đất của nhân vật ci trong [from, to). */
export function stancePhases(film: Film, ci: number, from = 0, to = film.data.output.durationFrames): StancePhase[] {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const pack = film.packs.get(c.pack)!;
  const gait = rig.data.gait;
  if (!gait) return fail('ACTION_PRECONDITION', `footing(${c.id})`, `rig ${rig.data.id} has no gait`);
  const legs = legsOf(rig, pack, c.character);
  const T = terrainOf(film.data.stage.surfaces.find((s) => s.id === c.on)!);
  const outline = new Map<string, V2[]>();
  const out: StancePhase[] = [];
  legs.forEach((leg, k) => {
    const bone = rig.data.ik![leg.chain]!.end;
    const legPx = leg.L * c.scale;
    let cur: StancePhase | null = null, lastArc = 0, lastShift: number | null = null;
    for (let fr = from; fr < to; fr++) {
      const w = walkState(film, ci, fr, leg.L, gait.liftRatio, gait.swingRatio);
      const shift = w.step ? w.step.shift[k]! : null;
      // trụ = không đổi độ dời dọc mặt (sai khác < 1e−9 px: cùng vị trí, chỉ khác làm tròn khi chuyển bước)
      const planted = !w.step || lastShift === null || Math.abs(shift! - lastShift) < 1e-9;
      lastShift = shift;
      if (!planted) { if (cur) out.push(cur); cur = null; continue; }
      const p = contactWorld(film, ci, fr, leg.contact);
      const pr = project(T.points, p);
      const st = characterState(film, ci, fr);
      const asset = forwardKinematics(rig, pack, c.character, { angle: (b) => st.angles.get(b)!, variant: (b) => st.variants.get(b) ?? 'default' }).find((q) => q.bone === bone)!.asset;
      const file = join(pack.dir, asset.file);
      if (!outline.has(file)) outline.set(file, svgOutlinePoints(file));
      const gap = Math.min(...artToWorld(film, ci, fr, bone, outline.get(file)!).map((q) => q[1] - T.height(Math.min(T.x1, Math.max(T.x0, q[0])))));
      if (!cur) {
        cur = { character: c.id, contact: leg.contact, from: fr, to: fr, maxNormal: Math.abs(pr.normal), maxNormalFrame: fr, slip: 0, gapMin: gap, gapMinFrame: fr, gapMax: gap, gapMaxFrame: fr, legPx };
      } else {
        cur.to = fr;
        cur.slip += Math.abs(pr.arc - lastArc);
        if (Math.abs(pr.normal) > cur.maxNormal) { cur.maxNormal = Math.abs(pr.normal); cur.maxNormalFrame = fr; }
        if (gap < cur.gapMin) { cur.gapMin = gap; cur.gapMinFrame = fr; }
        if (gap > cur.gapMax) { cur.gapMax = gap; cur.gapMaxFrame = fr; }
      }
      lastArc = pr.arc;
    }
    if (cur) out.push(cur);
  });
  return out.sort((a, b) => a.from - b.from || (a.contact < b.contact ? -1 : 1));
}
