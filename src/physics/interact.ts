/**
 * Tương tác vật lý hai chiều: Đẩy/Kéo, Va chạm, Giữ thăng bằng & Ngã đa đoạn Rapier (M3 mở rộng — Đợt 5).
 *
 * Tất cả mô phỏng dùng cùng Rapier 2D tất định (@0.21.0), 8 bước con/frame, đơn vị mét (px / pxPerMeter),
 * cache theo `Film` bằng WeakMap (hàm thuần — tua ngẫu nhiên cho kết quả trùng khít xem tuần tự).
 *
 * Không hardcode tên nhân vật, tên đạo cụ hay tên xương:
 *  - Giới hạn lực đẩy, ngưỡng xung lực trụ vững / bước bù / ngã, và nhóm xương nghiêng/giật đều đọc từ `rig.balance`.
 *  - Ragdoll đa đoạn sinh trực tiếp từ cây xương `rig.order`, anchor `attach`, bao lồi nét SVG thật từng bộ phận,
 *    `bone.limits` (∩ gập một chiều) và vật liệu/ma sát khớp `rig.balance.fall`.
 */
import { fail, StudioError } from '../core/errors.ts';
import { convexHull } from '../core/hull.ts';
import { svgOutlinePaths } from '../core/outline.ts';
import { artToLocal, rotate, type V2 } from '../core/space.ts';
import { terrainOf, type SurfaceData } from '../core/terrain.ts';
import { forwardKinematics, type PoseInput } from '../rig/pose.ts';
import type { Asset } from '../schema/art-pack.ts';
import type { Film, InteractionSpec, PushPullSpec, ImpactSpec } from '../schema/film.ts';
import { characterState, legsOf } from '../motion/character.ts';
import { propOutlineArt } from '../motion/load.ts';
import { propTimeline } from '../motion/props.ts';
import { RAPIER } from './rapier.ts';
import { SLAB_PX, SUBSTEPS } from './drop.ts';

/** Vòng lặp solver của thế giới đẩy/kéo/va (ghi vào config bake khi phim có interactions). */
export const INTERACT_SOLVER_ITERS = 8;
/** Vòng lặp solver của ragdoll ngã: chuỗi 15 khớp có giới hạn cần hội tụ chặt để pose vẽ (FK) trùng pose vật lý (≤ 1 px). */
export const FALL_SOLVER_ITERS = 32;
const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;
const smooth01 = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Chuẩn hóa góc hiệu về (−180, 180] độ. */
function wrapDeg(a: number): number {
  let r = ((a + 180) % 360 + 360) % 360 - 180;
  if (r <= -180) r += 360;
  return r;
}

export interface PropFramePose {
  frame: number;
  x: number;
  y: number;
  angle: number;
  vx: number;
  vy: number;
}

export interface PushStepOverride {
  /** Độ dịch thế giới của từng chân so với tư thế nghỉ (k = 0 chân dẫn, k = 1 chân sau). */
  worldX: [number, number];
  /** Độ nhấc chân (px art, ≥ 0). */
  lift: [number, number];
}

export interface CharFrameOverride {
  mode: 'push' | 'pull' | 'brace' | 'recover' | 'fall';
  /** Vị trí gốc X (nếu dịch chuyển khi đẩy/kéo hoặc bước bù). */
  rootX?: number;
  /** Hướng nhìn (±1). */
  fx?: number;
  /** Góc cộng thêm theo xương (pushBones / recoilBones). */
  boneOffsets?: Map<string, number>;
  /** Hạ hông chùng gối lấy thế khi đẩy/kéo (px art, ≥ 0). */
  squatArt?: number;
  /** Đặt lại bước chân khóa sàn khi đẩy/kéo hoặc bước bù (0 trượt). */
  feet?: PushStepOverride;
  /** Đích với tay IK bám vào cạnh vật khi đẩy/kéo. */
  handTargets?: { contact: string; world: V2; weight: number }[];
  /** Tư thế ngã đa đoạn Rapier hoàn chỉnh (root thế giới + góc cục bộ từng xương trong bone.limits). */
  ragdoll?: { root: V2; angles: Map<string, number> };
}

export interface InteractionBake {
  id: string;
  type: 'push' | 'pull' | 'impact';
  prop: string;
  character: string;
  /** Quỹ đạo đạo cụ theo từng frame phim [0..N-1] kể từ frame hoạt động (hoặc undefined trước khi bắt đầu). */
  propPoses: (PropFramePose | undefined)[];
  /** Ghi đè trạng thái nhân vật theo frame phim [0..N-1]. */
  charOverrides: (CharFrameOverride | undefined)[];
  /** Thông số chẩn đoán/kiểm thử (push/pull). */
  push?: {
    start: number;
    end: number;
    direction: 1 | -1;
    forceN: number;
    propMassKg: number;
    displacementPx: number;
    charDisplacementPx: number;
    blockedByWall: boolean;
    blockedFrame: number;
  };
  /** Thông số chẩn đoán/kiểm thử (impact). */
  impact?: {
    samePlane: boolean;
    hit: boolean;
    impactFrame: number;
    impactSubstep: number;
    impactPoint: V2 | null;
    impulseNs: number;
    direction: 1 | -1;
    reaction: 'none' | 'brace' | 'recover' | 'fall';
    recoverySteps: number;
    recoveryDisplacementPx: number;
    /** Khác rỗng khi bước bù bị loại vì rig không thực hiện được (giới hạn khớp / maxDegPerFrame / IK) ⇒ chuyển sang ngã. */
    recoveryRejected: string;
    /** Độ cao đáy thấp nhất của mọi bộ phận cơ thể so với mặt đất trong toàn bộ cú ngã (px; ≥ −2 là không xuyên sàn). */
    minFloorClearancePx: number;
    /** Nâng bù root lớn nhất để hình vẽ không lún sàn (px) = lệch pose + độ lún tiếp xúc mềm của Rapier ở frame va đập. */
    maxPoseCorrectionPx: number;
    /** Lệch lớn nhất giữa vị trí khớp vẽ ra (FK từ góc đã kẹp) và vị trí thân Rapier tương ứng (px): pose vẽ = pose vật lý. */
    maxPoseErrorPx: number;
    /** Frame ragdoll đạt trạng thái nằm yên trên sàn (−1 nếu không ngã hoặc chưa nghỉ). */
    fallRestFrame: number;
    /** Vận tốc liên tục lúc chuyển điều khiển (px/s): preImpactVx vs postImpactVx. */
    transitionVxPx: number;
  };
}

interface WorldResult {
  bakes: Map<string, InteractionBake>;
  propByFrame: Map<string, (PropFramePose | undefined)[]>;
  charByFrame: Map<number, (CharFrameOverride | undefined)[]>;
}

const cache = new WeakMap<Film, WorldResult>();

const boneHullCache = new Map<string, V2[]>();
/** Bao lồi các điểm nét vẽ thật của asset đốt xương (tọa độ art, y-xuống), cache theo sha256 asset. */
function boneOutlineHull(asset: Asset): V2[] {
  const hit = boneHullCache.get(asset.sha256);
  if (hit) return hit;
  const hull = convexHull(svgOutlinePaths(asset.absPath).flat());
  boneHullCache.set(asset.sha256, hull);
  return hull;
}

