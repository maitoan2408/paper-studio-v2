/**
 * Nhảy đạn đạo và đáp (M3 mở rộng — Đợt 3) — hàm thuần theo frame, hoàn toàn từ dữ liệu rig & film.
 *
 * Cơ chế vật lý:
 *  - Đơn vị mét thông qua `film.world { gravity, pxPerMeter }`; vận tốc giậm tối đa lấy theo √(g·L_world) từ `rig.gait.jump`
 *    nên tự thích ứng theo tỷ lệ cơ thể mọi nhân vật.
 *  - Quỹ đạo bay tuân đúng bài toán ném xiên: x(t) = x0 + vx0·t, y(t) = Y0 + vy0·t − ½·g·t²; đỉnh và thời gian bay khớp
 *    giải tích bằng đơn vị mét.
 *  - Quét thể tích 8 bước con/frame dựa trên kích thước thật của con rối (FK rest pose × scale) so với mọi `stage.obstacles`
 *    trên cùng mặt phẳng vật lý `plane` ⇒ chặn sớm JUMP_OBSTRUCTED trước khi giậm.
 *  - Khe quá rộng / bậc quá cao vượt khả năng rig ⇒ chặn sớm JUMP_UNREACHABLE.
 *  - Chế độ `allowEdgeFall`: khi chạm sát mép mặt đích (không đủ vùng tựa đế giày), nhân vật mất trụ dù chân kia còn gần
 *    mặt sàn và rơi đạn đạo xuống mặt `fallOnto`, tiếp đất và hồi phục/nghỉ trên mặt dưới.
 */
import { fail } from '../core/errors.ts';
import { artToLocal, length, rotate, type V2 } from '../core/space.ts';
import { terrainOf } from '../core/terrain.ts';
import { contactPoint, forwardKinematics, restPose } from '../rig/pose.ts';
import type { Film, JumpSpec } from '../schema/film.ts';
import { ease } from './easing.ts';
import { walkSegments } from './walk.ts';

export interface BodyBox {
  /** Khoảng từ pivot hông lên đỉnh đầu (px thế giới). */
  headAboveHip: number;
  /** Khoảng từ pivot hông xuống đáy bàn chân (px thế giới). */
  footBelowHip: number;
  /** Nửa bề ngang thân/đầu lớn nhất (px thế giới). */
  halfWidth: number;
  /** Độ cao hông đứng nghỉ trên mặt đỡ (px art). */
  restHipArt: number;
  /** Nửa khoảng cách giữa hai đế giày nghỉ (px thế giới). */
  soleHalfSpanWorld: number;
}

export interface EdgeFallPlan {
  edgeContactFrame: number;
  slipFrames: number;
  fallStartFrame: number;
  fallFrames: number;
  fallLandFrame: number;
  fallSurfaceId: string;
  startX: number;
  startHipY: number;
  landX: number;
  landHipY: number;
  vx0: number;
  vy0: number;
}

export interface JumpPlan {
  character: string;
  start: number;
  turnFrames: number;
  crouchStart: number;
  crouchFrames: number;
  airStart: number;
  airFrames: number;
  airEnd: number;
  recoverFrames: number;
  end: number;
  fromSurfaceId: string;
  toSurfaceId: string;
  /** Mặt đỡ kết thúc thật sự (toSurfaceId, hoặc fallSurfaceId nếu trượt mép rơi). */
  finalSurfaceId: string;
  fromX: number;
  toX: number;
  /** Tọa độ x kết thúc thật sự trên finalSurfaceId. */
  finalX: number;
  dir: 1 | -1;
  takeoffHipY: number;
  landHipY: number;
  vx0: number;
  vy0: number;
  gPx: number;
  apexTimeSec: number;
  apexHipY: number;
  impactSpeedRatio: number;
  legLength: number;
  edgeFall?: EdgeFallPlan;
}

