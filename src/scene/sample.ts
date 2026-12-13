/**
 * film + frame → SceneFrame. Hàm thuần: không đồng hồ, không trạng thái, không phụ thuộc thứ tự gọi.
 *
 * SceneFrame ở KHÔNG GIAN MÀN HÌNH: px của khung xuất, gốc trên-trái, y hướng XUỐNG,
 * rot độ dương = THEO chiều kim đồng hồ trên màn hình (giống SVG/CSS).
 * Đây là chỗ duy nhất đổi từ thế giới (y lên, góc dương ngược chiều kim đồng hồ) sang màn hình.
 *
 * Multiplane: lớp ở depth d có hệ số p = 1/(1+d). Mọi thứ tính tương đối với key camera đầu tiên,
 * nên ở frame 0 bố cục đúng như dữ liệu; khi camera dịch/zoom, lớp xa đổi ít hơn lớp gần.
 */
import { fail } from '../core/errors.ts';
import { artToLocal, rotate, type V2 } from '../core/space.ts';
import { ease } from '../motion/easing.ts';
import type { Film } from '../schema/film.ts';
import type { Asset } from '../schema/art-pack.ts';
import { characterState, contactWorld } from '../motion/character.ts';
import { propAngle, propPivot, segmentAt } from '../motion/props.ts';
import { propOutlineArt } from '../motion/load.ts';
import { isRagdollFrame } from '../physics/interact.ts';
import { forwardKinematics } from '../rig/pose.ts';
import { terrainOf } from '../core/terrain.ts';

export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

export interface Sprite {
  /** id của layer/prop trong film. */
  id: string;
  asset: string;
  assetSha256: string;
  /** Kích thước và pivot của art (px SVG, y xuống). */
  width: number;
  height: number;
  pivot: V2;
  /** Vị trí pivot trên màn hình (px, y xuống). */
  x: number;
  y: number;
  /** Độ, dương = theo chiều kim đồng hồ trên màn hình. */
  rot: number;
  /** px màn hình trên mỗi px art theo chiều dọc. */
  scale: number;
  /** px màn hình trên mỗi px art theo chiều ngang, CÓ DẤU: âm = lật gương; |scaleX| < scale = bóp ngang. */
  scaleX: number;
  /**
   * Co ngang TRÊN MÀN HÌNH, áp SAU khi xoay, quanh pivot của sprite (0 < paperX < 1). Chỉ có khi nhân vật đang lật
   * như tờ giấy: cả con rối co theo trục x thế giới với hệ số |fx| — cùng phép co mà vị trí khớp, contact và đồ cầm
   * tay dùng, nên hình vẽ ra khớp đúng các điểm đó. Vắng mặt = 1.
   */
  paperX?: number;
  opacity: number;
  /** Bóng đổ ở không gian màn hình (dy dương = xuống). */
  shadow?: { dx: number; dy: number; blur: number; opacity: number };
}

/**
 * Hình phẳng tô màu (không art) — mặt đỡ có `look` (src/core/terrain.ts): dải dày `thickness` dưới chính đường gấp khúc
 * của mặt. Điểm ở không gian màn hình. Vẽ ngay TRƯỚC sprite thứ `before` (= sprites.length: sau mọi sprite).
 */
export interface Shape {
  id: string;
  before: number;
  fill: string;
  /** Độ mờ [0..1]; vắng mặt = 1 (giữ nguyên hash các phim cũ). */
  opacity?: number;
  points: V2[];
}

export interface SceneFrame {
  frame: number;
  width: number;
  height: number;
  camera: Camera;
  /** Chỉ có khi film có mặt đỡ/vật cản được vẽ (`look`) hoặc bóng tiếp xúc (`contactShadows`) — phim cũ không có trường này. */
  shapes?: Shape[];
  /** Thứ tự vẽ: xa → gần. */
  sprites: Sprite[];
}

export function cameraAt(film: Film, frame: number): Camera {
  const keys = film.data.camera.keys;
  let i = 0;
  while (i + 1 < keys.length && keys[i + 1]!.frame <= frame) i++;
  const a = keys[i]!;
  const b = keys[i + 1];
  if (!b) return { x: a.x, y: a.y, zoom: a.zoom };
  const e = ease(a.ease ?? 'linear', (frame - a.frame) / (b.frame - a.frame));
  const lerp = (p: number, q: number) => p + (q - p) * e;
  return { x: lerp(a.x, b.x), y: lerp(a.y, b.y), zoom: lerp(a.zoom, b.zoom) };
}