/** Thêm mặt đỡ tĩnh (phẳng hoặc cong) và tường vật cản cùng mặt phẳng vào Rapier World. */
function addStaticEnvironment(
  world: InstanceType<typeof RAPIER.World>,
  film: Film,
  surfaces: SurfaceData[],
  plane: string,
  ppm: number,
  groups?: number,
): { wallHandles: Set<number> } {
  const wallHandles = new Set<number>();
  const added = new Set<string>();
  for (const s of surfaces) {
    if (added.has(s.id)) continue;
    added.add(s.id);
    const T = terrainOf(s);
    if (T.flat) {
      const hw = ((s.x1 - s.x0) / 2) / ppm;
      const hh = (SLAB_PX / 2) / ppm;
      const cx = ((s.x0 + s.x1) / 2) / ppm;
      const cy = (s.y - SLAB_PX / 2) / ppm;
      const desc = RAPIER.ColliderDesc.cuboid(hw, hh)
        .setTranslation(cx, cy)
        .setFriction(0)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
        .setRestitution(0)
        .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max);
      if (groups !== undefined) desc.setCollisionGroups(groups);
      world.createCollider(desc);
    } else {
      const pts = T.points;
      const thickness = SLAB_PX / ppm;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i]!, b = pts[i + 1]!;
        const dx = (b[0] - a[0]) / ppm, dy = (b[1] - a[1]) / ppm;
        const len = Math.hypot(dx, dy);
        if (len < 1e-6) continue;
        const ang = Math.atan2(dy, dx);
        const nx = -dy / len, ny = dx / len; // hướng lên
        const mx = (a[0] + b[0]) / (2 * ppm) - nx * (thickness / 2);
        const my = (a[1] + b[1]) / (2 * ppm) - ny * (thickness / 2);
        const desc = RAPIER.ColliderDesc.cuboid(len / 2, thickness / 2)
          .setTranslation(mx, my)
          .setRotation(ang)
          .setFriction(0)
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
          .setRestitution(0)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max);
        if (groups !== undefined) desc.setCollisionGroups(groups);
        world.createCollider(desc);
      }
    }
  }
  for (const o of film.data.stage.obstacles ?? []) {
    if ((o.plane ?? 'main') !== plane) continue;
    const hw = ((o.x1 - o.x0) / 2) / ppm;
    const hh = ((o.y1 - o.y0) / 2) / ppm;
    const cx = ((o.x0 + o.x1) / 2) / ppm;
    const cy = ((o.y0 + o.y1) / 2) / ppm;
    const desc = RAPIER.ColliderDesc.cuboid(hw, hh)
      .setTranslation(cx, cy)
      .setFriction(0.5)
      .setRestitution(0.05);
    if (groups !== undefined) desc.setCollisionGroups(groups);
    const col = world.createCollider(desc);
    wallHandles.add(col.handle);
  }
  return { wallHandles };
}

/** Tính hình chữ nhật bao (thế giới, quanh pivot) của đạo cụ ở góc 0 hoặc góc hiện tại. */
function propLocalBounds(film: Film, propId: string, angleDeg: number): { minX: number; maxX: number; minY: number; maxY: number } {
  const p = film.data.props.find((x) => x.id === propId)!;
  const a = film.assets.get(p.asset)!;
  const pts: V2[] = p.outlineCollider
    ? propOutlineArt(film, p.id)
    : [[0, 0], [a.width, 0], [a.width, a.height], [0, a.height]];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const q of pts) {
    const l = artToLocal(q, a.pivot);
    const r = rotate([l[0] * p.scale, l[1] * p.scale], angleDeg);
    if (r[0] < minX) minX = r[0];
    if (r[0] > maxX) maxX = r[0];
    if (r[1] < minY) minY = r[1];
    if (r[1] > maxY) maxY = r[1];
  }
  return { minX, maxX, minY, maxY };
}

/** Sinh bước chân khóa sàn theo quãng đường tích lũy s(fr) — chân trụ đứng im 100% (0 trượt), không kéo giãn quá tầm khớp. */
function synthesizeSteps(
  xs: number[],
  startFrame: number,
  restSoleX: [number, number],
  fx: number,
  scale: number,
  legL: number,
  liftRatio: number,
): (PushStepOverride | undefined)[] {
  const N = xs.length;
  const out: (PushStepOverride | undefined)[] = new Array(N);
  const sign = fx >= 0 ? 1 : -1;
  const x0 = xs[startFrame]!;
  // Nửa chu kỳ bước h = 0.36·L: bước đầu dịch 1·h, các bước tiếp theo dịch 2·h ⇒ mọi lúc cả hai chân luôn nằm trong ±h quanh rootX!
  const h = Math.max(20, 0.36 * legL * scale);
  const swingFrac = 0.78;
  const base0 = x0 + sign * scale * restSoleX[0];
  const base1 = x0 + sign * scale * restSoleX[1];

  // Quãng đường có dấu (hoặc theo chiều chính của quỹ đạo) để bước chân tiến/lùi đều đặn và đứng yên ngay khi vật dừng.
  const totalDisp = xs[N - 1]! - x0;
  const dir = totalDisp >= 0 ? 1 : -1;
  let maxAlong = 0;

  for (let fr = startFrame; fr < N; fr++) {
    const along = (xs[fr]! - x0) * dir;
    if (along > maxAlong) maxAlong = along;
    const s = maxAlong;
    if (s <= 1e-6) {
      out[fr] = { worldX: [base0, base1], lift: [0, 0] };
      continue;
    }
    const phase = s / h; // mỗi 1.0 = một nửa chu kỳ (1 bước luân phiên)
    const idx = Math.floor(phase);
    const u = phase - idx;
    const swLeg = idx % 2;
    const stLeg = 1 - swLeg;

    const stanceShift = (leg: number, stepNum: number): number => {
      let shifts = 0;
      for (let j = 0; j < stepNum; j++) {
        if (j % 2 === leg) shifts += j === 0 ? 1 : 2;
      }
      return shifts * h * dir;
    };

    const stShift = stanceShift(stLeg, idx);
    const swFrom = stanceShift(swLeg, idx);
    const swStepSize = idx === 0 ? 1 : 2;
    const swTo = swFrom + swStepSize * h * dir;

    const wSw = u < swingFrac ? smooth01(u / swingFrac) : 1;
    const swShift = swFrom + (swTo - swFrom) * wSw;
    const sCurve = u < swingFrac ? Math.sin(Math.PI * (u / swingFrac)) : 0;
    const swLift = liftRatio * legL * 0.28 * sCurve * sCurve * sCurve;

    const worldX: [number, number] = [base0, base1];
    const lift: [number, number] = [0, 0];
    worldX[stLeg] = (stLeg === 0 ? base0 : base1) + stShift;
    worldX[swLeg] = (swLeg === 0 ? base0 : base1) + swShift;
    lift[swLeg] = swLift;
    out[fr] = { worldX, lift };
  }
  return out;
}

