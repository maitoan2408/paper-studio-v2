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
import { convexHull, distToFilledShape, polygonArea } from '../core/hull.ts';
import { svgOutlinePaths } from '../core/outline.ts';
import { artToLocal, rotate, type V2 } from '../core/space.ts';
import { ensureCcwTri, triangleArea, triangulateFilledElements, type Tri2 } from '../core/triangulate.ts';
import { terrainOf, type SurfaceData } from '../core/terrain.ts';
import { forwardKinematics, type PoseInput } from '../rig/pose.ts';
import { solveChain } from '../motion/ik.ts';
import { INTERACTION_SETTLE_FRAMES, pushControlEnd } from '../motion/handover.ts';
import type { Asset } from '../schema/art-pack.ts';
import type { Film, InteractionSpec, PushPullSpec, ImpactSpec } from '../schema/film.ts';
import { characterState, contactWorld, legsOf } from '../motion/character.ts';
import { assetSolidTrianglesArt, propBodyShapeArt, propOutlineArt, propSolidTrianglesArt } from '../motion/load.ts';
import { propAngle, propTimeline, segmentAt, segRest } from '../motion/props.ts';
import { RAPIER } from './rapier.ts';
import { dropPose, REST_SPEED_PX, SLAB_PX, SUBSTEPS, SUPPORT_MIN_NY } from './drop.ts';
import { intersects } from './hits.ts';

/** Sai số tay–điểm tiếp xúc tối đa (px thế giới) ở frame nhân vật truyền lực (phiếu A0, 02-12-2026). */
export const CONTACT_TOL_PX = 1;
/** Tốc độ bay tối đa có thể mô phỏng tin cậy trên lưới rời rạc 24 fps × 8 bước con (50 m/s = 180 km/h; vượt ngưỡng báo IMPACT_OVERSPEED). */
export const MAX_IMPACT_SPEED_MPS = 50;
/** Bước quét độ cao điểm tiếp xúc trên đường bao (px thế giới) và số ứng viên thử bằng pose thật. */
const CONTACT_SCAN_PX = 4;
const MAX_CONTACT_PROBES = 12;
/** Tỷ lệ tầm với dùng để lọc ứng viên (= vùng an toàn IK tay trong character.ts). */
const REACH_FRAC = 0.94;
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
  /** Có mặt đỡ / vật thể đỡ từ bên dưới ở bước con cuối của frame (không đi vào JSON bake để giữ SHA tương thích). */
  supported?: boolean;
}