/** Chiếu một điểm thế giới (y-lên) ở depth cho trước lên màn hình tại camera `cam` (multiplane, tương đối key camera đầu);
 * trả về cả hệ số zoom của lớp. Hàm chiếu duy nhất của renderer — validator dùng lại để đo hình ảnh trên màn hình. */
export function projectAt(film: Film, cam: Camera, x: number, y: number, depth: number): { sx: number; sy: number; zoomL: number } {
  const { width: W, height: H } = film.data.output;
  const cam0 = film.data.camera.keys[0]!;
  const p = 1 / (1 + depth);
  const zoomL = cam0.zoom * (1 + (cam.zoom / cam0.zoom - 1) * p);
  const dx = x - cam0.x - (cam.x - cam0.x) * p;
  const dy = y - cam0.y - (cam.y - cam0.y) * p;
  return { sx: W / 2 + dx * zoomL, sy: H / 2 - dy * zoomL, zoomL }; // thế giới y-lên → màn hình y-xuống
}

export function sampleFrame(film: Film, frame: number): SceneFrame {
  const { width: W, height: H, durationFrames } = film.data.output;
  if (!Number.isInteger(frame) || frame < 0 || frame >= durationFrames) {
    fail('SCENE_FRAME_RANGE', 'frame', `${frame} not in [0, ${durationFrames - 1}]`);
  }
  const cam = cameraAt(film, frame);
  const project = (x: number, y: number, depth: number) => projectAt(film, cam, x, y, depth);
  const base = (id: string, asset: Asset) => ({
    id, asset: asset.id, assetSha256: asset.sha256, width: asset.width, height: asset.height, pivot: asset.pivot, opacity: 1,
  });

  type Item = (typeof film.data.stage.layers)[number] | (typeof film.data.props)[number];
  /** Người đang cầm đạo cụ ở frame này (tay nắm gần nhất), nếu có. */
  const heldBy = (propId: string) => {
    const s = segmentAt(film, propId, frame);
    return s.holders.length > 0 ? s.holders[s.holders.length - 1]! : undefined;
  };
  const flat = (item: Item, isProp: boolean, depth = item.depth): Sprite[] => {
    const asset = film.assets.get(item.asset);
    if (!asset) return fail('SCENE_UNKNOWN_ASSET', `film.${item.id}`, `asset "${item.asset}" not resolved`);
    // Đạo cụ: vị trí theo trạng thái cầm/đặt ở frame này (nằm yên tại chỗ dàn cảnh nếu chưa ai cầm).
    const [x, y] = isProp ? propPivot(film, item.id, frame, (ci, contact) => contactWorld(film, ci, frame, contact)) : [item.x, item.y];
    const { sx, sy, zoomL } = project(x, y, depth);
    const s: Sprite = {
      ...base(item.id, asset),
      x: sx,
      y: sy,
      // ngược chiều kim đồng hồ (thế giới) → theo chiều (màn hình). Đạo cụ đang rơi: góc mô phỏng (physics/drop.ts).
      rot: (() => { const a = isProp ? propAngle(film, item.id, frame) : item.rotation; return a === 0 ? 0 : -a; })(),
      scale: item.scale * zoomL,
      scaleX: item.scale * zoomL,
    };
    if (item.shadow) {
      s.shadow = {
        dx: item.shadow.dx * zoomL,
        dy: item.shadow.dy === 0 ? 0 : -item.shadow.dy * zoomL,
        blur: item.shadow.blur * zoomL,
        opacity: item.shadow.opacity,
      };
    }
    return [s];
  };

  /** Nhân vật: FK trong không gian local (y-lên), lật theo hướng, đặt pivot gốc sao cho chân chạm mặt đỡ. */
  const puppet = (ci: number): Sprite[] => {
    const c = film.data.characters[ci]!;
    const rig = film.rigs.get(c.pack)!;
    const pack = film.packs.get(c.pack)!;
    const st = characterState(film, ci, frame);
    const parts = forwardKinematics(rig, pack, c.character, {
      angle: (b) => st.angles.get(b)!,
      variant: (b) => st.variants.get(b) ?? 'default',
    });
    // fx ∈ [−1, 1]: x local nhân với fx (lật/co như tờ giấy quanh gốc, theo trục x THẾ GIỚI); góc lật dấu theo dấu fx.
    // Sprite: gương (dấu) nằm trong scaleX/rot; phần co |fx| là paperX — áp sau khi xoay, giống hệt phép co của
    // vị trí khớp/contact (contactWorld), nên khớp và đồ cầm tay nằm đúng trên hình ở mọi frame lật.
    const sign = st.fx >= 0 ? 1 : -1;
    const paper = Math.abs(st.fx);
    // Đồ đang cầm: vẽ trong lượt của người cầm, ngay TRƯỚC sprite xương chứa contact đang nắm
    // (đồ đè lên thân/cánh tay nhưng nằm dưới bàn tay), chiếu ở depth của người cầm để bám tay khi parallax.
    const zAt = (bone:string, state:typeof st, base:number) => {
      if (!state.view) return base;
      const z = rig.data.views!.list[state.view]!.z;
      const side = bone.match(/^(.+)\.([lr])$/);
      if (!side) return z[bone] ?? base;
      const near = (side[2] === rig.data.nearSide) === (state.fx > 0);
      const override = state.layers?.get(bone);
      if (override && override !== 'default') return z[side[1]+'@'+override] ?? base;
      return z[bone] ?? z[side[1]+'@'+(near ? 'near' : 'far')] ?? base;
    };
    const layers = parts.map(part => ({z:zAt(part.bone,st,part.z), order:part.order, part}));
    const held: {z:number; order:number; sprite:Sprite}[] = [];
    for (const p of film.data.props) {
      const seg = segmentAt(film, p.id, frame);
      const h = heldBy(p.id) ?? seg.releasedBy;
      if (!h || h.ci !== ci) continue;
      const released = st.view && !seg.holders.length && seg.from > 0;
      const state = released ? characterState(film,ci,seg.from-1) : st;
      const grips = released ? segmentAt(film,p.id,seg.from-1).holders : seg.holders;
      const candidates = st.view && grips.length ? grips.filter(g => g.ci === ci) : [h];
      const best = candidates.map(g => {
        const part = parts.find(b => b.bone === rig.data.contacts[g.contact]!.bone)!;
        return {z:zAt(part.bone,state,part.z),order:part.order-0.5};
      }).sort((a,b) => b.z-a.z || b.order-a.order)[0]!;
      // Freeze draw order only. A placed prop belongs to its own parallax plane.
      held.push({...best,sprite:flat(p,true,released && seg.placed ? p.depth : c.depth)[0]!});
    }
    return [...layers,...held]
      .sort((a,b) => a.z-b.z || a.order-b.order)
      .map((entry): Sprite => {
        if ('sprite' in entry) return entry.sprite;
        const {part} = entry;
        const { sx, sy, zoomL } = project(st.root[0] + st.fx * part.pos[0] * c.scale, st.root[1] + part.pos[1] * c.scale, c.depth);
        const worldAngle = sign * part.angle; // lật gương: góc đổi dấu, art lật ngang
        const own: Sprite = {
          ...base(`${c.id}/${part.bone}`, part.asset),
          x: sx,
          y: sy,
          rot: worldAngle === 0 ? 0 : -worldAngle,
          scale: c.scale * zoomL,
          scaleX: sign * c.scale * zoomL * (st.squash.get(part.bone) ?? 1),
          ...(paper < 1 ? { paperX: paper } : {}),
        };
        return own;
      });
  };

  const shapes: Shape[] = [];
  const sprites: Sprite[] = [];
  /** Mặt đỡ có `look`: dải từ đường gấp khúc của mặt xuống `thickness`, chiếu ở depth của look; cùng lượt với layer. */
  const surfaceShape = (si: number): Sprite[] => {
    const sf = film.data.stage.surfaces[si]!;
    const lk = sf.look!;
    const top = terrainOf(sf).points;
    const ring = [...top, ...top.slice().reverse().map((p): V2 => [p[0], p[1] - lk.thickness])];
    shapes.push({ id: sf.id, before: sprites.length, fill: lk.fill, points: ring.map((p): V2 => { const q = project(p[0], p[1], lk.depth); return [q.sx, q.sy]; }) });
    return [];
  };
  /** Vật cản tĩnh có `look`: hình chữ nhật đúng theo collider [x0..x1, y0..y1] ở look.depth. */
  const obstacleShape = (oi: number): Sprite[] => {
    const o = film.data.stage.obstacles![oi]!;
    const lk = o.look!;
    const ring: V2[] = [[o.x0, o.y0], [o.x1, o.y0], [o.x1, o.y1], [o.x0, o.y1]];
    shapes.push({ id: `obstacle:${o.id}`, before: sprites.length, fill: lk.fill, points: ring.map((p): V2 => { const q = project(p[0], p[1], lk.depth); return [q.sx, q.sy]; }) });
    return [];
  };
  /** Bóng tiếp xúc động dưới nhân vật: ôm sát mặt cong `arch`, cắt gọn ở mép vực `[x0, x1]`, và trải dưới thân khi ngã `ragdoll`. */
  const contactShadowFor = (ci: number): void => {
    const cs = film.data.stage.contactShadows;
    if (!cs) return;
    const c = film.data.characters[ci]!;
    const st = characterState(film, ci, frame);
    const activeSurf = film.data.stage.surfaces.find((s) => s.id === (st.walk.surfaceId ?? c.on))!;
    const plane = activeSurf.plane ?? 'main';
    const rig = film.rigs.get(c.pack);
    const pack = film.packs.get(c.pack);
    const ragdoll = isRagdollFrame(film, ci, frame);

    let footX: number;
    let footMinY: number;
    let footLineY: number;
    let baseRx: number;

    if (ragdoll && rig && pack) {
      const fk = forwardKinematics(rig, pack, c.character, {
        angle: (bn) => st.angles.get(bn)!,
        variant: (bn) => st.variants.get(bn) ?? 'default',
      });
      const sign = st.fx >= 0 ? 1 : -1;
      let bMinX = Infinity, bMaxX = -Infinity, bMinY = Infinity;
      for (const pt of fk) {
        const px0 = st.root[0] + st.fx * pt.pos[0] * c.scale;
        const py0 = st.root[1] + pt.pos[1] * c.scale;
        const wAng = sign * pt.angle;
        const a = pt.asset;
        for (const q of [[0, 0], [a.width, 0], [a.width, a.height], [0, a.height]] as V2[]) {
          const l = artToLocal(q, a.pivot);
          const r = rotate([sign * l[0] * c.scale, l[1] * c.scale], wAng);
          const wx = px0 + r[0], wy = py0 + r[1];
          if (wx < bMinX) bMinX = wx;
          if (wx > bMaxX) bMaxX = wx;
          if (wy < bMinY) bMinY = wy;
        }
      }
      footX = Number.isFinite(bMinX) ? (bMinX + bMaxX) / 2 : st.root[0];
      footMinY = Number.isFinite(bMinY) ? bMinY : st.root[1];
      footLineY = fk.length ? fk.reduce((acc, pt) => acc + st.root[1] + pt.pos[1] * c.scale, 0) / fk.length : st.root[1];
      baseRx = Math.max(32 * c.scale, ((bMaxX - bMinX) / 2) * 0.88) * (cs.radiusScale ?? 1);
    } else {
      const groundContacts = rig?.data.ground ?? [];
      const soles = groundContacts.map((g) => contactWorld(film, ci, frame, g, st));
      footX = soles.length ? soles.reduce((acc, p) => acc + p[0], 0) / soles.length : st.root[0];
      footMinY = soles.length ? Math.min(...soles.map((p) => p[1])) : st.root[1];
      footLineY = soles.length ? soles.reduce((acc, p) => acc + p[1], 0) / soles.length : st.root[1];
      baseRx = (soles.length === 2 ? Math.max(26 * c.scale, Math.abs(soles[0]![0] - soles[1]![0]) * 0.65 + 22 * c.scale) : 34 * c.scale) * (cs.radiusScale ?? 1);
    }

    let bestY = -Infinity;
    let bestSurf: (typeof film.data.stage.surfaces)[number] | null = null;
    for (const s of film.data.stage.surfaces) {
      if ((s.plane ?? 'main') !== plane) continue;
      if (footX < s.x0 || footX > s.x1) continue;
      const y = terrainOf(s).height(footX);
      if (y <= footLineY + 12 && y > bestY) {
        bestY = y;
        bestSurf = s;
      }
    }
    if (!bestSurf) return;
    const airH = Math.max(0, footMinY - bestY);
    const atten = 1 / (1 + airH / Math.max(80, 140 * c.scale));
    const opacity = (cs.opacity ?? 0.28) * atten;
    if (opacity < 0.015) return;
    const rx = baseRx * (0.45 + 0.55 * atten);
    const ry = Math.max(3, 7.5 * c.scale * (0.5 + 0.5 * atten));
    const xLo = Math.max(bestSurf.x0, footX - rx);
    const xHi = Math.min(bestSurf.x1, footX + rx);
    if (xHi - xLo < 4) return;
    const midX = (xLo + xHi) / 2;
    const effRx = (xHi - xLo) / 2;
    const bestT = terrainOf(bestSurf);
    const sx0 = Math.max(bestSurf.x0, midX - 16);
    const sx1 = Math.min(bestSurf.x1, midX + 16);
    const slope = sx1 > sx0 + 1e-3 ? (bestT.height(sx1) - bestT.height(sx0)) / (sx1 - sx0) : 0;
    const midY = bestT.height(midX);
    const NSEG = 16;
    const pts: V2[] = [];
    for (let k = 0; k < NSEG; k++) {
      const th = (2 * Math.PI * k) / NSEG;
      const wx = midX + effRx * Math.cos(th);
      const wy = midY + slope * (wx - midX) + ry * Math.sin(th);
      const q = project(wx, wy, c.depth);
      pts.push([q.sx, q.sy]);
    }
    shapes.push({
      id: `shadow:${c.id}`,
      before: sprites.length,
      fill: cs.fill ?? '#1a1410',
      opacity: Number(opacity.toFixed(4)),
      points: pts,
    });
  };

  /** Bóng tiếp xúc động dưới đạo cụ tự do/đang rơi/đang trượt trên mặt đỡ cùng plane. */
  const contactShadowForProp = (pi: number): void => {
    const cs = film.data.stage.contactShadows;
    if (!cs) return;
    const p = film.data.props[pi]!;
    const seg = segmentAt(film, p.id, frame);
    const unlaunched =
      !p.on &&
      !seg.drop &&
      !seg.placed &&
      (film.data.interactions ?? []).some((it) => it.type === 'impact' && it.prop === p.id && frame < it.launchFrame);
    if (unlaunched) return;

    let plane = 'main';
    if (seg.drop) {
      const onto = film.data.physics.find((d) => d.id === seg.drop)?.onto;
      plane = film.data.stage.surfaces.find((s) => s.id === onto)?.plane ?? 'main';
    } else if (seg.placed) {
      plane = film.data.stage.surfaces.find((s) => s.id === seg.placed!.surface)?.plane ?? 'main';
    } else if (p.on) {
      plane = film.data.stage.surfaces.find((s) => s.id === p.on)?.plane ?? 'main';
    } else {
      const imp = (film.data.interactions ?? []).find((it): it is Extract<typeof it, { type: 'impact' }> => it.type === 'impact' && it.prop === p.id);
      if (imp) {
        plane = imp.plane ?? film.data.stage.surfaces.find((s) => s.id === imp.onto)?.plane ?? 'main';
      }
    }

    const asset = film.assets.get(p.asset);
    if (!asset) return;
    const piv = propPivot(film, p.id, frame, (ci, contact) => contactWorld(film, ci, frame, contact));
    const ang = propAngle(film, p.id, frame);
    const rawPts: V2[] = p.outlineCollider
      ? propOutlineArt(film, p.id)
      : [[0, 0], [asset.width, 0], [asset.width, asset.height], [0, asset.height]];
    let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity;
    for (const q of rawPts) {
      const l = artToLocal(q, asset.pivot);
      const r = rotate([l[0] * p.scale, l[1] * p.scale], ang);
      const wx = piv[0] + r[0], wy = piv[1] + r[1];
      if (wx < pMinX) pMinX = wx;
      if (wx > pMaxX) pMaxX = wx;
      if (wy < pMinY) pMinY = wy;
    }
    const centerX = (pMinX + pMaxX) / 2;
    const halfW = Math.max(12, (pMaxX - pMinX) / 2);

    let bestY = -Infinity;
    let bestSurf: (typeof film.data.stage.surfaces)[number] | null = null;
    for (const s of film.data.stage.surfaces) {
      if ((s.plane ?? 'main') !== plane) continue;
      if (centerX < s.x0 || centerX > s.x1) continue;
      const y = terrainOf(s).height(centerX);
      if (y <= pMinY + 10 && y > bestY) {
        bestY = y;
        bestSurf = s;
      }
    }
    if (!bestSurf) return;
    const airH = Math.max(0, pMinY - bestY);
    const atten = 1 / (1 + airH / Math.max(85, halfW * 3));
    const opacity = (cs.opacity ?? 0.28) * 0.85 * atten;
    if (opacity < 0.015) return;
    const rx = halfW * 0.92 * (cs.radiusScale ?? 1) * (0.45 + 0.55 * atten);
    const ry = Math.max(2.5, Math.min(9, halfW * 0.14) * (0.5 + 0.5 * atten));
    const xLo = Math.max(bestSurf.x0, centerX - rx);
    const xHi = Math.min(bestSurf.x1, centerX + rx);
    if (xHi - xLo < 4) return;
    const midX = (xLo + xHi) / 2;
    const effRx = (xHi - xLo) / 2;
    const bestT = terrainOf(bestSurf);
    const sx0 = Math.max(bestSurf.x0, midX - 16);
    const sx1 = Math.min(bestSurf.x1, midX + 16);
    const slope = sx1 > sx0 + 1e-3 ? (bestT.height(sx1) - bestT.height(sx0)) / (sx1 - sx0) : 0;
    const midY = bestT.height(midX);
    const NSEG = 16;
    const pts: V2[] = [];
    for (let k = 0; k < NSEG; k++) {
      const th = (2 * Math.PI * k) / NSEG;
      const wx = midX + effRx * Math.cos(th);
      const wy = midY + slope * (wx - midX) + ry * Math.sin(th);
      const q = project(wx, wy, p.depth);
      pts.push([q.sx, q.sy]);
    }
    shapes.push({
      id: `shadow:prop:${p.id}`,
      before: sprites.length,
      fill: cs.fill ?? '#1a1410',
      opacity: Number(opacity.toFixed(4)),
      points: pts,
    });
  };

  const entries: { depth: number; kind: number; index: number; make: () => Sprite[] }[] = [
    ...film.data.stage.layers.map((it, index) => ({ depth: it.depth, kind: 0, index, make: () => flat(it, false) })),
    ...film.data.stage.surfaces.flatMap((it, si) => (it.look ? [{ depth: it.look.depth, kind: 0, index: film.data.stage.layers.length + si, make: () => surfaceShape(si) }] : [])),
    ...(film.data.stage.obstacles ?? []).flatMap((it, oi) =>
      it.look ? [{ depth: it.look.depth, kind: 0, index: film.data.stage.layers.length + film.data.stage.surfaces.length + oi, make: () => obstacleShape(oi) }] : [],
    ),
    ...film.data.props.map((it, index) => ({
      depth: it.depth,
      kind: 1,
      index,
      make: () => {
        if (heldBy(it.id) || segmentAt(film, it.id, frame).releasedBy) return [];
        contactShadowForProp(index);
        return flat(it, true);
      },
    })),
    ...film.data.characters.map((it, index) => ({
      depth: it.depth,
      kind: 2,
      index,
      make: () => {
        contactShadowFor(index);
        return puppet(index);
      },
    })),
  ];
  // Xa trước; cùng depth: layer → prop → nhân vật; rồi theo thứ tự trong file. Sắp ổn định, tất định.
  entries.sort((a, b) => b.depth - a.depth || a.kind - b.kind || a.index - b.index);
  for (const e of entries) sprites.push(...e.make());

  return { frame, width: W, height: H, camera: cam, ...(shapes.length ? { shapes } : {}), sprites };
}

/** Điểm art (px SVG) của sprite → px màn hình. Định nghĩa phép biến đổi mà renderer phải tuân theo. */
export function spriteToScreen(s: Sprite, artPoint: V2): V2 {
  const vx = (artPoint[0] - s.pivot[0]) * s.scaleX;
  const vy = (artPoint[1] - s.pivot[1]) * s.scale;
  const r = (s.rot * Math.PI) / 180;
  const c = Math.cos(r);
  const n = Math.sin(r);
  return [s.x + (s.paperX ?? 1) * (vx * c - vy * n), s.y + vx * n + vy * c];
}