/** Mô phỏng tương tác Đẩy / Kéo hai chiều bằng Rapier 2D. */
function simulatePushPull(film: Film, spec: PushPullSpec, ci: number): InteractionBake {
  const N = film.data.output.durationFrames;
  const fps = film.data.output.fps;
  const g = film.data.world?.gravity ?? 9.81;
  const ppm = film.data.world?.pxPerMeter ?? 140;
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const pack = film.packs.get(c.pack)!;
  const balance = rig.data.balance;
  if (!balance) fail('INTERACTION_UNSUPPORTED', `film.interactions(${spec.id})`, `rig "${rig.data.id}" lacks rig.balance`);

  const strength = rig.data.characters.find((x) => x.id === c.character)?.strength ?? 1;
  const maxForce = balance.maxPushForceN * strength;
  if (spec.forceN > maxForce + 1e-9) {
    fail('INTERACTION_OVERFORCE', `film.interactions(${spec.id})`, `${c.id} forceN=${spec.forceN} exceeds max ${maxForce.toFixed(1)} N (maxPushForceN × strength)`);
  }

  const p = film.data.props.find((x) => x.id === spec.prop)!;
  const endFrame = Math.min(N, spec.start + spec.durationFrames);
  // Kiểm tra vật không bị ai cầm trong khoảng đẩy/kéo.
  const tl = propTimeline(film).get(p.id) ?? [];
  for (let fr = spec.start; fr < endFrame; fr++) {
    let seg = tl[0]!;
    for (const s of tl) if (s.from <= fr) seg = s;
    if (seg.holders.length > 0) {
      fail('INTERACTION_CONFLICT', `film.interactions(${spec.id}) frame ${fr}`, `prop "${p.id}" is held during ${spec.type}`);
    }
  }

  const preFrame = Math.max(0, spec.start - 1);
  const preChar = characterState(film, ci, preFrame, undefined, true);
  const surfId = preChar.walk.surfaceId ?? c.on;
  const surf = film.data.stage.surfaces.find((s) => s.id === surfId)!;
  const plane = surf.plane ?? 'main';
  const legs = legsOf(rig, pack, c.character);
  const legL = legs[0]!.L;

  const faceSign: 1 | -1 = p.x >= preChar.root[0] ? 1 : -1;
  const dir: 1 | -1 = spec.direction ?? (spec.type === 'push' ? faceSign : (-faceSign as 1 | -1));
  const b = propLocalBounds(film, p.id, p.rotation);
  const hw = Math.max(4, (b.maxX - b.minX) / 2);
  const hh = Math.max(4, (b.maxY - b.minY) / 2);
  const cxOff = (b.minX + b.maxX) / 2;
  const cyOff = (b.minY + b.maxY) / 2;
  const mProp = p.massKg ?? 5.0;
  const muProp = spec.propFriction ?? 0.45;
  const mChar = balance.bodyMassKg * c.scale;
  const muChar = surf.friction ?? 0.85;
  const fEff = Math.min(spec.forceN, mChar * g * muChar);

  const world = new RAPIER.World({ x: 0, y: -g });
  world.integrationParameters.numSolverIterations = INTERACT_SOLVER_ITERS;
  const dt = 1 / (fps * SUBSTEPS);
  world.integrationParameters.dt = dt;

  const { wallHandles } = addStaticEnvironment(world, film, [surf], plane, ppm);

  const initX = p.x + cxOff;
  const initY = Math.max(terrainOf(surf).height(p.x) + hh, p.y + cyOff);
  const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
    .setTranslation(initX / ppm, initY / ppm)
    .setCcdEnabled(true)
    .setCanSleep(false)
    .lockRotations()
    .setLinearDamping(0.06);
  const body = world.createRigidBody(bodyDesc);
  const colDesc = RAPIER.ColliderDesc.cuboid(hw / ppm, hh / ppm)
    .setMass(mProp)
    .setFriction(muProp)
    .setRestitution(0);
  const propCol = world.createCollider(colDesc, body);

  // Chặn người lùi đụng tường khi kéo (pull).
  const rearWallLimit = (() => {
    const relevant = (film.data.stage.obstacles ?? []).filter((o) => (o.plane ?? 'main') === plane && o.y0 < preChar.root[1] + 80 * c.scale && o.y1 > surf.y + 10);
    if (dir < 0) {
      const leftWalls = relevant.filter((o) => o.x1 <= preChar.root[0] - 25 * c.scale);
      return leftWalls.length ? Math.max(...leftWalls.map((o) => o.x1)) + 35 * c.scale : surf.x0 + 35 * c.scale;
    }
    const rightWalls = relevant.filter((o) => o.x0 >= preChar.root[0] + 25 * c.scale);
    return rightWalls.length ? Math.min(...rightWalls.map((o) => o.x0)) - 35 * c.scale : surf.x1 - 35 * c.scale;
  })();

  const propPoses: (PropFramePose | undefined)[] = new Array(N);
  const charXs = new Array<number>(N).fill(preChar.root[0]);
  let blockedByWall = false;
  let blockedFrame = -1;
  const rampF = Math.min(8, Math.max(4, Math.floor(spec.durationFrames / 4)));
  // Đường cong lực–vận tốc cơ sinh học (Hill): vận tốc đẩy tối đa tỷ lệ theo √(g·L_world) để người không bao giờ
  // đẩy vật nhẹ nhanh quá tốc độ bước chân sinh lý của chính mình.
  const legWorldM = (legL * c.scale) / ppm;
  const vMaxPushM = Math.max(0.7, 0.36 * Math.sqrt(g * legWorldM));

  try {
    for (let fr = spec.start; fr < N; fr++) {
      const active = fr < endFrame;
      let env = 0;
      if (active) {
        const uIn = smooth01((fr - spec.start + 1) / rampF);
        const uOut = smooth01((endFrame - fr) / rampF);
        env = Math.min(uIn, uOut);
      }
      let hitWallNow = false;
      for (let sub = 0; sub < SUBSTEPS; sub++) {
        // Nếu kéo mà người đã chạm tường/mép phía sau → ngừng lực kéo.
        const curPropX = body.translation().x * ppm - cxOff;
        const curCharX = preChar.root[0] + (curPropX - p.x);
        const charBlocked = spec.type === 'pull' && ((dir < 0 && curCharX <= rearWallLimit) || (dir > 0 && curCharX >= rearWallLimit));
        body.resetForces(true);
        if (active && !charBlocked && env > 0) {
          const vAlong = body.linvel().x * dir;
          const hill = clamp(1 - Math.max(0, vAlong) / vMaxPushM, 0, 1);
          body.addForce({ x: dir * fEff * env * hill, y: 0 }, true);
        }
        world.step();
        if (active) {
          for (const wh of wallHandles) {
            const wc = world.getCollider(wh);
            if (!wc) continue;
            world.contactPair(propCol, wc, (m) => {
              for (let k = 0; k < m.numContacts(); k++) {
                if (m.contactImpulse(k) > 1e-4) hitWallNow = true;
              }
            });
          }
        }
      }
      const tr = body.translation();
      const lv = body.linvel();
      const px = tr.x * ppm - cxOff;
      const py = tr.y * ppm - cyOff;
      const vx = lv.x * ppm;
      const vy = lv.y * ppm;
      propPoses[fr] = { frame: fr, x: px, y: py, angle: p.rotation, vx, vy };
      if (hitWallNow && Math.abs(vx) < 4) {
        blockedByWall = true;
        if (blockedFrame < 0) blockedFrame = fr;
      }
      if (active) {
        const nextCharX = preChar.root[0] + (px - p.x);
        charXs[fr] = dir < 0 ? Math.max(rearWallLimit, nextCharX) : Math.min(rearWallLimit, nextCharX);
      } else {
        charXs[fr] = charXs[fr - 1]!;
      }
    }
  } finally {
    world.free();
  }

  // Sinh bước chân khóa sàn từ quỹ đạo charXs.
  const steps = synthesizeSteps(charXs, spec.start, [legs[0]!.restSole[0], legs[1]!.restSole[0]], faceSign, c.scale, legL, rig.data.gait?.liftRatio ?? 0.14);

  // Xây dựng ghi đè nhân vật: lean (pushBones) + bước chân + với tay bám cạnh đạo cụ.
  const charOverrides: (CharFrameOverride | undefined)[] = new Array(N);
  const forceNorm = clamp(spec.forceN / maxForce, 0.2, 1);
  const leanSign = spec.type === 'push' ? 1 : -0.85;
  const handMode = spec.hand ?? 'l';
  const contacts = handMode === 'both' ? ['grip.l', 'grip.r'] : [handMode === 'r' ? 'grip.r' : 'grip.l'];
  const reachRampF = Math.min(12, Math.max(8, Math.floor(spec.durationFrames / 3)));
  const settleAfter = 12;

  for (let fr = spec.start; fr < N; fr++) {
    const pp = propPoses[fr]!;
    let env = 0;
    if (fr < endFrame) {
      env = Math.min(smooth01((fr - spec.start + 1) / rampF), smooth01((endFrame - fr) / rampF));
    } else if (fr < endFrame + settleAfter) {
      env = 0;
    }
    const boneOffsets = new Map<string, number>();
    if (env > 1e-6) {
      for (const pb of balance.pushBones) {
        boneOffsets.set(pb.bone, pb.deg * leanSign * forceNorm * env);
      }
    }
    const handTargets: { contact: string; world: V2; weight: number }[] = [];
    if (fr < endFrame + settleAfter) {
      const reachW = fr < endFrame
        ? smooth01((fr - spec.start + 1) / reachRampF)
        : 1 - smooth01((fr - endFrame + 1) / settleAfter);
      if (reachW > 1e-4) {
        const edgeX = pp.x + cxOff - faceSign * hw;
        const contactY = clamp(pp.y + cyOff + hh * 0.15, surf.y + 45 * c.scale, preChar.root[1] + 55 * c.scale);
        for (let k = 0; k < contacts.length; k++) {
          const ct = contacts[k]!;
          if (!rig.data.contacts[ct]) continue;
          const yOff = contacts.length === 2 ? (k === 0 ? 12 : -12) * c.scale : 0;
          handTargets.push({ contact: ct, world: [edgeX, contactY + yOff], weight: reachW });
        }
      }
    }
    const squatEnv = fr < endFrame
      ? smooth01((fr - spec.start + 1) / reachRampF)
      : 1 - smooth01((fr - endFrame + 1) / settleAfter);
    charOverrides[fr] = {
      mode: spec.type,
      rootX: charXs[fr]!,
      fx: faceSign,
      boneOffsets,
      squatArt: 0.035 * legL * squatEnv,
      feet: steps[fr],
      handTargets,
    };
  }

  const endPropX = propPoses[N - 1]?.x ?? p.x;
  const endCharX = charXs[N - 1] ?? preChar.root[0];
  return {
    id: spec.id,
    type: spec.type,
    prop: p.id,
    character: c.id,
    propPoses,
    charOverrides,
    push: {
      start: spec.start,
      end: endFrame,
      direction: dir,
      forceN: spec.forceN,
      propMassKg: mProp,
      displacementPx: endPropX - p.x,
      charDisplacementPx: endCharX - preChar.root[0],
      blockedByWall,
      blockedFrame,
    },
  };
}