export interface PropContactEvent {
  prop: string;
  dynamic: boolean;
  frame: number;
  substep: number;
  point: V2;
  impulseNs: number;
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
  /** Quỹ đạo của các đạo cụ khác cùng mặt phẳng bị va đẩy dây chuyền trong tương tác này (chỉ ghi khi thực sự dịch chuyển). */
  secondaryPropPoses?: Map<string, (PropFramePose | undefined)[]>;
  /** Các sự kiện tiếp xúc vật lý với đạo cụ khác cùng mặt phẳng (điểm va, frame, substep, xung lượng). */
  propContacts?: PropContactEvent[];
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
    /** Frame tay đạt điểm tiếp xúc thật trên vật (sai số ≤ CONTACT_TOL_PX) — lực của nhân vật chỉ bắt đầu từ đây. */
    attachFrame: number;
    /** Frame trả quyền điều khiển cho chuỗi di chuyển (hết lực + nhả tay) — A1. */
    controlEnd: number;
    /** Gốc x và hướng của nhân vật khi trả quyền (= `handover` mà dữ liệu phải khai báo nếu có di chuyển sau). */
    finalRootX: number;
    facing: 'left' | 'right';
    /** Điểm tiếp xúc trong khung pivot vật (px thế giới), theo từng tay. */
    contacts: { contact: string; local: V2 }[];
    /** Sai số tay–điểm tiếp xúc lớn nhất trên mọi frame có lực (px thế giới), đo trên pose thật. */
    maxContactErrorPx: number;
    /** Tư thế với tay đã chọn (rig.balance.pushReach): chùng gối (× chiều dài chân) và nghiêng thân (× pushBones). */
    posture: { squatRatio: number; leanScale: number };
  };
  /** Thông số chẩn đoán/kiểm thử (impact). */
  impact?: {
    samePlane: boolean;
    hit: boolean;
    impactFrame: number;
    impactSubstep: number;
    impactPoint: V2 | null;
    impulseNs: number;
    /** Độ biến thiên vận tốc tiếp xúc của vật phóng tại bước con va chạm (m/s, đã khử trọng lực g·dt). */
    contactDeltaVMps?: number;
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
    /** Frame trả quyền điều khiển sau brace/recover (hoặc N nếu ngã ragdoll). */
    controlEnd: number;
    /** Vị trí gốc X và hướng nhìn của nhân vật tại thời điểm trả quyền điều khiển. */
    finalRootX: number;
    facing: 'left' | 'right';
    /** Thông tin trượt mục tiêu khi `hit === false` và dữ liệu khai báo `allowMiss: true`. */
    miss?: {
      reason: string;
      blockedBy: string;
      blockerKind: 'prop' | 'surface' | 'obstacle' | 'none';
      blockedFrame: number;
      blockedPoint: V2;
      closestDistancePx: number;
    };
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

interface EnvColliderMeta {
  kind: 'surface' | 'obstacle';
  id: string;
}

/** Thêm mặt đỡ tĩnh (phẳng hoặc cong) và tường vật cản cùng mặt phẳng vào Rapier World. */
function addStaticEnvironment(
  world: InstanceType<typeof RAPIER.World>,
  film: Film,
  surfaces: SurfaceData[],
  plane: string,
  ppm: number,
  groups?: number,
): { wallHandles: Set<number>; envByHandle: Map<number, EnvColliderMeta> } {
  const wallHandles = new Set<number>();
  const envByHandle = new Map<number, EnvColliderMeta>();
  const added = new Set<string>();
  const sortedSurfaces = [...surfaces].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const s of sortedSurfaces) {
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
      const col = world.createCollider(desc);
      envByHandle.set(col.handle, { kind: 'surface', id: s.id });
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
        const col = world.createCollider(desc);
        envByHandle.set(col.handle, { kind: 'surface', id: s.id });
      }
    }
  }
  const sortedObstacles = [...(film.data.stage.obstacles ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const o of sortedObstacles) {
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
    envByHandle.set(col.handle, { kind: 'obstacle', id: o.id });
  }
  return { wallHandles, envByHandle };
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

/** Frame grip kế tiếp trên đạo cụ sau `startFrame` (thân tương tác kết thúc trước frame này để nhường quyền cho người cầm). */
function nextGripFrameOf(film: Film, propId: string, startFrame: number): number {
  const N = film.data.output.durationFrames;
  const tl = propTimeline(film).get(propId) ?? [];
  for (const seg of tl) {
    if (seg.from > startFrame && seg.holders.length > 0) return seg.from;
  }
  return N;
}

/** Kiểm tra collider có đang được đỡ từ bên dưới (ny ≥ SUPPORT_MIN_NY, xung lực > 0) sau bước giải Rapier. */
function isColliderSupported(
  world: InstanceType<typeof RAPIER.World>,
  col: ReturnType<InstanceType<typeof RAPIER.World>['createCollider']>,
): boolean {
  let supported = false;
  world.contactPairsWith(col, (other) => {
    world.contactPair(col, other, (m, flipped) => {
      const ny = (flipped ? 1 : -1) * m.normal().y;
      if (ny < SUPPORT_MIN_NY) return;
      for (let k = 0; k < m.numContacts(); k++) {
        if (m.contactImpulse(k) > 0) supported = true;
      }
    });
  });
  return supported;
}

/**
 * Truy xuất trạng thái khởi đầu thực tế `(pivot, angle, surface)` của đạo cụ ngay trước `startFrame` trên dòng thời gian thống nhất:
 *  - Nếu có tương tác trước đó trong cùng khoảng tự do: đọc từ `propByFrame[startFrame - 1]` (kiểm nằm yên nếu `requireRest`).
 *  - Nếu đang ở đoạn rơi tự do (`seg.drop`): đọc từ `dropPose(startFrame - 1)` (kiểm `state === 'rest'` nếu `requireRest`).
 *  - Nếu được đặt có kiểm soát (`seg.placed`) hoặc đứng yên từ đầu phim: đọc từ `segRest` + góc kế thừa `pickedAt` / `p.rotation`.
 */
type StageSurface = Film['data']['stage']['surfaces'][number];

function propInitialStateAt(
  film: Film,
  propId: string,
  startFrame: number,
  where: string,
  requireRest: boolean,
  fallbackSurf: StageSurface,
): { pivot: V2; angle: number; surface: StageSurface } {
  const p = film.data.props.find((x) => x.id === propId)!;
  const surfaces = film.data.stage.surfaces;
  const findSurfaceNear = (px: number, bottomY: number, preferredPlane?: string): StageSurface => {
    let best: StageSurface | undefined;
    let bestDist = Infinity;
    for (const s of surfaces) {
      if (preferredPlane && (s.plane ?? 'main') !== preferredPlane) continue;
      if (px < s.x0 - 1 || px > s.x1 + 1) continue;
      const gy = terrainOf(s).height(clamp(px, s.x0, s.x1));
      const d = Math.abs(bottomY - gy);
      if (d < bestDist) {
        bestDist = d;
        best = s;
      }
    }
    return best ?? fallbackSurf;
  };

  const segNow = segmentAt(film, propId, startFrame);
  if (segNow.holders.length > 0) {
    fail('INTERACTION_CONFLICT', `${where} frame ${startFrame}`, `prop "${propId}" is held at frame ${startFrame}`);
  }

  if (startFrame === 0 || (segNow.from === startFrame && !segNow.drop)) {
    const pivot = segRest(film, propId, segNow);
    const angle = segNow.pickedAt ? propAngle(film, propId, segNow.pickedAt.frame - 1) : p.rotation;
    const b0 = propLocalBounds(film, propId, angle);
    const surf = segNow.placed
      ? surfaces.find((s) => s.id === segNow.placed!.surface)!
      : p.on
        ? surfaces.find((s) => s.id === p.on)!
        : findSurfaceNear(pivot[0], pivot[1] + b0.minY);
    return { pivot, angle, surface: surf };
  }

  if (segNow.from === startFrame && segNow.drop) {
    if (requireRest) {
      fail('INTERACTION_PROP_MOVING', `${where} frame ${startFrame}`, `prop "${propId}" was just released into free fall at frame ${startFrame}`);
    }
    const dp = dropPose(film, segNow.drop, startFrame);
    const dSpec = film.data.physics.find((d) => d.id === segNow.drop)!;
    return { pivot: [dp.x, dp.y], angle: dp.angle, surface: surfaces.find((s) => s.id === dSpec.onto)! };
  }

  const pre = startFrame - 1;
  const prevIp = cache.get(film)?.propByFrame.get(propId)?.[pre];
  if (prevIp) {
    const speed = Math.hypot(prevIp.vx, prevIp.vy);
    if (requireRest && (speed > REST_SPEED_PX || prevIp.supported === false)) {
      fail(
        'INTERACTION_PROP_MOVING',
        `${where} frame ${pre}`,
        `prop "${propId}" is still moving before interaction (speed ${speed.toFixed(1)} px/s${prevIp.supported === false ? ', unsupported' : ''}); wait until it comes to rest`,
      );
    }
    const b = propLocalBounds(film, propId, prevIp.angle);
    return { pivot: [prevIp.x, prevIp.y], angle: prevIp.angle, surface: findSurfaceNear(prevIp.x, prevIp.y + b.minY, fallbackSurf.plane ?? 'main') };
  }

  if (segNow.drop) {
    const dp = dropPose(film, segNow.drop, pre);
    if (requireRest && (dp.state !== 'rest' || dp.supportedBy.length === 0)) {
      fail(
        'INTERACTION_PROP_MOVING',
        `${where} frame ${pre}`,
        `prop "${propId}" is ${dp.state} (speed ${Math.hypot(dp.vx, dp.vy).toFixed(1)} px/s) at frame ${pre}; wait until rest before interaction`,
      );
    }
    const supSurfId = dp.supportedBy.find((k) => k.startsWith('surface:'))?.slice('surface:'.length);
    const dSpec = film.data.physics.find((d) => d.id === segNow.drop)!;
    const surf = (supSurfId ? surfaces.find((s) => s.id === supSurfId) : undefined) ?? surfaces.find((s) => s.id === dSpec.onto)!;
    return { pivot: [dp.x, dp.y], angle: dp.angle, surface: surf };
  }

  const pivot = segRest(film, propId, segNow);
  const angle = segNow.pickedAt ? propAngle(film, propId, segNow.pickedAt.frame - 1) : p.rotation;
  const b0 = propLocalBounds(film, propId, angle);
  const surf = segNow.placed
    ? surfaces.find((s) => s.id === segNow.placed!.surface)!
    : p.on
      ? surfaces.find((s) => s.id === p.on)!
      : findSurfaceNear(pivot[0], pivot[1] + b0.minY);
  return { pivot, angle, surface: surf };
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
  const propAsset = film.assets.get(p.asset)!;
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

  const { pivot: initPivot, angle: initAngle, surface: propSurf } = propInitialStateAt(
    film,
    p.id,
    spec.start,
    `film.interactions(${spec.id})`,
    true,
    surf,
  );
  const propPlane = propSurf.plane ?? 'main';
  if (propPlane !== plane) {
    fail(
      'INTERACTION_CROSS_PLANE',
      `film.interactions(${spec.id})`,
      `${c.id} on plane "${plane}" ("${surf.id}") cannot ${spec.type} prop "${p.id}" on plane "${propPlane}" ("${propSurf.id}")`,
    );
  }
  const propSimEnd = nextGripFrameOf(film, p.id, spec.start);

  // Vùng chịu lực (hợp đồng tiếp xúc đẩy/kéo, cả anchor khai báo lẫn điểm chọn tự động): ĐA GIÁC THẬT, tô kín, của các phần tử SVG
  // thân chịu lực (propBodyShapeArt), đặt theo khung pivot của vật ở GÓC THỰC TẾ `initAngle`: artToLocal(pivot) → ×scale →
  // xoay initAngle (y lên, px thế giới). Điểm tay hợp lệ khi cách hình tô kín đó ≤ CONTACT_TOL_PX (0 nếu ở trong); lỗ thủng
  // và chỗ lõm của bao lồi KHÔNG là vật liệu. Điểm sai ⇒ dừng trước mọi mô phỏng/lực, không tự dời điểm.
  const toPropLocal = (q: V2): V2 => {
    const l = artToLocal(q, propAsset.pivot);
    return rotate([l[0] * p.scale, l[1] * p.scale], initAngle);
  };
  const body = propBodyShapeArt(film, p.id);
  const bodyShape = body.elements.map((sub) => sub.map((ring) => ring.map(toPropLocal)));
  const bodyShapePts = bodyShape.flat(2);
  const bodyLabel = body.indices.length === 1
    ? `SVG ring #${body.indices[0]} of ${propAsset.file} (filled, after pivot, scale ${p.scale}, rotation ${initAngle}°)`
    : `SVG paths [${body.indices.join(', ')}] of ${propAsset.file} (filled, after pivot, scale ${p.scale}, rotation ${initAngle}°)`;
  const inkGap = (loc: V2): number => distToFilledShape(loc, bodyShape);
  let anchorLocal: V2 | undefined;
  if (spec.contactAnchor !== undefined) {
    const an = propAsset.anchors[spec.contactAnchor];
    if (!an) fail('INTERACTION_CONTACT_ANCHOR', `film.interactions(${spec.id}).contactAnchor`, `asset "${propAsset.id}" has no anchor "${spec.contactAnchor}"`);
    anchorLocal = toPropLocal(an);
    const d = inkGap(anchorLocal);
    if (d > CONTACT_TOL_PX) {
      fail('INTERACTION_CONTACT_OFF_BODY', `film.interactions(${spec.id}).contactAnchor`, `anchor "${spec.contactAnchor}" of prop "${p.id}" (asset "${propAsset.id}") is ${d.toFixed(2)} px world from the load-bearing ink (${bodyLabel}); allowed ≤ ${CONTACT_TOL_PX} px — no force is applied, the anchor is not moved`);
    }
  }

  const legs = legsOf(rig, pack, c.character);
  const legL = legs[0]!.L;

  const faceSign: 1 | -1 = initPivot[0] >= preChar.root[0] ? 1 : -1;
  const dir: 1 | -1 = spec.direction ?? (spec.type === 'push' ? faceSign : (-faceSign as 1 | -1));
  const b = propLocalBounds(film, p.id, initAngle);
  const hw = Math.max(4, (b.maxX - b.minX) / 2);
  const hh = Math.max(4, (b.maxY - b.minY) / 2);
  const cxOff = (b.minX + b.maxX) / 2;
  const cyOff = (b.minY + b.maxY) / 2;
  const outlineHullBody = p.outlineCollider
    ? propOutlineArt(film, p.id).map((q) => {
        const loc = toPropLocal(q);
        return [(loc[0] - cxOff) / ppm, (loc[1] - cyOff) / ppm] as V2;
      })
    : null;
  if (outlineHullBody && polygonArea(outlineHullBody) * ppm * ppm < 1) {
    fail('PHYSICS_COLLIDER', `film.interactions(${spec.id})`, `prop "${p.id}" outline collider hull is degenerate`);
  }
  const mProp = p.massKg ?? 5.0;
  const muProp = spec.propFriction ?? 0.45;
  const mChar = balance.bodyMassKg * c.scale;
  const muChar = surf.friction ?? 0.85;
  const fEff = Math.min(spec.forceN, mChar * g * muChar);

  // Khung bao đứng của các nhân vật khác trên cùng mặt phẳng `plane` (chặn đẩy/kéo xuyên người).
  const otherCharBoxes: { cx: number; cy: number; hw: number; hh: number }[] = [];
  for (let oj = 0; oj < film.data.characters.length; oj++) {
    if (oj === ci || isRagdollFrame(film, oj, preFrame)) continue;
    const oc = film.data.characters[oj]!;
    const oState = characterState(film, oj, preFrame, undefined, true);
    const oSurfId = oState.walk.surfaceId ?? oc.on;
    const oSurf = film.data.stage.surfaces.find((s) => s.id === oSurfId)!;
    if ((oSurf.plane ?? 'main') !== plane) continue;
    if (Math.abs(oc.depth - p.depth) > 0.15 || Math.abs(oc.depth - c.depth) > 0.15) continue;
    const oRig = film.rigs.get(oc.pack)!;
    const oPack = film.packs.get(oc.pack)!;
    const oFk = forwardKinematics(oRig, oPack, oc.character, {
      angle: (bn) => oState.angles.get(bn)!,
      variant: (bn) => oState.variants.get(bn) ?? 'default',
    });
    const oSign = oState.fx >= 0 ? 1 : -1;
    let xLo = Infinity, xHi = -Infinity, yLo = Infinity, yHi = -Infinity;
    for (const pt of oFk) {
      const px0 = oState.root[0] + oState.fx * pt.pos[0] * oc.scale;
      const py0 = oState.root[1] + pt.pos[1] * oc.scale;
      const wAng = oSign * pt.angle;
      const a = pt.asset;
      for (const q of [[0, 0], [a.width, 0], [a.width, a.height], [0, a.height]] as V2[]) {
        const l = artToLocal(q, a.pivot);
        const r = rotate([oSign * l[0] * oc.scale, l[1] * oc.scale], wAng);
        const wx = px0 + r[0], wy = py0 + r[1];
        if (wx < xLo) xLo = wx;
        if (wx > xHi) xHi = wx;
        if (wy < yLo) yLo = wy;
        if (wy > yHi) yHi = wy;
      }
    }
    const oHw = clamp((xHi - xLo) * 0.28, 18 * oc.scale, 55 * oc.scale);
    const oHh = Math.max(30 * oc.scale, (yHi - yLo) * 0.48);
    otherCharBoxes.push({ cx: oState.root[0], cy: yLo + oHh, hw: oHw, hh: oHh });
  }

  // Các đạo cụ khác đang nằm trên cùng mặt phẳng `plane` và cùng lớp giấy `depth` (va đẩy dây chuyền A → B).
  interface OtherPropEntry {
    id: string;
    initPivot: V2;
    initAngle: number;
    propSurf: StageSurface;
    hw: number;
    hh: number;
    cxOff: number;
    cyOff: number;
    outlineHullBody: V2[] | null;
    massKg: number;
    simEnd: number;
  }
  const otherPropSpecs: OtherPropEntry[] = [];
  for (const q of [...film.data.props].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (q.id === p.id) continue;
    if (Math.abs(q.depth - p.depth) > 0.15) continue;
    const segQ = segmentAt(film, q.id, spec.start);
    if (segQ.holders.length > 0) continue;
    const preIpQ = spec.start > 0 ? cache.get(film)?.propByFrame.get(q.id)?.[spec.start - 1] : undefined;
    const isGroundedQ = preIpQ ? preIpQ.supported !== false : Boolean(segQ.drop || segQ.placed || q.on);
    if (!isGroundedQ) continue;
    const qInit = propInitialStateAt(film, q.id, spec.start, `film.interactions(${spec.id})`, false, surf);
    if ((qInit.surface.plane ?? 'main') !== plane) continue;
    const qAsset = film.assets.get(q.asset)!;
    const qb = propLocalBounds(film, q.id, qInit.angle);
    const qHw = Math.max(4, (qb.maxX - qb.minX) / 2);
    const qHh = Math.max(4, (qb.maxY - qb.minY) / 2);
    const qCxOff = (qb.minX + qb.maxX) / 2;
    const qCyOff = (qb.minY + qb.maxY) / 2;
    const qHull = q.outlineCollider
      ? propOutlineArt(film, q.id).map((pt) => {
          const l = artToLocal(pt, qAsset.pivot);
          const loc = rotate([l[0] * q.scale, l[1] * q.scale], qInit.angle);
          return [(loc[0] - qCxOff) / ppm, (loc[1] - qCyOff) / ppm] as V2;
        })
      : null;
    otherPropSpecs.push({
      id: q.id,
      initPivot: qInit.pivot,
      initAngle: qInit.angle,
      propSurf: qInit.surface,
      hw: qHw,
      hh: qHh,
      cxOff: qCxOff,
      cyOff: qCyOff,
      outlineHullBody: qHull && polygonArea(qHull) * ppm * ppm >= 1 ? qHull : null,
      massKg: q.massKg ?? 5.0,
      simEnd: nextGripFrameOf(film, q.id, spec.start),
    });
  }

  // Chặn người lùi đụng tường / nhân vật khác khi kéo (pull), và giữ chân người không bước hụt khỏi mép mặt đỡ `surf` khi đẩy.
  const rearWallLimit = (() => {
    const obsBoxes = [
      ...(film.data.stage.obstacles ?? [])
        .filter((o) => (o.plane ?? 'main') === plane && o.y0 < preChar.root[1] + 80 * c.scale && o.y1 > surf.y + 10)
        .map((o) => ({ x0: o.x0, x1: o.x1 })),
      ...otherCharBoxes
        .filter((cb) => cb.cy - cb.hh < preChar.root[1] + 80 * c.scale && cb.cy + cb.hh > surf.y + 10)
        .map((cb) => ({ x0: cb.cx - cb.hw, x1: cb.cx + cb.hw })),
    ];
    if (dir < 0) {
      const leftWalls = obsBoxes.filter((o) => o.x1 <= preChar.root[0] - 25 * c.scale);
      return leftWalls.length ? Math.max(...leftWalls.map((o) => o.x1)) + 35 * c.scale : surf.x0 + 35 * c.scale;
    }
    const rightWalls = obsBoxes.filter((o) => o.x0 >= preChar.root[0] + 25 * c.scale);
    return rightWalls.length ? Math.min(...rightWalls.map((o) => o.x0)) - 35 * c.scale : surf.x1 - 35 * c.scale;
  })();
  const frontEdgeLimit = dir > 0 ? surf.x1 - 35 * c.scale : surf.x0 + 35 * c.scale;

  const rampF = Math.min(8, Math.max(4, Math.floor(spec.durationFrames / 4)));
  // Pha vươn tay (không lực) → bám (tay đã chạm vật thật) mới truyền lực → nhả (vật còn trôi theo động lượng).
  const baseReachF = Math.min(12, Math.max(8, Math.floor(spec.durationFrames / 3)));
  if (endFrame - (spec.start + baseReachF - 1) < 2) {
    fail('INTERACTION_TOO_SHORT', `film.interactions(${spec.id})`, `${spec.type} needs ≥ ${baseReachF + 1} frames (${baseReachF - 1} to reach the prop, ≥ 2 with force), got ${endFrame - spec.start}`);
  }
  // Đường cong lực–vận tốc cơ sinh học (Hill): vận tốc đẩy tối đa tỷ lệ theo √(g·L_world) để người không bao giờ
  // đẩy vật nhẹ nhanh quá tốc độ bước chân sinh lý của chính mình.
  const legWorldM = (legL * c.scale) / ppm;
  const vMaxPushM = Math.max(0.7, 0.36 * Math.sqrt(g * legWorldM));
  const samePlaneSurfaces = film.data.stage.surfaces.filter((s) => (s.plane ?? 'main') === plane);
  const hasGroundUnder = (wx: number, bottomY: number): boolean =>
    samePlaneSurfaces.some((s) => wx >= s.x0 && wx <= s.x1 && Math.abs(bottomY - terrainOf(s).height(wx)) <= 18);

  // Mô phỏng vật + quỹ đạo gốc/bước chân cho một độ dài pha vươn (lực chỉ từ attachFrame). Pha vươn cơ sở như cũ; chỉ khi
  // tư thế với tay vượt maxDegPerFrame mới thử vươn chậm hơn (mốc bám muộn hơn ⇒ mô phỏng lại, vẫn tất định).
  const simulatePlan = (reachRampF: number) => {
    const propPoses: (PropFramePose | undefined)[] = new Array(N);
    const secondaryPropPoses = new Map<string, (PropFramePose | undefined)[]>();
    const charXs = new Array<number>(N).fill(preChar.root[0]);
    let blockedByWall = false;
    let blockedFrame = -1;
    let detachFrame = endFrame;
    const attachFrame = spec.start + reachRampF - 1;
    const world = new RAPIER.World({ x: 0, y: -g });
    world.integrationParameters.numSolverIterations = INTERACT_SOLVER_ITERS;
    const dt = 1 / (fps * SUBSTEPS);
    world.integrationParameters.dt = dt;

    const { wallHandles } = addStaticEnvironment(world, film, samePlaneSurfaces, plane, ppm);
    for (const cb of otherCharBoxes) {
      const charCol = world.createCollider(
        RAPIER.ColliderDesc.cuboid(cb.hw / ppm, cb.hh / ppm)
          .setTranslation(cb.cx / ppm, cb.cy / ppm)
          .setFriction(0.5)
          .setRestitution(0),
      );
      wallHandles.add(charCol.handle);
    }

    const initX = initPivot[0] + cxOff;
    const propGroundY = terrainOf(propSurf).height(clamp(initPivot[0], propSurf.x0, propSurf.x1));
    const initY = Math.max(propGroundY + hh, initPivot[1] + cyOff);
    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(initX / ppm, initY / ppm)
      .setCcdEnabled(true)
      .setCanSleep(false)
      .lockRotations()
      .setLinearDamping(0.06);
    const body = world.createRigidBody(bodyDesc);
    const baseDesc = outlineHullBody
      ? RAPIER.ColliderDesc.convexHull(new Float32Array(outlineHullBody.flatMap((q) => [q[0], q[1]])))
      : RAPIER.ColliderDesc.cuboid(hw / ppm, hh / ppm);
    if (!baseDesc) fail('PHYSICS_COLLIDER', `film.interactions(${spec.id})`, `prop "${p.id}" outline collider hull could not be built`);
    const colDesc = baseDesc
      .setMass(mProp)
      .setFriction(muProp)
      .setRestitution(0);
    const propCol = world.createCollider(colDesc, body);

    const otherActors = otherPropSpecs.map((op) => {
      const ox = op.initPivot[0] + op.cxOff;
      const oGroundY = terrainOf(op.propSurf).height(clamp(op.initPivot[0], op.propSurf.x0, op.propSurf.x1));
      const oy = Math.max(oGroundY + op.hh, op.initPivot[1] + op.cyOff);
      const orb = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(ox / ppm, oy / ppm)
          .setCcdEnabled(true)
          .setCanSleep(false)
          .lockRotations()
          .setLinearDamping(0.06),
      );
      const oBase = op.outlineHullBody
        ? RAPIER.ColliderDesc.convexHull(new Float32Array(op.outlineHullBody.flatMap((q) => [q[0], q[1]])))
        : RAPIER.ColliderDesc.cuboid(op.hw / ppm, op.hh / ppm);
      const oCol = world.createCollider(
        (oBase ?? RAPIER.ColliderDesc.cuboid(op.hw / ppm, op.hh / ppm))
          .setMass(op.massKg)
          .setFriction(muProp)
          .setRestitution(0.05),
        orb,
      );
      return {
        spec: op,
        rb: orb as ReturnType<typeof world.createRigidBody> | null,
        col: oCol as ReturnType<typeof world.createCollider> | null,
        rotUnlocked: false,
        moved: false,
        poses: new Array<PropFramePose | undefined>(N),
      };
    });

    let rotUnlocked = false;
    let primaryAlive = true;
    const maxSimEnd = Math.max(propSimEnd, ...otherPropSpecs.map((op) => op.simEnd));

    try {
      for (let fr = spec.start; fr < maxSimEnd; fr++) {
        if (primaryAlive && fr === propSimEnd) {
          world.removeRigidBody(body);
          primaryAlive = false;
        }
        for (const oa of otherActors) {
          if (oa.rb && fr === oa.spec.simEnd) {
            world.removeRigidBody(oa.rb);
            oa.rb = null;
            oa.col = null;
          }
        }
        const active = primaryAlive && fr < detachFrame;
        let env = 0;
        if (active && fr >= attachFrame) {
          const uIn = smooth01((fr - attachFrame + 1) / rampF);
          const uOut = smooth01((endFrame - fr) / rampF);
          env = Math.min(uIn, uOut);
        }
        let hitWallNow = false;
        let supportedNow = false;
        let charAtFrontEdge = false;
        for (let sub = 0; sub < SUBSTEPS; sub++) {
          if (primaryAlive) {
            const curRotDeg = rotUnlocked ? body.rotation() * RAD : 0;
            const curOff = curRotDeg === 0 ? ([cxOff, cyOff] as V2) : rotate([cxOff, cyOff], curRotDeg);
            const curPropX = body.translation().x * ppm - curOff[0];
            const curCharX = preChar.root[0] + (curPropX - initPivot[0]);
            const charBlocked = spec.type === 'pull' && ((dir < 0 && curCharX <= rearWallLimit) || (dir > 0 && curCharX >= rearWallLimit));
            charAtFrontEdge = spec.type === 'push' && ((dir > 0 && curCharX >= frontEdgeLimit) || (dir < 0 && curCharX <= frontEdgeLimit));
            body.resetForces(true);
            if (active && !charBlocked && !charAtFrontEdge && env > 0 && !rotUnlocked) {
              const vAlong = body.linvel().x * dir;
              const hill = clamp(1 - Math.max(0, vAlong) / vMaxPushM, 0, 1);
              body.addForce({ x: dir * fEff * env * hill, y: 0 }, true);
            }
          }
          world.step();
          if (primaryAlive && !rotUnlocked) {
            const comX = body.translation().x * ppm;
            const comY = body.translation().y * ppm;
            if (!hasGroundUnder(comX, comY - hh)) {
              rotUnlocked = true;
              body.lockRotations(false, true);
              const tipDir = Math.sign(body.linvel().x) || dir;
              if (Math.abs(body.angvel()) < 0.2) {
                body.setAngvel(-tipDir * clamp(Math.abs(body.linvel().x) * 0.9 + 0.55, 0.55, 2.2), true);
              }
            }
          }
          for (const oa of otherActors) {
            if (oa.rb && !oa.rotUnlocked) {
              const oComX = oa.rb.translation().x * ppm;
              const oComY = oa.rb.translation().y * ppm;
              if (!hasGroundUnder(oComX, oComY - oa.spec.hh)) {
                oa.rotUnlocked = true;
                oa.rb.lockRotations(false, true);
                const tipDir = Math.sign(oa.rb.linvel().x) || dir;
                if (Math.abs(oa.rb.angvel()) < 0.2) {
                  oa.rb.setAngvel(-tipDir * clamp(Math.abs(oa.rb.linvel().x) * 0.9 + 0.55, 0.55, 2.2), true);
                }
              }
            }
          }
          if (active) {
            for (const wh of wallHandles) {
              const wc = world.getCollider(wh);
              if (!wc) continue;
              world.contactPair(propCol, wc, (m, flipped) => {
                const n = m.normal();
                const nxPushOnProp = flipped ? n.x : -n.x;
                if (nxPushOnProp * dir > -0.3) return;
                for (let k = 0; k < m.numContacts(); k++) {
                  if (m.contactImpulse(k) > 1e-4) hitWallNow = true;
                }
              });
            }
          }
          if (sub === SUBSTEPS - 1 && primaryAlive) {
            supportedNow = isColliderSupported(world, propCol);
          }
        }
        if (primaryAlive) {
          const tr = body.translation();
          const lv = body.linvel();
          const rotDeg = rotUnlocked ? body.rotation() * RAD : 0;
          const curOff = rotDeg === 0 ? ([cxOff, cyOff] as V2) : rotate([cxOff, cyOff], rotDeg);
          const px = tr.x * ppm - curOff[0];
          const py = tr.y * ppm - curOff[1];
          const curAngle = rotDeg === 0 ? initAngle : wrapDeg(initAngle + rotDeg);
          const vx = lv.x * ppm;
          const vy = lv.y * ppm;
          propPoses[fr] = { frame: fr, x: px, y: py, angle: curAngle, vx, vy, supported: supportedNow };
          if (fr >= attachFrame && hitWallNow && Math.abs(vx) < 4) {
            blockedByWall = true;
            if (blockedFrame < 0) blockedFrame = fr;
          }
          if ((rotUnlocked && (Math.abs(rotDeg) > 2.5 || initPivot[1] - py > 6)) || (charAtFrontEdge && rotUnlocked)) {
            if (fr < detachFrame) detachFrame = Math.max(attachFrame + 2, fr);
          }
          if (fr < detachFrame) {
            const nextCharX = preChar.root[0] + (px - initPivot[0]);
            if (spec.type === 'pull') {
              charXs[fr] = dir < 0 ? Math.max(rearWallLimit, nextCharX) : Math.min(rearWallLimit, nextCharX);
            } else {
              charXs[fr] = dir > 0 ? Math.min(frontEdgeLimit, nextCharX) : Math.max(frontEdgeLimit, nextCharX);
            }
          } else {
            charXs[fr] = charXs[Math.max(0, fr - 1)]!;
          }
        } else {
          charXs[fr] = charXs[Math.max(0, fr - 1)]!;
        }

        for (const oa of otherActors) {
          if (!oa.rb || !oa.col) continue;
          const otr = oa.rb.translation();
          const olv = oa.rb.linvel();
          const oRotDeg = oa.rotUnlocked ? oa.rb.rotation() * RAD : 0;
          const oOff = oRotDeg === 0 ? ([oa.spec.cxOff, oa.spec.cyOff] as V2) : rotate([oa.spec.cxOff, oa.spec.cyOff], oRotDeg);
          const opx = otr.x * ppm - oOff[0];
          const opy = otr.y * ppm - oOff[1];
          const oAng = oRotDeg === 0 ? oa.spec.initAngle : wrapDeg(oa.spec.initAngle + oRotDeg);
          if (!oa.moved && (Math.hypot(opx - oa.spec.initPivot[0], opy - oa.spec.initPivot[1]) > 0.05 || Math.abs(oRotDeg) > 0.05)) {
            oa.moved = true;
          }
          if (oa.moved) {
            oa.poses[fr] = {
              frame: fr,
              x: opx,
              y: opy,
              angle: oAng,
              vx: olv.x * ppm,
              vy: olv.y * ppm,
              supported: isColliderSupported(world, oa.col),
            };
          }
        }
      }
      for (let fr = maxSimEnd; fr < N; fr++) {
        charXs[fr] = charXs[Math.max(0, fr - 1)]!;
      }
    } finally {
      world.free();
    }

    for (const oa of otherActors) {
      if (oa.moved) secondaryPropPoses.set(oa.spec.id, oa.poses);
    }

    // Sinh bước chân khóa sàn từ quỹ đạo charXs.
    const steps = synthesizeSteps(charXs, spec.start, [legs[0]!.restSole[0], legs[1]!.restSole[0]], faceSign, c.scale, legL, rig.data.gait?.liftRatio ?? 0.14);
    // Trả quyền điều khiển (A1): controlEnd = hết lực + nhả tay. Trong pha nhả, khép từng chân còn lệch về đúng thế đứng nghỉ
    // quanh gốc cuối (đế = gốc + hướng·scale·restSole) để chuỗi di chuyển nhận lại tư thế liên tục, không giật chân.
    const controlEnd = pushControlEnd(spec, N);
    const finalRootX = charXs[controlEnd - 1]!;
    {
      const lift = rig.data.gait?.liftRatio ?? 0.14;
      const surfT = terrainOf(surf);
      const restX = [0, 1].map((k) => surfT.xAt(surfT.arc(finalRootX) + faceSign * c.scale * legs[k]!.restSole[0]));
      let lastMove = spec.start;
      for (let fr = spec.start + 1; fr < controlEnd; fr++) if (Math.abs(charXs[fr]! - charXs[fr - 1]!) > 1e-9) lastMove = fr;
      const w0 = Math.max(lastMove + 1, controlEnd - INTERACTION_SETTLE_FRAMES);
      const planted = steps[Math.min(w0, N - 1)] ?? { worldX: [restX[0]!, restX[1]!] as [number, number], lift: [0, 0] as [number, number] };
      const moving = [0, 1].filter((k) => Math.abs(planted.worldX[k]! - restX[k]!) > 1e-6);
      const span = Math.max(1, Math.floor((controlEnd - w0) / Math.max(1, moving.length)));
      for (let fr = w0; fr < N; fr++) {
        const worldX: [number, number] = [planted.worldX[0], planted.worldX[1]];
        const lifts: [number, number] = [0, 0];
        moving.forEach((k, idx) => {
          const u = clamp((fr - (w0 + idx * span) + 1) / span, 0, 1);
          worldX[k] = planted.worldX[k]! + (restX[k]! - planted.worldX[k]!) * smooth01(u);
          const sC = u > 0 && u < 1 ? Math.sin(Math.PI * u) : 0;
          lifts[k] = lift * legL * 0.28 * sC * sC * sC;
        });
        steps[fr] = { worldX, lift: lifts };
      }
    }
    const overrideEnd = spec.handover ? controlEnd : N;
    return { reachRampF, attachFrame, detachFrame, propPoses, secondaryPropPoses, charXs, steps, blockedByWall, blockedFrame, controlEnd, finalRootX, overrideEnd };
  };
  type Plan = ReturnType<typeof simulatePlan>;
  const planCache = new Map<number, Plan>();
  const planFor = (r: number): Plan => planCache.get(r) ?? (planCache.set(r, simulatePlan(r)), planCache.get(r)!);
  const basePlan = planFor(baseReachF);

  // Xây dựng ghi đè nhân vật: lean (pushBones) + bước chân + tay bám ĐIỂM THẬT trên vật.
  const forceNorm = clamp(spec.forceN / maxForce, 0.2, 1);
  const leanSign = spec.type === 'push' ? 1 : -0.85;
  const handMode = spec.hand ?? 'l';
  const contacts = (handMode === 'both' ? ['grip.l', 'grip.r'] : [handMode === 'r' ? 'grip.r' : 'grip.l']).filter((ct) => rig.data.contacts[ct]);
  const settleAfter = INTERACTION_SETTLE_FRAMES;
  const pivotY0 = basePlan.propPoses[spec.start]!.y;

  // Tư thế với tay (Lượt 1, dữ liệu rig.balance.pushReach): chùng gối = tỷ lệ × chiều dài chân (hạ hông, chân giải IK),
  // nghiêng thân = bội số pushBones giữ suốt pha vươn + lực. Thử theo thứ tự ít gắng sức trước; tư thế đầu = hành vi cũ.
  type Posture = { squatRatio: number; leanScale: number };
  const buildOverrides = (locals: V2[], posture: Posture, plan: Plan): (CharFrameOverride | undefined)[] => {
    const { propPoses, charXs, steps, attachFrame, detachFrame, reachRampF, overrideEnd } = plan;
    const ov: (CharFrameOverride | undefined)[] = new Array(N);
    const at = (fr: number, k: number): V2 => {
      const pp = propPoses[Math.min(fr, detachFrame - 1)]!;
      const dAng = wrapDeg(pp.angle - initAngle);
      const rLoc = dAng === 0 ? locals[k]! : rotate(locals[k]!, dAng);
      return [pp.x + rLoc[0], pp.y + rLoc[1]];
    };
    for (let fr = spec.start; fr < overrideEnd; fr++) {
      let env = 0;
      if (fr >= attachFrame && fr < detachFrame) env = Math.min(smooth01((fr - attachFrame + 1) / rampF), smooth01((detachFrame - fr) / rampF));
      const boneOffsets = new Map<string, number>();
      const squatEnv = fr < detachFrame ? clamp(smooth01((fr - spec.start + 1) / reachRampF), 0, 1) : clamp(1 - smooth01((fr - detachFrame + 1) / settleAfter), 0, 1);
      // Nghiêng tư thế (giữ suốt pha vươn + lực) cộng nghiêng lực; leanScale 0 ⇒ đúng biểu thức nghiêng lực cũ (bit-identical).
      if (env > 1e-6 || (posture.leanScale > 0 && squatEnv > 1e-6)) for (const pb of balance.pushBones) boneOffsets.set(pb.bone, pb.deg * posture.leanScale * squatEnv + pb.deg * leanSign * forceNorm * env);
      const handTargets: { contact: string; world: V2; weight: number }[] = [];
      if (fr < detachFrame + settleAfter) {
        // Vươn tới điểm thật (vật đứng yên) → trọng số 1 từ attachFrame → nhả: tay rời điểm cuối cùng đã bám.
        const reachW = fr < detachFrame ? smooth01((fr - spec.start + 1) / reachRampF) : 1 - smooth01((fr - detachFrame + 1) / settleAfter);
        if (reachW > 1e-4) contacts.forEach((ct, k) => handTargets.push({ contact: ct, world: at(fr, k), weight: fr >= attachFrame && fr < detachFrame ? 1 : reachW }));
      }
      ov[fr] = { mode: spec.type, rootX: charXs[fr]!, fx: faceSign, boneOffsets, squatArt: posture.squatRatio * legL * squatEnv, feet: steps[fr], handTargets };
    }
    return ov;
  };

  // Ứng viên điểm tiếp xúc: anchor dữ liệu chỉ định (đã kiểm nằm trên vùng chịu lực), hoặc điểm trên VÒNG THẬT của thân chịu
  // lực phía đối diện nhân vật (nét ngoài cùng ở độ cao đó — trong chỗ lõm là thành trong, không phải miệng lõm), độ cao gần
  // tâm vật trước. Mỗi ứng viên thử bằng pose THẬT (contactWorld) trên mọi frame có lực: sai số ≤ 1 px.
  const candidates: V2[][] = [];
  if (anchorLocal !== undefined) {
    candidates.push(contacts.map(() => anchorLocal!));
  } else {
    const ys = bodyShapePts.map((q) => q[1]);
    const yLo = Math.min(...ys), yHi = Math.max(...ys);
    const margin = 0.08 * (yHi - yLo);
    const yMid = (yLo + yHi) / 2;
    // Hai tay: tách theo chiều đứng tối đa 24·scale nhưng phải lọt dải thân chịu lực (nhìn ngang 2,5D hai tay có thể trùng điểm).
    const handGap = contacts.length === 2 ? Math.max(0, Math.min(24 * c.scale, (yHi - yLo - 2 * margin) * 0.5)) : 0;
    for (let k = 0; ; k++) {
      const offs = k === 0 ? [0] : [k * CONTACT_SCAN_PX, -k * CONTACT_SCAN_PX];
      let any = false;
      for (const o of offs) {
        const y0 = yMid + o;
        if (y0 + handGap / 2 > yHi - margin || y0 - handGap / 2 < yLo + margin) continue;
        any = true;
        const pts = contacts.map((_, i) => {
          const y = y0 + (contacts.length === 2 ? (i === 0 ? handGap / 2 : -handGap / 2) : 0);
          return [nearShapeX(bodyShape, y, faceSign), y] as V2;
        });
        if (pts.every((q) => Number.isFinite(q[0]))) candidates.push(pts);
      }
      if (!any) break;
    }
    // Cùng hợp đồng với anchor khai báo: điểm tự động nằm trên cạnh vòng thật theo cách dựng; lệch ⇒ lỗi nội bộ, dừng.
    for (const pts of candidates) for (const q of pts) {
      const d = inkGap(q);
      if (d > CONTACT_TOL_PX) fail('INTERACTION_CONTACT_OFF_BODY', `film.interactions(${spec.id})`, `automatic contact (${q[0].toFixed(2)}, ${q[1].toFixed(2)}) on prop "${p.id}" is ${d.toFixed(2)} px world from the load-bearing ink (${bodyLabel}); allowed ≤ ${CONTACT_TOL_PX} px`);
    }
  }

  // Tầm với hình học (vai, cánh tay từ anchor art) — chỉ để xếp/lọc ứng viên; quyết định là phép thử pose thật.
  const pushReach = balance.pushReach ?? { squatRatios: [0.035], leanScales: [0] };
  const postures: Posture[] = pushReach.squatRatios.flatMap((squatRatio) => pushReach.leanScales.map((leanScale) => ({ squatRatio, leanScale })));
  const leanOf = (posture: Posture, bn: string): number => posture.leanScale * (balance.pushBones.find((pb) => pb.bone === bn)?.deg ?? 0);
  const postureInput = (posture: Posture): PoseInput => ({ angle: (bn) => preChar.angles.get(bn)! + leanOf(posture, bn), variant: (bn) => preChar.variants.get(bn) ?? 'default' });
  // Gốc (hông) khi chùng: hạ squatRatio·L chân (đơn vị art) so với tư thế đứng trước tương tác.
  const rootYOf = (posture: Posture): number => preChar.root[1] - posture.squatRatio * legL * c.scale;
  const reachesOf = (posture: Posture) => {
    const fkPre = forwardKinematics(rig, pack, c.character, postureInput(posture));
    return contacts.map((ct) => {
      const chainEntry = Object.entries(rig.data.ik ?? {}).find(([, ch]) => ch.contact === ct);
      if (!chainEntry) return null;
      const ch = chainEntry[1];
      const up = fkPre.find((q) => q.bone === ch.upper)!;
      const lo = fkPre.find((q) => q.bone === ch.lower)!;
      const loBone = rig.order.find((bn) => bn.id === ch.lower)!;
      const enBone = rig.order.find((bn) => bn.id === ch.end)!;
      const L = Math.hypot(...artToLocal(up.asset.anchors[loBone.attach!]!, up.asset.pivot)) + Math.hypot(...artToLocal(lo.asset.anchors[enBone.attach!]!, lo.asset.pivot));
      return { shoulder: [preChar.fx * up.pos[0] * c.scale, up.pos[1] * c.scale] as V2, R: L * c.scale };
    });
  };
  const reachCache = new Map<Posture, ReturnType<typeof reachesOf>>();
  const reachesAt = (posture: Posture) => reachCache.get(posture) ?? (reachCache.set(posture, reachesOf(posture)), reachCache.get(posture)!);
  const gapAt = (rootX: number, locs: V2[], posture: Posture = postures[0]!): number => Math.max(...locs.map((loc, k) => {
    const r = reachesAt(posture)[k];
    if (!r) return Infinity;
    const wx = initPivot[0] + loc[0], wy = pivotY0 + loc[1];
    return Math.hypot(wx - (rootX + r.shoulder[0]), wy - (rootYOf(posture) + r.shoulder[1])) - REACH_FRAC * r.R;
  }));
  // Nghiêng thân đỉnh (nghiêng tư thế + nghiêng lực tối đa) phải nằm trong bone.limits, nếu không tư thế bị loại (có lý do).
  const leanViolation = (posture: Posture): string => {
    for (const pb of balance.pushBones) {
      const L = rig.order.find((x) => x.id === pb.bone)!.limits;
      for (const f of [0, leanSign * forceNorm]) {
        const v = preChar.angles.get(pb.bone)! + pb.deg * (posture.leanScale + f);
        if (v < L.min - 1e-9 || v > L.max + 1e-9) return `${pb.bone} ${v.toFixed(1)}° ∉ [${L.min}, ${L.max}]`;
      }
    }
    return '';
  };
  // Tay giữ được điểm tiếp xúc trong bone.limits (chiều khuỷu rig hoặc flip) khi nhân vật đứng ở rootX — tư thế đứng, cho
  // gợi ý chỗ đứng; phép thử quyết định vẫn là pose thật trên mọi frame có lực.
  const ikHolds = (rootX: number, locs: V2[], posture: Posture = postures[0]!): boolean => contacts.every((ct, k) => {
    const chainName = Object.entries(rig.data.ik ?? {}).find(([, ch]) => ch.contact === ct)?.[0];
    if (!chainName) return false;
    const local: V2 = [(initPivot[0] + locs[k]![0] - rootX) / (preChar.fx * c.scale), (pivotY0 + locs[k]![1] - rootYOf(posture)) / c.scale];
    return [false, true].some((flip) => {
      try {
        const solved = solveChain(rig, pack, c.character, postureInput(posture), chainName, local, 1, flip);
        return [...solved].every(([bn, v]) => { const L = rig.order.find((x) => x.id === bn)!.limits; return v >= L.min && v <= L.max; });
      } catch {
        return false;
      }
    });
  });

  let chosen: { locs: V2[]; ov: (CharFrameOverride | undefined)[]; err: number; posture: Posture; plan: Plan } | null = null;
  let lastErr = Infinity;
  // Lý do thất bại theo tư thế: tư thế ít gắng sức nhất (đứng) và tư thế cuối cùng đã thử (sâu nhất) — báo cả hai.
  const whys: string[] = [];
  const postureLabel = (ps: Posture): string => `squat ${ps.squatRatio}·leg, lean ×${ps.leanScale}`;
  let anyInReach = false;
  const leanRejected: string[] = [];
  // Pha vươn chậm hơn (chỉ thử khi khớp quay quá maxDegPerFrame): +4 frame mỗi nấc, giữ ≥ 2·rampF frame có lực.
  const reachLens: number[] = [];
  for (let r = baseReachF; endFrame - (spec.start + r - 1) >= Math.max(2, 2 * rampF) || r === baseReachF; r += 4) reachLens.push(r);
  search: for (const posture of postures) {
    const lv = leanViolation(posture);
    if (lv) {
      if (!leanRejected.includes(lv)) leanRejected.push(lv);
      continue;
    }
    const ordered = candidates.filter((locs) => gapAt(preChar.root[0], locs, posture) <= 0);
    if (ordered.length) anyInReach = true;
    for (const locs of ordered.slice(0, MAX_CONTACT_PROBES)) {
      for (const reachLen of reachLens) {
        const plan = planFor(reachLen);
        const ov = buildOverrides(locs, posture, plan);
        const { err, why } = probeHandContact(film, ci, ov, contacts, plan.attachFrame, plan.detachFrame, (fr, k) => {
          const pp = plan.propPoses[fr]!;
          const dAng = wrapDeg(pp.angle - initAngle);
          const rLoc = dAng === 0 ? locs[k]! : rotate(locs[k]!, dAng);
          return [pp.x + rLoc[0], pp.y + rLoc[1]];
        });
        lastErr = Math.min(lastErr, err);
        if (err > CONTACT_TOL_PX) {
          whys.push(`${postureLabel(posture)}: ${why || `error ${err.toFixed(2)} px > ${CONTACT_TOL_PX}`}`);
          break;
        }
        // Tư thế giữ được điểm tiếp xúc còn phải là chuyển động hợp lệ của rig (bone.limits + maxDegPerFrame) từ frame trước
        // tương tác tới hết pha nhả — nếu không, thử vươn chậm hơn (chỉ khi lỗi tốc độ) hoặc tư thế/điểm khác thay vì để
        // validator chặn sau (ACTION_SPEED_EXCEEDED).
        const motionWhy = probeCharacterMotion(film, ci, ov, spec.start - 1, Math.min(N, endFrame + settleAfter + 1));
        if (motionWhy) {
          whys.push(`${postureLabel(posture)}, reach ${reachLen} f: ${motionWhy}`);
          if (/°\/frame/.test(motionWhy)) continue;
          break;
        }
        chosen = { locs, ov, err, posture, plan };
        break search;
      }
    }
  }
  if (!chosen) {
    // Gợi ý chỗ đứng: dải x gốc nhân vật (cùng phía vật) mà về hình học tay với tới đường bao — quét bước 2 px.
    const okPostures = postures.filter((ps) => !leanViolation(ps));
    const gap = candidates.length && okPostures.length ? Math.min(...candidates.flatMap((q) => okPostures.map((ps) => gapAt(preChar.root[0], q, ps)))) : NaN;
    // Chỗ đứng hợp lệ nằm ngoài bề ngang thân vật (không đứng lồng vào vật), cùng phía hiện tại.
    const fullXs = propOutlineArt(film, p.id).map((q) => rotate([artToLocal(q, propAsset.pivot)[0] * p.scale, artToLocal(q, propAsset.pivot)[1] * p.scale], initAngle)[0]);
    const nearEdge = initPivot[0] + (faceSign > 0 ? Math.min(...fullXs) : Math.max(...fullXs));
    let lo2 = Infinity, hi2 = -Infinity;
    for (let dx = -400; dx <= 400; dx += 2) {
      const x = preChar.root[0] + dx;
      if ((nearEdge - x) * faceSign <= 0) continue;
      if (candidates.some((q) => okPostures.some((ps) => gapAt(x, q, ps) <= 0 && ikHolds(x, q, ps)))) { lo2 = Math.min(lo2, x); hi2 = Math.max(hi2, x); }
    }
    // Chẩn đoán độ cao: tay thấp nhất của rig khi đứng (vai − 0,94·cánh tay) so với đỉnh thân chịu lực của vật.
    // Tư thế thấp nhất được phép (chùng gối sâu nhất, nghiêng hợp lệ) — tay thấp nhất = vai − 0,94·cánh tay.
    const lowestOf = (ps: Posture): number => Math.max(...reachesAt(ps).map((r) => (r ? rootYOf(ps) + r.shoulder[1] - REACH_FRAC * r.R : -Infinity)));
    const deepest = okPostures.length ? okPostures.reduce((a, b2) => (lowestOf(b2) < lowestOf(a) ? b2 : a)) : postures[0]!;
    const lowestHand = lowestOf(deepest);
    const bodyTop = pivotY0 + Math.max(...bodyShapePts.map((q) => q[1]));
    const leanNote = leanRejected.length ? `; torso lean postures rejected by bone.limits: ${leanRejected.join(', ')}` : '';
    const tooLow = bodyTop < lowestHand
      ? `; the load-bearing body top y=${bodyTop.toFixed(1)} is below the lowest hand reach y=${lowestHand.toFixed(1)} of this rig (deepest allowed posture: knee squat ${deepest.squatRatio}·leg, lean ×${deepest.leanScale}; needs a waist/hip bend — PLAN M1b — or a foot push)${leanNote}`
      : leanNote;
    const where = Number.isFinite(lo2) ? `stand at x ∈ [${lo2.toFixed(0)}, ${hi2.toFixed(0)}] (reach + arm IK within bone.limits at the standing pose; full motion re-checked on compile)` : `stand at x: no position on this side lets the hand reach the outline within bone.limits${tooLow}`;
    const why = candidates.length === 0
      ? 'no contact point fits the load-bearing outline for these hands'
      : !anyInReach ? `out of reach by ${gap.toFixed(1)} px world` : `the hand cannot hold the contact within rig limits (${whys.length === 0 ? `best error ${lastErr.toFixed(2)} px > ${CONTACT_TOL_PX}` : whys.length === 1 ? whys[0] : `first posture ${whys[0]} … last posture ${whys[whys.length - 1]}`})`;
    fail('INTERACTION_UNREACHABLE', `film.interactions(${spec.id})`, `${c.id} ${contacts.join('+')} cannot reach the real outline of "${p.id}" from x=${preChar.root[0].toFixed(1)}: ${why}; ${where}`);
  }
  const charOverrides = chosen.ov;
  const { propPoses, secondaryPropPoses, charXs, blockedByWall, blockedFrame, attachFrame, controlEnd, finalRootX } = chosen.plan;

  const endPropX = propPoses[propSimEnd - 1]?.x ?? initPivot[0];
  const endCharX = charXs[N - 1] ?? preChar.root[0];
  return {
    id: spec.id,
    type: spec.type,
    prop: p.id,
    character: c.id,
    propPoses,
    ...(secondaryPropPoses.size > 0 ? { secondaryPropPoses } : {}),
    charOverrides,
    push: {
      start: spec.start,
      end: endFrame,
      direction: dir,
      forceN: spec.forceN,
      propMassKg: mProp,
      displacementPx: endPropX - initPivot[0],
      charDisplacementPx: endCharX - preChar.root[0],
      blockedByWall,
      blockedFrame,
      attachFrame,
      controlEnd,
      finalRootX,
      facing: faceSign > 0 ? 'right' : 'left',
      contacts: contacts.map((ct, k) => ({ contact: ct, local: chosen.locs[k]! })),
      maxContactErrorPx: chosen.err,
      posture: chosen.posture,
    },
  };
}

