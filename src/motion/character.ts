/**
 * Trạng thái nhân vật ở một frame = clip (timeline) + đi bộ + khóa bàn chân bằng IK. Hàm thuần.
 *
 * Khi rig có `gait` và 2 chuỗi IK có contact thuộc `ground`: bàn chân LUÔN khóa sàn.
 * Độ cao gốc h (px art trên mặt đỡ) = min theo từng chân của độ cao lớn nhất mà cổ chân còn với tới
 * reachRatio·L (gối hơi chùng), cộng rootY của clip. Hàm liên tục theo vị trí bàn chân → không giật.
 * Rig không có gait: giữ cách cũ (FK tư thế nghỉ, standingHeight).
 */
import { fail, StudioError } from '../core/errors.ts';
import { artToLocal, length, rotate, type V2 } from '../core/space.ts';
import type { Film } from '../schema/film.ts';
import type { Rig } from '../schema/rig.ts';
import type { ArtPack } from '../schema/art-pack.ts';
import { contactPoint, forwardKinematics, restPose, standingHeight, type PoseInput } from '../rig/pose.ts';
import { solveChain } from './ik.ts';
import { activeItems, characterPose, keyValue } from './timeline.ts';
import { anchorOffset, placePivot, restPivot, segmentAt } from './props.ts';
import { solvedPoint } from './interaction.ts';
import { groundOf, walkSegments, walkState, type WalkState } from './walk.ts';
import { characterLoadAt } from './load.ts';
import { interactionCharState } from '../physics/interact.ts';
import { baseClearance, footAngleOn, FOOT_GAP_TOL_PX, ringClearanceRotated, terrainMaxYInSpan } from './footprint.ts';
import { svgOutlinePaths } from '../core/outline.ts';
import { join } from 'node:path';

const footOutlineCache = new Map<string, { outline: V2[][]; maxRadius: number }>();

function activeFootActionLabel(
  film: Film,
  ci: number,
  frame: number,
  legLength: number,
  walk: WalkState,
  hasInterFeet: boolean,
): string {
  const c = film.data.characters[ci]!;
  if (hasInterFeet) {
    const idx = (film.data.interactions ?? []).findIndex((it) =>
      it.type === 'impact' ? it.target === c.id && frame >= it.launchFrame : it.character === c.id && frame >= it.start,
    );
    if (idx >= 0) {
      const it = film.data.interactions![idx]!;
      return `film.interactions[${idx}] (${it.type} "${it.id}")`;
    }
  }
  const seg = walkSegments(film, ci, legLength).find((s) => frame >= s.start && frame <= s.end);
  if (seg) {
    if (seg.jump) {
      const ji = (film.data.jumps ?? []).findIndex((j) => j.character === c.id && j.start === seg.start);
      return ji >= 0 ? `film.jumps[${ji}] (jump)` : 'jump';
    }
    const wi = film.data.walks.findIndex((w) => w.character === c.id && w.start === seg.start);
    if (wi >= 0) {
      const mode = walk.dynamic && walk.dynamic.runBlend > 0.5 ? 'run' : 'walk';
      return `film.walks[${wi}] (${mode})`;
    }
    const ti = (film.data.turns ?? []).findIndex((t) => t.character === c.id && t.start === seg.start);
    if (ti >= 0) return `film.turns[${ti}] (turn)`;
  }
  return 'standing';
}

export interface CharacterState {
  view?: string;
  layers?: Map<string,string>;
  angles: Map<string, number>;
  variants: Map<string, string>;
  squash: Map<string, number>;
  /** Pivot gốc trong thế giới (y-lên). */
  root: V2;
  /** Hệ số hướng nhìn ∈ [−1, 1] (dấu = hướng; |fx| < 1 khi đang lật). */
  fx: number;
  scale: number;
  walk: WalkState;
}

interface LegInfo {
  chain: string;
  contact: string;
  /** Sole ở tư thế nghỉ, local. */
  restSole: V2;
  /** Vector cổ chân → sole khi bàn chân ở endWorldAngle (local). */
  ankleToSole: V2;
  /** Vector cổ chân → sole trong khung bàn chân CHƯA xoay (để xoay theo độ dốc mặt đỡ). */
  soleInFoot: V2;
  /** Góc thế giới (local) của bàn chân trên mặt phẳng: endWorldAngle của chuỗi IK (undefined = bàn chân theo FK). */
  flatAngle?: number;
  /** Chiều dài hông→cổ chân (px art). */
  L: number;
}

export function legsOf(rig: Rig, pack: ArtPack, characterId: string): LegInfo[] {
  const chains = Object.entries(rig.data.ik ?? {}).filter(([, ch]) => rig.data.ground.includes(ch.contact));
  if (chains.length !== 2) fail('ACTION_PRECONDITION', `rig.${rig.data.id}`, `need exactly 2 IK chains on ground contacts, found ${chains.length}`);
  const rest = forwardKinematics(rig, pack, characterId, restPose(rig, characterId));
  const legs = chains.map(([name, ch]): LegInfo => {
    const part = (b: string) => rest.find((p) => p.bone === b)!;
    const up = part(ch.upper);
    const lo = part(ch.lower);
    const en = part(ch.end);
    const loBone = rig.order.find((b) => b.id === ch.lower)!;
    const enBone = rig.order.find((b) => b.id === ch.end)!;
    const L = length(artToLocal(up.asset.anchors[loBone.attach!]!, up.asset.pivot)) + length(artToLocal(lo.asset.anchors[enBone.attach!]!, lo.asset.pivot));
    const c = rig.data.contacts[ch.contact]!;
    return {
      chain: name,
      contact: ch.contact,
      restSole: contactPoint(rig, rest, ch.contact),
      ankleToSole: rotate(artToLocal(en.asset.anchors[c.anchor]!, en.asset.pivot), ch.endWorldAngle ?? 0),
      soleInFoot: artToLocal(en.asset.anchors[c.anchor]!, en.asset.pivot),
      ...(ch.endWorldAngle !== undefined ? { flatAngle: ch.endWorldAngle } : {}),
      L,
    };
  });
  // Chân dẫn (index 0) = chân có sole nghỉ xa nhất về phía hướng nhìn (+x local).
  return legs.sort((a, b) => b.restSole[0] - a.restSole[0]);
}