/** Mô phỏng ngã đa đoạn Rapier có khớp RevoluteJoint + bone.limits, chống xuyên sàn và đạt tư thế nghỉ. */
function simulateArticulatedFall(
  film: Film,
  ci: number,
  impactFrame: number,
  preState: ReturnType<typeof characterState>,
  surf: SurfaceData,
  plane: string,
  vx0Px: number,
  impactDir: 1 | -1,
  impactHeightRatio: number,
  impulseNs: number,
): {
  frames: Map<number, { root: V2; angles: Map<string, number> }>;
  minFloorClearancePx: number;
  maxPoseCorrectionPx: number;
  maxPoseErrorPx: number;
  restFrame: number;
} {
  const N = film.data.output.durationFrames;
  const fps = film.data.output.fps;
  const g = film.data.world?.gravity ?? 9.81;
  const ppm = film.data.world?.pxPerMeter ?? 140;
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const pack = film.packs.get(c.pack)!;
  const balance = rig.data.balance!;
  const mat = balance.fall;
  const sign = preState.fx >= 0 ? 1 : -1;

  // Giới hạn khớp khi ngã = bone.limits ∩ ràng buộc gập một chiều của các chuỗi rig.ik khai báo trong balance.fall.oneWayChains:
  // xương `lower` gập về phía −bend (cùng quy ước IK), duỗi ngược tối đa hyperextensionDeg. Luôn chứa góc tại frame va
  // (không giật khớp lúc chuyển điều khiển).
  const fallLimits = new Map<string, { min: number; max: number }>();
  for (const b of rig.order) fallLimits.set(b.id, { min: b.limits.min, max: b.limits.max });
  for (const chName of mat.oneWayChains) {
    const ch = rig.data.ik![chName]!;
    const lim = fallLimits.get(ch.lower)!;
    const a0 = preState.angles.get(ch.lower)!;
    if (ch.bend > 0) lim.max = Math.max(a0, Math.min(lim.max, mat.hyperextensionDeg));
    else lim.min = Math.min(a0, Math.max(lim.min, -mat.hyperextensionDeg));
  }

  const world = new RAPIER.World({ x: 0, y: -g });
  world.integrationParameters.numSolverIterations = FALL_SOLVER_ITERS;
  const dt = 1 / (fps * SUBSTEPS);
  world.integrationParameters.dt = dt;

  // Nhóm va chạm: sàn/tường = group 0x0001 (mask 0xFFFF); mọi đốt xương nhân vật = group 0x0002 (chỉ va với 0x0001, không tự kẹt lẫn nhau).
  const ENV_GROUP = (0x0001 << 16) | 0xffff;
  const LIMB_GROUP = (0x0002 << 16) | 0x0001;
  const surfaces = film.data.stage.surfaces.filter((s) => (s.plane ?? 'main') === plane);
  addStaticEnvironment(world, film, surfaces, plane, ppm, ENV_GROUP);

  const pose0: PoseInput = {
    angle: (b) => preState.angles.get(b)!,
    variant: (b) => preState.variants.get(b) ?? 'default',
  };
  const parts0 = forwardKinematics(rig, pack, c.character, pose0);
  const partMap = new Map(parts0.map((pt) => [pt.bone, pt]));

  const allowedSet = balance.fallBones ? new Set(balance.fallBones) : null;
  const bodies = new Map<string, ReturnType<typeof world.createRigidBody>>();
  /** Bao lồi nét vẽ SVG thật của từng đốt, trong khung xương (px thế giới, đã lật gương sign và nhân scale). */
  const boneHullLocal = new Map<string, V2[]>();

  // Khối lượng phân bổ theo diện tích hình art của từng đốt, tổng = bodyMassKg * scale.
  const totalMass = balance.bodyMassKg * c.scale;
  const areas = new Map<string, number>();
  let areaSum = 0;
  for (const b of rig.order) {
    if (allowedSet && b.parent !== null && !allowedSet.has(b.id)) continue;
    const pt = partMap.get(b.id)!;
    const ar = Math.max(100, pt.asset.width * pt.asset.height * c.scale * c.scale);
    areas.set(b.id, ar);
    areaSum += ar;
  }

  // Vận tốc góc khởi tạo theo mô-men va chạm thực: ngã bật tự nhiên sang tư thế nằm (~±85°), không lộn nhào trồng cây chuối.
  const lever = clamp(impactHeightRatio - 0.35, -0.25, 0.65);
  const mChar = totalMass;
  const omega0 = -impactDir * clamp((impulseNs / Math.max(15, mChar * 2.4)) * (0.65 + lever), 0.75, 2.05);
  const vx0M = clamp(vx0Px / ppm, -3.5, 3.5);
  const minY0 = Math.min(...parts0.map((pt) => preState.root[1] + pt.pos[1] * c.scale));
  const maxY0 = Math.max(...parts0.map((pt) => preState.root[1] + pt.pos[1] * c.scale));

  for (const b of rig.order) {
    if (allowedSet && b.parent !== null && !allowedSet.has(b.id)) continue;
    if (b.parent !== null && !bodies.has(b.parent)) continue;
    const pt = partMap.get(b.id)!;
    const wx = preState.root[0] + preState.fx * pt.pos[0] * c.scale;
    const wy = preState.root[1] + pt.pos[1] * c.scale;
    const hFrac = clamp((wy - minY0) / Math.max(1, maxY0 - minY0), 0, 1);
    const wAngRad = (sign * pt.angle) * DEG;
    // Collider = bao lồi đường nét SVG thật của đốt (không dùng khung chữ nhật art: lề trong suốt và bàn tay/đầu
    // phóng đại sẽ kê thân lơ lửng khi nằm). Cùng cơ chế đường bao thật với đạo cụ (Đợt 4).
    const hull = boneOutlineHull(pt.asset).map((q) => {
      const l = artToLocal(q, pt.asset.pivot);
      return [sign * l[0] * c.scale, l[1] * c.scale] as V2;
    });
    if (hull.length < 3) fail('PHYSICS_COLLIDER', `${c.id}.${b.id}`, `asset "${pt.asset.id}" outline has no area`);
    boneHullLocal.set(b.id, hull);

    const mass = Math.max(0.4, totalMass * ((areas.get(b.id) ?? 100) / Math.max(1, areaSum)));
    const rbDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(wx / ppm, wy / ppm)
      .setRotation(wAngRad)
      .setLinvel(vx0M * (0.35 + 0.85 * hFrac), 0.08 * Math.abs(vx0M))
      .setAngvel(omega0)
      .setLinearDamping(mat.linearDamping)
      .setAngularDamping(mat.angularDamping)
      .setCcdEnabled(true)
      .setCanSleep(false);
    const rb = world.createRigidBody(rbDesc);
    const hullDesc = RAPIER.ColliderDesc.convexHull(new Float32Array(hull.flatMap((q) => [q[0] / ppm, q[1] / ppm])));
    if (!hullDesc) fail('PHYSICS_COLLIDER', `${c.id}.${b.id}`, `asset "${pt.asset.id}" outline hull is degenerate`);
    const col = hullDesc
      .setMass(mass)
      .setFriction(mat.friction)
      .setRestitution(mat.restitution)
      .setCollisionGroups(LIMB_GROUP);
    world.createCollider(col, rb);
    bodies.set(b.id, rb);

    if (b.parent !== null && b.attach !== null) {
      const parentRb = bodies.get(b.parent)!;
      const parentPt = partMap.get(b.parent)!;
      const attArt = artToLocal(parentPt.asset.anchors[b.attach]!, parentPt.asset.pivot);
      const ax = (sign * attArt[0] * c.scale) / ppm;
      const ay = (attArt[1] * c.scale) / ppm;
      const jData = RAPIER.JointData.revolute({ x: ax, y: ay }, { x: 0, y: 0 });
      const lim = fallLimits.get(b.id)!;
      const loDeg = sign >= 0 ? lim.min : -lim.max;
      const hiDeg = sign >= 0 ? lim.max : -lim.min;
      // rapier2d 0.21: gán JointData.limitsEnabled/limits KHÔNG được áp vào khớp (limitsEnabled() = false) →
      // phải đặt giới hạn trên chính RevoluteImpulseJoint, nếu không ragdoll xoay tự do và pose vẽ (đã kẹp) lệch pose vật lý.
      const joint = world.createImpulseJoint(jData, parentRb, rb, true) as InstanceType<typeof RAPIER.RevoluteImpulseJoint>;
      joint.setLimits(loDeg * DEG, hiDeg * DEG);
      if (!joint.limitsEnabled()) fail('PHYSICS_JOINT_LIMITS', `rig ${rig.data.id} bone ${b.id}`, 'revolute joint limits were not applied');
      if (mat.jointDampingPerKg > 0) joint.configureMotorVelocity(0, mat.jointDampingPerKg * mass);
    }
  }

  const frames = new Map<number, { root: V2; angles: Map<string, number> }>();
  const rootId = rig.order[0]!.id;
  const grounds = surfaces.map((s) => terrainOf(s));
  let minFloorClearancePx = Infinity;
  let maxPoseCorrectionPx = 0;
  let maxPoseErrorPx = 0;
  let calmFrames = 0;
  let restFrame = -1;

  // Frame impactFrame: giữ chính xác tư thế FK preState (liên tục vị trí 0 px lúc chuyển điều khiển!).
  frames.set(impactFrame, { root: [preState.root[0], preState.root[1]], angles: new Map(preState.angles) });

  try {
    for (let fr = impactFrame + 1; fr < N; fr++) {
      for (let sub = 0; sub < SUBSTEPS; sub++) world.step();
      const rootRb = bodies.get(rootId)!;
      const rtr = rootRb.translation();
      const rootWorld: [number, number] = [rtr.x * ppm, rtr.y * ppm];
      const worldDeg = new Map<string, number>();
      const localAngles = new Map<string, number>();
      let maxSpeed = 0;

      for (const b of rig.order) {
        const rb = bodies.get(b.id);
        if (!rb) {
          localAngles.set(b.id, preState.angles.get(b.id)!);
          continue;
        }
        const lv = rb.linvel();
        maxSpeed = Math.max(maxSpeed, Math.hypot(lv.x * ppm, lv.y * ppm), Math.abs(rb.angvel() * RAD));
        const wDeg = rb.rotation() * RAD;
        worldDeg.set(b.id, wDeg);
        if (b.parent === null) {
          // Xương gốc là hướng cả cơ thể trong thế giới khi ngã tự do (−180..180°); chỉ các khớp con mới bị ràng buộc giải phẫu.
          localAngles.set(b.id, wrapDeg(sign * wDeg));
        } else {
          const pDeg = worldDeg.get(b.parent)!;
          const relWorld = wrapDeg(wDeg - pDeg);
          const rawLocal = sign * relWorld;
          const lim = fallLimits.get(b.id)!;
          localAngles.set(b.id, clamp(rawLocal, lim.min, lim.max));
        }
      }

      // Kiểm chống xuyên sàn trên mọi đỉnh bao lồi của từng đốt (đúng hình collider) sau bước mô phỏng.
      const fk = forwardKinematics(rig, pack, c.character, {
        angle: (b) => localAngles.get(b)!,
        variant: (b) => preState.variants.get(b) ?? 'default',
      });
      for (const pt of fk) {
        const rb = bodies.get(pt.bone);
        if (!rb) continue;
        const t = rb.translation();
        const e = Math.hypot(rootWorld[0] + preState.fx * pt.pos[0] * c.scale - t.x * ppm, rootWorld[1] + pt.pos[1] * c.scale - t.y * ppm);
        if (e > maxPoseErrorPx) maxPoseErrorPx = e;
      }
      // Đúng hình học collider môi trường: một đỉnh chỉ bị ràng buộc khi nằm trên một mặt đỡ THẬT của mặt phẳng (trong
      // [x0, x1] của mặt đó) và không sâu hơn tấm SLAB_PX; đỉnh lơ lửng trên khe / ngoài mép không có sàn bên dưới.
      let frameClear = Infinity;
      for (const pt of fk) {
        const hullPts = boneHullLocal.get(pt.bone);
        if (!hullPts) continue;
        const px = rootWorld[0] + preState.fx * pt.pos[0] * c.scale;
        const py = rootWorld[1] + pt.pos[1] * c.scale;
        const wAng = sign * pt.angle;
        for (const q of hullPts) {
          const r = rotate(q, wAng);
          const wy = py + r[1];
          const wx = px + r[0];
          for (const G of grounds) {
            if (wx < G.x0 || wx > G.x1) continue;
            const clr = wy - G.height(wx);
            if (clr > -SLAB_PX && clr < frameClear) frameClear = clr;
          }
        }
      }
      // Nếu khớp giới hạn kẹp làm một đầu chi tụt nhẹ < 0 px → nâng rootWorld.y đúng phần bù để đảm bảo tuyệt đối không xuyên sàn.
      if (frameClear < 0) {
        rootWorld[1] -= frameClear;
        maxPoseCorrectionPx = Math.max(maxPoseCorrectionPx, -frameClear);
        minFloorClearancePx = Math.min(minFloorClearancePx, 0);
      } else if (Number.isFinite(frameClear)) {
        minFloorClearancePx = Math.min(minFloorClearancePx, frameClear);
      }

      if (maxSpeed < 12) calmFrames++;
      else calmFrames = 0;
      if (restFrame < 0 && calmFrames >= 8) restFrame = fr;

      frames.set(fr, { root: rootWorld, angles: localAngles });
    }
  } finally {
    world.free();
  }

  return {
    frames,
    minFloorClearancePx: Number.isFinite(minFloorClearancePx) ? minFloorClearancePx : 0,
    maxPoseCorrectionPx,
    maxPoseErrorPx,
    restFrame,
  };
}