interface ImpactOtherPropSpec {
  id: string;
  dynamic: boolean;
  massKg?: number;
  activePushEnd: number;
  initPivot: V2;
  initAngle: number;
  initVxPx: number;
  initVyPx: number;
  initAngVelDeg: number;
  surface: StageSurface;
  simEnd: number;
  trisPx: Tri2[];
  totalAreaPx2: number;
  maxRadiusPx: number;
  localBoundsPx: [number, number, number, number];
  touched?: boolean;
  firstTouchFrame?: number;
}

interface OtherPropInstance {
  spec: ImpactOtherPropSpec;
  rb: ReturnType<InstanceType<typeof RAPIER.World>['createRigidBody']> | null;
  cols: ReturnType<InstanceType<typeof RAPIER.World>['createCollider']>[];
  kinematicNow: boolean;
  ccdEnabled: boolean;
  staticGroups?: number;
  dynGroups?: number;
  touched: boolean;
  firstTouchFrame: number;
  poses: (PropFramePose | undefined)[];
  activeEpisode: PropContactEvent | null;
}

interface BystanderSweepGuard {
  hasBystanders: boolean;
  checkStep: (
    fr: number,
    sub1Based: number,
    t0: number,
    t1: number,
    prePivot: V2,
    preAngDeg: number,
    postPivot: V2,
    postAngDeg: number,
  ) => void;
}

function pointInTri(pt: V2, tri: Tri2): boolean {
  const [a, b, c] = tri;
  const c1 = (b[0] - a[0]) * (pt[1] - a[1]) - (b[1] - a[1]) * (pt[0] - a[0]);
  const c2 = (c[0] - b[0]) * (pt[1] - b[1]) - (c[1] - b[1]) * (pt[0] - b[0]);
  const c3 = (a[0] - c[0]) * (pt[1] - c[1]) - (a[1] - c[1]) * (pt[0] - c[0]);
  return (c1 >= -1e-6 && c2 >= -1e-6 && c3 >= -1e-6) || (c1 <= 1e-6 && c2 <= 1e-6 && c3 <= 1e-6);
}

function segIntersectPoint(a0: V2, a1: V2, b0: V2, b1: V2): V2 | null {
  const rX = a1[0] - a0[0];
  const rY = a1[1] - a0[1];
  const sX = b1[0] - b0[0];
  const sY = b1[1] - b0[1];
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) <= 1e-9) return null;
  const qpx = b0[0] - a0[0];
  const qpy = b0[1] - a0[1];
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  if (t >= -1e-6 && t <= 1 + 1e-6 && u >= -1e-6 && u <= 1 + 1e-6) {
    return [a0[0] + t * rX, a0[1] + t * rY];
  }
  return null;
}

function firstOverlapPoint(polyA: readonly V2[], triB: Tri2): V2 {
  const pts: V2[] = [];
  for (const p of polyA) if (pointInTri(p, triB)) pts.push(p);
  for (let i = 0; i < polyA.length; i++) {
    const a0 = polyA[i]!;
    const a1 = polyA[(i + 1) % polyA.length]!;
    for (let j = 0; j < 3; j++) {
      const hit = segIntersectPoint(a0, a1, triB[j]!, triB[(j + 1) % 3]!);
      if (hit) pts.push(hit);
    }
  }
  if (pts.length > 0) {
    const sx = pts.reduce((acc, q) => acc + q[0], 0) / pts.length;
    const sy = pts.reduce((acc, q) => acc + q[1], 0) / pts.length;
    return [sx, sy];
  }
  return [(triB[0][0] + triB[1][0] + triB[2][0]) / 3, (triB[0][1] + triB[1][1] + triB[2][1]) / 3];
}

function collectImpactOtherProps(
  film: Film,
  spec: ImpactSpec,
  projPlane: string,
  ontoSurf: StageSurface,
): ImpactOtherPropSpec[] {
  const out: ImpactOtherPropSpec[] = [];
  const propsSorted = [...film.data.props].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const q of propsSorted) {
    if (q.id === spec.prop) continue;
    const segQ = segmentAt(film, q.id, spec.launchFrame);
    if (segQ.holders.length > 0) continue;
    const unlaunched =
      !q.on &&
      !segQ.drop &&
      !segQ.placed &&
      (film.data.interactions ?? []).some(
        (it) => it.type === 'impact' && it.prop === q.id && spec.launchFrame < it.launchFrame,
      );
    if (unlaunched) continue;

    const priorImp = (film.data.interactions ?? []).find(
      (it): it is ImpactSpec => it.type === 'impact' && it.prop === q.id && it.launchFrame <= spec.launchFrame,
    );
    const qInit = propInitialStateAt(film, q.id, spec.launchFrame, `film.interactions(${spec.id})`, false, ontoSurf);
    const qPlane = priorImp
      ? (priorImp.plane ?? film.data.stage.surfaces.find((s) => s.id === priorImp.onto)?.plane ?? 'main')
      : (qInit.surface.plane ?? 'main');
    if (qPlane !== projPlane) continue;

    const activePush = (film.data.interactions ?? []).find(
      (it): it is PushPullSpec =>
        (it.type === 'push' || it.type === 'pull') &&
        it.prop === q.id &&
        it.start <= spec.launchFrame &&
        spec.launchFrame < it.start + it.durationFrames,
    );
    const preIpQ = spec.launchFrame > 0 ? cache.get(film)?.propByFrame.get(q.id)?.[spec.launchFrame - 1] : undefined;
    const curIpQ = cache.get(film)?.propByFrame.get(q.id)?.[spec.launchFrame];
    const initPivot: V2 = curIpQ ? [curIpQ.x, curIpQ.y] : preIpQ ? [preIpQ.x, preIpQ.y] : qInit.pivot;
    const initAngle = curIpQ ? curIpQ.angle : preIpQ ? preIpQ.angle : qInit.angle;
    const initVxPx = preIpQ?.vx ?? 0;
    const initVyPx = preIpQ?.vy ?? 0;

    const qAsset = film.assets.get(q.asset)!;
    const trisPx: Tri2[] = propSolidTrianglesArt(film, q.id).map(([a, b, c]) => {
      const pa = artToLocal(a, qAsset.pivot);
      const pb = artToLocal(b, qAsset.pivot);
      const pc = artToLocal(c, qAsset.pivot);
      return ensureCcwTri(
        [pa[0] * q.scale, pa[1] * q.scale],
        [pb[0] * q.scale, pb[1] * q.scale],
        [pc[0] * q.scale, pc[1] * q.scale],
      );
    });
    const totalAreaPx2 = trisPx.reduce((acc, t) => acc + triangleArea(t[0], t[1], t[2]), 0);
    if (totalAreaPx2 < 1) {
      fail('PHYSICS_COLLIDER', `film.interactions(${spec.id})`, `other prop "${q.id}" solid collider has degenerate area`);
    }
    let maxRadiusPx = 4;
    let lMinX = Infinity, lMaxX = -Infinity, lMinY = Infinity, lMaxY = -Infinity;
    for (const [ta, tb, tc] of trisPx) {
      for (const v of [ta, tb, tc]) {
        const d = Math.hypot(v[0], v[1]);
        if (d > maxRadiusPx) maxRadiusPx = d;
        if (v[0] < lMinX) lMinX = v[0];
        if (v[0] > lMaxX) lMaxX = v[0];
        if (v[1] < lMinY) lMinY = v[1];
        if (v[1] > lMaxY) lMaxY = v[1];
      }
    }

    out.push({
      id: q.id,
      dynamic: q.massKg !== undefined,
      ...(q.massKg !== undefined ? { massKg: q.massKg } : {}),
      activePushEnd: activePush ? activePush.start + activePush.durationFrames : -1,
      initPivot,
      initAngle,
      initVxPx,
      initVyPx,
      initAngVelDeg: 0,
      surface: qInit.surface,
      simEnd: nextGripFrameOf(film, q.id, spec.launchFrame),
      trisPx,
      totalAreaPx2,
      maxRadiusPx,
      localBoundsPx: [lMinX, lMaxX, lMinY, lMaxY],
    });
  }
  return out;
}