export interface JumpSample {
  plan: JumpPlan;
  phase: 'crouch' | 'air' | 'edgeSlip' | 'edgeFall' | 'recover';
  airborne: boolean;
  /** Tọa độ x hông thế giới. */
  rootX: number;
  /** Cao độ hông thế giới (khi airborne) — khớp đúng phương trình parabol. */
  hipWorldY?: number;
  /** Độ hạ hông (px art, ≥ 0) khi khuỵu lấy đà hoặc nhún tiếp đất. */
  hipDrop: number;
  /** Độ lệch vị trí đế giày local [x_offset_art, y_offset_art_above_rest] trong pha bay/rơi (theo từng chân 0/1). */
  airFootLocal?: [V2, V2];
  /** Góc cộng thêm cho các xương theo rig.gait.jump.poseBones (và nghiêng khi trượt mép rơi). */
  boneOffsets: Map<string, number>;
  /** Mặt đỡ hiện hành (khi grounded). */
  surfaceId: string;
  /** Tọa độ x đứng chân trụ (khi grounded). */
  stanceX: number;
}

const smoothstep = (x: number) => {
  const u = Math.max(0, Math.min(1, x));
  return u * u * (3 - 2 * u);
};

/** Độ cao hông đứng trên mặt đỡ (px art) với góc xoay pelvis cộng thêm — khớp chính xác character.ts. */
function groundedHipArt(film: Film, ci: number, pelvisOffsetDeg = 0): { hArt: number; soleHalfSpanWorld: number } {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const pack = film.packs.get(c.pack)!;
  const gait = rig.data.gait!;
  const baseRest = restPose(rig, c.character);
  const rootBone = rig.order[0]!.id;
  const rest = forwardKinematics(rig, pack, c.character, {
    angle: (b) => baseRest.angle(b) + (b === rootBone ? pelvisOffsetDeg : 0),
    variant: baseRest.variant,
  });
  const restZero = pelvisOffsetDeg === 0 ? rest : forwardKinematics(rig, pack, c.character, baseRest);
  const chains = Object.entries(rig.data.ik ?? {}).filter(([, ch]) => rig.data.ground.includes(ch.contact));
  const soleXs: number[] = [];
  const hVals = chains.map(([, ch]) => {
    const up = rest.find((p) => p.bone === ch.upper)!;
    const lo = restZero.find((p) => p.bone === ch.lower)!;
    const en = restZero.find((p) => p.bone === ch.end)!;
    const up0 = restZero.find((p) => p.bone === ch.upper)!;
    const loBone = rig.order.find((b) => b.id === ch.lower)!;
    const enBone = rig.order.find((b) => b.id === ch.end)!;
    const L = length(artToLocal(up0.asset.anchors[loBone.attach!]!, up0.asset.pivot)) + length(artToLocal(lo.asset.anchors[enBone.attach!]!, lo.asset.pivot));
    const ct = rig.data.contacts[ch.contact]!;
    const sole = contactPoint(rig, restZero, ch.contact);
    soleXs.push(sole[0]);
    const a2s = rotate(artToLocal(en.asset.anchors[ct.anchor]!, en.asset.pivot), ch.endWorldAngle ?? 0);
    const dx = sole[0] - a2s[0] - up.pos[0];
    const R = gait.reachRatio * L;
    return Math.sqrt(Math.max(1e-6, R * R - dx * dx)) - a2s[1] - up.pos[1];
  });
  return {
    hArt: hVals.length === 2 ? Math.min(hVals[0]!, hVals[1]!) : 0,
    soleHalfSpanWorld: soleXs.length === 2 ? 0.5 * Math.abs(soleXs[0]! - soleXs[1]!) * c.scale : 20 * c.scale,
  };
}

/** Tính hộp bao thế giới và độ cao hông nghỉ của nhân vật trực tiếp từ FK rest pose + art (không hằng số theo nhân vật). */
export function characterBodyBox(film: Film, ci: number): BodyBox {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const pack = film.packs.get(c.pack)!;
  const rest = forwardKinematics(rig, pack, c.character, restPose(rig, c.character));

  let maxY = -Infinity;
  let minY = Infinity;
  let maxAbsX = 0;
  for (const p of rest) {
    const a = p.asset;
    const corners: V2[] = [[0, 0], [a.width, 0], [a.width, a.height], [0, a.height]];
    for (const q of corners) {
      const l = artToLocal(q, a.pivot);
      const r = rotate(l, p.angle);
      const wx = (p.pos[0] + r[0]) * c.scale;
      const wy = (p.pos[1] + r[1]) * c.scale;
      if (wy > maxY) maxY = wy;
      if (wy < minY) minY = wy;
      if (Math.abs(wx) > maxAbsX) maxAbsX = Math.abs(wx);
    }
  }

  const g0 = groundedHipArt(film, ci, 0);
  const restHipArt = g0.hArt > 0 ? g0.hArt : -minY / c.scale;
  return {
    headAboveHip: Math.max(10, maxY),
    footBelowHip: restHipArt * c.scale,
    halfWidth: Math.max(10, maxAbsX * 0.45),
    restHipArt,
    soleHalfSpanWorld: g0.soleHalfSpanWorld,
  };
}