/** Mô phỏng va chạm đạo cụ bay vào nhân vật: lướt qua lớp khác / trụ vững / bước bù / ngã đa đoạn Rapier. */
/**
 * Thử chuyển động do một tương tác ĐỊNH sinh cho nhân vật ci: tạm ghi override ứng viên vào thế giới đang dựng (các
 * tương tác trước đã có), tính tư thế thật bằng characterState trên [from, to) và kiểm bone.limits + maxDegPerFrame — đúng
 * phép kiểm của validator. Trả mô tả lỗi đầu tiên ('' nếu khả thi). Luôn khôi phục thế giới (hàm thuần với bên ngoài).
 */
function probeCharacterMotion(film: Film, ci: number, ov: (CharFrameOverride | undefined)[], from: number, to: number): string {
  const world = cache.get(film)!;
  const before = world.charByFrame.get(ci);
  const merged = before ? [...before] : new Array<CharFrameOverride | undefined>(ov.length);
  for (let fr = 0; fr < ov.length; fr++) if (ov[fr]) merged[fr] = ov[fr];
  world.charByFrame.set(ci, merged);
  const rig = film.rigs.get(film.data.characters[ci]!.pack)!;
  try {
    let prev: Map<string, number> | undefined;
    for (let fr = Math.max(0, from); fr < to; fr++) {
      const angles = characterState(film, ci, fr).angles;
      for (const b of rig.order) {
        const a = angles.get(b.id)!;
        if (a < b.limits.min - 1e-9 || a > b.limits.max + 1e-9) return `${b.id} = ${a.toFixed(2)}° outside [${b.limits.min}, ${b.limits.max}] at frame ${fr}`;
        const d = prev ? Math.abs(a - prev.get(b.id)!) : 0;
        if (d > b.maxDegPerFrame + 1e-9) return `${b.id} turns ${d.toFixed(2)}°/frame > ${b.maxDegPerFrame} at frame ${fr}`;
      }
      prev = angles;
    }
    return '';
  } catch (e) {
    if (e instanceof StudioError) return `${e.code} at ${e.path}: ${e.detail}`;
    throw e;
  } finally {
    if (before) world.charByFrame.set(ci, before);
    else world.charByFrame.delete(ci);
  }
}