function attachPropTriangles(
  world: InstanceType<typeof RAPIER.World>,
  rb: ReturnType<InstanceType<typeof RAPIER.World>['createRigidBody']>,
  spec: ImpactOtherPropSpec,
  ppm: number,
  groups?: number,
): ReturnType<InstanceType<typeof RAPIER.World>['createCollider']>[] {
  const cols: ReturnType<InstanceType<typeof RAPIER.World>['createCollider']>[] = [];
  for (const [a, b, c] of spec.trisPx) {
    const areaFrac = triangleArea(a, b, c) / spec.totalAreaPx2;
    const desc = RAPIER.ColliderDesc.triangle(
      { x: a[0] / ppm, y: a[1] / ppm },
      { x: b[0] / ppm, y: b[1] / ppm },
      { x: c[0] / ppm, y: c[1] / ppm },
    )
      .setFriction(spec.dynamic ? 0.55 : 0.5)
      .setRestitution(0.2);
    if (spec.dynamic && spec.massKg !== undefined) {
      desc.setMass(Math.max(1e-4, spec.massKg * areaFrac));
    }
    if (groups !== undefined) desc.setCollisionGroups(groups);
    cols.push(world.createCollider(desc, rb));
  }
  return cols;
}

function createOtherPropRigidBody(
  world: InstanceType<typeof RAPIER.World>,
  s: ImpactOtherPropSpec,
  kinematicNow: boolean,
  ppm: number,
  ccdEnabled: boolean,
  staticGroups?: number,
  dynGroups?: number,
) {
  const rbDesc = !s.dynamic
    ? RAPIER.RigidBodyDesc.fixed()
    : kinematicNow
      ? RAPIER.RigidBodyDesc.kinematicPositionBased()
      : RAPIER.RigidBodyDesc.dynamic()
          .setLinvel(s.initVxPx / ppm, s.initVyPx / ppm)
          .setAngvel(s.initAngVelDeg * DEG)
          .setCcdEnabled(ccdEnabled)
          .setCanSleep(false);
  rbDesc.setTranslation(s.initPivot[0] / ppm, s.initPivot[1] / ppm).setRotation(s.initAngle * DEG);
  const rb = world.createRigidBody(rbDesc);
  const cols = attachPropTriangles(world, rb, s, ppm, s.dynamic ? dynGroups : staticGroups);
  return { rb, cols };
}

function unspawnedPoseOf(film: Film, inst: OtherPropInstance, fr: number): { pivot: V2; angle: number; vx: number; vy: number } {
  const prior = cache.get(film)?.propByFrame.get(inst.spec.id)?.[fr];
  if (prior) {
    return { pivot: [prior.x, prior.y], angle: prior.angle, vx: prior.vx, vy: prior.vy };
  }
  return {
    pivot: inst.spec.initPivot,
    angle: inst.spec.initAngle,
    vx: inst.spec.initVxPx,
    vy: inst.spec.initVyPx,
  };
}

function spawnOtherPropsInWorld(
  world: InstanceType<typeof RAPIER.World>,
  N: number,
  startFrame: number,
  specs: ImpactOtherPropSpec[],
  ppm: number,
  ccdEnabled: boolean,
  staticGroups?: number,
  dynGroups?: number,
): OtherPropInstance[] {
  return specs
    .filter((s) => startFrame < s.simEnd)
    .map((s) => {
      const kinematicNow = s.dynamic && startFrame < s.activePushEnd;
      const spawned = s.touched
        ? createOtherPropRigidBody(world, s, kinematicNow, ppm, ccdEnabled, staticGroups, dynGroups)
        : { rb: null, cols: [] };
      return {
        spec: s,
        rb: spawned.rb,
        cols: spawned.cols,
        kinematicNow,
        ccdEnabled,
        staticGroups,
        dynGroups,
        touched: Boolean(s.touched),
        firstTouchFrame: s.firstTouchFrame ?? N,
        poses: new Array(N),
        activeEpisode: null,
      };
    });
}

function ensureOtherPropsSpawnedNear(
  film: Film,
  world: InstanceType<typeof RAPIER.World>,
  instances: OtherPropInstance[],
  fr: number,
  dtSec: number,
  ppm: number,
  activeBodies: ReadonlyArray<{
    rb: ReturnType<InstanceType<typeof RAPIER.World>['createRigidBody']>;
    radiusPx: number;
    boundsPx?: [number, number, number, number];
  }>,
): void {
  let hasUnspawned = false;
  for (const inst of instances) {
    if (!inst.rb && fr < inst.spec.simEnd) {
      hasUnspawned = true;
      break;
    }
  }
  if (!hasUnspawned) return;

  const sources: Array<{ minX: number; maxX: number; minY: number; maxY: number }> = [];
  const pushSwept = (
    cxPx: number,
    cyPx: number,
    angDeg: number,
    vxM: number,
    vyM: number,
    radiusPx: number,
    boundsPx?: [number, number, number, number],
  ) => {
    let sMinX = cxPx - radiusPx;
    let sMaxX = cxPx + radiusPx;
    let sMinY = cyPx - radiusPx;
    let sMaxY = cyPx + radiusPx;
    if (boundsPx) {
      sMinX = Infinity;
      sMaxX = -Infinity;
      sMinY = Infinity;
      sMaxY = -Infinity;
      const [bx0, bx1, by0, by1] = boundsPx;
      for (const lc of [[bx0, by0], [bx1, by0], [bx1, by1], [bx0, by1]] as V2[]) {
        const rc = rotate(lc, angDeg);
        const wx = cxPx + rc[0];
        const wy = cyPx + rc[1];
        if (wx < sMinX) sMinX = wx;
        if (wx > sMaxX) sMaxX = wx;
        if (wy < sMinY) sMinY = wy;
        if (wy > sMaxY) sMaxY = wy;
      }
    }
    const dx = vxM * ppm * dtSec * 4;
    const dy = vyM * ppm * dtSec * 4;
    sources.push({
      minX: sMinX + Math.min(0, dx) - 10,
      maxX: sMaxX + Math.max(0, dx) + 10,
      minY: sMinY + Math.min(0, dy) - 10,
      maxY: sMaxY + Math.max(0, dy) + 10,
    });
  };

  for (const src of activeBodies) {
    const tr = src.rb.translation();
    const lv = src.rb.linvel();
    pushSwept(tr.x * ppm, tr.y * ppm, src.rb.rotation() * RAD, lv.x, lv.y, src.radiusPx, src.boundsPx);
  }
  for (const inst of instances) {
    if (inst.rb && inst.touched && inst.spec.dynamic && fr < inst.spec.simEnd) {
      const tr = inst.rb.translation();
      const lv = inst.rb.linvel();
      pushSwept(
        tr.x * ppm,
        tr.y * ppm,
        inst.rb.rotation() * RAD,
        lv.x,
        lv.y,
        inst.spec.maxRadiusPx,
        inst.spec.localBoundsPx,
      );
    }
  }

  for (const inst of instances) {
    if (inst.rb || fr >= inst.spec.simEnd) continue;
    const up = unspawnedPoseOf(film, inst, fr);
    const [lx0, lx1, ly0, ly1] = inst.spec.localBoundsPx;
    let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity;
    for (const lc of [[lx0, ly0], [lx1, ly0], [lx1, ly1], [lx0, ly1]] as V2[]) {
      const rc = rotate(lc, up.angle);
      const wx = up.pivot[0] + rc[0];
      const wy = up.pivot[1] + rc[1];
      if (wx < pMinX) pMinX = wx;
      if (wx > pMaxX) pMaxX = wx;
      if (wy < pMinY) pMinY = wy;
      if (wy > pMaxY) pMaxY = wy;
    }
    for (const src of sources) {
      if (src.maxX >= pMinX && src.minX <= pMaxX && src.maxY >= pMinY && src.minY <= pMaxY) {
        const kinNow = inst.spec.dynamic && fr < inst.spec.activePushEnd;
        const spawned = createOtherPropRigidBody(
          world,
          {
            ...inst.spec,
            initPivot: up.pivot,
            initAngle: up.angle,
            initVxPx: up.vx,
            initVyPx: up.vy,
          },
          kinNow,
          ppm,
          inst.ccdEnabled,
          inst.staticGroups,
          inst.dynGroups,
        );
        inst.rb = spawned.rb;
        inst.cols = spawned.cols;
        inst.kinematicNow = kinNow;
        break;
      }
    }
  }
}

function stepOtherPropContacts(
  world: InstanceType<typeof RAPIER.World>,
  sourceCols: readonly ReturnType<InstanceType<typeof RAPIER.World>['createCollider']>[],
  instances: OtherPropInstance[],
  fr: number,
  sub1Based: number,
  isLastMicroStep: boolean,
  ppm: number,
  outContacts: PropContactEvent[],
): void {
  if (instances.length === 0 || sourceCols.length === 0) return;
  const primaryHandles = new Set(sourceCols.map((c) => c.handle));
  const activeSources = [...sourceCols];
  const colOwner = new Map<number, OtherPropInstance>();
  for (const inst of instances) {
    if (!inst.rb || fr >= inst.spec.simEnd) continue;
    for (const c of inst.cols) colOwner.set(c.handle, inst);
    if (inst.touched && inst.spec.dynamic) activeSources.push(...inst.cols);
  }
  if (colOwner.size === 0) return;
  const sourceHandles = new Set(activeSources.map((c) => c.handle));
  const accByInst = new Map<OtherPropInstance, { imp: number; wx: number; wy: number }>();

  for (const srcCol of activeSources) {
    const srcOwner = colOwner.get(srcCol.handle);
    world.contactPairsWith(srcCol, (dstCol) => {
      const inst = colOwner.get(dstCol.handle);
      if (!inst || !inst.rb || inst === srcOwner) return;
      // Giữa 2 đạo cụ thứ cấp đều đã touched: chỉ tính một chiều mỗi cặp để không nhân đôi xung lực trên cùng inst.
      if (sourceHandles.has(dstCol.handle) && !primaryHandles.has(srcCol.handle) && srcOwner && srcOwner.spec.id > inst.spec.id) {
        return;
      }
      const qTr = inst.rb.translation();
      const qRot = inst.rb.rotation();
      const cosR = Math.cos(qRot);
      const sinR = Math.sin(qRot);
      world.contactPair(srcCol, dstCol, (m, flipped) => {
        for (let k = 0; k < m.numContacts(); k++) {
          const jn = m.contactImpulse(k);
          if (jn <= 0) continue;
          const lp = flipped ? m.localContactPoint1(k) : m.localContactPoint2(k);
          if (!lp) continue;
          const wx = (qTr.x + lp.x * cosR - lp.y * sinR) * ppm;
          const wy = (qTr.y + lp.x * sinR + lp.y * cosR) * ppm;
          let acc = accByInst.get(inst);
          if (!acc) {
            acc = { imp: 0, wx: 0, wy: 0 };
            accByInst.set(inst, acc);
          }
          acc.imp += jn;
          acc.wx += wx * jn;
          acc.wy += wy * jn;
        }
      });
    });
  }

  for (const inst of instances) {
    if (fr >= inst.spec.simEnd) continue;
    const acc = accByInst.get(inst);
    const impSum = acc?.imp ?? 0;
    if (impSum > 1e-4 && acc) {
      if (!inst.touched) {
        inst.touched = true;
        inst.firstTouchFrame = Math.min(inst.firstTouchFrame, fr);
      }
      const pt: V2 = [acc.wx / impSum, acc.wy / impSum];
      const ep = inst.activeEpisode;
      if (!ep) {
        const created: PropContactEvent = {
          prop: inst.spec.id,
          dynamic: inst.spec.dynamic,
          frame: fr,
          substep: sub1Based,
          point: pt,
          impulseNs: impSum,
        };
        outContacts.push(created);
        inst.activeEpisode = created;
      } else {
        const subElapsed = fr * SUBSTEPS + (sub1Based - 1) - (ep.frame * SUBSTEPS + (ep.substep - 1));
        if (subElapsed <= SUBSTEPS) {
          ep.impulseNs += impSum;
        }
      }
    } else if (isLastMicroStep) {
      inst.activeEpisode = null;
    }
  }
}

function recordOtherPropEndOfFrame(
  film: Film,
  world: InstanceType<typeof RAPIER.World>,
  instances: OtherPropInstance[],
  fr: number,
  ppm: number,
  ccdEnabled: boolean,
  dynGroups?: number,
): void {
  for (const inst of instances) {
    if (fr >= inst.spec.simEnd) {
      if (inst.rb && inst.cols.length > 0) {
        world.removeRigidBody(inst.rb);
        inst.rb = null;
        inst.cols = [];
      }
      continue;
    }
    if (!inst.rb) {
      if (inst.spec.dynamic) {
        const up = unspawnedPoseOf(film, inst, fr);
        inst.poses[fr] = {
          frame: fr,
          x: up.pivot[0],
          y: up.pivot[1],
          angle: up.angle,
          vx: up.vx,
          vy: up.vy,
          supported: true,
        };
      }
      continue;
    }
    if (inst.kinematicNow) {
      if (fr + 1 >= inst.spec.activePushEnd) {
        const curPose = cache.get(film)?.propByFrame.get(inst.spec.id)?.[fr];
        const tr = inst.rb.translation();
        const rot = inst.rb.rotation();
        const vx0 = curPose?.vx ?? 0;
        const vy0 = curPose?.vy ?? 0;
        world.removeRigidBody(inst.rb);
        const dynRb = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(curPose ? curPose.x / ppm : tr.x, curPose ? curPose.y / ppm : tr.y)
            .setRotation(curPose ? curPose.angle * DEG : rot)
            .setLinvel(vx0 / ppm, vy0 / ppm)
            .setCcdEnabled(ccdEnabled)
            .setCanSleep(false),
        );
        inst.rb = dynRb;
        inst.cols = attachPropTriangles(world, dynRb, inst.spec, ppm, dynGroups);
        inst.kinematicNow = false;
      } else {
        const nextPose = cache.get(film)?.propByFrame.get(inst.spec.id)?.[fr + 1];
        if (nextPose) {
          inst.rb.setNextKinematicTranslation({ x: nextPose.x / ppm, y: nextPose.y / ppm });
          inst.rb.setNextKinematicRotation(nextPose.angle * DEG);
        }
      }
    }
    if (inst.spec.dynamic) {
      const tr = inst.rb.translation();
      const ang = inst.rb.rotation() * RAD;
      const lv = inst.rb.linvel();
      const sup = inst.touched ? inst.cols.some((col) => isColliderSupported(world, col)) : true;
      inst.poses[fr] = {
        frame: fr,
        x: tr.x * ppm,
        y: tr.y * ppm,
        angle: ang,
        vx: lv.x * ppm,
        vy: lv.y * ppm,
        supported: sup,
      };
    }
  }
}