/**
 * Lập kế hoạch cho một cú nhảy đạn đạo duy nhất từ (fromSurfaceId, fromX) tới (j.toSurface, j.toX).
 * Kiểm khả năng giậm theo √(g·L_world) và quét thể tích 8 bước con/frame đối với mọi vật cản cùng mặt phẳng.
 */
export function planSingleJump(
  film: Film,
  ci: number,
  j: JumpSpec,
  fromSurfaceId: string,
  fromX: number,
  currentSign: 1 | -1,
  legLength: number,
  where: string,
): JumpPlan {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const gait = rig.data.gait;
  const js = gait?.jump;
  if (!gait || !js) return fail('ACTION_PRECONDITION', where, `rig "${rig.data.id}" has no gait.jump for ballistic jumping`);
  const world = film.data.world ?? film.data.physics[0]?.world;
  if (!world) return fail('ACTION_PRECONDITION', where, 'ballistic jumping requires film.world {gravity, pxPerMeter}');

  const s0 = film.data.stage.surfaces.find((s) => s.id === fromSurfaceId)!;
  const s1 = film.data.stage.surfaces.find((s) => s.id === j.toSurface)!;
  const T0 = terrainOf(s0);
  const T1 = terrainOf(s1);
  const box = characterBodyBox(film, ci);

  const fps = film.data.output.fps;
  const ppm = world.pxPerMeter;
  const gPx = world.gravity * ppm;
  const Lw = legLength * c.scale;
  const vScale = Math.sqrt(gPx * Lw);
  const vyMax = js.maxLaunchVyRatio * vScale;
  const vxMax = js.maxLaunchVxRatio * vScale;

  const dxRaw = j.toX - fromX;
  const dir: 1 | -1 = dxRaw === 0 ? currentSign : dxRaw > 0 ? 1 : -1;
  const turnFrames = dir !== currentSign ? gait.turnFrames : 0;
  const crouchFrames = Math.max(4, Math.round(js.crouchSec * fps));
  const recoverFrames = Math.max(5, Math.round(js.recoverSec * fps));

  // Kiểm điều kiện chạm mép mất trụ (allowEdgeFall): điểm đáp sát mép hoặc vượt mép ngoài của mặt đích.
  const mode = j.mode ?? 'strict';
  const clampedToX = Math.max(s1.x0, Math.min(s1.x1, j.toX));
  const edgeMargin = Math.max(12, box.soleHalfSpanWorld * 0.7);
  const nearLeftEdge = j.toX <= s1.x0 + edgeMargin && dir > 0;
  const nearRightEdge = j.toX >= s1.x1 - edgeMargin && dir < 0;
  const offSurface = j.toX < s1.x0 || j.toX > s1.x1;
  const triggersEdgeFall = mode === 'allowEdgeFall' && (offSurface || nearLeftEdge || nearRightEdge);

  const targetX = triggersEdgeFall ? (dir > 0 ? Math.min(s1.x0 + 4, Math.max(s1.x0 - 8, j.toX)) : Math.max(s1.x1 - 4, Math.min(s1.x1 + 8, j.toX))) : j.toX;
  const groundY0 = T0.height(Math.max(T0.x0, Math.min(T0.x1, fromX)));
  const groundY1 = T1.height(clampedToX);
  const rootBone = rig.order[0]!.id;
  const rootPose = js.poseBones.find((pb) => pb.bone === rootBone);
  const takeoffHipArt = groundedHipArt(film, ci, rootPose?.takeoffDeg ?? 0).hArt || box.restHipArt;
  const landHipArt = groundedHipArt(film, ci, 0.35 * (rootPose?.landDeg ?? 0)).hArt || box.restHipArt;
  const takeoffHipY = groundY0 + takeoffHipArt * c.scale;
  const landHipY = groundY1 + landHipArt * c.scale;

  const dx = targetX - fromX;
  const dy = landHipY - takeoffHipY;

  // Kiểm giới hạn độ cao và tầm xa giải tích theo khả năng rig (fail closed TRƯỚC khi giậm).
  const discMax = vyMax * vyMax - 2 * gPx * dy;
  if (discMax < 0) {
    const maxLiftPx = (vyMax * vyMax) / (2 * gPx);
    fail(
      'JUMP_UNREACHABLE',
      where,
      `${c.id}: landing elevation +${dy.toFixed(1)} px (+${(dy / ppm).toFixed(2)} m) exceeds max jump height ${maxLiftPx.toFixed(1)} px (${(maxLiftPx / ppm).toFixed(2)} m) at maxLaunchVyRatio ${js.maxLaunchVyRatio}`,
    );
  }
  const tAirMax = (vyMax + Math.sqrt(discMax)) / gPx;
  const maxReachPx = vxMax * tAirMax;
  if (Math.abs(dx) > maxReachPx + 1e-6) {
    fail(
      'JUMP_UNREACHABLE',
      where,
      `${c.id}: horizontal distance ${Math.abs(dx).toFixed(1)} px (${(Math.abs(dx) / ppm).toFixed(2)} m) exceeds max jump reach ${maxReachPx.toFixed(1)} px (${(maxReachPx / ppm).toFixed(2)} m) for Δy=${dy.toFixed(1)} px`,
    );
  }

  // Chọn đỉnh bay tự nhiên: đủ cao trên max(Y0, Y1) và giữ |vx0| ≤ vxMax, vy0 ≤ vyMax.
  const minClearance = j.apexClearance ?? Math.max(0.28 * Lw, 0.14 * Math.abs(dx));
  const maxApexAboveY0 = (vyMax * vyMax) / (2 * gPx);
  const baseApexY = Math.max(takeoffHipY, landHipY) + minClearance;
  let apexY = Math.min(takeoffHipY + maxApexAboveY0 * 0.96, baseApexY);
  if (apexY < Math.max(takeoffHipY, landHipY) + 4) {
    apexY = Math.min(takeoffHipY + maxApexAboveY0 * 0.999, Math.max(takeoffHipY, landHipY) + 4);
  }
  if (j.apexClearance !== undefined && apexY + 1e-3 < baseApexY) {
    fail('JUMP_UNREACHABLE', where, `${c.id}: requested apexClearance ${j.apexClearance} px exceeds max jump height ${maxApexAboveY0.toFixed(1)} px`);
  }

  const timeForApex = (aY: number) => {
    const vy = Math.sqrt(Math.max(0, 2 * gPx * (aY - takeoffHipY)));
    const tUp = vy / gPx;
    const tDown = Math.sqrt(Math.max(0, (2 * (aY - landHipY)) / gPx));
    return tUp + tDown;
  };

  let tDesired = timeForApex(apexY);
  // Nếu vận tốc ngang lớn hơn vxMax ở độ cao mặc định, tăng thời gian bay (vòng cung cao hơn) trong giới hạn vyMax.
  if (Math.abs(dx) > 1e-6 && Math.abs(dx) / tDesired > vxMax) {
    tDesired = Math.min(tAirMax, Math.abs(dx) / (vxMax * 0.98));
  }

  // Lượng tử hóa sang số frame bay nguyên để đáp chính xác tại frame nguyên; tính lại (vx0, vy0) giải tích khớp 100%.
  const minFramesForVx = Math.abs(dx) > 1e-6 ? Math.ceil((Math.abs(dx) / vxMax) * fps) : 4;
  const maxFramesForVy = Math.floor(tAirMax * fps);
  let airFrames = Math.max(6, minFramesForVx, Math.round(tDesired * fps));
  if (airFrames > maxFramesForVy) {
    if (minFramesForVx > maxFramesForVy) {
      fail('JUMP_UNREACHABLE', where, `${c.id}: no integer flight duration satisfies both maxLaunchVy and maxLaunchVx`);
    }
    airFrames = maxFramesForVy;
  }

  const plane = s0.plane ?? 'main';
  const samePlaneObs = (film.data.stage.obstacles ?? []).filter((o) => (o.plane ?? 'main') === plane);
  const midSurfaces = film.data.stage.surfaces.filter(
    (s) => (s.plane ?? 'main') === plane && s.id !== s0.id && s.id !== s1.id && s.id !== j.fallOnto,
  );

  // Hàm quét thể tích 8 bước con/frame cho ứng viên airFrames (cả obstacles lẫn các mặt đỡ trung gian cùng plane).
  const checkSweep = (nFrames: number): { vx0: number; vy0: number; obstacle?: { id: string; frame: number; detail: string } } => {
    const T = nFrames / fps;
    const vx0 = dx / T;
    const vy0 = (dy + 0.5 * gPx * T * T) / T;
    const SUB = 8;
    const totalSub = nFrames * SUB;
    for (let s = 1; s < totalSub; s++) {
      const u = s / totalSub;
      const t = u * T;
      const x = fromX + vx0 * t;
      const hipY = takeoffHipY + vy0 * t - 0.5 * gPx * t * t;
      const sWave = Math.sin(Math.PI * u);
      const tuckPx = js.tuckRatio * Lw * (sWave * Math.sqrt(sWave));
      const topY = hipY + box.headAboveHip;
      const botY = hipY - box.footBelowHip + tuckPx;
      const leftX = x - box.halfWidth;
      const rightX = x + box.halfWidth;
      const fr = j.start + turnFrames + crouchFrames + Math.floor(s / SUB);

      for (const o of samePlaneObs) {
        if (rightX > o.x0 && leftX < o.x1 && topY > o.y0 && botY < o.y1) {
          const penY = Math.min(topY - o.y0, o.y1 - botY);
          return {
            vx0,
            vy0,
            obstacle: {
              id: o.id,
              frame: fr,
              detail: `body [${leftX.toFixed(1)}..${rightX.toFixed(1)}, ${botY.toFixed(1)}..${topY.toFixed(1)}] hits obstacle "${o.id}" [${o.x0}..${o.x1}, ${o.y0}..${o.y1}] (overlap ${penY.toFixed(1)} px)`,
            },
          };
        }
      }
      for (const ms of midSurfaces) {
        if (rightX > ms.x0 && leftX < ms.x1) {
          const sTop = terrainOf(ms).height(Math.max(ms.x0, Math.min(ms.x1, x)));
          const sBot = sTop - (ms.look?.thickness ?? 50);
          if (topY > sBot && botY < sTop) {
            return {
              vx0,
              vy0,
              obstacle: {
                id: ms.id,
                frame: fr,
                detail: `body [${leftX.toFixed(1)}..${rightX.toFixed(1)}, ${botY.toFixed(1)}..${topY.toFixed(1)}] hits intermediate surface "${ms.id}" [${ms.x0}..${ms.x1}, ${sBot.toFixed(1)}..${sTop.toFixed(1)}]`,
              },
            };
          }
        }
      }
    }
    return { vx0, vy0 };
  };

  let sweep = checkSweep(airFrames);
  // Nếu trần thấp chặn vòng cung mặc định HOẶC rào thấp trên đất chặn chân, thử cả vòng cung thấp hơn lẫn cao hơn trong giới hạn vyMax & vxMax.
  if (sweep.obstacle && j.apexClearance === undefined) {
    const loCand = Math.max(6, minFramesForVx);
    const hiCand = maxFramesForVy;
    const cands: number[] = [];
    for (let delta = 1; airFrames - delta >= loCand || airFrames + delta <= hiCand; delta++) {
      if (airFrames - delta >= loCand) cands.push(airFrames - delta);
      if (airFrames + delta <= hiCand) cands.push(airFrames + delta);
    }
    for (const cand of cands) {
      const T = cand / fps;
      const vy = (dy + 0.5 * gPx * T * T) / T;
      if (vy <= 0 || vy > vyMax) continue;
      const apex = takeoffHipY + (vy * vy) / (2 * gPx);
      if (apex < Math.max(takeoffHipY, landHipY) + 4) continue;
      const trial = checkSweep(cand);
      if (!trial.obstacle) {
        airFrames = cand;
        sweep = trial;
        break;
      }
    }
  }
  if (sweep.obstacle) {
    fail('JUMP_OBSTRUCTED', `${where} frame ${sweep.obstacle.frame}`, `${c.id}: ${sweep.obstacle.detail}`);
  }

  const { vx0, vy0 } = sweep;
  const tAir = airFrames / fps;
  const apexTimeSec = vy0 / gPx;
  const apexHipY = takeoffHipY + (vy0 * vy0) / (2 * gPx);
  const vyLand = vy0 - gPx * tAir;
  const impactSpeedRatio = Math.abs(vyLand) / vScale;

  const crouchStart = j.start + turnFrames;
  const airStart = crouchStart + crouchFrames;
  const airEnd = airStart + airFrames;

  if (triggersEdgeFall) {
    const sFall = film.data.stage.surfaces.find((s) => s.id === j.fallOnto!)!;
    const TFall = terrainOf(sFall);
    const slipFrames = 4;
    const fallStartFrame = airEnd + slipFrames;
    const slipX = targetX - dir * 10; // trượt tụt ngược nhẹ ra khỏi mép khi mất điểm tựa
    const slipHipY = landHipY - 12;
    const fallLandX = Math.max(sFall.x0 + box.soleHalfSpanWorld + 4, Math.min(sFall.x1 - box.soleHalfSpanWorld - 4, slipX - dir * 28));
    const fallLandHipY = TFall.height(fallLandX) + box.restHipArt * c.scale;
    const fallDrop = Math.max(12, slipHipY - fallLandHipY);
    const fallSec = Math.sqrt((2 * fallDrop) / gPx);
    const fallFrames = Math.max(6, Math.round(fallSec * fps));
    const tFall = fallFrames / fps;
    const fallVx0 = (fallLandX - slipX) / tFall;
    const fallVy0 = (fallLandHipY - slipHipY + 0.5 * gPx * tFall * tFall) / tFall;
    const fallLandFrame = fallStartFrame + fallFrames;
    const fallVyLand = fallVy0 - gPx * tFall;
    const fallRecover = Math.max(recoverFrames, Math.round((js.recoverSec + 0.15) * fps));

    // Quét vật cản cùng mặt phẳng trong suốt pha rơi trượt mép (edgeFall).
    const SUB = 8;
    const totalFallSub = fallFrames * SUB;
    for (let s = 1; s < totalFallSub; s++) {
      const u = s / totalFallSub;
      const tf = u * tFall;
      const fx = slipX + fallVx0 * tf;
      const fHipY = slipHipY + fallVy0 * tf - 0.5 * gPx * tf * tf;
      const sw = Math.max(0, Math.sin(Math.PI * u));
      const tuckPx = js.tuckRatio * Lw * 0.75 * sw * sw * sw;
      const topY = fHipY + box.headAboveHip;
      const botY = fHipY - box.footBelowHip + tuckPx;
      const leftX = fx - box.halfWidth;
      const rightX = fx + box.halfWidth;
      const fr = fallStartFrame + Math.floor(s / SUB);
      for (const o of samePlaneObs) {
        if (rightX > o.x0 && leftX < o.x1 && topY > o.y0 && botY < o.y1) {
          fail(
            'JUMP_OBSTRUCTED',
            `${where} frame ${fr}`,
            `${c.id} edgeFall [${leftX.toFixed(1)}..${rightX.toFixed(1)}, ${botY.toFixed(1)}..${topY.toFixed(1)}] hits obstacle "${o.id}" [${o.x0}..${o.x1}, ${o.y0}..${o.y1}]`,
          );
        }
      }
    }

    return {
      character: c.id,
      start: j.start,
      turnFrames,
      crouchStart,
      crouchFrames,
      airStart,
      airFrames,
      airEnd,
      recoverFrames: fallRecover,
      end: fallLandFrame + fallRecover,
      fromSurfaceId,
      toSurfaceId: j.toSurface,
      finalSurfaceId: sFall.id,
      fromX,
      toX: targetX,
      finalX: fallLandX,
      dir,
      takeoffHipY,
      landHipY,
      vx0,
      vy0,
      gPx,
      apexTimeSec,
      apexHipY,
      impactSpeedRatio: Math.abs(fallVyLand) / vScale,
      legLength,
      edgeFall: {
        edgeContactFrame: airEnd,
        slipFrames,
        fallStartFrame,
        fallFrames,
        fallLandFrame,
        fallSurfaceId: sFall.id,
        startX: slipX,
        startHipY: slipHipY,
        landX: fallLandX,
        landHipY: fallLandHipY,
        vx0: fallVx0,
        vy0: fallVy0,
      },
    };
  }

  return {
    character: c.id,
    start: j.start,
    turnFrames,
    crouchStart,
    crouchFrames,
    airStart,
    airFrames,
    airEnd,
    recoverFrames,
    end: airEnd + recoverFrames,
    fromSurfaceId,
    toSurfaceId: j.toSurface,
    finalSurfaceId: j.toSurface,
    fromX,
    toX: targetX,
    finalX: targetX,
    dir,
    takeoffHipY,
    landHipY,
    vx0,
    vy0,
    gPx,
    apexTimeSec,
    apexHipY,
    impactSpeedRatio,
    legLength,
  };
}