function simulateImpact(film: Film, spec: ImpactSpec, ci: number): InteractionBake {
  const N = film.data.output.durationFrames;
  const fps = film.data.output.fps;
  const g = film.data.world?.gravity ?? 9.81;
  const ppm = film.data.world?.pxPerMeter ?? 140;
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const pack = film.packs.get(c.pack)!;
  const balance = rig.data.balance;
  if (!balance) fail('INTERACTION_UNSUPPORTED', `film.interactions(${spec.id})`, `rig "${rig.data.id}" lacks rig.balance`);

  const p = film.data.props.find((x) => x.id === spec.prop)!;
  const ontoSurf = film.data.stage.surfaces.find((s) => s.id === spec.onto)!;
  const preFrame = Math.max(0, spec.launchFrame - 1);
  const preChar = characterState(film, ci, preFrame, undefined, true);
  const charSurfId = preChar.walk.surfaceId ?? c.on;
  const charSurf = film.data.stage.surfaces.find((s) => s.id === charSurfId)!;
  const charPlane = charSurf.plane ?? 'main';
  const projPlane = spec.plane ?? ontoSurf.plane ?? 'main';
  const samePlane = charPlane === projPlane;

  // Khung bao đứng của nhân vật tại frame launchFrame (suy trực tiếp từ FK & art — không hardcode số đo).
  const fk0 = forwardKinematics(rig, pack, c.character, {
    angle: (b) => preChar.angles.get(b)!,
    variant: (b) => preChar.variants.get(b) ?? 'default',
  });
  const sign = preChar.fx >= 0 ? 1 : -1;
  let cMinX = Infinity, cMaxX = -Infinity, cMinY = Infinity, cMaxY = -Infinity;
  for (const pt of fk0) {
    const px = preChar.root[0] + preChar.fx * pt.pos[0] * c.scale;
    const py = preChar.root[1] + pt.pos[1] * c.scale;
    const wAng = sign * pt.angle;
    const a = pt.asset;
    for (const q of [[0, 0], [a.width, 0], [a.width, a.height], [0, a.height]] as V2[]) {
      const l = artToLocal(q, a.pivot);
      const r = rotate([sign * l[0] * c.scale, l[1] * c.scale], wAng);
      const wx = px + r[0], wy = py + r[1];
      if (wx < cMinX) cMinX = wx;
      if (wx > cMaxX) cMaxX = wx;
      if (wy < cMinY) cMinY = wy;
      if (wy > cMaxY) cMaxY = wy;
    }
  }
  // Thu gọn nhẹ hộp đại diện thân (bỏ tay vung thừa ngang).
  const bodyCenterX = preChar.root[0];
  const bodyHw = clamp((cMaxX - cMinX) * 0.28, 18 * c.scale, 55 * c.scale);
  const bodyHh = Math.max(30 * c.scale, (cMaxY - cMinY) * 0.48);
  const bodyCenterY = cMinY + bodyHh;

  const world = new RAPIER.World({ x: 0, y: -g });
  world.integrationParameters.numSolverIterations = INTERACT_SOLVER_ITERS;
  const dt = 1 / (fps * SUBSTEPS);
  world.integrationParameters.dt = dt;

  const envSurfaces = samePlane && charSurf.id !== ontoSurf.id ? [ontoSurf, charSurf] : [ontoSurf];
  addStaticEnvironment(world, film, envSurfaces, projPlane, ppm);

  // Thân đạo cụ bay trong Rapier.
  const b = propLocalBounds(film, p.id, 0);
  const phw = Math.max(4, (b.maxX - b.minX) / 2);
  const phh = Math.max(4, (b.maxY - b.minY) / 2);
  const pcx = (b.minX + b.maxX) / 2;
  const pcy = (b.minY + b.maxY) / 2;
  const off0 = rotate([pcx, pcy], p.rotation);
  const projBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic()
      .setTranslation((p.x + off0[0]) / ppm, (p.y + off0[1]) / ppm)
      .setRotation(p.rotation * DEG)
      .setLinvel(spec.velocity[0] / ppm, spec.velocity[1] / ppm)
      .setAngvel((spec.angularVel ?? 0) * DEG)
      .setCcdEnabled(true)
      .setCanSleep(false),
  );
  const colDesc = RAPIER.ColliderDesc.cuboid(phw / ppm, phh / ppm)
    .setFriction(spec.body.friction)
    .setRestitution(spec.body.restitution);
  if (spec.body.massKg !== undefined) colDesc.setMass(spec.body.massKg);
  else colDesc.setDensity(spec.body.density ?? 1.5);
  const projCol = world.createCollider(colDesc, projBody);

  const mChar = balance.bodyMassKg * c.scale;
  let proxyBody: ReturnType<typeof world.createRigidBody> | null = null;
  let proxyCol: ReturnType<typeof world.createCollider> | null = null;
  if (samePlane) {
    proxyBody = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(bodyCenterX / ppm, bodyCenterY / ppm)
        .setGravityScale(0)
        .lockRotations()
        .setCcdEnabled(true)
        .setCanSleep(false),
    );
    proxyCol = world.createCollider(
      RAPIER.ColliderDesc.cuboid(bodyHw / ppm, bodyHh / ppm)
        .setMass(mChar)
        .setFriction(0.5)
        .setRestitution(spec.body.restitution),
      proxyBody,
    );
  }

  const propPoses: (PropFramePose | undefined)[] = new Array(N);
  let impactFrame = -1;
  let impactSubstep = -1;
  let impactPoint: V2 | null = null;
  let impulseNs = 0;
  let impactDir: 1 | -1 = spec.velocity[0] >= 0 ? 1 : -1;
  let impactHeightRatio = 0.55;
  let transitionVxPx = 0;

  try {
    for (let fr = spec.launchFrame; fr < N; fr++) {
      for (let sub = 0; sub < SUBSTEPS; sub++) {
        world.step();
        if (samePlane && proxyBody && proxyCol && impactFrame < 0) {
          let hitImpulse = 0;
          world.contactPair(projCol, proxyCol, (m) => {
            for (let k = 0; k < m.numContacts(); k++) {
              hitImpulse += m.contactImpulse(k);
            }
          });
          const pvx = proxyBody.linvel().x;
          const pvy = proxyBody.linvel().y;
          const momNs = Math.hypot(pvx * mChar, pvy * mChar);
          if (hitImpulse > 1e-3 || momNs > 0.5) {
            impactFrame = fr;
            impactSubstep = sub + 1;
            const pt = projBody.translation();
            const ix = pt.x * ppm;
            const iy = pt.y * ppm;
            impactPoint = [ix, iy];
            impulseNs = Math.max(hitImpulse, momNs);
            impactDir = (Math.abs(pvx) > 1e-4 ? Math.sign(pvx) : Math.sign(spec.velocity[0]) || 1) as 1 | -1;
            impactHeightRatio = clamp((iy - cMinY) / Math.max(1, cMaxY - cMinY), 0, 1);
            transitionVxPx = pvx * ppm;
            // Sau cú truyền xung lực đầu, gỡ collider proxy để đạo cụ rơi tự nhiên xuống mặt đỡ `onto` mà không dính kẹt.
            world.removeRigidBody(proxyBody);
            proxyBody = null;
            proxyCol = null;
          }
        }
      }
      const tr = projBody.translation();
      const ang = projBody.rotation() * RAD;
      const off = rotate([pcx, pcy], ang);
      const lv = projBody.linvel();
      propPoses[fr] = {
        frame: fr,
        x: tr.x * ppm - off[0],
        y: tr.y * ppm - off[1],
        angle: ang,
        vx: lv.x * ppm,
        vy: lv.y * ppm,
      };
    }
  } finally {
    world.free();
  }

  const charOverrides: (CharFrameOverride | undefined)[] = new Array(N);
  let reaction: 'none' | 'brace' | 'recover' | 'fall' = 'none';
  let recoverySteps = 0;
  let recoveryDisplacementPx = 0;
  let recoveryRejected = '';
  let recoverOverrides: (CharFrameOverride | undefined)[] | null = null;
  let minFloorClearancePx = 0;
  let maxPoseCorrectionPx = 0;
  let maxPoseErrorPx = 0;
  let fallRestFrame = -1;

  if (impactFrame >= 0) {
    const legs = legsOf(rig, pack, c.character);
    const legL = legs[0]!.L;
    const T = terrainOf(charSurf);
    // Quyết định chế độ phản ứng từ xung lực + khả năng đặt chân hồi phục trên mặt đỡ.
    if (impulseNs <= balance.braceImpulseNs) {
      reaction = 'brace';
    } else if (impulseNs <= balance.recoverImpulseNs) {
      const frac = clamp((impulseNs - balance.braceImpulseNs) / Math.max(1, balance.recoverImpulseNs - balance.braceImpulseNs), 0.15, 1);
      recoverySteps = frac > 0.55 ? 2 : 1;
      const rawDisp = impactDir * clamp((0.42 + 0.72 * frac) * balance.recoveryStepRatio * legL * c.scale, 30 * c.scale, 1.3 * legL * c.scale);
      const destX = preChar.root[0] + rawDisp;
      const onSurface = destX >= T.x0 + 35 * c.scale && destX <= T.x1 - 35 * c.scale;
      const blocked = (film.data.stage.obstacles ?? []).some(
        (o) =>
          (o.plane ?? 'main') === charPlane &&
          o.y0 < preChar.root[1] + 60 * c.scale &&
          o.y1 > charSurf.y + 10 &&
          ((impactDir > 0 && o.x0 > preChar.root[0] && o.x0 < destX + 25 * c.scale) ||
            (impactDir < 0 && o.x1 < preChar.root[0] && o.x1 > destX - 25 * c.scale)),
      );
      if (onSurface && !blocked) {
        reaction = 'recover';
        recoveryDisplacementPx = rawDisp;
      } else {
        reaction = 'fall';
      }
    } else {
      reaction = 'fall';
    }

    const dirLocal = impactDir * sign; // +1 = đẩy về phía trước mặt nhân vật, −1 = đẩy ngược ra sau lưng

    if (reaction === 'recover') {
      // Bước bù vật lý: thân bắt đầu trôi đúng bằng vận tốc sau va v0 = J / m (liên tục vận tốc tại frame va) rồi
      // giảm tốc đều về 0 trên quãng D ⇒ T = 2D / v0 (không thời lượng cứng theo frame).
      const v0 = (impulseNs / (balance.bodyMassKg * c.scale)) * ppm;
      const D = Math.abs(recoveryDisplacementPx);
      const durF = Math.max(1, (2 * D / v0) * fps);
      const charXs = new Array<number>(N).fill(preChar.root[0]);
      for (let fr = impactFrame; fr < N; fr++) {
        const u = clamp((fr - impactFrame) / durF, 0, 1);
        charXs[fr] = preChar.root[0] + recoveryDisplacementPx * (1 - (1 - u) * (1 - u));
      }
      const steps = synthesizeSteps(charXs, impactFrame, [legs[0]!.restSole[0], legs[1]!.restSole[0]], sign, c.scale, legL, rig.data.gait?.liftRatio ?? 0.14);
      const tau = 0.3;
      const ov: (CharFrameOverride | undefined)[] = new Array(N);
      for (let fr = impactFrame; fr < N; fr++) {
        const t = (fr - impactFrame) / fps;
        const w = (t / tau) * Math.exp(1 - t / tau);
        const boneOffsets = new Map<string, number>();
        for (const rb of balance.recoilBones) {
          boneOffsets.set(rb.bone, -dirLocal * rb.deg * w);
        }
        ov[fr] = { mode: 'recover', rootX: charXs[fr]!, fx: sign, boneOffsets, feet: steps[fr] };
      }
      // "Khả năng đặt chân để hồi phục" (PLAN Đợt 5): thử tư thế thật của chính rig; không kịp bước ⇒ ngã.
      const fault = probeCharacterMotion(film, ci, ov, impactFrame - 1, Math.min(N, impactFrame + Math.ceil(durF) + fps));
      if (fault) {
        recoveryRejected = fault;
        reaction = 'fall';
        recoverySteps = 0;
        recoveryDisplacementPx = 0;
      } else {
        recoverOverrides = ov;
      }
    }

    if (reaction === 'brace') {
      const amp = clamp(impulseNs / balance.braceImpulseNs, 0.35, 1);
      const tau = 0.22; // đỉnh giật mượt ở 0.22 s rồi tắt dần
      for (let fr = impactFrame; fr < N; fr++) {
        const t = (fr - impactFrame) / fps;
        const w = (t / tau) * Math.exp(1 - t / tau);
        if (w < 1e-4 && fr > impactFrame + 4) continue;
        const boneOffsets = new Map<string, number>();
        for (const rb of balance.recoilBones) {
          boneOffsets.set(rb.bone, -dirLocal * rb.deg * 0.7 * amp * w);
        }
        charOverrides[fr] = { mode: 'brace', boneOffsets };
      }
    } else if (reaction === 'recover') {
      for (let fr = impactFrame; fr < N; fr++) charOverrides[fr] = recoverOverrides![fr];
    } else if (reaction === 'fall') {
      const preImpactState = characterState(film, ci, impactFrame, undefined, true);
      const fall = simulateArticulatedFall(
        film,
        ci,
        impactFrame,
        preImpactState,
        charSurf,
        charPlane,
        transitionVxPx,
        impactDir,
        impactHeightRatio,
        impulseNs,
      );
      minFloorClearancePx = fall.minFloorClearancePx;
      maxPoseCorrectionPx = fall.maxPoseCorrectionPx;
      maxPoseErrorPx = fall.maxPoseErrorPx;
      fallRestFrame = fall.restFrame;
      for (const [fr, pose] of fall.frames) {
        charOverrides[fr] = { mode: 'fall', fx: sign, ragdoll: pose };
      }
    }
  }

  return {
    id: spec.id,
    type: 'impact',
    prop: p.id,
    character: c.id,
    propPoses,
    charOverrides,
    impact: {
      samePlane,
      hit: impactFrame >= 0,
      impactFrame,
      impactSubstep,
      impactPoint,
      impulseNs,
      direction: impactDir,
      reaction,
      recoverySteps,
      recoveryDisplacementPx,
      recoveryRejected,
      minFloorClearancePx,
      maxPoseCorrectionPx,
      maxPoseErrorPx,
      fallRestFrame,
      transitionVxPx,
    },
  };
}