function createBystanderSweepGuard(
  film: Film,
  spec: ImpactSpec,
  ci: number,
  projPlane: string,
  p: Film['data']['props'][number],
): BystanderSweepGuard {
  const bystanderIndices: number[] = [];
  for (let oj = 0; oj < film.data.characters.length; oj++) {
    if (oj !== ci) bystanderIndices.push(oj);
  }
  if (bystanderIndices.length === 0) {
    return { hasBystanders: false, checkStep: () => {} };
  }

  const propAsset = film.assets.get(p.asset)!;
  const projTrisLocal: Tri2[] = (() => {
    if (spec.body.collider?.type === 'box') {
      const corners: V2[] = (
        [
          [0, 0],
          [propAsset.width, 0],
          [propAsset.width, propAsset.height],
          [0, propAsset.height],
        ] as V2[]
      ).map((q) => {
        const l = artToLocal(q, propAsset.pivot);
        return [l[0] * p.scale, l[1] * p.scale] as V2;
      });
      return [
        ensureCcwTri(corners[0]!, corners[1]!, corners[2]!),
        ensureCcwTri(corners[0]!, corners[2]!, corners[3]!),
      ];
    }
    if (spec.body.collider?.type === 'hull') {
      return triangulateFilledElements([[convexHull(spec.body.collider.points)]]).map(([a, b, c]) => {
        const pa = artToLocal(a, propAsset.pivot);
        const pb = artToLocal(b, propAsset.pivot);
        const pc = artToLocal(c, propAsset.pivot);
        return ensureCcwTri(
          [pa[0] * p.scale, pa[1] * p.scale],
          [pb[0] * p.scale, pb[1] * p.scale],
          [pc[0] * p.scale, pc[1] * p.scale],
        );
      });
    }
    return propSolidTrianglesArt(film, p.id).map(([a, b, c]) => {
      const pa = artToLocal(a, propAsset.pivot);
      const pb = artToLocal(b, propAsset.pivot);
      const pc = artToLocal(c, propAsset.pivot);
      return ensureCcwTri(
        [pa[0] * p.scale, pa[1] * p.scale],
        [pb[0] * p.scale, pb[1] * p.scale],
        [pc[0] * p.scale, pc[1] * p.scale],
      );
    });
  })();

  const projMaxRadiusPx = Math.max(
    4,
    ...projTrisLocal.flatMap((t) => t.map((v) => Math.hypot(v[0], v[1]))),
  );

  const projTrisAt = (piv: V2, angDeg: number): Tri2[] =>
    projTrisLocal.map(([a, b, c]) => {
      const ra = rotate(a, angDeg);
      const rb = rotate(b, angDeg);
      const rc = rotate(c, angDeg);
      return [
        [piv[0] + ra[0], piv[1] + ra[1]],
        [piv[0] + rb[0], piv[1] + rb[1]],
        [piv[0] + rc[0], piv[1] + rc[1]],
      ];
    });

  interface BoneSil {
    bone: string;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    getTris: () => Tri2[];
  }
  interface CharSil {
    oj: number;
    charId: string;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    bones: BoneSil[];
  }

  const silCache = new Map<number, CharSil | null>();
  const maxFr = film.data.output.durationFrames - 1;
  const stride = maxFr + 1;
  const surfPlaneMap = new Map(film.data.stage.surfaces.map((s) => [s.id, s.plane ?? 'main']));
  const stateCache = new Map<number, ReturnType<typeof characterState>>();
  const getState = (oj: number, clampedFr: number) => {
    const k = oj * stride + clampedFr;
    let s = stateCache.get(k);
    if (!s) {
      s = characterState(film, oj, clampedFr);
      stateCache.set(k, s);
    }
    return s;
  };

  const getSil = (oj: number, fr: number): CharSil | null => {
    const clampedFr = clamp(fr, 0, maxFr);
    const key = oj * stride + clampedFr;
    if (silCache.has(key)) return silCache.get(key)!;
    const oc = film.data.characters[oj]!;
    const st = getState(oj, clampedFr);
    const surfId = st.walk.surfaceId ?? oc.on;
    const oPlane = surfPlaneMap.get(surfId) ?? 'main';
    if (oPlane !== projPlane) {
      silCache.set(key, null);
      return null;
    }
    const oRig = film.rigs.get(oc.pack)!;
    const oPack = film.packs.get(oc.pack)!;
    const fk = forwardKinematics(oRig, oPack, oc.character, {
      angle: (bn) => st.angles.get(bn)!,
      variant: (bn) => st.variants.get(bn) ?? 'default',
    });
    const sgn = st.fx >= 0 ? 1 : -1;
    const paper = Math.abs(st.fx);
    const sc = oc.scale;
    let cMinX = Infinity;
    let cMaxX = -Infinity;
    let cMinY = Infinity;
    let cMaxY = -Infinity;
    const bones: BoneSil[] = [];
    for (const pt of fk) {
      const px = st.root[0] + st.fx * pt.pos[0] * sc;
      const py = st.root[1] + pt.pos[1] * sc;
      const sq = st.squash.get(pt.bone) ?? 1;
      const wAng = sgn * pt.angle;
      const toW = (q: V2): V2 => {
        const l = artToLocal(q, pt.asset.pivot);
        const r = rotate([sgn * sq * sc * l[0], sc * l[1]], wAng);
        return [px + paper * r[0], py + r[1]];
      };
      // Bao hộp thế giới từ 4 góc khung asset (mọi nét vẽ tô kín của asset đều nằm trong [0, width] × [0, height]).
      const corners: V2[] = [
        [0, 0],
        [pt.asset.width, 0],
        [pt.asset.width, pt.asset.height],
        [0, pt.asset.height],
      ];
      let bMinX = Infinity;
      let bMaxX = -Infinity;
      let bMinY = Infinity;
      let bMaxY = -Infinity;
      for (const qc of corners) {
        const wc = toW(qc);
        if (wc[0] < bMinX) bMinX = wc[0];
        if (wc[0] > bMaxX) bMaxX = wc[0];
        if (wc[1] < bMinY) bMinY = wc[1];
        if (wc[1] > bMaxY) bMaxY = wc[1];
      }
      if (bMinX < cMinX) cMinX = bMinX;
      if (bMaxX > cMaxX) cMaxX = bMaxX;
      if (bMinY < cMinY) cMinY = bMinY;
      if (bMaxY > cMaxY) cMaxY = bMaxY;
      let cachedTris: Tri2[] | null = null;
      bones.push({
        bone: pt.bone,
        minX: bMinX,
        maxX: bMaxX,
        minY: bMinY,
        maxY: bMaxY,
        getTris: () => {
          if (cachedTris) return cachedTris;
          const artTris = assetSolidTrianglesArt(pt.asset);
          const wTris: Tri2[] = [];
          for (const [ta, tb, tc] of artTris) {
            const wa = toW(ta);
            const wb = toW(tb);
            const wc = toW(tc);
            if (triangleArea(wa, wb, wc) >= 0.05) {
              wTris.push(ensureCcwTri(wa, wb, wc));
            }
          }
          cachedTris = wTris;
          return wTris;
        },
      });
    }
    const out: CharSil | null = bones.length > 0 ? { oj, charId: oc.id, minX: cMinX, maxX: cMaxX, minY: cMinY, maxY: cMaxY, bones } : null;
    silCache.set(key, out);
    return out;
  };

  const interpBoneTris = (b0: BoneSil | undefined, b1: BoneSil, u: number): { bone: string; minX: number; maxX: number; minY: number; maxY: number; tris: Tri2[] } => {
    const t1List = b1.getTris();
    if (!b0 || u >= 1 - 1e-6) return { bone: b1.bone, minX: b1.minX, maxX: b1.maxX, minY: b1.minY, maxY: b1.maxY, tris: t1List };
    const t0List = b0.getTris();
    if (u <= 1e-6) return { bone: b0.bone, minX: b0.minX, maxX: b0.maxX, minY: b0.minY, maxY: b0.maxY, tris: t0List };
    if (t0List.length !== t1List.length) {
      return u < 0.5
        ? { bone: b0.bone, minX: b0.minX, maxX: b0.maxX, minY: b0.minY, maxY: b0.maxY, tris: t0List }
        : { bone: b1.bone, minX: b1.minX, maxX: b1.maxX, minY: b1.minY, maxY: b1.maxY, tris: t1List };
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const tris: Tri2[] = t1List.map((t1, idx) => {
      const t0 = t0List[idx]!;
      const lv = (p0: V2, p1: V2): V2 => {
        const wx = p0[0] + (p1[0] - p0[0]) * u;
        const wy = p0[1] + (p1[1] - p0[1]) * u;
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
        return [wx, wy];
      };
      return ensureCcwTri(lv(t0[0], t1[0]), lv(t0[1], t1[1]), lv(t0[2], t1[2]));
    });
    return { bone: b1.bone, minX, maxX, minY, maxY, tris };
  };

  // Cận trên bán kính vươn tối đa từ `root` tính thuần theo chuỗi khớp `rig.order` + neo `anchors` + kích thước `asset`
  // (bất đẳng thức tam giác chính xác, không hằng số ma thuật) để lọc nhanh O(1) trước khi chạy FK và tam giác hóa.
  const bystanderReachBoundPx = new Map<number, number>();
  for (const oj of bystanderIndices) {
    const oc = film.data.characters[oj]!;
    const oRig = film.rigs.get(oc.pack)!;
    const oPack = film.packs.get(oc.pack)!;
    const chDef = oRig.data.characters.find((x) => x.id === oc.character)!;
    const assetsOfBone = (boneId: string): Asset[] => {
      const sk = chDef.skin[boneId];
      if (!sk) return [];
      const ids = [sk.default, ...Object.values(sk.variants ?? {})];
      return ids.map((id) => oPack.assets.get(id)).filter((a): a is Asset => a !== undefined);
    };
    const chainReach = new Map<string, number>();
    let maxReachArt = 0;
    for (const b of oRig.order) {
      let pivotReach = 0;
      if (b.parent !== null && b.attach !== null) {
        let maxStep = 0;
        for (const pa of assetsOfBone(b.parent)) {
          const anc = pa.anchors[b.attach];
          if (anc) {
            const loc = artToLocal(anc, pa.pivot);
            maxStep = Math.max(maxStep, Math.hypot(loc[0], loc[1]));
          }
        }
        pivotReach = (chainReach.get(b.parent) ?? 0) + maxStep;
      }
      chainReach.set(b.id, pivotReach);
      let maxSelfCorner = 0;
      for (const ba of assetsOfBone(b.id)) {
        const dx = 1.5 * Math.max(ba.pivot[0], ba.width - ba.pivot[0]);
        const dy = 1.5 * Math.max(ba.pivot[1], ba.height - ba.pivot[1]);
        maxSelfCorner = Math.max(maxSelfCorner, Math.hypot(dx, dy));
      }
      maxReachArt = Math.max(maxReachArt, pivotReach + maxSelfCorner);
    }
    bystanderReachBoundPx.set(oj, oc.scale * maxReachArt + 2);
  }

  return {
    hasBystanders: true,
    checkStep(fr, sub1Based, t0, t1, prePivot, preAngDeg, postPivot, postAngDeg) {
      const sMinX = Math.min(prePivot[0], postPivot[0]) - projMaxRadiusPx;
      const sMaxX = Math.max(prePivot[0], postPivot[0]) + projMaxRadiusPx;
      const sMinY = Math.min(prePivot[1], postPivot[1]) - projMaxRadiusPx;
      const sMaxY = Math.max(prePivot[1], postPivot[1]) + projMaxRadiusPx;
      const cFr1 = clamp(fr, 0, maxFr);
      const cFr0 = clamp(fr - 1, 0, maxFr);

      for (const oj of bystanderIndices) {
        const oc = film.data.characters[oj]!;
        const st1 = getState(oj, cFr1);
        if ((surfPlaneMap.get(st1.walk.surfaceId ?? oc.on) ?? 'main') !== projPlane) continue;
        const st0 = fr > 0 ? getState(oj, cFr0) : st1;
        const bound = bystanderReachBoundPx.get(oj)!;
        const rMinX = Math.min(st0.root[0], st1.root[0]) - bound;
        const rMaxX = Math.max(st0.root[0], st1.root[0]) + bound;
        const rMinY = Math.min(st0.root[1], st1.root[1]) - bound;
        const rMaxY = Math.max(st0.root[1], st1.root[1]) + bound;
        if (sMaxX < rMinX || sMinX > rMaxX || sMaxY < rMinY || sMinY > rMaxY) continue;

        const sil1 = getSil(oj, fr);
        if (!sil1) continue;
        const sil0 = fr > 0 ? getSil(oj, fr - 1) : sil1;
        const cMinX = sil0 ? Math.min(sil0.minX, sil1.minX) : sil1.minX;
        const cMaxX = sil0 ? Math.max(sil0.maxX, sil1.maxX) : sil1.maxX;
        const cMinY = sil0 ? Math.min(sil0.minY, sil1.minY) : sil1.minY;
        const cMaxY = sil0 ? Math.max(sil0.maxY, sil1.maxY) : sil1.maxY;
        if (sMaxX < cMinX || sMinX > cMaxX || sMaxY < cMinY || sMinY > cMaxY) continue;

        const dAng = wrapDeg(postAngDeg - preAngDeg);
        const stepDisp = Math.hypot(postPivot[0] - prePivot[0], postPivot[1] - prePivot[1]) + Math.abs(dAng) * DEG * projMaxRadiusPx;
        const nSlice = Math.max(1, Math.ceil(stepDisp / 6));
        const bone0Map = sil0 ? new Map(sil0.bones.map((b) => [b.bone, b])) : new Map<string, BoneSil>();

        for (let s = 0; s < nSlice; s++) {
          const uA = s / nSlice;
          const uB = (s + 1) / nSlice;
          const uMid = (uA + uB) * 0.5;
          const tFrame = t0 + (t1 - t0) * uMid;
          const pivA: V2 = [prePivot[0] + (postPivot[0] - prePivot[0]) * uA, prePivot[1] + (postPivot[1] - prePivot[1]) * uA];
          const pivB: V2 = [prePivot[0] + (postPivot[0] - prePivot[0]) * uB, prePivot[1] + (postPivot[1] - prePivot[1]) * uB];
          const angA = preAngDeg + dAng * uA;
          const angB = preAngDeg + dAng * uB;
          const trisA = projTrisAt(pivA, angA);
          const trisB = projTrisAt(pivB, angB);

          for (const b1 of sil1.bones) {
            const b0 = bone0Map.get(b1.bone);
            const bBoxMinX = b0 ? Math.min(b0.minX, b1.minX) : b1.minX;
            const bBoxMaxX = b0 ? Math.max(b0.maxX, b1.maxX) : b1.maxX;
            const bBoxMinY = b0 ? Math.min(b0.minY, b1.minY) : b1.minY;
            const bBoxMaxY = b0 ? Math.max(b0.maxY, b1.maxY) : b1.maxY;
            if (sMaxX < bBoxMinX || sMinX > bBoxMaxX || sMaxY < bBoxMinY || sMinY > bBoxMaxY) continue;
            const bInterp = interpBoneTris(b0, b1, tFrame);
            for (let ti = 0; ti < trisA.length; ti++) {
              const swept = convexHull([...trisA[ti]!, ...trisB[ti]!]);
              if (swept.length < 3) continue;
              let pLoX = Infinity, pHiX = -Infinity, pLoY = Infinity, pHiY = -Infinity;
              for (const v of swept) {
                if (v[0] < pLoX) pLoX = v[0];
                if (v[0] > pHiX) pHiX = v[0];
                if (v[1] < pLoY) pLoY = v[1];
                if (v[1] > pHiY) pHiY = v[1];
              }
              if (pHiX < bInterp.minX || pLoX > bInterp.maxX || pHiY < bInterp.minY || pLoY > bInterp.maxY) continue;

              for (const bTri of bInterp.tris) {
                if (!intersects(swept, bTri)) continue;

                // Tìm nhị phân thời điểm va chạm đầu tiên trong đoạn [uA, uB].
                let lo = uA;
                let hi = uB;
                for (let it = 0; it < 8; it++) {
                  const mid = (lo + hi) * 0.5;
                  const pivM: V2 = [prePivot[0] + (postPivot[0] - prePivot[0]) * mid, prePivot[1] + (postPivot[1] - prePivot[1]) * mid];
                  const angM = preAngDeg + dAng * mid;
                  const triM = projTrisAt(pivM, angM)[ti]!;
                  const sweptM = convexHull([...trisA[ti]!, ...triM]);
                  if (sweptM.length >= 3 && intersects(sweptM, bTri)) hi = mid;
                  else lo = mid;
                }
                const pivHit: V2 = [prePivot[0] + (postPivot[0] - prePivot[0]) * hi, prePivot[1] + (postPivot[1] - prePivot[1]) * hi];
                const angHit = preAngDeg + dAng * hi;
                const triHit = projTrisAt(pivHit, angHit)[ti]!;
                const polyHit = intersects(triHit, bTri) ? triHit : convexHull([...trisA[ti]!, ...triHit]);
                const contactPt = firstOverlapPoint(polyHit, bTri);

                fail(
                  'IMPACT_PATH_HITS_CHARACTER',
                  `film.interactions(${spec.id}) frame ${fr}`,
                  `projectile "${p.id}" hits non-target character "${sil1.charId}" (${bInterp.bone}) at frame ${fr} substep ${sub1Based}/${SUBSTEPS} first contact [${contactPt[0].toFixed(1)}, ${contactPt[1].toFixed(1)}]`,
                );
              }
            }
          }
        }
      }
    },
  };
}

interface FallProjectileInput {
  tx: number;
  ty: number;
  rotRad: number;
  vxM: number;
  vyM: number;
  angVelRad: number;
  preContactVxM: number;
  massKg: number;
  pcx: number;
  pcy: number;
  radiusPx: number;
  boundsPx: [number, number, number, number];
  propSimEnd: number;
  makeColliderDesc: (groups: number) => InstanceType<typeof RAPIER.ColliderDesc>;
}

/** Mô phỏng ngã đa đoạn Rapier có khớp RevoluteJoint + bone.limits, chống xuyên sàn, tương tác hai chiều với vật va và đạt tư thế nghỉ. */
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
  projectile?: FallProjectileInput,
  otherPropSpecs: ImpactOtherPropSpec[] = [],
  bystanderGuard?: BystanderSweepGuard,
): {
  frames: Map<number, { root: V2; angles: Map<string, number> }>;
  propPoses: Map<number, PropFramePose>;
  secondaryPropPoses: Map<string, (PropFramePose | undefined)[]>;
  propContacts: PropContactEvent[];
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
  world.integrationParameters.normalizedAllowedLinearError = 0.001;
  world.integrationParameters.contact_natural_frequency = 0.5 * fps * SUBSTEPS;
  const dt = 1 / (fps * SUBSTEPS);
  world.integrationParameters.dt = dt;

  // Nhóm va chạm: sàn/tường/đạo cụ tĩnh = 0x0001; đốt xương = 0x0002; vật phóng = 0x0004; đạo cụ động khác cùng mặt phẳng = 0x0008.
  const ENV_GROUP = (0x0001 << 16) | 0xffff;
  const LIMB_GROUP = (0x0002 << 16) | (0x0001 | 0x0004 | 0x0008);
  const PROP_GROUP = (0x0004 << 16) | (0x0001 | 0x0002 | 0x0008);
  const OTHER_DYN_GROUP = (0x0008 << 16) | (0x0001 | 0x0002 | 0x0004 | 0x0008);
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
  const boneActiveSources: Array<{
    rb: ReturnType<typeof world.createRigidBody>;
    radiusPx: number;
    boundsPx: [number, number, number, number];
  }> = [];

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
  let charMomentumX = 0;

  for (const b of rig.order) {
    if (allowedSet && b.parent !== null && !allowedSet.has(b.id)) continue;
    if (b.parent !== null && !bodies.has(b.parent)) continue;
    const pt = partMap.get(b.id)!;
    const wx = preState.root[0] + preState.fx * pt.pos[0] * c.scale;
    const wy = preState.root[1] + pt.pos[1] * c.scale;
    const hFrac = clamp((wy - minY0) / Math.max(1, maxY0 - minY0), 0, 1);
    const wAngRad = (sign * pt.angle) * DEG;
    const hull = boneOutlineHull(pt.asset).map((q) => {
      const l = artToLocal(q, pt.asset.pivot);
      return [sign * l[0] * c.scale, l[1] * c.scale] as V2;
    });
    if (hull.length < 3) fail('PHYSICS_COLLIDER', `${c.id}.${b.id}`, `asset "${pt.asset.id}" outline has no area`);
    boneHullLocal.set(b.id, hull);

    const mass = Math.max(0.4, totalMass * ((areas.get(b.id) ?? 100) / Math.max(1, areaSum)));
    const boneVxM = vx0M * (0.35 + 0.85 * hFrac);
    charMomentumX += mass * boneVxM;
    const rbDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(wx / ppm, wy / ppm)
      .setRotation(wAngRad)
      .setLinvel(boneVxM, 0.08 * Math.abs(vx0M))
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
    boneActiveSources.push({
      rb,
      radiusPx: Math.max(4, ...hull.map((q) => Math.hypot(q[0], q[1]))),
      boundsPx: [
        Math.min(...hull.map((q) => q[0])),
        Math.max(...hull.map((q) => q[0])),
        Math.min(...hull.map((q) => q[1])),
        Math.max(...hull.map((q) => q[1])),
      ],
    });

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
      const joint = world.createImpulseJoint(jData, parentRb, rb, true) as InstanceType<typeof RAPIER.RevoluteImpulseJoint>;
      joint.setLimits(loDeg * DEG, hiDeg * DEG);
      if (!joint.limitsEnabled()) fail('PHYSICS_JOINT_LIMITS', `rig ${rig.data.id} bone ${b.id}`, 'revolute joint limits were not applied');
      if (mat.jointDampingPerKg > 0) joint.configureMotorVelocity(0, mat.jointDampingPerKg * mass);
    }
  }

  let projRb: ReturnType<typeof world.createRigidBody> | null = null;
  let projFallCol: ReturnType<typeof world.createCollider> | null = null;
  if (projectile && impactFrame + 1 < projectile.propSimEnd) {
    // Bảo toàn động lượng ngang tại thời điểm bàn giao sang thế giới hợp nhất.
    const conservedVxM = projectile.preContactVxM - (impactDir * Math.max(impulseNs, Math.abs(charMomentumX))) / Math.max(0.1, projectile.massKg);
    const alongIn = Math.min(projectile.vxM * impactDir, conservedVxM * impactDir, vx0M * impactDir);
    const initProjVxM = alongIn * impactDir;
    projRb = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(projectile.tx, projectile.ty)
        .setRotation(projectile.rotRad)
        .setLinvel(initProjVxM, projectile.vyM)
        .setAngvel(projectile.angVelRad)
        .setCcdEnabled(true)
        .setCanSleep(false),
    );
    projFallCol = world.createCollider(projectile.makeColliderDesc(PROP_GROUP), projRb);
  }

  // Đạo cụ khác cùng mặt phẳng được dựng SAU ragdoll + projRb để bảo toàn tuyệt đối thứ tự island của Rapier khi không chạm.
  const otherInstances = spawnOtherPropsInWorld(
    world,
    N,
    impactFrame + 1,
    otherPropSpecs,
    ppm,
    true,
    ENV_GROUP,
    OTHER_DYN_GROUP,
  );
  const propContacts: PropContactEvent[] = [];

  const frames = new Map<number, { root: V2; angles: Map<string, number> }>();
  const propPoses = new Map<number, PropFramePose>();
  const rootId = rig.order[0]!.id;
  const grounds = surfaces.map((s) => terrainOf(s));
  let minFloorClearancePx = Infinity;
  let maxPoseCorrectionPx = 0;
  let maxPoseErrorPx = 0;
  let calmFrames = 0;
  let restFrame = -1;
  const prevBoneState = new Map<string, { x: number; y: number; deg: number }>();
  for (const b of rig.order) {
    const rb = bodies.get(b.id);
    if (rb) {
      const tr = rb.translation();
      prevBoneState.set(b.id, { x: tr.x * ppm, y: tr.y * ppm, deg: rb.rotation() * RAD });
    }
  }

  // Frame impactFrame: giữ chính xác tư thế FK preState (liên tục vị trí 0 px lúc chuyển điều khiển!).
  frames.set(impactFrame, { root: [preState.root[0], preState.root[1]], angles: new Map(preState.angles) });

  try {
    for (let fr = impactFrame + 1; fr < N; fr++) {
      if (projRb && projectile && fr === projectile.propSimEnd) {
        world.removeRigidBody(projRb);
        projRb = null;
        projFallCol = null;
      }
      for (let sub = 0; sub < SUBSTEPS; sub++) {
        let prePivot: V2 | null = null;
        let preAngDeg = 0;
        if (projRb && projectile && bystanderGuard?.hasBystanders) {
          const ptr0 = projRb.translation();
          preAngDeg = projRb.rotation() * RAD;
          const poff0 = rotate([projectile.pcx, projectile.pcy], preAngDeg);
          prePivot = [ptr0.x * ppm - poff0[0], ptr0.y * ppm - poff0[1]];
        }
        ensureOtherPropsSpawnedNear(
          film,
          world,
          otherInstances,
          fr,
          dt,
          ppm,
          projRb && projectile
            ? [{ rb: projRb, radiusPx: projectile.radiusPx, boundsPx: projectile.boundsPx }, ...boneActiveSources]
            : boneActiveSources,
        );
        world.step();
        if (projRb && projFallCol && projectile) {
          stepOtherPropContacts(world, [projFallCol], otherInstances, fr, sub + 1, true, ppm, propContacts);
          if (prePivot && bystanderGuard?.hasBystanders) {
            const ptr1 = projRb.translation();
            const postAngDeg = projRb.rotation() * RAD;
            const poff1 = rotate([projectile.pcx, projectile.pcy], postAngDeg);
            const postPivot: V2 = [ptr1.x * ppm - poff1[0], ptr1.y * ppm - poff1[1]];
            bystanderGuard.checkStep(fr, sub + 1, sub / SUBSTEPS, (sub + 1) / SUBSTEPS, prePivot, preAngDeg, postPivot, postAngDeg);
          }
        } else if (otherInstances.some((inst) => inst.touched)) {
          stepOtherPropContacts(world, [], otherInstances, fr, sub + 1, true, ppm, propContacts);
        }
      }
      recordOtherPropEndOfFrame(film, world, otherInstances, fr, ppm, true, OTHER_DYN_GROUP);
      if (projRb && projFallCol && projectile) {
        const ptr = projRb.translation();
        const pang = projRb.rotation() * RAD;
        const poff = rotate([projectile.pcx, projectile.pcy], pang);
        const plv = projRb.linvel();
        propPoses.set(fr, {
          frame: fr,
          x: ptr.x * ppm - poff[0],
          y: ptr.y * ppm - poff[1],
          angle: pang,
          vx: plv.x * ppm,
          vy: plv.y * ppm,
          supported: isColliderSupported(world, projFallCol),
        });
      }
      const rootRb = bodies.get(rootId)!;
      const rtr = rootRb.translation();
      const rootWorld: [number, number] = [rtr.x * ppm, rtr.y * ppm];
      const worldDeg = new Map<string, number>();
      const localAngles = new Map<string, number>();
      let keWeightedSum = 0;
      let massSum = 0;

      for (const b of rig.order) {
        const rb = bodies.get(b.id);
        if (!rb) {
          localAngles.set(b.id, preState.angles.get(b.id)!);
          continue;
        }
        const btr = rb.translation();
        const curX = btr.x * ppm;
        const curY = btr.y * ppm;
        const wDeg = rb.rotation() * RAD;
        const prev = prevBoneState.get(b.id);
        if (prev) {
          const vxPx = (curX - prev.x) * fps;
          const vyPx = (curY - prev.y) * fps;
          const omegaRad = wrapDeg(wDeg - prev.deg) * DEG * fps;
          const mBone = rb.mass();
          const iBonePx2 = rb.principalInertia() * ppm * ppm;
          keWeightedSum += mBone * (vxPx * vxPx + vyPx * vyPx) + iBonePx2 * omegaRad * omegaRad;
          massSum += mBone;
        }
        prevBoneState.set(b.id, { x: curX, y: curY, deg: wDeg });
        worldDeg.set(b.id, wDeg);
        if (b.parent === null) {
          localAngles.set(b.id, wrapDeg(sign * wDeg));
        } else {
          const pDeg = worldDeg.get(b.parent)!;
          const relWorld = wrapDeg(wDeg - pDeg);
          const rawLocal = sign * relWorld;
          const lim = fallLimits.get(b.id)!;
          localAngles.set(b.id, clamp(rawLocal, lim.min, lim.max));
        }
      }
      const maxSpeed = massSum > 0 ? Math.sqrt(keWeightedSum / massSum) : 0;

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
            const edgeDx = Math.min(wx - G.x0, G.x1 - wx);
            // Điểm chạm thành bên vách bậc (cận mép x0/x1 hơn mặt trên: edgeDx < -clr) có pháp tuyến ngang, không phải lún mặt sàn từ trên xuống.
            if (clr > -SLAB_PX && (clr >= 0 || -clr <= edgeDx) && clr < frameClear) frameClear = clr;
          }
        }
      }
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

  const secondaryPropPoses = new Map<string, (PropFramePose | undefined)[]>();
  for (const inst of otherInstances) {
    if (inst.touched && inst.spec.dynamic) {
      const sliced: (PropFramePose | undefined)[] = new Array(N);
      for (let fr = Math.max(impactFrame + 1, inst.firstTouchFrame); fr < N; fr++) {
        if (inst.poses[fr]) sliced[fr] = inst.poses[fr];
      }
      secondaryPropPoses.set(inst.spec.id, sliced);
    }
  }

  return {
    frames,
    propPoses,
    secondaryPropPoses,
    propContacts,
    minFloorClearancePx: Number.isFinite(minFloorClearancePx) ? minFloorClearancePx : 0,
    maxPoseCorrectionPx,
    maxPoseErrorPx,
    restFrame,
  };
}