export function characterState(
  film: Film,
  ci: number,
  frame: number,
  ignorePoints?: ReadonlySet<string>,
  skipInteractions = false,
): CharacterState {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const pack = film.packs.get(c.pack)!;
  let viewFrame = frame;
  if (rig.data.views && !skipInteractions && interactionCharState(film,ci,frame)?.mode === 'fall') {
    if (activeItems(film,ci,frame).some(a => a.clip.channels.some(k => k.prop === 'view')))
      fail('VIEW_LOCKED_RAGDOLL',c.id,'move view change outside fall at frame '+frame);
    while (viewFrame > 0 && interactionCharState(film,ci,viewFrame-1)?.mode === 'fall') viewFrame--;
  }
  const clip = characterPose(film, ci, frame, viewFrame);
  const display = clip.view ? {view:clip.view, layers:clip.layers} : {};
  const angles = new Map(clip.angles);

  if (!rig.data.gait) {
    const T0 = groundOf(film, ci);
    const sign = c.facing === 'right' ? 1 : -1;
    const walk: WalkState = { rootX: c.x, fx: sign, stepPhase: 0 };
    const root: V2 = [c.x + sign * clip.root[0] * c.scale, T0.height(c.x) + (standingHeight(rig, pack, c.character) + clip.root[1]) * c.scale];
    applyReach(film, ci, frame, angles, clip.variants, root, sign, c.scale, ignorePoints);
    return { angles, ...display, variants: clip.variants, squash: clip.squash, root, fx: sign, scale: c.scale, walk };
  }

  const gait = rig.data.gait;
  const legs = legsOf(rig, pack, c.character);
  let walk = walkState(film, ci, frame, legs[0]!.L, gait.liftRatio, gait.swingRatio);
  const inter = skipInteractions ? undefined : interactionCharState(film, ci, frame);

  // Ngã đa đoạn Rapier (Đợt 5): trả thẳng tư thế ragdoll có khớp & giới hạn xoay (liên tục vị trí/vận tốc tại frame va).
  if (inter?.ragdoll) {
    const fx = inter.fx ?? walk.fx;
    return {
      angles: new Map(inter.ragdoll.angles),
      ...display, variants: clip.variants,
      squash: clip.squash,
      root: [inter.ragdoll.root[0], inter.ragdoll.root[1]],
      fx,
      scale: c.scale,
      walk: { ...walk, rootX: inter.ragdoll.root[0], fx },
    };
  }
  if (inter && (inter.rootX !== undefined || inter.fx !== undefined)) {
    walk = {
      ...walk,
      ...(inter.rootX !== undefined ? { rootX: inter.rootX } : {}),
      ...(inter.fx !== undefined ? { fx: inter.fx } : {}),
    };
  }

  const activeSurfaceId = walk.surfaceId ?? c.on;
  const surface = film.data.stage.surfaces.find((s) => s.id === activeSurfaceId)!;
  const T = groundOf(film, ci, activeSurfaceId);
  const sign = walk.fx >= 0 ? 1 : -1;

  // Động lực học thân & tay (Đợt 2), nhảy đạn đạo (Đợt 3), hoặc đung đưa tay cơ bản (cộng vào clip).
  if (walk.jump) {
    for (const [b, deg] of walk.jump.boneOffsets) {
      angles.set(b, angles.get(b)! + deg);
    }
  } else if (walk.dynamic && gait.dynamics) {
    const dyn = gait.dynamics;
    const dm = walk.dynamic;
    for (const lb of dyn.leanBones) {
      angles.set(lb.bone, angles.get(lb.bone)! + lb.speedDeg * dm.speedNorm + lb.accelDegPerG * dm.accelG);
    }
    if (walk.step) {
      const totalSteps = walk.step.seg.steps;
      const rawEnv = totalSteps > 0 ? Math.min(1, walk.stepPhase / 1.2, (totalSteps - walk.stepPhase) / 1.2) : 0;
      const env = rawEnv <= 0 ? 0 : rawEnv * rawEnv * (3 - 2 * rawEnv);
      const armBlend = dm.speedNorm * dm.speedNorm * (3 - 2 * dm.speedNorm);
      for (const ls of dyn.limbSwing) {
        const amp = ls.walkDeg + (ls.runDeg - ls.walkDeg) * armBlend;
        const swing = env * amp * Math.sin(Math.PI * (walk.stepPhase - ls.phaseLag));
        const bias = env * ls.runBiasDeg * armBlend;
        angles.set(ls.bone, angles.get(ls.bone)! + bias + swing);
      }
    }
  } else if (walk.step && gait.armSwingDeg > 0) {
    const a = gait.armSwingDeg * Math.sin(Math.PI * walk.stepPhase);
    for (const b of gait.swingBones) angles.set(b, angles.get(b)! + a);
  }

  // Đối trọng tư thế & tải trọng khi bê vật có khối lượng (Đợt 4 — hàm thuần, chỉ chạy khi rig có carry & film có massKg).
  let squat = 0;
  if (film.postures?.size && rig.data.reachPosture) {
    for (const {index,t,w} of activeItems(film,ci,frame)) {
      const choice = film.postures.get(index);
      if (!choice) continue;
      const weight = w * Math.min(1,choice.keys.reduce((sum,keys) => sum+keyValue(keys,t),0));
      squat += weight * choice.squatRatio * legs[0]!.L;
      for (const {bone,deg} of rig.data.reachPosture.leanBones)
        angles.set(bone,angles.get(bone)! + weight * deg * choice.leanScale * choice.direction);
    }
  }
  const load = characterLoadAt(film, ci, frame, legs[0]!.L);
  if (load.loadRatio > 0) {
    for (const [b, deg] of load.boneOffsets) {
      angles.set(b, angles.get(b)! + deg);
    }
  }
  // Nghiêng đẩy/kéo hoặc giật lùi va chạm (Đợt 5).
  if (inter?.boneOffsets) {
    for (const [b, deg] of inter.boneOffsets) {
      angles.set(b, angles.get(b)! + deg);
    }
  }

  // Pha bay đạn đạo / rơi mép (Đợt 3): hông tuân chính xác parabol trọng trường, hai chân co/vươn mượt trên không.
  if (walk.jump?.airborne) {
    const jp = walk.jump;
    const pose: PoseInput = { angle: (b) => angles.get(b)!, variant: (b) => clip.variants.get(b) ?? 'default' };
    const parts = forwardKinematics(rig, pack, c.character, pose);
    const restH = Math.min(
      ...legs.map((leg) => {
        const hip = parts.find((p) => p.bone === rig.data.ik![leg.chain]!.upper)!.pos;
        const dx = leg.restSole[0] - leg.ankleToSole[0] - hip[0];
        const R = gait.reachRatio * leg.L;
        return Math.sqrt(Math.max(1e-6, R * R - dx * dx)) - leg.ankleToSole[1] - hip[1];
      }),
    );
    let cur: PoseInput = pose;
    legs.forEach((leg, k) => {
      const hip = parts.find((p) => p.bone === rig.data.ik![leg.chain]!.upper)!.pos;
      const off = jp.airFootLocal?.[k] ?? [0, 0];
      let fx = leg.restSole[0] + off[0];
      let fy = -restH + off[1];
      const ax = fx - leg.ankleToSole[0] - hip[0];
      const ay = fy - leg.ankleToSole[1] - hip[1];
      const dist = Math.hypot(ax, ay);
      const maxR = gait.reachRatio * leg.L;
      if (dist > maxR) {
        const scaleR = maxR / dist;
        fx = hip[0] + ax * scaleR + leg.ankleToSole[0];
        fy = hip[1] + ay * scaleR + leg.ankleToSole[1];
      }
      const solved = solveChain(rig, pack, c.character, cur, leg.chain, [fx, fy], 1, false, leg.flatAngle);
      for (const [b, v] of solved) angles.set(b, v);
      cur = { angle: (b) => angles.get(b)!, variant: pose.variant };
    });
    const root: V2 = [jp.rootX + walk.fx * clip.root[0] * c.scale, jp.hipWorldY! + clip.root[1] * c.scale];
    applyReach(film, ci, frame, angles, clip.variants, root, walk.fx, c.scale, ignorePoints);
    return { angles, ...display, variants: clip.variants, squash: clip.squash, root, fx: walk.fx, scale: c.scale, walk };
  }

  // Vị trí sole mục tiêu (local x), độ nhấc (local y trên mặt đỡ) và mặt đỡ dưới bàn chân (src/core/terrain.ts):
  // ground = độ cao mặt tại x thế giới của sole so với surface.y (px art), angle = góc bàn chân theo độ dốc tại đó.
  // Mặt phẳng: ground = 0, angle = endWorldAngle của rig — đúng phép tính cũ.
  // Tư thế FK của clip (trước IK chân): art bàn chân hiện dùng (variant) cho footprint.
  const pose: PoseInput = { angle: (b) => angles.get(b)!, variant: (b) => clip.variants.get(b) ?? 'default' };
  const clipParts = T.flat ? null : forwardKinematics(rig, pack, c.character, pose);
  const footOutlineMeta = legs.map((leg) => {
    if (leg.flatAngle === undefined || T.flat) return null;
    const bone = rig.data.ik![leg.chain]!.end;
    const asset = clipParts!.find((p) => p.bone === bone)!.asset;
    const sole = artToLocal(asset.anchors[rig.data.contacts[leg.contact]!.anchor]!, asset.pivot);
    const sq = clip.squash.get(bone) ?? 1;
    const key = `${asset.sha256}|${c.scale}|${sign}|${sq}`;
    const cacheKey = `${key}|${asset.pivot[0]},${asset.pivot[1]}|${sole[0]},${sole[1]}`;
    let cached = footOutlineCache.get(cacheKey);
    if (!cached) {
      let maxRadius = 0;
      const outline = svgOutlinePaths(join(pack.dir, asset.file)).map((ring) =>
        ring.map((q): V2 => {
          const l = artToLocal(q, asset.pivot);
          const pt: V2 = [sign * sq * c.scale * (l[0] - sole[0]), c.scale * (l[1] - sole[1])];
          const r = Math.hypot(pt[0], pt[1]);
          if (r > maxRadius) maxRadius = r;
          return pt;
        }),
      );
      cached = { outline, maxRadius };
      footOutlineCache.set(cacheKey, cached);
    }
    return { asset, outline: cached.outline, maxRadius: cached.maxRadius, key, paper: Math.abs(walk.fx), base: sign * leg.flatAngle };
  });

  const target = legs.map((leg, k) => {
    let worldX: number, x: number, lift: number;
    // Chỗ bàn chân = gốc + độ lệch nghỉ của sole, CỘNG THEO CHIỀU DÀI CUNG của mặt đỡ — cùng một quy tắc khi đứng và khi
    // bước, nên bước cuối chuyển sang pose đứng (và pose đứng sang bước đầu) không dời chỗ trụ. Mặt phẳng: cung = x (như cũ).
    if (inter?.feet) {
      worldX = inter.feet.worldX[k]!;
      x = (worldX - walk.rootX) / (sign * c.scale);
      lift = inter.feet.lift[k]!;
    } else if (!walk.step) {
      lift = 0;
      if (T.flat) {
        x = leg.restSole[0];
        worldX = walk.rootX + walk.fx * c.scale * x;
      } else {
        worldX = T.xAt(T.arc(walk.rootX) + walk.fx * c.scale * leg.restSole[0]);
        x = (worldX - walk.rootX) / (walk.fx * c.scale);
      }
    } else {
      const seg = walk.step.seg;
      worldX = T.xAt(T.arc(seg.fromX) + seg.dir * c.scale * leg.restSole[0] + walk.step.shift[k]!);
      x = (worldX - walk.rootX) / (sign * c.scale);
      lift = walk.step.lift[k]!;
    }
    const where = `${c.id}.${leg.chain} frame ${frame}`;
    if (worldX < T.x0 || worldX > T.x1) {
      // mặt khác ngay tại x đó, hoặc gần nhất phía bên kia mép (một khe): nhân vật chỉ đi trên mặt `on` của mình
      const right = worldX > T.x1, edge = right ? T.x1 : T.x0;
      const others = film.data.stage.surfaces.filter((s) => s.id !== surface.id);
      const covering = others.filter((s) => worldX >= s.x0 && worldX <= s.x1).map((s) => `"${s.id}"`);
      const beyond = others.filter((s) => (right ? s.x0 > edge : s.x1 < edge)).sort((p, q) => (right ? p.x0 - q.x0 : q.x1 - p.x1))[0];
      const note = covering.length
        ? ` (the character walks on "${surface.id}" only; ${covering.join(', ')} ${covering.length > 1 ? 'are separate surfaces' : 'is a separate surface'})`
        : beyond ? ` (a gap of ${Math.abs((right ? beyond.x0 : beyond.x1) - edge).toFixed(1)} px to "${beyond.id}"; the character walks on "${surface.id}" only)` : '';
      fail('WALK_OFF_SURFACE', where, `foot at x=${worldX.toFixed(1)} is beyond the edge of "${surface.id}" [${T.x0}, ${T.x1}]${note}`);
    }
    // Dốc chịu tải THẬT: độ dốc của đoạn mặt đỡ ngay dưới anchor sole của chân đang trụ (không làm mượt, không phải góc
    // tạo dáng của bàn chân). Chân đang nhấc không chịu tải.
    const maxDeg = surface.friction === undefined ? Infinity : (Math.atan(surface.friction) * 180) / Math.PI;
    if (lift <= 1e-9 && Math.abs(T.segmentDeg(worldX)) > maxDeg) {
      fail('WALK_TOO_STEEP', where, `the loaded sole at x=${worldX.toFixed(1)} stands on a ${T.segmentDeg(worldX).toFixed(1)}° segment > ${maxDeg.toFixed(1)}° (atan of friction ${surface.friction} on "${surface.id}")`);
    }
    const ground = (T.height(worldX) - surface.y) / c.scale;
    // Góc bàn chân: mặt phẳng — endWorldAngle của rig (như cũ). Mặt cong — theo FOOTPRINT nét giày (src/motion/footprint.ts),
    // anchor sole nằm đúng trên mặt. Góc thế giới φ → local nhân vật: lật gương đổi dấu.
    let angle = leg.flatAngle === undefined ? undefined : leg.flatAngle + sign * 0;
    const meta = footOutlineMeta[k];
    if (angle !== undefined && meta) {
      const sw = walk.step?.swings ? walk.step.swings[k] : walk.step?.swing.leg === k ? walk.step.swing : null;
      let phi: number;
      if (sw) {
        // chân đang bước/bay: góc đi êm từ góc lúc nhấc tới góc lúc đặt (cả hai theo footprint tại chỗ trụ), không bám từng
        // gờ dưới chân giữa không trung
        const seg = walk.step!.seg, at = (sh: number) => T.xAt(T.arc(seg.fromX) + seg.dir * c.scale * leg.restSole[0] + sh);
        const a0 = footAngleOn(T, meta.outline, meta.key, meta.paper, at(sw.from), meta.base).phi;
        const a1 = footAngleOn(T, meta.outline, meta.key, meta.paper, at(sw.to), meta.base).phi;
        phi = a0 + (a1 - a0) * sw.e;
      } else phi = footAngleOn(T, meta.outline, meta.key, meta.paper, worldX, meta.base).phi;
      angle = sign * phi;
      // Chân đang chịu tải: toàn bộ nét giày phải nằm trong [−tol, nền_dốc + tol] so với mặt ở góc tốt nhất; nếu không có góc
      // nào thỏa (vd. gờ hẹp sát anchor) — dừng, không vẽ giày cắt vào mặt.
      if (lift <= 1e-9) {
        const r = footAngleOn(T, meta.outline, meta.key, meta.paper, worldX, meta.base);
        const flat0 = baseClearance(meta.outline, meta.base);
        const slopeCos = Math.cos((T.segmentDeg(worldX) * Math.PI) / 180);
        const maxGap = flat0 / Math.max(0.25, slopeCos) + FOOT_GAP_TOL_PX;
        if (r.gap < -FOOT_GAP_TOL_PX || r.gap > maxGap) {
          const sinks = r.gap < 0;
          const act = activeFootActionLabel(film, ci, frame, legs[0]!.L, walk, Boolean(inter?.feet));
          fail(
            'FOOT_PENETRATION',
            where,
            `with the loaded sole at x=${worldX.toFixed(2)} on "${surface.id}", the drawn shoe (${meta.asset.id}) ${sinks ? `cuts ${(-r.gap).toFixed(3)} px into` : `floats ${r.gap.toFixed(3)} px above`} the surface at x=${r.at.toFixed(2)} for the best foot angle ${phi.toFixed(2)}° (allowed ${(-FOOT_GAP_TOL_PX).toFixed(1)} … ${maxGap.toFixed(2)} px; flat clearance ${flat0.toFixed(2)}): ${sinks ? 'the ground under the shoe is too uneven for a rigid foot — smooth or move the bump, or move the stance' : 'the shoe cannot reach the surface'} [action=${act}, frame=${frame}, clearance=${r.gap.toFixed(3)} px]`,
          );
        }
      }
    }
    const a2s = angle === undefined ? leg.ankleToSole : rotate(leg.soleInFoot, angle);
    return { worldX, x, lift, ground, angle, a2s };
  });

  // Hông theo pose hiện tại (pelvis có thể bị clip hoặc leanBones xoay).
  const parts = clipParts ?? forwardKinematics(rig, pack, c.character, pose);
  const hMax = legs.map((leg, k) => {
    const hip = parts.find((p) => p.bone === rig.data.ik![leg.chain]!.upper)!.pos;
    const ax = target[k]!.x - target[k]!.a2s[0];
    const dx = ax - hip[0];
    const R = gait.reachRatio * leg.L;
    if (Math.abs(dx) >= R) fail('IK_UNREACHABLE', `${c.id}.${leg.chain} frame ${frame}`, `foot is ${(Math.abs(dx) - R).toFixed(1)} px beyond reach; shorten the stride`);
    return Math.sqrt(R * R - dx * dx) + target[k]!.lift - target[k]!.a2s[1] - hip[1] + target[k]!.ground;
  });

  let h = Math.min(hMax[0]!, hMax[1]!);
  if (walk.jump && !walk.jump.airborne) {
    h -= walk.jump.hipDrop;
  } else if (walk.dynamic && gait.dynamics) {
    const hip0 = parts.find((p) => p.bone === rig.data.ik![legs[0]!.chain]!.upper)!.pos;
    const hip1 = parts.find((p) => p.bone === rig.data.ik![legs[1]!.chain]!.upper)!.pos;
    // Chân đàn hồi khi chạy (compliant spring-mass leg): tầm duỗi hiệu dụng giảm nhẹ theo speedNorm để gối luôn có độ chùng
    // hấp thụ xung lực trên cả mặt phẳng lẫn cầu cong, tránh điểm kỳ dị thẳng gối acos(1); khớp 100% tư thế đứng khi speedNorm = 0.
    const dynReach = (sNorm: number) => gait.reachRatio - 0.028 * sNorm;
    const dynLegCap = (leg: LegInfo, k: number, sNorm: number, liftVal = target[k]!.lift) => {
      const hip = k === 0 ? hip0 : hip1;
      const Rd = dynReach(sNorm) * leg.L;
      const dx = Math.max(-0.99 * Rd, Math.min(0.99 * Rd, target[k]!.x - target[k]!.a2s[0] - hip[0]));
      return Math.sqrt(Rd * Rd - dx * dx) + liftVal - target[k]!.a2s[1] - hip[1] + target[k]!.ground;
    };
    if (walk.dynamic.flight && walk.step) {
      const { window: fl, t, gPx } = walk.dynamic.flight;
      const seg = walk.step.seg;
      const u0 = T.arc(seg.fromX);
      const rootBone = rig.order[0]!.id;
      const pelvisLean = gait.dynamics.leanBones.find((lb) => lb.bone === rootBone);
      const boundaryH = (legIdx: 0 | 1, shiftArc: number, rootArc: number, sNorm: number, accG: number) => {
        const leg = legs[legIdx]!;
        const pAng = clip.angles.get(rootBone)! + (pelvisLean ? pelvisLean.speedDeg * sNorm + pelvisLean.accelDegPerG * accG : 0);
        const bParts = forwardKinematics(rig, pack, c.character, { angle: (b) => (b === rootBone ? pAng : angles.get(b)!), variant: pose.variant });
        const bHip0 = bParts.find((p) => p.bone === rig.data.ik![legs[0]!.chain]!.upper)!.pos;
        const bHip1 = bParts.find((p) => p.bone === rig.data.ik![legs[1]!.chain]!.upper)!.pos;
        const hip = legIdx === 0 ? bHip0 : bHip1;
        const wx = T.xAt(u0 + seg.dir * c.scale * leg.restSole[0] + seg.dir * shiftArc);
        const rx = T.xAt(u0 + seg.dir * rootArc);
        const lx = (wx - rx) / (sign * c.scale);
        const gnd = (T.height(wx) - surface.y) / c.scale;
        const gndRx = (T.height(Math.max(T.x0, Math.min(T.x1, rx))) - surface.y) / c.scale;
        const meta = footOutlineMeta[legIdx];
        const fAng = leg.flatAngle === undefined ? undefined : meta ? sign * footAngleOn(T, meta.outline, meta.key, meta.paper, wx, meta.base).phi : leg.flatAngle;
        const a2s = fAng === undefined ? leg.ankleToSole : rotate(leg.soleInFoot, fAng);
        const Rd = dynReach(sNorm) * leg.L;
        const dx = Math.max(-0.99 * Rd, Math.min(0.99 * Rd, lx - a2s[0] - hip[0]));
        const legCap = Math.sqrt(Rd * Rd - dx * dx) - a2s[1] - hip[1] + gnd - 0.008 * leg.L;
        const drop = (0.036 + 0.052 * sNorm) * leg.L;
        const carriage = Rd - drop - a2s[1] - 0.5 * (bHip0[1] + bHip1[1]) + gndRx;
        return Math.min(carriage, legCap);
      };
      const Y0 = surface.y + boundaryH(fl.takeoffLeg, fl.takeoffShift, fl.rootArc0, fl.speedNorm0, fl.accelG0) * c.scale;
      const Y1 = surface.y + boundaryH(fl.landingLeg, fl.landingShift, fl.rootArc1, fl.speedNorm1, fl.accelG1) * c.scale;
      const dtAir = fl.t1 - fl.t0;
      const Yair = Y0 + (Y1 - Y0) * ((t - fl.t0) / dtAir) + 0.5 * gPx * (t - fl.t0) * (fl.t1 - t);
      h = (Yair - surface.y) / c.scale;
    } else {
      const sNorm = walk.dynamic.speedNorm;
      const gndRx = (T.height(Math.max(T.x0, Math.min(T.x1, walk.rootX))) - surface.y) / c.scale;
      const Rd = dynReach(sNorm) * legs[0]!.L;
      const avgA2sY = 0.5 * (target[0]!.a2s[1] + target[1]!.a2s[1]);
      const drop = walk.dynamic.carriageDrop - 0.02 * sNorm * legs[0]!.L;
      const carriage = Rd - Math.max(0, drop) - avgA2sY - 0.5 * (hip0[1] + hip1[1]) + gndRx - walk.dynamic.compression;
      let groundedCap = Infinity;
      const capMargin = Math.min(0.008 * legs[0]!.L, walk.dynamic.carriageDrop);
      legs.forEach((leg, k) => {
        const sw = walk.step?.swings?.[k];
        const swingSlack = sw?.u !== undefined ? 0.16 * leg.L * Math.sin(Math.PI * sw.u) ** 2 : 0;
        groundedCap = Math.min(groundedCap, dynLegCap(leg, k, sNorm, 0) - capMargin + swingSlack);
      });
      h = Math.min(carriage, groundedCap);
    }
    // Chân đang nhấc/bay: đệm co gối trơn C¹ (softplus) để bàn chân trên không không bao giờ giật vào biên duỗi thẳng.
    legs.forEach((leg, k) => {
      if (target[k]!.lift > 1e-9) {
        const cap = dynLegCap(leg, k, walk.dynamic!.speedNorm) - 0.008 * leg.L;
        const excess = h - cap;
        const eps = 0.014 * leg.L;
        const gateU = Math.min(1, target[k]!.lift / (0.008 * leg.L));
        const gate = gateU * gateU * (3 - 2 * gateU);
        const soft = gate * 0.5 * (excess + Math.sqrt(excess * excess + eps * eps));
        const hardMin = h - (hMax[k]! - 0.006 * leg.L);
        target[k]!.lift += Math.max(0, hardMin, soft);
      }
    });
  }
  if (squat > 0) h -= squat;
  if (load.squatArt > 0) h -= load.squatArt;
  if (inter?.squatArt && inter.squatArt > 0) h -= inter.squatArt;
  const hFinal = h + clip.root[1];

  // Chân đang vung/nhấc trên mặt cong/gờ hẹp (lift > 0): kiểm toàn bộ cạnh khép kín của đế giày tại đúng pose đã giải;
  // không im lặng nâng chân — nếu cạnh giày cắt xuống dưới mặt quá dung sai thì báo FOOT_PENETRATION kèm tên hành động, frame, khe hở.
  if (!T.flat) {
    legs.forEach((leg, k) => {
      const meta = footOutlineMeta[k];
      const tg = target[k]!;
      if (!meta || tg.angle === undefined || tg.lift <= 1e-9) return;
      const soleWorldY = T.height(tg.worldX) + tg.lift * c.scale;
      const localMaxY = terrainMaxYInSpan(T, tg.worldX - meta.maxRadius, tg.worldX + meta.maxRadius);
      if (soleWorldY - meta.maxRadius >= localMaxY - FOOT_GAP_TOL_PX) return;
      const phi = sign * tg.angle;
      const sg = ringClearanceRotated(T, meta.outline, tg.worldX, soleWorldY, meta.paper, phi);
      if (sg.gap < -FOOT_GAP_TOL_PX) {
        const act = activeFootActionLabel(film, ci, frame, legs[0]!.L, walk, Boolean(inter?.feet));
        fail(
          'FOOT_PENETRATION',
          `${c.id}.${leg.chain} frame ${frame}`,
          `with the swinging sole at x=${tg.worldX.toFixed(2)} (lift ${(tg.lift * c.scale).toFixed(2)} px) on "${surface.id}", the drawn shoe (${meta.asset.id}) cuts ${(-sg.gap).toFixed(3)} px into the surface at x=${sg.at.toFixed(2)} for foot angle ${phi.toFixed(2)}° (allowed ≥ ${(-FOOT_GAP_TOL_PX).toFixed(1)} px): swing clearance is insufficient over the surface ridge [action=${act}, frame=${frame}, clearance=${sg.gap.toFixed(3)} px]`,
        );
      }
    });
  }

  let cur: PoseInput = pose;
  legs.forEach((leg, k) => {
    const solved = solveChain(rig, pack, c.character, cur, leg.chain, [target[k]!.x, -hFinal + target[k]!.ground + target[k]!.lift], 1, false, target[k]!.angle);
    for (const [b, v] of solved) angles.set(b, v);
    cur = { angle: (b) => angles.get(b)!, variant: pose.variant };
  });

  const root: V2 = [walk.rootX + walk.fx * clip.root[0] * c.scale, surface.y + hFinal * c.scale];
  applyReach(film, ci, frame, angles, clip.variants, root, walk.fx, c.scale, ignorePoints);
  if (inter?.handTargets?.length) {
    let curArm: PoseInput = { angle: (b) => angles.get(b)!, variant: (b) => clip.variants.get(b) ?? 'default' };
    for (const ht of inter.handTargets) {
      const chainEntry = Object.entries(rig.data.ik ?? {}).find(([, ch]) => ch.contact === ht.contact);
      if (!chainEntry) continue;
      const [chainName, ch] = chainEntry;
      const localTarget: V2 = [(ht.world[0] - root[0]) / (walk.fx * c.scale), (ht.world[1] - root[1]) / c.scale];
      // Tay ĐÃ BÁM vật (trọng số 1, pha có lực): đích là điểm thật trên vật — không kẹp, không bỏ qua; IK phải đúng trong
      // bone.limits với chiều khuỷu của rig hoặc chiều 'flip' (hình chiếu tay xoay theo chiều sâu, như reach.bend), nếu
      // không ⇒ fail closed (simulatePushPull đã thử trước bằng chính hàm này nên phim hợp lệ không chạm tới nhánh lỗi).
      // Pha vươn/nhả (trọng số < 1): kẹp vào vùng với an toàn để đường tay mượt; không hợp lệ thì giữ FK.
      const attached = ht.weight >= 1 - 1e-9;
      const fkArm = forwardKinematics(rig, pack, c.character, curArm);
      const up = fkArm.find((p) => p.bone === ch.upper)!;
      const lo = fkArm.find((p) => p.bone === ch.lower)!;
      const loBone = rig.order.find((b) => b.id === ch.lower)!;
      const enBone = rig.order.find((b) => b.id === ch.end)!;
      const L1 = length(artToLocal(up.asset.anchors[loBone.attach!]!, up.asset.pivot));
      const L2 = length(artToLocal(lo.asset.anchors[enBone.attach!]!, lo.asset.pivot));
      const dx = localTarget[0] - up.pos[0], dy = localTarget[1] - up.pos[1];
      const dist = Math.hypot(dx, dy);
      const maxR = (L1 + L2) * 0.94;
      const minR = Math.abs(L1 - L2) + 8;
      let goal: V2 = localTarget;
      if (!attached) {
        if (dist > maxR && dist > 1e-6) goal = [up.pos[0] + (dx * maxR) / dist, up.pos[1] + (dy * maxR) / dist];
        else if (dist < minR && dist > 1e-6) goal = [up.pos[0] + (dx * minR) / dist, up.pos[1] + (dy * minR) / dist];
      }
      let applied = false;
      const rejected: string[] = [];
      for (const flip of [false, true]) {
        let solved: Map<string, number>;
        try {
          solved = solveChain(rig, pack, c.character, curArm, chainName, goal, ht.weight, flip);
        } catch (e) {
          if (attached && !(e instanceof StudioError)) throw e;
          rejected.push(`${flip ? 'flip' : 'rig'} bend: ${(e as Error).message}`);
          continue;
        }
        const over: string[] = [];
        for (const [b, v] of solved) {
          const bone = rig.order.find((x) => x.id === b)!;
          if (v < bone.limits.min || v > bone.limits.max) over.push(`${b} ${v.toFixed(1)}° ∉ [${bone.limits.min}, ${bone.limits.max}]`);
        }
        if (over.length) {
          rejected.push(`${flip ? 'flip' : 'rig'} bend: ${over.join(', ')}`);
          continue;
        }
        for (const [b, v] of solved) angles.set(b, v);
        curArm = { angle: (b) => angles.get(b)!, variant: curArm.variant };
        applied = true;
        break;
      }
      if (attached && !applied) {
        fail('INTERACTION_CONTACT_LOST', `film.characters[${ci}](${c.id}) frame ${frame}`, `${ht.contact} cannot hold the contact point (${ht.world[0].toFixed(1)}, ${ht.world[1].toFixed(1)}) within bone.limits — ${rejected.join('; ')}`);
      }
    }
  }
  return { angles, ...display, variants: clip.variants, squash: clip.squash, root, fx: walk.fx, scale: c.scale, walk };
}