/** Bake toàn bộ danh sách `film.interactions` (1 lần mỗi Film, tất định). */
export function interactionWorld(film: Film): WorldResult {
  const hit = cache.get(film);
  if (hit) return hit;

  const bakes = new Map<string, InteractionBake>();
  const propByFrame = new Map<string, (PropFramePose | undefined)[]>();
  const charByFrame = new Map<number, (CharFrameOverride | undefined)[]>();
  const list = film.data.interactions ?? [];
  const res: WorldResult = { bakes, propByFrame, charByFrame };
  // Ghi nhớ sớm trước khi mô phỏng để mọi truy vấn không gây vòng lặp.
  cache.set(film, res);
  if (list.length === 0) return res;

  const N = film.data.output.durationFrames;
  const chars = new Map(film.data.characters.map((c, i) => [c.id, i]));
  const sorted = [...list].sort((a, b) => {
    const sa = a.type === 'impact' ? a.launchFrame : a.start;
    const sb = b.type === 'impact' ? b.launchFrame : b.start;
    return sa - sb || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });

  for (const spec of sorted) {
    const ci = chars.get(spec.type === 'impact' ? spec.target : spec.character)!;
    const bake = spec.type === 'impact' ? simulateImpact(film, spec, ci) : simulatePushPull(film, spec, ci);
    bakes.set(spec.id, bake);

    let pf = propByFrame.get(bake.prop);
    if (!pf) propByFrame.set(bake.prop, (pf = new Array(N)));
    for (let fr = 0; fr < N; fr++) if (bake.propPoses[fr]) pf[fr] = bake.propPoses[fr];

    let cf = charByFrame.get(ci);
    if (!cf) charByFrame.set(ci, (cf = new Array(N)));
    for (let fr = 0; fr < N; fr++) if (bake.charOverrides[fr]) cf[fr] = bake.charOverrides[fr];
  }
  return res;
}

