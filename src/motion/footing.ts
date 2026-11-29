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
 *  - gap (đế nhìn thấy): khoảng hở theo phương đứng giữa đường viền giày vẽ ra (đỉnh path SVG của art, src/core/outline.ts)
 *    và mặt ngay dưới mỗi đỉnh; báo nhỏ nhất (âm = lún) và lớn nhất của giá trị nhỏ nhất theo frame, cùng frame.
 * Đơn vị: px thế giới; `screenPerWorld` để quy ra px ảnh 1080p.
 */
import { join } from 'node:path';
import { fail } from '../core/errors.ts';
import type { V2 } from '../core/space.ts';
import { terrainOf } from '../core/terrain.ts';
import { svgOutlinePoints } from '../core/outline.ts';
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
  gapMax: number;
  gapMaxFrame: number;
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

/** Màn hình → thế giới cho một depth (đảo phép chiếu của src/scene/sample.ts). */
export function screenToWorld(film: Film, frame: number, depth: number, s: V2): V2 {
  const { width: W, height: H } = film.data.output;
  const cam = cameraAt(film, frame), cam0 = film.data.camera.keys[0]!;
  const p = 1 / (1 + depth), z = cam0.zoom * (1 + (cam.zoom / cam0.zoom - 1) * p);
  return [(s[0] - W / 2) / z + cam0.x + (cam.x - cam0.x) * p, -(s[1] - H / 2) / z + cam0.y + (cam.y - cam0.y) * p];
}

/** Anchor sole và đường viền giày (thế giới) của chân `contact` lấy từ sprite trong SceneFrame. */
export function footFromFrame(film: Film, sf: SceneFrame, ci: number, contact: string): { sole: V2; outline: V2[]; zoom: number } {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const ct = rig.data.contacts[contact]!;
  const sp = sf.sprites.find((s) => s.id === `${c.id}/${ct.bone}`);
  if (!sp) return fail('FOOTING_SPRITE', `${c.id}/${ct.bone} frame ${sf.frame}`, 'foot sprite not in SceneFrame');
  const pack = film.packs.get(c.pack)!;
  const asset = [...pack.assets.values()].find((a) => a.sha256 === sp.assetSha256)!;
  const toW = (q: V2) => screenToWorld(film, sf.frame, c.depth, spriteToScreen(sp, q));
  return { sole: toW(asset.anchors[ct.anchor]!), outline: svgOutlinePoints(join(pack.dir, asset.file)).map(toW), zoom: sp.scale / c.scale };
}

/** Các pha trụ của mọi chân chạm đất của nhân vật ci trong [from, to). */
export function stancePhases(film: Film, ci: number, from = 0, to = film.data.output.durationFrames): StancePhase[] {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const gait = rig.data.gait;
  if (!gait) return fail('ACTION_PRECONDITION', `footing(${c.id})`, `rig ${rig.data.id} has no gait`);
  const legs = legsOf(rig, film.packs.get(c.pack)!, c.character);
  const T = terrainOf(film.data.stage.surfaces.find((s) => s.id === c.on)!);
  const frames = new Map<number, SceneFrame>();
  const frameAt = (fr: number) => { let f = frames.get(fr); if (!f) frames.set(fr, (f = sampleFrame(film, fr))); return f; };
  const out: StancePhase[] = [];
  legs.forEach((leg, k) => {
    let cur: StancePhase | null = null, lastArc = 0, lastShift: number | null = null;
    for (let fr = from; fr < to; fr++) {
      const w = walkState(film, ci, fr, leg.L, gait.liftRatio, gait.swingRatio);
      const shift = w.step ? w.step.shift[k]! : null;
      const planted = !w.step || lastShift === null || Math.abs(shift! - lastShift) < 1e-9;
      lastShift = shift;
      if (!planted) { if (cur) out.push(cur); cur = null; continue; }
      const ft = footFromFrame(film, frameAt(fr), ci, leg.contact);
      const pr = projectOnPolyline(T.points, ft.sole);
      const gap = Math.min(...ft.outline.filter((q) => q[0] >= T.x0 && q[0] <= T.x1).map((q) => q[1] - T.height(q[0])));
      if (!cur) {
        cur = { character: c.id, contact: leg.contact, from: fr, to: fr, maxNormal: Math.abs(pr.normal), maxNormalFrame: fr, slip: 0, maxStepSlip: 0, maxStepSlipFrame: fr, gapMin: gap, gapMinFrame: fr, gapMax: gap, gapMaxFrame: fr, legPx: leg.L * c.scale, screenPerWorld: ft.zoom };
      } else {
        const ds = Math.abs(pr.arc - lastArc);
        cur.to = fr;
        cur.slip += ds;
        if (ds > cur.maxStepSlip) { cur.maxStepSlip = ds; cur.maxStepSlipFrame = fr; }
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