/** x của nét ngoài cùng trên tập các phần tử chịu lực (có thể lõm/nhiều vòng, khung pivot) tại độ cao y, phía đối diện nhân vật. */
function nearShapeX(elements: readonly (readonly (readonly V2[])[])[], y: number, faceSign: 1 | -1): number {
  let best = faceSign > 0 ? Infinity : -Infinity;
  for (const subpaths of elements) {
    for (const poly of subpaths) {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
        if ((a[1] - y) * (b[1] - y) > 0 || a[1] === b[1]) continue;
        const x = a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]);
        best = faceSign > 0 ? Math.min(best, x) : Math.max(best, x);
      }
    }
  }
  return Number.isFinite(best) ? best : NaN;
}

/**
 * Sai số lớn nhất (px thế giới) giữa tay (contactWorld của pose thật) và điểm tiếp xúc trên vật ở các frame [from, to):
 * tạm ghi override ứng viên vào thế giới đang dựng như probeCharacterMotion, luôn khôi phục. Pose lỗi ⇒ Infinity.
 */
function probeHandContact(
  film: Film,
  ci: number,
  ov: (CharFrameOverride | undefined)[],
  contacts: string[],
  from: number,
  to: number,
  target: (fr: number, k: number) => V2,
): { err: number; why: string } {
  const world = cache.get(film)!;
  const before = world.charByFrame.get(ci);
  const merged = before ? [...before] : new Array<CharFrameOverride | undefined>(ov.length);
  for (let fr = 0; fr < ov.length; fr++) if (ov[fr]) merged[fr] = ov[fr];
  world.charByFrame.set(ci, merged);
  try {
    let worst = 0;
    for (let fr = from; fr < to; fr++) {
      for (let k = 0; k < contacts.length; k++) {
        const hand = contactWorld(film, ci, fr, contacts[k]!);
        const t = target(fr, k);
        worst = Math.max(worst, Math.hypot(hand[0] - t[0], hand[1] - t[1]));
        if (worst > CONTACT_TOL_PX) return { err: worst, why: `f${fr} ${contacts[k]} misses the contact by ${worst.toFixed(2)} px` };
      }
    }
    return { err: worst, why: '' };
  } catch (e) {
    if (e instanceof StudioError) return { err: Infinity, why: e.detail };
    throw e;
  } finally {
    if (before) world.charByFrame.set(ci, before);
    else world.charByFrame.delete(ci);
  }
}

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
  const launchSpeedPx = Math.hypot(spec.velocity[0], spec.velocity[1]);
  const launchSpeedMps = launchSpeedPx / ppm;
  if (launchSpeedMps > MAX_IMPACT_SPEED_MPS + 1e-9) {
    const maxPx = MAX_IMPACT_SPEED_MPS * ppm;
    fail(
      'IMPACT_OVERSPEED',
      `film.interactions(${spec.id}).velocity`,
      `projectile "${p.id}" speed ${launchSpeedPx.toFixed(1)} px/s (${launchSpeedMps.toFixed(1)} m/s) exceeds discrete simulation limit ${maxPx.toFixed(1)} px/s (${MAX_IMPACT_SPEED_MPS} m/s at ${fps} fps × ${SUBSTEPS} substeps)`,
    );
  }

  const ontoSurf = film.data.stage.surfaces.find((s) => s.id === spec.onto)!;
  const preFrame = Math.max(0, spec.launchFrame - 1);
  const preChar = characterState(film, ci, preFrame, undefined, true);
  const charSurfId = preChar.walk.surfaceId ?? c.on;
  const charSurf = film.data.stage.surfaces.find((s) => s.id === charSurfId)!;
  const charPlane = charSurf.plane ?? 'main';
  const projPlane = spec.plane ?? ontoSurf.plane ?? 'main';
  const samePlane = charPlane === projPlane;

  const { pivot: initPivot, angle: initAngle } = propInitialStateAt(
    film,
    p.id,
    spec.launchFrame,
    `film.interactions(${spec.id})`,
    false,
    ontoSurf,
  );
  const propSimEnd = nextGripFrameOf(film, p.id, spec.launchFrame);

  // Đa giác thế giới 15 đốt xương thật của nhân vật (khớp 100% với hits.ts bodyParts — không dùng hộp xấp xỉ thu gọn).
  const charBonePolysAt = (fr: number): V2[][] => {
    const st = fr === preFrame ? preChar : characterState(film, ci, fr, undefined, true);
    const fk = forwardKinematics(rig, pack, c.character, {
      angle: (b) => st.angles.get(b)!,
      variant: (b) => st.variants.get(b) ?? 'default',
    });
    const sgn = st.fx >= 0 ? 1 : -1;
    const paper = Math.abs(st.fx);
    const sc = c.scale;
    return fk.map((pt) => {
      const px = st.root[0] + st.fx * pt.pos[0] * sc;
      const py = st.root[1] + pt.pos[1] * sc;
      const sq = st.squash.get(pt.bone) ?? 1;
      const a = pt.asset;
      return ([[0, 0], [a.width, 0], [a.width, a.height], [0, a.height]] as V2[]).map((q) => {
        const l = artToLocal(q, a.pivot);
        const r = rotate([sgn * sq * sc * l[0], sc * l[1]], sgn * pt.angle);
        return [px + paper * r[0], py + r[1]] as V2;
      });
    });
  };

  const sign = preChar.fx >= 0 ? 1 : -1;
  const prePolys = charBonePolysAt(preFrame);
  let cMinX = Infinity, cMaxX = -Infinity, cMinY = Infinity, cMaxY = -Infinity;
  for (const poly of prePolys) {
    for (const [wx, wy] of poly) {
      if (wx < cMinX) cMinX = wx;
      if (wx > cMaxX) cMaxX = wx;
      if (wy < cMinY) cMinY = wy;
      if (wy > cMaxY) cMaxY = wy;
    }
  }
  const bodyCenterX = preChar.root[0];
  const bodyHw = clamp((cMaxX - cMinX) * 0.28, 18 * c.scale, 55 * c.scale);
  const bodyHh = Math.max(30 * c.scale, (cMaxY - cMinY) * 0.48);
  const bodyCenterY = cMinY + bodyHh;

  // Thân đạo cụ bay trong Rapier (hỗ trợ box / hull / outlineCollider đồng nhất với drop & push).
  const propAsset = film.assets.get(p.asset)!;
  const useHull =
    spec.body.collider?.type === 'hull' ||
    spec.body.collider?.type === 'outline' ||
    (spec.body.collider === undefined && Boolean(p.outlineCollider));
  let pcx = 0;
  let pcy = 0;
  let hullScaled: V2[] | null = null;
  let boxHw = 4;
  let boxHh = 4;
  let minProjHalfPx = 4;
  if (useHull) {
    const artPts = spec.body.collider?.type === 'hull' ? convexHull(spec.body.collider.points) : propOutlineArt(film, p.id);
    hullScaled = artPts.map((q) => {
      const l = artToLocal(q, propAsset.pivot);
      return [l[0] * p.scale, l[1] * p.scale] as V2;
    });
    if (hullScaled.length < 3 || polygonArea(hullScaled) < 1) {
      fail('PHYSICS_COLLIDER', `film.interactions(${spec.id})`, `prop "${p.id}" collider hull has degenerate area (< 1 px²)`);
    }
    const hMinX = Math.min(...hullScaled.map((q) => q[0]));
    const hMaxX = Math.max(...hullScaled.map((q) => q[0]));
    const hMinY = Math.min(...hullScaled.map((q) => q[1]));
    const hMaxY = Math.max(...hullScaled.map((q) => q[1]));
    minProjHalfPx = Math.max(4, Math.min((hMaxX - hMinX) / 2, (hMaxY - hMinY) / 2));
  } else {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const q of [[0, 0], [propAsset.width, 0], [propAsset.width, propAsset.height], [0, propAsset.height]] as V2[]) {
      const l = artToLocal(q, propAsset.pivot);
      const sx = l[0] * p.scale, sy = l[1] * p.scale;
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    boxHw = Math.max(4, (maxX - minX) / 2);
    boxHh = Math.max(4, (maxY - minY) / 2);
    minProjHalfPx = Math.min(boxHw, boxHh);
    pcx = (minX + maxX) / 2;
    pcy = (minY + maxY) / 2;
  }
  const projRadiusPx = hullScaled
    ? Math.max(4, ...hullScaled.map((q) => Math.hypot(q[0] - pcx, q[1] - pcy)))
    : Math.hypot(boxHw, boxHh);
  const projBoundsPx: [number, number, number, number] = hullScaled
    ? [
        Math.min(...hullScaled.map((q) => q[0] - pcx)),
        Math.max(...hullScaled.map((q) => q[0] - pcx)),
        Math.min(...hullScaled.map((q) => q[1] - pcy)),
        Math.max(...hullScaled.map((q) => q[1] - pcy)),
      ]
    : [-boxHw, boxHw, -boxHh, boxHh];

  const world = new RAPIER.World({ x: 0, y: -g });
  world.integrationParameters.numSolverIterations = INTERACT_SOLVER_ITERS;
  const dt = 1 / (fps * SUBSTEPS);
  // Chia mịn bước con theo điều kiện CFL dựa trên bán kính collider vật phóng (≤ 0,42 × bán bề rộng mỗi bước):
  // giữ microSteps = 1 cho mọi vật/tốc độ thông thường, đồng thời khi microSteps > 1 tắt TOI-CCD phi đàn hồi của Rapier
  // để toàn bộ dải tốc độ cao đều đi qua cùng bộ giải tiếp xúc đàn hồi có restitution đồng nhất.
  const cflStepLimitM = Math.max(0.012, (minProjHalfPx / ppm) * 0.42);
  const microSteps = launchSpeedMps * dt > cflStepLimitM ? Math.ceil((launchSpeedMps * dt) / cflStepLimitM) : 1;
  const dtStep = dt / microSteps;
  world.integrationParameters.dt = dtStep;

  const otherPropSpecs = collectImpactOtherProps(film, spec, projPlane, ontoSurf);
  const bystanderGuard = createBystanderSweepGuard(film, spec, ci, projPlane, p);

  const envSurfaceMap = new Map<string, StageSurface>();
  envSurfaceMap.set(ontoSurf.id, ontoSurf);
  for (const s of film.data.stage.surfaces) {
    if ((s.plane ?? 'main') === projPlane) envSurfaceMap.set(s.id, s);
  }
  const envSurfaces = [...envSurfaceMap.values()];
  const { envByHandle } = addStaticEnvironment(world, film, envSurfaces, projPlane, ppm);

  const projLocalVerts: V2[] = hullScaled ?? [
    [-boxHw, -boxHh],
    [boxHw, -boxHh],
    [boxHw, boxHh],
    [-boxHw, boxHh],
  ];
  const projPolyWorld = (txM: number, tyM: number, angDeg: number): V2[] => {
    const cxPx = txM * ppm;
    const cyPx = tyM * ppm;
    return projLocalVerts.map((pt) => {
      const r = rotate(pt, angDeg);
      return [cxPx + r[0], cyPx + r[1]] as V2;
    });
  };

  const makeProjColliderDesc = (groups?: number) => {
    let desc: InstanceType<typeof RAPIER.ColliderDesc>;
    if (hullScaled) {
      const hd = RAPIER.ColliderDesc.convexHull(new Float32Array(hullScaled.flatMap((q) => [q[0] / ppm, q[1] / ppm])));
      if (!hd) fail('PHYSICS_COLLIDER', `film.interactions(${spec.id})`, `prop "${p.id}" convexHull failed in Rapier`);
      desc = hd;
    } else {
      desc = RAPIER.ColliderDesc.cuboid(boxHw / ppm, boxHh / ppm);
    }
    desc.setFriction(spec.body.friction).setRestitution(spec.body.restitution);
    if (spec.body.massKg !== undefined) desc.setMass(spec.body.massKg);
    else if (p.massKg !== undefined && spec.body.density === undefined) desc.setMass(p.massKg);
    else desc.setDensity(spec.body.density ?? 1.5);
    if (groups !== undefined) desc.setCollisionGroups(groups);
    return desc;
  };

  const off0 = rotate([pcx, pcy], initAngle);
  const projBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic()
      .setTranslation((initPivot[0] + off0[0]) / ppm, (initPivot[1] + off0[1]) / ppm)
      .setRotation(initAngle * DEG)
      .setLinvel(spec.velocity[0] / ppm, spec.velocity[1] / ppm)
      .setAngvel((spec.angularVel ?? 0) * DEG)
      .setCcdEnabled(microSteps === 1)
      .setCanSleep(false),
  );
  const projCol = world.createCollider(makeProjColliderDesc(), projBody);

  const PROXY_GROUP_STAGE1 = (0x0002 << 16) | 0x0007;
  const OTHER_STATIC_GROUP_STAGE1 = (0x0010 << 16) | 0xfffd;
  const OTHER_DYN_GROUP_STAGE1 = (0x0008 << 16) | 0xfffd;

  const mChar = balance.bodyMassKg * c.scale;
  let proxyBody: ReturnType<typeof world.createRigidBody> | null = null;
  let proxyCol: ReturnType<typeof world.createCollider> | null = null;
  if (samePlane) {
    proxyBody = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(bodyCenterX / ppm, bodyCenterY / ppm)
        .setGravityScale(0)
        .lockRotations()
        .setCcdEnabled(microSteps === 1)
        .setCanSleep(false),
    );
    proxyCol = world.createCollider(
      RAPIER.ColliderDesc.cuboid(bodyHw / ppm, bodyHh / ppm)
        .setMass(mChar)
        .setFriction(0.5)
        .setRestitution(spec.body.restitution)
        .setCollisionGroups(PROXY_GROUP_STAGE1),
      proxyBody,
    );
  }

  // Dựng các đạo cụ khác cùng mặt phẳng SAU projBody & proxyBody để giữ nguyên thứ tự island khi không xảy ra va chạm phụ.
  const otherInstancesStage1 = spawnOtherPropsInWorld(
    world,
    N,
    spec.launchFrame,
    otherPropSpecs,
    ppm,
    microSteps === 1,
    OTHER_STATIC_GROUP_STAGE1,
    OTHER_DYN_GROUP_STAGE1,
  );
  const stage1PropContacts: PropContactEvent[] = [];
  let firstEnvContact: {
    kind: 'surface' | 'obstacle';
    id: string;
    frame: number;
    substep: number;
    point: V2;
  } | null = null;

  interface SubSweepSample {
    fr: number;
    sub: number;
    preTx: number;
    preTy: number;
    preAngDeg: number;
    preVxM: number;
    preVyM: number;
    postTx: number;
    postTy: number;
    postAngDeg: number;
    angVelRad: number;
    frameStartPoly: V2[];
  }
  interface DeferredBystanderStep {
    fr: number;
    sub1Based: number;
    t0: number;
    t1: number;
    prePivot: V2;
    preAngDeg: number;
    postPivot: V2;
    postAngDeg: number;
  }
  const sweepLog: SubSweepSample[] = [];
  const postImpactBystanderSteps: DeferredBystanderStep[] = [];

  const propPoses: (PropFramePose | undefined)[] = new Array(N);
  let impactFrame = -1;
  let impactSubstep = -1;
  let impactPoint: V2 | null = null;
  let impulseNs = 0;
  let contactDeltaVMps: number | undefined;
  let impactDir: 1 | -1 = spec.velocity[0] >= 0 ? 1 : -1;
  let impactHeightRatio = 0.55;
  let transitionVxPx = 0;
  let preContactVxM = spec.velocity[0] / ppm;
  const projMassKg = projBody.mass();
  let fallProjInit: FallProjectileInput | undefined;
  let otherPropSpecsAtImpact: ImpactOtherPropSpec[] = otherPropSpecs;

  const pivotOfBody = (txM: number, tyM: number, angDeg: number): V2 => {
    const off = rotate([pcx, pcy], angDeg);
    return [txM * ppm - off[0], tyM * ppm - off[1]];
  };

  try {
    for (let fr = spec.launchFrame; fr < propSimEnd; fr++) {
      let supportedNow = false;
      const initTrF = projBody.translation();
      const frameStartPoly = samePlane && impactFrame < 0 ? projPolyWorld(initTrF.x, initTrF.y, projBody.rotation() * RAD) : [];

      for (let sub = 0; sub < SUBSTEPS; sub++) {
        const subStartTr = projBody.translation();
        const subStartAngDeg = projBody.rotation() * RAD;
        const subStartVxM = projBody.linvel().x;
        const subStartVyM = projBody.linvel().y;

        for (let mStep = 0; mStep < microSteps; mStep++) {
          const preMTr = projBody.translation();
          const preMAngDeg = projBody.rotation() * RAD;
          const preSubVxM = projBody.linvel().x;
          const preSubVyM = projBody.linvel().y;
          const wasBeforeImpact = impactFrame < 0;
          if (wasBeforeImpact) preContactVxM = preSubVxM;

          ensureOtherPropsSpawnedNear(film, world, otherInstancesStage1, fr, dtStep, ppm, [{ rb: projBody, radiusPx: projRadiusPx, boundsPx: projBoundsPx }]);
          world.step();

          stepOtherPropContacts(
            world,
            [projCol],
            otherInstancesStage1,
            fr,
            sub + 1,
            mStep === microSteps - 1,
            ppm,
            stage1PropContacts,
          );

          if (firstEnvContact === null && impactFrame < 0 && envByHandle.size > 0) {
            const pTr = projBody.translation();
            const pRot = projBody.rotation();
            const cosR = Math.cos(pRot);
            const sinR = Math.sin(pRot);
            const stepEnvHits: { kind: 'surface' | 'obstacle'; id: string; wx: number; wy: number }[] = [];
            world.contactPairsWith(projCol, (dstCol) => {
              const meta = envByHandle.get(dstCol.handle);
              if (!meta) return;
              let imp = 0;
              let wxSum = 0;
              let wySum = 0;
              world.contactPair(projCol, dstCol, (m, flipped) => {
                for (let k = 0; k < m.numContacts(); k++) {
                  const jn = m.contactImpulse(k);
                  if (jn <= 1e-4) continue;
                  const lp = flipped ? m.localContactPoint2(k) : m.localContactPoint1(k);
                  const wx = lp ? (pTr.x + lp.x * cosR - lp.y * sinR) * ppm : pTr.x * ppm;
                  const wy = lp ? (pTr.y + lp.x * sinR + lp.y * cosR) * ppm : pTr.y * ppm;
                  imp += jn;
                  wxSum += wx * jn;
                  wySum += wy * jn;
                }
              });
              if (imp > 1e-4) {
                stepEnvHits.push({ kind: meta.kind, id: meta.id, wx: wxSum / imp, wy: wySum / imp });
              }
            });
            if (stepEnvHits.length > 0) {
              stepEnvHits.sort((a, b) =>
                a.kind !== b.kind ? (a.kind === 'obstacle' ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
              );
              const h0 = stepEnvHits[0]!;
              firstEnvContact = {
                kind: h0.kind,
                id: h0.id,
                frame: fr,
                substep: sub + 1,
                point: [h0.wx, h0.wy],
              };
            }
          }

          if (samePlane && proxyBody && proxyCol && impactFrame < 0) {
            let hitImpulse = 0;
            let cnx = 0;
            let cny = 0;
            world.contactPair(projCol, proxyCol, (m) => {
              const n = m.normal();
              for (let k = 0; k < m.numContacts(); k++) {
                const jn = m.contactImpulse(k);
                hitImpulse += jn;
                cnx += n.x * jn;
                cny += n.y * jn;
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
              const postLv = projBody.linvel();
              const dvx = postLv.x - preSubVxM;
              const dvy = postLv.y - (preSubVyM - g * dtStep);
              const cnLen = Math.hypot(cnx, cny);
              const rawNormalDv = cnLen > 1e-6 ? Math.abs((dvx * cnx + dvy * cny) / cnLen) : Math.hypot(dvx, dvy);
              contactDeltaVMps = rawNormalDv;
              impactDir = (Math.abs(pvx) > 1e-4 ? Math.sign(pvx) : Math.sign(spec.velocity[0]) || 1) as 1 | -1;
              impactHeightRatio = clamp((iy - cMinY) / Math.max(1, cMaxY - cMinY), 0, 1);
              transitionVxPx = pvx * ppm;
              world.removeRigidBody(proxyBody);
              proxyBody = null;
              proxyCol = null;
            }
          }

          if (bystanderGuard.hasBystanders) {
            const postMTr = projBody.translation();
            const postMAngDeg = projBody.rotation() * RAD;
            const t0 = (sub + mStep / microSteps) / SUBSTEPS;
            const t1 = (sub + (mStep + 1) / microSteps) / SUBSTEPS;
            const prePiv = pivotOfBody(preMTr.x, preMTr.y, preMAngDeg);
            const postPiv = pivotOfBody(postMTr.x, postMTr.y, postMAngDeg);
            if (wasBeforeImpact) {
              bystanderGuard.checkStep(fr, sub + 1, t0, t1, prePiv, preMAngDeg, postPiv, postMAngDeg);
            } else {
              postImpactBystanderSteps.push({
                fr,
                sub1Based: sub + 1,
                t0,
                t1,
                prePivot: prePiv,
                preAngDeg: preMAngDeg,
                postPivot: postPiv,
                postAngDeg: postMAngDeg,
              });
            }
          }
        }

        const postTr = projBody.translation();
        const postAngDeg = projBody.rotation() * RAD;
        if (samePlane && impactFrame < 0) {
          sweepLog.push({
            fr,
            sub,
            preTx: subStartTr.x,
            preTy: subStartTr.y,
            preAngDeg: subStartAngDeg,
            preVxM: subStartVxM,
            preVyM: subStartVyM,
            postTx: postTr.x,
            postTy: postTr.y,
            postAngDeg,
            angVelRad: projBody.angvel(),
            frameStartPoly,
          });
        }
        if (sub === SUBSTEPS - 1) {
          supportedNow = isColliderSupported(world, projCol);
        }
      }
      recordOtherPropEndOfFrame(film, world, otherInstancesStage1, fr, ppm, microSteps === 1, OTHER_DYN_GROUP_STAGE1);
      const tr = projBody.translation();
      const ang = projBody.rotation() * RAD;
      const off = rotate([pcx, pcy], ang);
      const lv = projBody.linvel();
      if (fr === impactFrame) {
        fallProjInit = {
          tx: tr.x,
          ty: tr.y,
          rotRad: projBody.rotation(),
          vxM: lv.x,
          vyM: lv.y,
          angVelRad: projBody.angvel(),
          preContactVxM,
          massKg: projMassKg,
          pcx,
          pcy,
          radiusPx: projRadiusPx, boundsPx: projBoundsPx,
          propSimEnd,
          makeColliderDesc: makeProjColliderDesc,
        };
        otherPropSpecsAtImpact = otherInstancesStage1.map((inst) => {
          if (!inst.rb) {
            const up = unspawnedPoseOf(film, inst, fr);
            return { ...inst.spec, initPivot: up.pivot, initAngle: up.angle, initVxPx: up.vx, initVyPx: up.vy, touched: false, firstTouchFrame: N };
          }
          const otr = inst.rb.translation();
          const ol = inst.rb.linvel();
          return {
            ...inst.spec,
            initPivot: [otr.x * ppm, otr.y * ppm] as V2,
            initAngle: inst.rb.rotation() * RAD,
            initVxPx: ol.x * ppm,
            initVyPx: ol.y * ppm,
            initAngVelDeg: inst.rb.angvel() * RAD,
            touched: inst.touched,
            firstTouchFrame: inst.firstTouchFrame,
          };
        });
      }
      propPoses[fr] = {
        frame: fr,
        x: tr.x * ppm - off[0],
        y: tr.y * ppm - off[1],
        angle: ang,
        vx: lv.x * ppm,
        vy: lv.y * ppm,
        supported: supportedNow,
      };
      if (impactFrame >= 0 && fr === impactFrame) break;
    }
  } finally {
    world.free();
  }

  let finalPropContacts: PropContactEvent[] = stage1PropContacts;
  const finalSecondaryPropPoses = new Map<string, (PropFramePose | undefined)[]>();
  const secTouchFrame = new Map<string, number>();
  for (const inst of otherInstancesStage1) {
    if (inst.touched && inst.spec.dynamic) {
      const sliced: (PropFramePose | undefined)[] = new Array(N);
      for (let fr = inst.firstTouchFrame; fr < N; fr++) {
        if (inst.poses[fr]) sliced[fr] = inst.poses[fr];
      }
      finalSecondaryPropPoses.set(inst.spec.id, sliced);
      secTouchFrame.set(inst.spec.id, inst.firstTouchFrame);
    }
  }

  // Pha 2 (Quét 15 đốt bodyParts liên tục): nếu vật bay lọt ngoài lõi thân proxyCol (sượt đầu, cẳng chân, bàn tay hoặc góc bay nhanh),
  // đối chiếu bao lồi quét từng bước con & từng frame với toàn bộ 15 đốt xương thật và giải va chạm Newton tại đúng thời điểm chạm đầu tiên.
  if (samePlane && impactFrame < 0 && sweepLog.length > 0) {
    let cachedFr = -1;
    let cachedPolys: V2[][] = [];
    for (const smp of sweepLog) {
      if (smp.fr !== cachedFr) {
        cachedFr = smp.fr;
        cachedPolys = charBonePolysAt(smp.fr);
      }
      const preSubPoly = projPolyWorld(smp.preTx, smp.preTy, smp.preAngDeg);
      const postSubPoly = projPolyWorld(smp.postTx, smp.postTy, smp.postAngDeg);
      const sweptSub = convexHull([...preSubPoly, ...postSubPoly]);
      const sweptFrame = smp.sub === SUBSTEPS - 1 ? convexHull([...smp.frameStartPoly, ...postSubPoly]) : null;
      const hitBonePoly = cachedPolys.find(
        (bp) => intersects(sweptSub, bp) || (sweptFrame !== null && intersects(sweptFrame, bp)),
      );
      if (!hitBonePoly) continue;

      let lo = 0;
      let hi = 1;
      for (let it = 0; it < 8; it++) {
        const mid = (lo + hi) * 0.5;
        const mx = smp.preTx + (smp.postTx - smp.preTx) * mid;
        const my = smp.preTy + (smp.postTy - smp.preTy) * mid;
        const ma = smp.preAngDeg + wrapDeg(smp.postAngDeg - smp.preAngDeg) * mid;
        const sweptMid = convexHull([...preSubPoly, ...projPolyWorld(mx, my, ma)]);
        if (intersects(sweptMid, hitBonePoly)) hi = mid;
        else lo = mid;
      }
      const hitX = smp.preTx + (smp.postTx - smp.preTx) * hi;
      const hitY = smp.preTy + (smp.postTy - smp.preTy) * hi;
      const hitAngDeg = smp.preAngDeg + wrapDeg(smp.postAngDeg - smp.preAngDeg) * hi;
      const vBeforeX = smp.preVxM;
      const vBeforeY = smp.preVyM - g * dt * hi;
      const vMag = Math.hypot(vBeforeX, vBeforeY) || 1;
      const nx = -vBeforeX / vMag;
      const ny = -vBeforeY / vMag;
      const J = ((1 + spec.body.restitution) * vMag) / (1 / projMassKg + 1 / mChar);
      const postVx = vBeforeX + (J * nx) / projMassKg;
      const postVy = vBeforeY + (J * ny) / projMassKg;
      const charVx = -(J * nx) / mChar;

      impactFrame = smp.fr;
      impactSubstep = smp.sub + 1;
      impactPoint = [hitX * ppm, hitY * ppm];
      impulseNs = J;
      contactDeltaVMps = J / projMassKg;
      preContactVxM = vBeforeX;
      impactDir = (Math.abs(charVx) > 1e-4 ? Math.sign(charVx) : Math.sign(spec.velocity[0]) || 1) as 1 | -1;
      impactHeightRatio = clamp((hitY * ppm - cMinY) / Math.max(1, cMaxY - cMinY), 0, 1);
      transitionVxPx = charVx * ppm;

      // Giữ các tiếp xúc đạo cụ xảy ra trước hoặc đúng thời điểm chạm xương mục tiêu; xóa mọi va đạo cụ giả sau smp.fr của Stage 1.
      finalPropContacts = stage1PropContacts.filter(
        (ev) => ev.frame < impactFrame || (ev.frame === impactFrame && ev.substep <= impactSubstep),
      );
      for (const [secId, tf] of [...secTouchFrame.entries()]) {
        if (tf >= smp.fr) {
          secTouchFrame.delete(secId);
          finalSecondaryPropPoses.delete(secId);
        } else {
          const pre = finalSecondaryPropPoses.get(secId);
          if (pre) for (let fr = smp.fr; fr < N; fr++) pre[fr] = undefined;
        }
      }
      postImpactBystanderSteps.length = 0;

      // Mô phỏng lại quỹ đạo vật phóng sau cú nảy khỏi đốt xương từ (smp.fr, smp.sub + 1) tới hết propSimEnd.
      const w2 = new RAPIER.World({ x: 0, y: -g });
      w2.integrationParameters.numSolverIterations = INTERACT_SOLVER_ITERS;
      w2.integrationParameters.dt = dt;
      if (launchSpeedMps * dt > 0.1) {
        w2.integrationParameters.maxCcdSubsteps = SUBSTEPS;
        w2.integrationParameters.normalizedPredictionDistance = Math.max(0.04, launchSpeedMps * dt * 1.5);
      }
      addStaticEnvironment(w2, film, envSurfaces, projPlane, ppm);
      const b2 = w2.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(hitX, hitY)
          .setRotation(hitAngDeg * DEG)
          .setLinvel(postVx, postVy)
          .setAngvel(smp.angVelRad)
          .setCcdEnabled(true)
          .setCanSleep(false),
      );
      const c2 = w2.createCollider(makeProjColliderDesc(), b2);
      const otherSpecsAtBoneHit: ImpactOtherPropSpec[] = otherInstancesStage1.map((inst) => {
        const poseBefore = smp.fr > spec.launchFrame ? inst.poses[smp.fr - 1] : undefined;
        return {
          ...inst.spec,
          initPivot: poseBefore ? ([poseBefore.x, poseBefore.y] as V2) : inst.spec.initPivot,
          initAngle: poseBefore ? poseBefore.angle : inst.spec.initAngle,
          initVxPx: poseBefore ? poseBefore.vx : inst.spec.initVxPx,
          initVyPx: poseBefore ? poseBefore.vy : inst.spec.initVyPx,
          touched: inst.touched && inst.firstTouchFrame < smp.fr,
          firstTouchFrame: inst.firstTouchFrame,
        };
      });
      const otherInstancesW2 = spawnOtherPropsInWorld(
        w2,
        N,
        smp.fr,
        otherSpecsAtBoneHit,
        ppm,
        true,
        OTHER_STATIC_GROUP_STAGE1,
        OTHER_DYN_GROUP_STAGE1,
      );
      try {
        for (let fr = smp.fr; fr < propSimEnd; fr++) {
          const startSub = fr === smp.fr ? smp.sub + 1 : 0;
          for (let s2 = startSub; s2 < SUBSTEPS; s2++) {
            const pre2Tr = b2.translation();
            const pre2AngDeg = b2.rotation() * RAD;
            ensureOtherPropsSpawnedNear(film, w2, otherInstancesW2, fr, dt, ppm, [{ rb: b2, radiusPx: projRadiusPx, boundsPx: projBoundsPx }]);
            w2.step();
            stepOtherPropContacts(w2, [c2], otherInstancesW2, fr, s2 + 1, true, ppm, finalPropContacts);
            if (bystanderGuard.hasBystanders) {
              const post2Tr = b2.translation();
              const post2AngDeg = b2.rotation() * RAD;
              postImpactBystanderSteps.push({
                fr,
                sub1Based: s2 + 1,
                t0: s2 / SUBSTEPS,
                t1: (s2 + 1) / SUBSTEPS,
                prePivot: pivotOfBody(pre2Tr.x, pre2Tr.y, pre2AngDeg),
                preAngDeg: pre2AngDeg,
                postPivot: pivotOfBody(post2Tr.x, post2Tr.y, post2AngDeg),
                postAngDeg: post2AngDeg,
              });
            }
          }
          recordOtherPropEndOfFrame(film, w2, otherInstancesW2, fr, ppm, true, OTHER_DYN_GROUP_STAGE1);
          const sup2 = isColliderSupported(w2, c2);
          const tr2 = b2.translation();
          const ang2 = b2.rotation() * RAD;
          const off2 = rotate([pcx, pcy], ang2);
          const lv2 = b2.linvel();
          if (fr === impactFrame) {
            fallProjInit = {
              tx: tr2.x,
              ty: tr2.y,
              rotRad: b2.rotation(),
              vxM: lv2.x,
              vyM: lv2.y,
              angVelRad: b2.angvel(),
              preContactVxM,
              massKg: projMassKg,
              pcx,
              pcy,
              radiusPx: projRadiusPx, boundsPx: projBoundsPx,
              propSimEnd,
              makeColliderDesc: makeProjColliderDesc,
            };
            otherPropSpecsAtImpact = otherInstancesW2.map((inst) => {
              if (!inst.rb) {
                const up = unspawnedPoseOf(film, inst, fr);
                return { ...inst.spec, initPivot: up.pivot, initAngle: up.angle, initVxPx: up.vx, initVyPx: up.vy, touched: false, firstTouchFrame: N };
              }
              const otr = inst.rb.translation();
              const ol = inst.rb.linvel();
              return {
                ...inst.spec,
                initPivot: [otr.x * ppm, otr.y * ppm] as V2,
                initAngle: inst.rb.rotation() * RAD,
                initVxPx: ol.x * ppm,
                initVyPx: ol.y * ppm,
                initAngVelDeg: inst.rb.angvel() * RAD,
                touched: inst.touched,
                firstTouchFrame: inst.firstTouchFrame,
              };
            });
          }
          propPoses[fr] = {
            frame: fr,
            x: tr2.x * ppm - off2[0],
            y: tr2.y * ppm - off2[1],
            angle: ang2,
            vx: lv2.x * ppm,
            vy: lv2.y * ppm,
            supported: sup2,
          };
          if (fr === impactFrame) break;
        }
        for (const inst of otherInstancesW2) {
          if (inst.touched && inst.spec.dynamic) {
            const merged = finalSecondaryPropPoses.get(inst.spec.id) ?? new Array(N);
            const tStart = Math.max(smp.fr, inst.firstTouchFrame);
            for (let fr = tStart; fr < N; fr++) if (inst.poses[fr]) merged[fr] = inst.poses[fr];
            finalSecondaryPropPoses.set(inst.spec.id, merged);
            const prevTf = secTouchFrame.get(inst.spec.id);
            secTouchFrame.set(inst.spec.id, prevTf !== undefined ? Math.min(prevTf, inst.firstTouchFrame) : inst.firstTouchFrame);
          }
        }
      } finally {
        w2.free();
      }
      break;
    }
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
  let controlEnd = spec.launchFrame;
  let finalRootX = preChar.root[0];
  const facing: 'left' | 'right' = sign > 0 ? 'right' : 'left';
  let missInfo: NonNullable<InteractionBake['impact']>['miss'];

  if (impactFrame < 0) {
    const ptSegDistSq = (q: V2, a: V2, b: V2): number => {
      const abx = b[0] - a[0];
      const aby = b[1] - a[1];
      const lenSq = abx * abx + aby * aby;
      if (lenSq <= 1e-12) {
        const dx = q[0] - a[0];
        const dy = q[1] - a[1];
        return dx * dx + dy * dy;
      }
      const t = clamp(((q[0] - a[0]) * abx + (q[1] - a[1]) * aby) / lenSq, 0, 1);
      const px = a[0] + abx * t - q[0];
      const py = a[1] + aby * t - q[1];
      return px * px + py * py;
    };
    const polyDistPx = (polyA: V2[], polyB: V2[]): number => {
      if (polyA.length === 0 || polyB.length === 0) return Infinity;
      if (intersects(polyA, polyB)) return 0;
      let bestSq = Infinity;
      for (let i = 0; i < polyA.length; i++) {
        const a0 = polyA[i]!;
        const a1 = polyA[(i + 1) % polyA.length]!;
        for (let j = 0; j < polyB.length; j++) {
          const d = ptSegDistSq(polyB[j]!, a0, a1);
          if (d < bestSq) bestSq = d;
        }
      }
      for (let j = 0; j < polyB.length; j++) {
        const b0 = polyB[j]!;
        const b1 = polyB[(j + 1) % polyB.length]!;
        for (let i = 0; i < polyA.length; i++) {
          const d = ptSegDistSq(polyA[i]!, b0, b1);
          if (d < bestSq) bestSq = d;
        }
      }
      return Math.sqrt(bestSq);
    };

    const boneCache = new Map<number, V2[][]>();
    const bonesAt = (fr: number): V2[][] => {
      const clampedFr = clamp(fr, 0, N - 1);
      const hit = boneCache.get(clampedFr);
      if (hit) return hit;
      const polys = charBonePolysAt(clampedFr);
      boneCache.set(clampedFr, polys);
      return polys;
    };

    let closestDistRaw = Infinity;
    let closestFrame = spec.launchFrame;
    let closestPoint: V2 = [initPivot[0] + off0[0], initPivot[1] + off0[1]];
    const probeClosest = (fr: number, txM: number, tyM: number, angDeg: number) => {
      const pPoly = projPolyWorld(txM, tyM, angDeg);
      const bPolys = bonesAt(fr);
      let dMin = Infinity;
      for (const bp of bPolys) {
        const d = polyDistPx(pPoly, bp);
        if (d < dMin) dMin = d;
      }
      if (dMin < closestDistRaw) {
        closestDistRaw = dMin;
        closestFrame = fr;
        closestPoint = [txM * ppm, tyM * ppm];
      }
    };

    if (sweepLog.length > 0) {
      const s0 = sweepLog[0]!;
      probeClosest(s0.fr, s0.preTx, s0.preTy, s0.preAngDeg);
      for (const smp of sweepLog) {
        probeClosest(smp.fr, smp.postTx, smp.postTy, smp.postAngDeg);
      }
    } else {
      probeClosest(spec.launchFrame, (initPivot[0] + off0[0]) / ppm, (initPivot[1] + off0[1]) / ppm, initAngle);
      for (let fr = spec.launchFrame; fr < propSimEnd; fr++) {
        const pp = propPoses[fr];
        if (!pp) continue;
        const off = rotate([pcx, pcy], pp.angle);
        probeClosest(fr, (pp.x + off[0]) / ppm, (pp.y + off[1]) / ppm, pp.angle);
      }
    }
    if (!Number.isFinite(closestDistRaw)) closestDistRaw = 0;

    const sortedPropContacts = [...finalPropContacts].sort(
      (a, b) => a.frame - b.frame || a.substep - b.substep || (a.prop < b.prop ? -1 : a.prop > b.prop ? 1 : 0),
    );
    const firstProp = sortedPropContacts[0] ?? null;

    let blockedBy = 'none';
    let blockerKind: 'prop' | 'surface' | 'obstacle' | 'none' = 'none';
    let blockedFrame = closestFrame;
    let blockedPtRaw: V2 = closestPoint;

    if (firstProp && firstEnvContact) {
      const pKey = firstProp.frame * 1000 + firstProp.substep;
      const eKey = firstEnvContact.frame * 1000 + firstEnvContact.substep;
      if (pKey <= eKey) {
        blockedBy = firstProp.prop;
        blockerKind = 'prop';
        blockedFrame = firstProp.frame;
        blockedPtRaw = firstProp.point;
      } else {
        blockedBy = firstEnvContact.id;
        blockerKind = firstEnvContact.kind;
        blockedFrame = firstEnvContact.frame;
        blockedPtRaw = firstEnvContact.point;
      }
    } else if (firstProp) {
      blockedBy = firstProp.prop;
      blockerKind = 'prop';
      blockedFrame = firstProp.frame;
      blockedPtRaw = firstProp.point;
    } else if (firstEnvContact) {
      blockedBy = firstEnvContact.id;
      blockerKind = firstEnvContact.kind;
      blockedFrame = firstEnvContact.frame;
      blockedPtRaw = firstEnvContact.point;
    }

    const r2 = (v: number) => Math.round(v * 100) / 100;
    const blockedPoint: V2 = [r2(blockedPtRaw[0]), r2(blockedPtRaw[1])];
    const closestDistancePx = r2(closestDistRaw);
    const planeNote = !samePlane ? ` (projectile plane "${projPlane}" !== target plane "${charPlane}")` : '';
    const blockerStr =
      blockerKind === 'none'
        ? `blockedBy="none" at frame ${blockedFrame} point [${blockedPoint[0].toFixed(1)}, ${blockedPoint[1].toFixed(1)}]`
        : `blockedBy="${blockedBy}" (${blockerKind}) at frame ${blockedFrame} point [${blockedPoint[0].toFixed(1)}, ${blockedPoint[1].toFixed(1)}]`;
    const missReason = `intent "${spec.id}" missed target "${spec.target}" (hit=false): ${blockerStr}, closestDistance=${closestDistancePx.toFixed(1)} px${planeNote}`;

    if (spec.allowMiss !== true) {
      fail('IMPACT_TARGET_MISSED', `film.interactions(${spec.id})`, missReason);
    }
    missInfo = {
      reason: missReason,
      blockedBy,
      blockerKind,
      blockedFrame,
      blockedPoint,
      closestDistancePx,
    };
  }

  if (impactFrame >= 0) {
    const legs = legsOf(rig, pack, c.character);
    const legL = legs[0]!.L;
    const T = terrainOf(charSurf);
    // Quyết định chế độ phản ứng từ ngưỡng xung lực trong rig.balance + khả năng đặt chân hồi phục trên mặt đỡ.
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
      const v0 = (impulseNs / mChar) * ppm;
      const D = Math.abs(recoveryDisplacementPx);
      const durF = Math.max(1, (2 * D / v0) * fps);
      const stopFrame = impactFrame + Math.ceil(durF);
      const recFinalRootX = preChar.root[0] + recoveryDisplacementPx;
      const charXs = new Array<number>(N).fill(preChar.root[0]);
      for (let fr = impactFrame; fr < N; fr++) {
        const u = clamp((fr - impactFrame) / durF, 0, 1);
        charXs[fr] = preChar.root[0] + recoveryDisplacementPx * (1 - (1 - u) * (1 - u));
      }
      const lift = rig.data.gait?.liftRatio ?? 0.14;
      const steps = synthesizeSteps(charXs, impactFrame, [legs[0]!.restSole[0], legs[1]!.restSole[0]], sign, c.scale, legL, lift);
      const charSurfT = terrainOf(charSurf);
      const restX = [0, 1].map((k) => charSurfT.xAt(charSurfT.arc(recFinalRootX) + sign * c.scale * legs[k]!.restSole[0]));
      const w0 = Math.min(stopFrame, N);
      const planted = steps[Math.min(w0, N - 1)] ?? { worldX: [restX[0]!, restX[1]!] as [number, number], lift: [0, 0] as [number, number] };
      const moving = [0, 1].filter((k) => Math.abs(planted.worldX[k]! - restX[k]!) > 1e-6);
      const settleSpanPerFoot = 8;
      const fullSettleLen = Math.max(INTERACTION_SETTLE_FRAMES, moving.length * settleSpanPerFoot);
      const recControlEnd = Math.min(N, stopFrame + fullSettleLen);
      const span = Math.max(settleSpanPerFoot, Math.floor(fullSettleLen / Math.max(1, moving.length)));
      for (let fr = w0; fr < N; fr++) {
        const worldX: [number, number] = [planted.worldX[0], planted.worldX[1]];
        const lifts: [number, number] = [0, 0];
        moving.forEach((k, idx) => {
          const u = clamp((fr - (w0 + idx * span) + 1) / span, 0, 1);
          worldX[k] = planted.worldX[k]! + (restX[k]! - planted.worldX[k]!) * smooth01(u);
          const sC = u > 0 && u < 1 ? Math.sin(Math.PI * u) : 0;
          lifts[k] = lift * legL * 0.28 * sC * sC * sC;
        });
        steps[fr] = { worldX, lift: lifts };
      }

      const tau = 0.3;
      const overrideEnd = spec.handover ? recControlEnd : N;
      const ov: (CharFrameOverride | undefined)[] = new Array(N);
      for (let fr = impactFrame; fr < overrideEnd; fr++) {
        const t = (fr - impactFrame) / fps;
        const fade = fr < stopFrame ? 1 : 1 - smooth01((fr - stopFrame + 1) / Math.max(1, fullSettleLen));
        const w = (t / tau) * Math.exp(1 - t / tau) * fade;
        const boneOffsets = new Map<string, number>();
        for (const rb of balance.recoilBones) {
          boneOffsets.set(rb.bone, -dirLocal * rb.deg * w);
        }
        ov[fr] = { mode: 'recover', rootX: charXs[fr]!, fx: sign, boneOffsets, feet: steps[fr] };
      }
      const probeTo = spec.handover ? recControlEnd : Math.min(N, recControlEnd + fps);
      let fault = probeCharacterMotion(film, ci, ov, impactFrame - 1, probeTo);
      const subProbeEnd = Math.min(overrideEnd, stopFrame + 2);
      if (!fault && subProbeEnd > impactFrame + 2) {
        for (const delta of [0.2, 0.4, 0.6, 0.8]) {
          const subXs = new Array<number>(N).fill(preChar.root[0]);
          for (let fr = impactFrame + 1; fr < N; fr++) {
            const tauF = fr - 1 + delta - impactFrame;
            const u = clamp(tauF / durF, 0, 1);
            subXs[fr] = preChar.root[0] + recoveryDisplacementPx * (1 - (1 - u) * (1 - u));
          }
          const subSteps = synthesizeSteps(subXs, impactFrame, [legs[0]!.restSole[0], legs[1]!.restSole[0]], sign, c.scale, legL, lift);
          const subOv: (CharFrameOverride | undefined)[] = new Array(N);
          for (let fr = impactFrame + 1; fr < subProbeEnd; fr++) {
            const tauF = fr - 1 + delta - impactFrame;
            const t = tauF / fps;
            const w = (t / tau) * Math.exp(1 - t / tau);
            const boneOffsets = new Map<string, number>();
            for (const rb of balance.recoilBones) {
              boneOffsets.set(rb.bone, -dirLocal * rb.deg * w);
            }
            subOv[fr] = { mode: 'recover', rootX: subXs[fr]!, fx: sign, boneOffsets, feet: subSteps[fr] };
          }
          fault = probeCharacterMotion(film, ci, subOv, impactFrame + 1, subProbeEnd);
          if (fault) break;
        }
      }
      if (fault) {
        recoveryRejected = fault;
        reaction = 'fall';
        recoverySteps = 0;
        recoveryDisplacementPx = 0;
      } else {
        recoverOverrides = ov;
        controlEnd = recControlEnd;
        finalRootX = recFinalRootX;
      }
    }

    if (reaction === 'brace') {
      const amp = clamp(impulseNs / balance.braceImpulseNs, 0.35, 1);
      const tau = 0.22;
      const fadeStart = impactFrame + Math.round(3 * tau * fps);
      controlEnd = Math.min(N, fadeStart + INTERACTION_SETTLE_FRAMES);
      finalRootX = preChar.root[0];
      const overrideEnd = spec.handover ? controlEnd : N;
      for (let fr = impactFrame; fr < overrideEnd; fr++) {
        const t = (fr - impactFrame) / fps;
        const fade = fr < fadeStart ? 1 : 1 - smooth01((fr - fadeStart + 1) / INTERACTION_SETTLE_FRAMES);
        const w = (t / tau) * Math.exp(1 - t / tau) * fade;
        if (w < 1e-4 && fr > impactFrame + 4 && !spec.handover) continue;
        const boneOffsets = new Map<string, number>();
        for (const rb of balance.recoilBones) {
          boneOffsets.set(rb.bone, -dirLocal * rb.deg * 0.7 * amp * w);
        }
        charOverrides[fr] = { mode: 'brace', boneOffsets };
      }
    } else if (reaction === 'recover') {
      const overrideEnd = spec.handover ? controlEnd : N;
      for (let fr = impactFrame; fr < overrideEnd; fr++) charOverrides[fr] = recoverOverrides![fr];
    }

    if (reaction === 'brace' || reaction === 'recover') {
      for (const stp of postImpactBystanderSteps) {
        if (stp.fr === impactFrame || !fallProjInit || impactFrame + 1 >= propSimEnd) {
          bystanderGuard.checkStep(stp.fr, stp.sub1Based, stp.t0, stp.t1, stp.prePivot, stp.preAngDeg, stp.postPivot, stp.postAngDeg);
        }
      }
      if (fallProjInit && impactFrame + 1 < propSimEnd) {
        finalPropContacts = finalPropContacts.filter((ev) => ev.frame <= impactFrame);
        for (const [secId, tf] of [...secTouchFrame.entries()]) {
          if (tf > impactFrame) {
            secTouchFrame.delete(secId);
            finalSecondaryPropPoses.delete(secId);
          } else {
            const pre = finalSecondaryPropPoses.get(secId);
            if (pre) for (let fr = impactFrame + 1; fr < N; fr++) pre[fr] = undefined;
          }
        }
        const wStand = new RAPIER.World({ x: 0, y: -g });
        wStand.integrationParameters.numSolverIterations = INTERACT_SOLVER_ITERS;
        wStand.integrationParameters.dt = dt;
        addStaticEnvironment(wStand, film, envSurfaces, projPlane, ppm);

        const cacheEntry = cache.get(film)!;
        const prevCharOverrides = cacheEntry.charByFrame.get(ci);
        const mergedCharOverrides = prevCharOverrides ? [...prevCharOverrides] : new Array<CharFrameOverride | undefined>(N);
        for (let fr = 0; fr < N; fr++) if (charOverrides[fr]) mergedCharOverrides[fr] = charOverrides[fr];
        cacheEntry.charByFrame.set(ci, mergedCharOverrides);

        const poseOfTargetAt = (fr: number) => {
          const st = characterState(film, ci, Math.min(N - 1, fr));
          const fk = forwardKinematics(rig, pack, c.character, {
            angle: (b) => st.angles.get(b)!,
            variant: (b) => st.variants.get(b) ?? 'default',
          });
          const sgn = st.fx >= 0 ? 1 : -1;
          const paper = Math.abs(st.fx);
          return { st, fk, sgn, paper };
        };

        const p0 = poseOfTargetAt(impactFrame);
        const kinBones = new Map<string, ReturnType<typeof wStand.createRigidBody>>();
        const bonePolysAtImpact: V2[][] = [];
        for (const pt of p0.fk) {
          const rawHull = boneOutlineHull(pt.asset);
          if (rawHull.length < 3) continue;
          const px = p0.st.root[0] + p0.st.fx * pt.pos[0] * c.scale;
          const py = p0.st.root[1] + pt.pos[1] * c.scale;
          const wAngRad = p0.sgn * pt.angle * DEG;
          const localScaled = rawHull.map((q) => {
            const l = artToLocal(q, pt.asset.pivot);
            return [p0.sgn * p0.paper * l[0] * c.scale, l[1] * c.scale] as V2;
          });
          if (polygonArea(localScaled) < 1) continue;
          bonePolysAtImpact.push(
            localScaled.map((q) => {
              const r = rotate(q, p0.sgn * pt.angle);
              return [px + r[0], py + r[1]] as V2;
            }),
          );
          const krb = wStand.createRigidBody(
            RAPIER.RigidBodyDesc.kinematicPositionBased()
              .setTranslation(px / ppm, py / ppm)
              .setRotation(wAngRad),
          );
          const hd = RAPIER.ColliderDesc.convexHull(new Float32Array(localScaled.flatMap((q) => [q[0] / ppm, q[1] / ppm])));
          if (hd) {
            wStand.createCollider(
              hd.setFriction(0.5).setRestitution(spec.body.restitution).setCollisionGroups(PROXY_GROUP_STAGE1),
              krb,
            );
            kinBones.set(pt.bone, krb);
          }
        }

        // Nếu cuối impactFrame vật phóng đã chớm lấn vào bàn chân/ống chân do proxyBody hẹp hơn mũi giày, đẩy nhẹ vật ra mép ngoài theo -impactDir.
        let startTxM = fallProjInit.tx;
        let startVxM = fallProjInit.vxM;
        const initDeg = fallProjInit.rotRad * RAD;
        for (let guard = 0; guard < 12; guard++) {
          const curPoly = projPolyWorld(startTxM, fallProjInit.ty, initDeg);
          const hitBp = bonePolysAtImpact.find((bp) => intersects(curPoly, bp));
          if (!hitBp) break;
          startTxM -= (impactDir * 4) / ppm;
          startVxM = impactDir > 0 ? Math.min(-0.15, startVxM) : Math.max(0.15, startVxM);
        }

        const standProjRb = wStand.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(startTxM, fallProjInit.ty)
            .setRotation(fallProjInit.rotRad)
            .setLinvel(startVxM, fallProjInit.vyM)
            .setAngvel(fallProjInit.angVelRad)
            .setCcdEnabled(true)
            .setCanSleep(false),
        );
        const standProjCol = wStand.createCollider(makeProjColliderDesc(), standProjRb);
        const standOthers = spawnOtherPropsInWorld(
          wStand,
          N,
          impactFrame + 1,
          otherPropSpecsAtImpact,
          ppm,
          true,
          OTHER_STATIC_GROUP_STAGE1,
          OTHER_DYN_GROUP_STAGE1,
        );
        const standContacts: PropContactEvent[] = [];
        try {
          let prevTargetPose = p0;
          for (let fr = impactFrame + 1; fr < propSimEnd; fr++) {
            const nextTargetPose = poseOfTargetAt(fr);
            for (let sub = 0; sub < SUBSTEPS; sub++) {
              const u = (sub + 1) / SUBSTEPS;
              for (const pt of nextTargetPose.fk) {
                const krb = kinBones.get(pt.bone);
                if (!krb) continue;
                const prevPt = prevTargetPose.fk.find((q) => q.bone === pt.bone) ?? pt;
                const x0 = prevTargetPose.st.root[0] + prevTargetPose.st.fx * prevPt.pos[0] * c.scale;
                const y0 = prevTargetPose.st.root[1] + prevPt.pos[1] * c.scale;
                const a0 = prevTargetPose.sgn * prevPt.angle;
                const x1 = nextTargetPose.st.root[0] + nextTargetPose.st.fx * pt.pos[0] * c.scale;
                const y1 = nextTargetPose.st.root[1] + pt.pos[1] * c.scale;
                const a1 = nextTargetPose.sgn * pt.angle;
                krb.setNextKinematicTranslation({ x: (x0 + (x1 - x0) * u) / ppm, y: (y0 + (y1 - y0) * u) / ppm });
                krb.setNextKinematicRotation((a0 + wrapDeg(a1 - a0) * u) * DEG);
              }
              const preSTr = standProjRb.translation();
              const preSAng = standProjRb.rotation() * RAD;
              ensureOtherPropsSpawnedNear(film, wStand, standOthers, fr, dt, ppm, [{ rb: standProjRb, radiusPx: projRadiusPx, boundsPx: projBoundsPx }]);
              wStand.step();
              stepOtherPropContacts(wStand, [standProjCol], standOthers, fr, sub + 1, true, ppm, standContacts);
              if (bystanderGuard.hasBystanders) {
                const postSTr = standProjRb.translation();
                const postSAng = standProjRb.rotation() * RAD;
                bystanderGuard.checkStep(
                  fr,
                  sub + 1,
                  sub / SUBSTEPS,
                  (sub + 1) / SUBSTEPS,
                  pivotOfBody(preSTr.x, preSTr.y, preSAng),
                  preSAng,
                  pivotOfBody(postSTr.x, postSTr.y, postSAng),
                  postSAng,
                );
              }
            }
            prevTargetPose = nextTargetPose;
            recordOtherPropEndOfFrame(film, wStand, standOthers, fr, ppm, true, OTHER_DYN_GROUP_STAGE1);
            const supS = isColliderSupported(wStand, standProjCol);
            const trS = standProjRb.translation();
            const angS = standProjRb.rotation() * RAD;
            const offS = rotate([pcx, pcy], angS);
            const lvS = standProjRb.linvel();
            propPoses[fr] = {
              frame: fr,
              x: trS.x * ppm - offS[0],
              y: trS.y * ppm - offS[1],
              angle: angS,
              vx: lvS.x * ppm,
              vy: lvS.y * ppm,
              supported: supS,
            };
          }
          finalPropContacts.push(...standContacts);
          for (const inst of standOthers) {
            if (inst.touched && inst.spec.dynamic) {
              const preArr = finalSecondaryPropPoses.get(inst.spec.id);
              const merged: (PropFramePose | undefined)[] = new Array(N);
              if (preArr) {
                for (let fr = 0; fr <= impactFrame; fr++) if (preArr[fr]) merged[fr] = preArr[fr];
              }
              const tStart = Math.max(impactFrame + 1, inst.firstTouchFrame);
              for (let fr = tStart; fr < N; fr++) if (inst.poses[fr]) merged[fr] = inst.poses[fr];
              finalSecondaryPropPoses.set(inst.spec.id, merged);
            }
          }
        } finally {
          if (prevCharOverrides) cacheEntry.charByFrame.set(ci, prevCharOverrides);
          else cacheEntry.charByFrame.delete(ci);
          wStand.free();
        }
      }
    } else if (reaction === 'fall') {
      // Với ngã ragdoll, chỉ kiểm các bước con sau va thuộc chính `impactFrame` (trước khi bàn giao sang simulateArticulatedFall ở impactFrame + 1),
      // còn từ `impactFrame + 1` trở đi `simulateArticulatedFall` trực tiếp quét bystander và va đạo cụ trên quỹ đạo thật của `projRb`.
      for (const stp of postImpactBystanderSteps) {
        if (stp.fr === impactFrame) {
          bystanderGuard.checkStep(stp.fr, stp.sub1Based, stp.t0, stp.t1, stp.prePivot, stp.preAngDeg, stp.postPivot, stp.postAngDeg);
        }
      }
      finalPropContacts = finalPropContacts.filter((ev) => ev.frame <= impactFrame);
      for (const [secId, tf] of [...secTouchFrame.entries()]) {
        if (tf > impactFrame) {
          secTouchFrame.delete(secId);
          finalSecondaryPropPoses.delete(secId);
        } else {
          const pre = finalSecondaryPropPoses.get(secId);
          if (pre) for (let fr = impactFrame + 1; fr < N; fr++) pre[fr] = undefined;
        }
      }
      controlEnd = N;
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
        fallProjInit,
        otherPropSpecsAtImpact,
        bystanderGuard,
      );
      minFloorClearancePx = fall.minFloorClearancePx;
      maxPoseCorrectionPx = fall.maxPoseCorrectionPx;
      maxPoseErrorPx = fall.maxPoseErrorPx;
      fallRestFrame = fall.restFrame;
      for (const [fr, pose] of fall.frames) {
        charOverrides[fr] = { mode: 'fall', fx: sign, ragdoll: pose };
      }
      for (const [fr, pp] of fall.propPoses) {
        propPoses[fr] = pp;
      }
      finalPropContacts.push(...fall.propContacts);
      // Hợp nhất quỹ đạo các đạo cụ động bị chạm thực sự trước hoặc sau khi mục tiêu ngã.
      const fallSecIds = new Set([...finalSecondaryPropPoses.keys(), ...fall.secondaryPropPoses.keys()]);
      for (const secId of fallSecIds) {
        const preArr = finalSecondaryPropPoses.get(secId);
        const postArr = fall.secondaryPropPoses.get(secId);
        const merged: (PropFramePose | undefined)[] = new Array(N);
        if (preArr) {
          for (let fr = 0; fr <= impactFrame; fr++) if (preArr[fr]) merged[fr] = preArr[fr];
        }
        if (postArr) {
          for (let fr = impactFrame + 1; fr < N; fr++) if (postArr[fr]) merged[fr] = postArr[fr];
        }
        finalSecondaryPropPoses.set(secId, merged);
      }
    }
  }

  return {
    id: spec.id,
    type: 'impact',
    prop: p.id,
    character: c.id,
    propPoses,
    ...(finalSecondaryPropPoses.size > 0 ? { secondaryPropPoses: finalSecondaryPropPoses } : {}),
    ...(finalPropContacts.length > 0 ? { propContacts: finalPropContacts } : {}),
    charOverrides,
    impact: {
      samePlane,
      hit: impactFrame >= 0,
      impactFrame,
      impactSubstep,
      impactPoint,
      impulseNs,
      ...(contactDeltaVMps !== undefined ? { contactDeltaVMps } : {}),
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
      controlEnd,
      finalRootX,
      facing,
      ...(missInfo ? { miss: missInfo } : {}),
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

    if (bake.secondaryPropPoses) {
      for (const [secId, secPoses] of bake.secondaryPropPoses) {
        let spf = propByFrame.get(secId);
        if (!spf) propByFrame.set(secId, (spf = new Array(N)));
        for (let fr = 0; fr < N; fr++) if (secPoses[fr]) spf[fr] = secPoses[fr];
      }
    }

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