/** Danh sách kế hoạch nhảy đã giải cho nhân vật ci (dùng cho test & phân tích quỹ đạo). */
export function jumpPlans(film: Film, ci: number, legLength: number): JumpPlan[] {
  return walkSegments(film, ci, legLength)
    .filter((s) => s.jump !== undefined)
    .map((s) => s.jump!);
}

/** Lấy mẫu thuần theo frame cho một cú nhảy đã lập kế hoạch (từ crouchStart tới end). */
export function sampleJump(film: Film, ci: number, p: JumpPlan, frame: number): JumpSample {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const js = rig.data.gait!.jump!;
  const fps = film.data.output.fps;
  const L = p.legLength;
  const boneOffsets = new Map<string, number>();

  const setPose = (wCrouch: number, wTakeoff: number, wApex: number, wLand: number) => {
    for (const pb of js.poseBones) {
      const v = pb.crouchDeg * wCrouch + pb.takeoffDeg * wTakeoff + pb.apexDeg * wApex + pb.landDeg * wLand;
      boneOffsets.set(pb.bone, (boneOffsets.get(pb.bone) ?? 0) + v);
    }
  };

  // 1. Pha khuỵu lấy đà + bật người lên tới đúng airStart (sin³(πu) triệt tiêu độ dốc acos gần biên thẳng gối).
  if (frame < p.airStart) {
    const u = (frame - p.crouchStart) / Math.max(1, p.crouchFrames);
    const s = Math.sin(Math.PI * u);
    const crouchWave = s * s * s;
    const hipDrop = js.crouchRatio * L * crouchWave;
    const wTakeoff = smoothstep((u - 0.38) / 0.62);
    setPose(crouchWave * (1 - wTakeoff), wTakeoff, 0, 0);
    return {
      plan: p,
      phase: 'crouch',
      airborne: false,
      rootX: p.fromX,
      hipDrop,
      boneOffsets,
      surfaceId: p.fromSurfaceId,
      stanceX: p.fromX,
    };
  }

  // 2. Pha bay đạn đạo thuần [airStart, airEnd): x(t) = x0 + vx0·t, y(t) = Y0 + vy0·t − ½g·t².
  if (frame < p.airEnd || (p.edgeFall && frame === p.airEnd)) {
    const k = frame - p.airStart;
    const t = k / fps;
    const u = k / p.airFrames;
    const x = p.fromX + p.vx0 * t;
    const hipWorldY = p.takeoffHipY + p.vy0 * t - 0.5 * p.gPx * t * t;
    const airWave = Math.max(0, Math.sin(Math.PI * u));
    const tuck = js.tuckRatio * L * (airWave * airWave * airWave);
    // Chân trước hơi vươn về trước khi chuẩn bị tiếp đất, chân sau hơi thu nhẹ — mượt C¹ ở cất/chạm đất.
    const stride = 0.07 * L * (airWave * airWave);
    const airFootLocal: [V2, V2] = [
      [stride, tuck],
      [-stride * 0.7, tuck * 0.85],
    ];
    const wTakeoff = Math.max(0, 1 - smoothstep(u / 0.45));
    const wApex = Math.sin(Math.PI * u) ** 2;
    const wLand = 0.35 * smoothstep((u - 0.5) / 0.5);
    setPose(0, wTakeoff, wApex, wLand);
    return {
      plan: p,
      phase: 'air',
      airborne: k > 0 && (p.edgeFall ? true : k < p.airFrames),
      rootX: x,
      hipWorldY,
      hipDrop: 0,
      airFootLocal,
      boneOffsets,
      surfaceId: u < 0.5 ? p.fromSurfaceId : p.toSurfaceId,
      stanceX: k === 0 ? p.fromX : p.toX,
    };
  }

  // 2b. Nếu có trượt mép mất trụ (allowEdgeFall): chạm mép → trượt tụt → rơi đạn đạo xuống fallSurfaceId.
  if (p.edgeFall && frame < p.edgeFall.fallLandFrame) {
    const ef = p.edgeFall;
    if (frame < ef.fallStartFrame) {
      const u = (frame - ef.edgeContactFrame) / Math.max(1, ef.slipFrames);
      const e = ease('inOutSine', u);
      const x = p.toX + (ef.startX - p.toX) * e;
      const hipWorldY = p.landHipY + (ef.startHipY - p.landHipY) * e;
      setPose(0, 0.3 * e, 0.35 * e, 0.35 * (1 - 0.5 * e));
      return {
        plan: p,
        phase: 'edgeSlip',
        airborne: true,
        rootX: x,
        hipWorldY,
        hipDrop: 0,
        airFootLocal: [
          [0.03 * L * e, 0.04 * L * e],
          [-0.03 * L * e, 0.05 * L * e],
        ],
        boneOffsets,
        surfaceId: p.toSurfaceId,
        stanceX: p.toX,
      };
    }
    const kf = frame - ef.fallStartFrame;
    const tf = kf / fps;
    const u = kf / ef.fallFrames;
    const x = ef.startX + ef.vx0 * tf;
    const hipWorldY = ef.startHipY + ef.vy0 * tf - 0.5 * p.gPx * tf * tf;
    const sw = Math.max(0, Math.sin(Math.PI * u));
    const carry = 1 - smoothstep(u);
    const tuck = js.tuckRatio * L * 0.75 * (sw * sw * sw);
    setPose(0, 0.3 * (1 - smoothstep(u / 0.4)), 0.35 * carry + 0.5 * sw * sw, 0.175 * carry + 0.35 * smoothstep((u - 0.5) / 0.5));
    return {
      plan: p,
      phase: 'edgeFall',
      airborne: true,
      rootX: x,
      hipWorldY,
      hipDrop: 0,
      airFootLocal: [
        [0.03 * L * carry + 0.02 * L * sw * sw, 0.04 * L * carry + tuck],
        [-0.03 * L * carry - 0.02 * L * sw * sw, 0.05 * L * carry + tuck * 0.9],
      ],
      boneOffsets,
      surfaceId: ef.fallSurfaceId,
      stanceX: ef.landX,
    };
  }

  // 3. Pha tiếp đất hấp thụ xung lực & hồi phục về tư thế đứng trên finalSurfaceId.
  const landStart = p.edgeFall ? p.edgeFall.fallLandFrame : p.airEnd;
  const uRec = Math.min(1, (frame - landStart) / Math.max(1, p.recoverFrames));
  // Độ sâu nhún tỷ lệ với vận tốc rơi; sóng sin³(πu) triệt tiêu độ dốc acos gần biên thẳng gối.
  const loadScale = Math.max(0.5, Math.min(1.0, p.impactSpeedRatio * 0.85));
  const sRec = Math.sin(Math.PI * uRec);
  const wave = sRec * sRec * sRec;
  const hipDrop = js.landCompressionRatio * L * loadScale * wave;
  const wLand = 0.35 * (1 - smoothstep(uRec)) + 0.65 * (sRec * sRec);
  setPose(0, 0, 0, wLand);
  return {
    plan: p,
    phase: 'recover',
    airborne: false,
    rootX: p.finalX,
    hipDrop,
    boneOffsets,
    surfaceId: p.finalSurfaceId,
    stanceX: p.finalX,
  };
}