/**
 * Kênh reach: IK tay tới đích thế giới với trọng số = w(blend) · keys(t). Đích {role, anchor} chỉ hợp lệ khi
 * đạo cụ đang NẰM YÊN (PROP_TARGET_HELD nếu đang trong tay ai). Không với trong lúc đang lật hướng.
 */
function applyReach(film: Film, ci: number, frame: number, angles: Map<string, number>, variants: Map<string, string>, root: V2, fx: number, scale: number, ignorePoints?: ReadonlySet<string>): void {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const pack = film.packs.get(c.pack)!;
  // Gom theo chuỗi tay: đích = trung bình có trọng số (tay đi THẲNG giữa các đích), trọng số FK→IK = 1 − Π(1 − wᵢ);
  // giải IK MỘT lần cho mỗi chuỗi. Một kênh duy nhất ⇒ đúng như trộn FK↔IK thông thường.
  const byChain = new Map<string, { flip: boolean; where: string; targets: { local: V2; w: number; label?: string }[] }>();
  for (const a of activeItems(film, ci, frame)) {
    for (const ch of a.clip.channels) {
      if (ch.prop !== 'reach') continue;
      if ('point' in ch.target) {
        const b = a.item.bind.points?.[ch.target.point];
        if (b && 'use' in b && ignorePoints?.has(b.use)) continue; // đang giải chính điểm này
      }
      const weight = a.w * keyValue(ch.keys, a.t);
      if (weight <= 0) continue;
      const where = `film.timeline[${a.index}] frame ${frame}`;
      const contact = a.side ? ch.contact.replace('.@active', `.${a.side}`) : ch.contact;
      const chainName = Object.entries(rig.data.ik ?? {}).find(([, k]) => k.contact === contact)?.[0];
      if (!chainName) fail('ACTION_UNKNOWN_BONE', where, `no IK chain for contact "${contact}"`);
      const flip = ch.bend === 'flip';
      const other = byChain.get(chainName);
      if (other && other.flip !== flip) {
        fail('IK_BEND_CONFLICT', `${where} (${a.item.clip})`, `${c.id}.${chainName}: reach channels with opposite bends overlap (also ${other.where}); fade one to 0 before the other starts`);
      }
      const entry = other ?? { flip, where: `${where} (${a.item.clip})`, targets: [] };
      byChain.set(chainName, entry);
      let target: V2 | undefined; // đích thế giới (y-lên)
      let local: V2 | undefined; // hoặc đích local trực tiếp (bám thân — dùng được cả khi đang lật)
      let label: string | undefined; // đích là anchor đạo cụ: nêu trong lỗi IK (vd. nhặt lại vật nằm ngoài tầm tay)
      const tg = ch.target;
      // offset.x đối xứng gương khi @active = r (như giá trị xoay của xương @active — timeline.ts).
      const ox = (a.side === 'r' ? -1 : 1) * ('offset' in tg ? (tg.offset?.x ?? 0) : 0);
      const oy = 'offset' in tg ? (tg.offset?.y ?? 0) : 0;
      if ('point' in tg) {
        const p = a.item.bind.points?.[tg.point];
        if (!p) fail('FILM_UNKNOWN_REF', `${where}.bind.points.${tg.point}`, 'point is not bound');
        target = 'use' in p ? solvedPoint(film, p.use) : [p.x, p.y];
      } else if ('bone' in tg) {
        const bone = a.side ? tg.bone.replace('.@active', `.${a.side}`) : tg.bone;
        const anchor = a.side ? tg.anchor.replace('.@active', `.${a.side}`) : tg.anchor;
        const parts = forwardKinematics(rig, pack, c.character, { angle: (b) => angles.get(b)!, variant: (b) => variants.get(b) ?? 'default' });
        const part = parts.find((p) => p.bone === bone);
        const an = part?.asset.anchors[anchor];
        if (!part || !an) fail('RIG_ANCHOR_MISSING', where, `${c.character}: bone "${bone}" has no anchor "${anchor}"`);
        const v = rotate(artToLocal(an, part.asset.pivot), part.angle);
        local = [part.pos[0] + v[0] + ox, part.pos[1] + v[1] + oy];
      } else {
        const propId = a.item.bind.roles?.[tg.role];
        if (!propId) fail('ACTION_PRECONDITION', `${where}.bind.roles.${tg.role}`, 'role is not bound to a prop');
        const off = anchorOffset(film, propId, tg.anchor, frame);
        let pivot: V2;
        if (tg.at === 'place') {
          const pl = a.item.bind.place;
          if (!pl) fail('ACTION_PRECONDITION', `${where}.bind.place`, 'reach "at: place" needs bind.place');
          const s = film.data.stage.surfaces.find((x) => x.id === pl.surface);
          if (!s) fail('FILM_UNKNOWN_REF', `${where}.bind.place`, `surface "${pl.surface}" does not exist`);
          pivot = placePivot(film, propId, pl, frame, `${where}.bind.place`); // cùng hình học với chỗ nằm sau lần thả
        } else {
          const seg = segmentAt(film, propId, frame);
          const others = seg.holders.filter((h) => !(h.ci === ci && h.contact === contact));
          if (others.length > 0) fail('PROP_TARGET_HELD', where, `reach target "${propId}" is held by someone else; reach a point instead`);
          // Đang do chính tay này cầm: đích là chỗ đồ nằm TRƯỚC khi cầm (rời tay khỏi chỗ nhặt mượt mà) — gồm pose bake
          // ở frame trước grip nếu nhặt lại sau rơi tự do.
          const mine = seg.holders.find((h) => h.ci === ci && h.contact === contact);
          pivot = restPivot(film, propId, mine ? mine.since - 1 : frame);
        }
        // clear = dời VỀ PHÍA NGƯỜI một phần bề ngang của chính đạo cụ (px thế giới, suy ra từ art × scale; gương khi r).
        const pr = film.data.props.find((x) => x.id === propId)!;
        const clearX = (a.side === 'r' ? 1 : -1) * (tg.clear ?? 0) * film.assets.get(pr.asset)!.width * pr.scale;
        target = [pivot[0] + off[0] + fx * (scale * ox + clearX), pivot[1] + off[1] + scale * oy];
        label = `"${propId}" anchor "${tg.anchor}" at (${(pivot[0] + off[0]).toFixed(1)}, ${(pivot[1] + off[1]).toFixed(1)})`;
      }
      if (!local) {
        if (Math.abs(fx) < 1) fail('ACTION_PRECONDITION', where, `${c.id} reaches a world target while turning`);
        local = [(target![0] - root[0]) / (fx * scale), (target![1] - root[1]) / scale];
      }
      entry.targets.push({ local, w: weight, ...(label ? { label } : {}) });
    }
  }
  for (const [chainName, e] of byChain) {
    const sw = e.targets.reduce((acc, t) => acc + t.w, 0);
    const target: V2 = [e.targets.reduce((acc, t) => acc + t.w * t.local[0], 0) / sw, e.targets.reduce((acc, t) => acc + t.w * t.local[1], 0) / sw];
    const W = 1 - e.targets.reduce((acc, t) => acc * (1 - t.w), 1);
    const pose: PoseInput = { angle: (b) => angles.get(b)!, variant: (b) => variants.get(b) ?? 'default' };
    let solved: Map<string, number>;
    try {
      solved = solveChain(rig, pack, c.character, pose, chainName, target, W, e.flip);
    } catch (err) {
      const labels = [...new Set(e.targets.flatMap((t) => (t.label ? [t.label] : [])))];
      if (err instanceof StudioError) fail(err.code, e.where, `${err.path}: ${err.detail}${labels.length ? `; reaching ${labels.join(', ')}` : ''}`);
      throw err;
    }
    for (const [b, v] of solved) angles.set(b, v);
  }
}

/** Một contact của nhân vật trong thế giới (y-lên) — dùng cho test trượt chân và gắn đạo cụ. */
export function contactWorld(film: Film, ci: number, frame: number, contact: string, state = characterState(film, ci, frame)): V2 {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const pack = film.packs.get(c.pack)!;
  const parts = forwardKinematics(rig, pack, c.character, {
    angle: (b) => state.angles.get(b)!,
    variant: (b) => state.variants.get(b) ?? 'default',
  });
  const p = contactPoint(rig, parts, contact);
  return [state.root[0] + state.fx * state.scale * p[0], state.root[1] + state.scale * p[1]];
}