export function interactionBake(film: Film, id: string): InteractionBake {
  const b = interactionWorld(film).bakes.get(id);
  if (!b) return fail('FILM_UNKNOWN_REF', `interaction ${id}`, 'no such interaction');
  return b;
}

export function interactionPropPose(film: Film, propId: string, frame: number): PropFramePose | undefined {
  if (!film.data.interactions?.length) return undefined;
  return interactionWorld(film).propByFrame.get(propId)?.[frame];
}

export function interactionCharState(film: Film, ci: number, frame: number): CharFrameOverride | undefined {
  if (!film.data.interactions?.length) return undefined;
  return interactionWorld(film).charByFrame.get(ci)?.[frame];
}

export function isRagdollFrame(film: Film, ci: number, frame: number): boolean {
  return interactionCharState(film, ci, frame)?.mode === 'fall';
}

export function isInteractionSpecValid(spec: InteractionSpec, film: Film['data']): void {
  const N = film.output.durationFrames;
  if (spec.type === 'impact') {
    if (spec.launchFrame >= N) fail('FILM_FRAME_RANGE', `film.interactions(${spec.id})`, `launchFrame ${spec.launchFrame} ≥ ${N}`);
  } else {
    if (spec.start + spec.durationFrames > N) {
      fail('FILM_FRAME_RANGE', `film.interactions(${spec.id})`, `ends at ${spec.start + spec.durationFrames} > ${N}`);
    }
  }
}
