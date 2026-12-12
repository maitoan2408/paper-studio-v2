/**
 * Đi bộ & chạy động lực học — hàm thuần theo frame (kế hoạch bước tính từ dữ liệu, không tích lũy).
 *
 * 1. Chế độ đi đều cũ `{character, start, durationFrames, toX}` (không có `speed`):
 *    - Đổi hướng → lật tờ giấy trong `gait.turnFrames` frame đầu (xem `flipFx`).
 *    - n bước chẵn = max(2, 2·ceil(D / (strideRatio·L))). Trong `swingRatio` đầu mỗi bước, một chân dời 2D/n theo
 *      inOutSine và nhấc liftRatio·L·sin²(πu); phần còn lại hai chân cùng trụ. Giữ nguyên từng bit cho mọi phim cũ.
 *
 * 2. Chế độ động lực học `{character, start, toX, speed, durationFrames?}` (M3 mở rộng đợt 2):
 *    - Tham chiếu không thứ nguyên theo số Froude Fr = v / √(g·L_world) từ `rig.gait.dynamics` và `film.world`.
 *    - Đường cong gia tốc/hãm dạng chuông sin²(πu) trơn C¹, giới hạn bởi min(maxAccelG, surface.friction)·g:
 *      tăng tốc → hành trình ở `speed` → quãng hãm giảm tốc về 0 đúng tại `toX` + nhịp settle hấp thụ quán tính.
 *      Quãng đường không đủ tăng tốc + hãm trên mặt trơn → WALK_BRAKE_SHORT; vượt khả năng rig → LOCOMOTION_OVERSPEED.
 *    - Sải bước và nhịp bước thích ứng theo vận tốc tức thời; mỗi chân khóa cứng tại mốc cung S^(i) suốt pha chống.
 *    - Khi Fr > runFroude: tỷ lệ chống σ_i < 1 mở ra CỬA SỔ BAY [t_off, t_on] nơi cả hai chân cùng rời mặt đất và
 *      hông đi theo đúng parabol trọng trường ÿ = −g_px nối liền chiều cao lúc cất/chạm đất.
 */
import { handoverEvents } from './handover.ts';
import { fail } from '../core/errors.ts';
import { ease } from './easing.ts';
import type { Film } from '../schema/film.ts';
import { restPivot, segmentAt } from './props.ts';
import { terrainOf, type Terrain } from '../core/terrain.ts';
import { characterBodyBox, planSingleJump, sampleJump, type JumpPlan, type JumpSample } from './jump.ts';

/** Mặt đỡ (hình học) mà nhân vật ci đứng/đi trên đó (mặc định c.on; sau cú nhảy dùng mặt mới). */
export function groundOf(film: Film, ci: number, surfaceId?: string): Terrain {
  const c = film.data.characters[ci]!;
  const id = surfaceId ?? c.on;
  return terrainOf(film.data.stage.surfaces.find((s) => s.id === id)!);
}

export interface LegSwing {
  leg: 0 | 1;
  e: number;
  u?: number;
  from: number;
  to: number;
}

export interface FlightWindow {
  t0: number;
  t1: number;
  takeoffLeg: 0 | 1;
  takeoffShift: number;
  landingLeg: 0 | 1;
  landingShift: number;
  rootArc0: number;
  rootArc1: number;
  speedNorm0: number;
  speedNorm1: number;
  accelG0: number;
  accelG1: number;
}

interface LegSwingInterval {
  leg: 0 | 1;
  tOff: number;
  tOn: number;
  fromShift: number;
  toShift: number;
  runBlend: number;
}

interface StanceInterval {
  leg: 0 | 1;
  t0: number;
  t1: number;
  shift: number;
  runBlend: number;
}

export interface DynamicSample {
  speed: number;
  froude: number;
  speedNorm: number;
  runBlend: number;
  accelG: number;
  /** Độ hạ trọng tâm vận động mượt (px art, ≥ 0) để giữ gối hơi khuỵu tự nhiên, tránh điểm kỳ dị thẳng gối. */
  carriageDrop: number;
  /** Độ nhún hông chịu tải (px art, ≥ 0) trong pha chống hoặc pha settle sau dừng. */
  compression: number;
  flight?: {
    window: FlightWindow;
    t: number;
    gPx: number;
  };
}

interface DynamicPlan {
  moveFrames: number;
  settleFrames: number;
  Tmove: number;
  Traw: number;
  Tacc: number;
  Tcruise: number;
  Tdec: number;
  D: number;
  Dacc: number;
  Ddec: number;
  vc: number;
  aPeak: number;
  aAcc: number;
  aDec: number;
  alpha: number;
  gPx: number;
  vScale: number;
  maxFroude: number;
  runFroude: number;
  compressionRatio: number;
  liftRatio: number;
  runLiftRatio: number;
  steps: number;
  stepTimes: number[];
  swings: LegSwingInterval[];
  stances: StanceInterval[];
  flights: FlightWindow[];
}

export interface WalkSegment {
  start: number;
  end: number;
  fromX: number;
  toX: number;
  fromSign: 1 | -1;
  dir: 1 | -1;
  turnFrames: number;
  steps: number;
  brakeDistance?: number;
  brakeFrames?: number;
  /** Mặt đỡ áp dụng cho đoạn này (sau nhảy = mặt đáp cuối). */
  surfaceId?: string;
  dynamic?: DynamicPlan;
  jump?: JumpPlan;
}

export interface WalkState {
  /** Gốc x thế giới (chưa cộng rootX của clip). */
  rootX: number;
  /** Hệ số hướng nhìn ∈ [−1, 1]: dấu = hướng, |fx| < 1 = đang lật. */
  fx: number;
  /** Độ dời đã đi của mỗi chân (px thế giới DỌC CHIỀU DÀI MẶT ĐỠ, theo hướng đi) và độ nhấc (px art) — chỉ khi đang bước. */
  step?: {
    lead: 0 | 1;
    shift: [number, number];
    lift: [number, number];
    seg: WalkSegment;
    /** Chân đang bước (tương thích ngược với đi bộ 1 chân bay). */
    swing: LegSwing;
    /** Trạng thái vung riêng từng chân (khi chạy có thể cả hai chân cùng đang bay). */
    swings?: [LegSwing | null, LegSwing | null];
  };
  /** Tiến độ bước liên tục (số bước đã đi, có phần lẻ) — cho đung đưa tay. */
  stepPhase: number;
  /** Mặt đỡ hiện hành (khi khác c.on, vd. sau khi nhảy qua khe lên bậc mới). */
  surfaceId?: string;
  /** Trạng thái động lực học tức thời (chỉ có ở chế độ có `speed`). */
  dynamic?: DynamicSample;
  /** Trạng thái nhảy đạn đạo tức thời (M3 mở rộng đợt 3). */
  jump?: JumpSample;
}

/** Đường cong vung chân C² (tăng tốc êm r đầu, tốc độ ổn định giữa kỳ như con lắc đạn đạo, hãm êm r cuối; đạo hàm 0 ở 0 và 1). */
function smoothSwing(u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const r = 0.2;
  if (u < r) return (0.5 * u - (r / (2 * Math.PI)) * Math.sin((Math.PI * u) / r)) / (1 - r);
  if (u <= 1 - r) return (u - 0.5 * r) / (1 - r);
  const w = 1 - u;
  return 1 - (0.5 * w - (r / (2 * Math.PI)) * Math.sin((Math.PI * w) / r)) / (1 - r);
}

const smoothstep = (x: number) => {
  const u = Math.max(0, Math.min(1, x));
  return u * u * (3 - 2 * u);
};

/** Chiều dài chân (px art) suy trực tiếp từ rig.characters[id].boneLengths — không phụ thuộc character.ts. */
export function rigLegLength(film: Film, ci: number): number {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack);
  if (!rig) return 1;
  const ch = Object.entries(rig.data.ik ?? {}).find(([, v]) => rig.data.ground.includes(v.contact))?.[1];
  const info = rig.characters.get(c.character);
  if (!ch || !info) return 1;
  return (info.boneLengths.get(ch.lower) ?? 0) + (info.boneLengths.get(ch.end) ?? 0);
}

/** Đánh giá quỹ đạo cung s(t), vận tốc v(t) và gia tốc a(t) của kế hoạch động lực học tại thời gian thực t ∈ [0, Tmove]. */
function evalProfile(p: DynamicPlan, t: number): { arc: number; v: number; a: number } {
  const tc = Math.max(0, Math.min(p.Tmove, t));
  const th = tc * p.alpha;
  let arc: number, vRaw: number, aRaw: number;
  if (th <= p.Tacc && p.Tacc > 0) {
    const u = th / p.Tacc;
    aRaw = p.aAcc * Math.sin(Math.PI * u) ** 2;
    vRaw = p.vc * (u - Math.sin(2 * Math.PI * u) / (2 * Math.PI));
    arc = p.Dacc * (u * u - (1 - Math.cos(2 * Math.PI * u)) / (2 * Math.PI * Math.PI));
  } else if (th <= p.Tacc + p.Tcruise) {
    aRaw = 0;
    vRaw = p.vc;
    arc = p.Dacc + p.vc * (th - p.Tacc);
  } else {
    const w = p.Tdec > 0 ? Math.max(0, (p.Traw - th) / p.Tdec) : 0;
    aRaw = -p.aDec * Math.sin(Math.PI * w) ** 2;
    vRaw = p.vc * (w - Math.sin(2 * Math.PI * w) / (2 * Math.PI));
    arc = p.D - p.Ddec * (w * w - (1 - Math.cos(2 * Math.PI * w)) / (2 * Math.PI * Math.PI));
  }
  return { arc: Math.max(0, Math.min(p.D, arc)), v: p.alpha * vRaw, a: p.alpha * p.alpha * aRaw };
}

function buildDynamicPlan(
  film: Film,
  ci: number,
  w: Film['data']['walks'][number] & { speed: number },
  fromX: number,
  D: number,
  turnFrames: number,
  legLength: number,
  where: string,
  surfaceId?: string,
): { plan: DynamicPlan; totalFrames: number } {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const gait = rig.data.gait!;
  const dyn = gait.dynamics;
  if (!dyn) return fail('ACTION_PRECONDITION', where, `rig "${rig.data.id}" has no gait.dynamics for speed-driven locomotion`);
  const world = film.data.world ?? film.data.physics[0]?.world;
  if (!world) return fail('ACTION_PRECONDITION', where, 'speed-driven locomotion requires film.world {gravity, pxPerMeter}');
  const activeSurfaceId = surfaceId ?? c.on;
  const surface = film.data.stage.surfaces.find((s) => s.id === activeSurfaceId)!;
  if (surface.friction === undefined) {
    return fail('ACTION_PRECONDITION', where, `speed-driven locomotion on "${surface.id}" requires surface.friction`);
  }

  const fps = film.data.output.fps;
  const gPx = world.gravity * world.pxPerMeter;
  const Lw = legLength * c.scale;
  const vScale = Math.sqrt(gPx * Lw);
  const vc = w.speed;
  const Fr = vc / vScale;
  if (Fr > dyn.maxFroude + 1e-9) {
    const vMax = dyn.maxFroude * vScale;
    fail('LOCOMOTION_OVERSPEED', where, `${c.id}: speed ${vc.toFixed(1)} px/s (Froude ${Fr.toFixed(2)}) exceeds rig capability ${vMax.toFixed(1)} px/s (maxFroude ${dyn.maxFroude})`);
  }

  const muGrip = Math.min(dyn.maxAccelG, surface.friction);
  const aPeak = muGrip * gPx;
  const T = terrainOf(surface);
  let aAcc = aPeak;
  let aDec = aPeak;
  if (!T.flat) {
    const s0 = T.arc(fromX);
    const s1 = T.arc(w.toX);
    const dir = w.toX >= fromX ? 1 : -1;
    const Lzone = Math.max(1e-3, Math.min(0.5 * D, (vc * vc) / aPeak));
    const sAccEnd = s0 + dir * Lzone;
    const sDecStart = s1 - dir * Lzone;
    const aCap = dyn.maxAccelG * gPx;
    const aMin = 0.08 * gPx;
    const NS = 16;
    let cosAccSum = 0;
    let cosDecSum = 0;
    for (let i = 0; i <= NS; i++) {
      const u = i / NS;
      const radAcc = (T.segmentDeg(T.xAt(s0 + (sAccEnd - s0) * u)) * Math.PI) / 180;
      cosAccSum += Math.cos(radAcc);
      const radDec = (T.segmentDeg(T.xAt(sDecStart + (s1 - sDecStart) * u)) * Math.PI) / 180;
      cosDecSum += Math.cos(radDec);
    }
    const meanCosAcc = cosAccSum / (NS + 1);
    const meanCosDec = cosDecSum / (NS + 1);
    const meanSinAcc = (T.height(T.xAt(sAccEnd)) - T.height(fromX)) / Lzone;
    const meanSinDec = (T.height(w.toX) - T.height(T.xAt(sDecStart))) / Lzone;
    const slipAccG = surface.friction * meanCosAcc - meanSinAcc;
    const muscleAccG = dyn.maxAccelG - Math.max(0, meanSinAcc);
    const slipDecG = surface.friction * meanCosDec + meanSinDec;
    aAcc = Math.min(aCap, Math.max(aMin, Math.min(slipAccG, muscleAccG) * gPx));
    aDec = Math.min(aCap, Math.max(aMin, Math.min(dyn.maxAccelG, slipDecG) * gPx));
  }
  const Tacc = (2 * vc) / aAcc;
  const Tdec = (2 * vc) / aDec;
  const Dacc = (vc * vc) / aAcc;
  const Ddec = (vc * vc) / aDec;
  const Dmin = Dacc + Ddec;
  if (D < Dmin - 1e-6) {
    const vSafe = T.flat ? Math.sqrt((aPeak * D) / 2) : Math.sqrt(D / (1 / aAcc + 1 / aDec));
    fail(
      'WALK_BRAKE_SHORT',
      where,
      `distance ${D.toFixed(1)} px cannot reach ${vc.toFixed(1)} px/s and brake to rest on "${surface.id}" (friction ${surface.friction}, grip ${muGrip.toFixed(2)}g): needs ≥ ${Dmin.toFixed(1)} px (accel ${Dacc.toFixed(1)} + brake ${Ddec.toFixed(1)} px), or speed ≤ ${vSafe.toFixed(1)} px/s`,
    );
  }

  const Dcruise = Math.max(0, D - Dmin);
  const Tcruise = Dcruise / vc;
  const Traw = Tacc + Tcruise + Tdec;
  const moveFrames = Math.max(4, Math.ceil(Traw * fps) + 1);
  const settleFrames = Math.max(4, Math.round(0.25 * fps));
  const plannedDur = turnFrames + moveFrames + settleFrames;
  if (w.durationFrames !== undefined && w.durationFrames < plannedDur) {
    fail(
      'WALK_BRAKE_SHORT',
      where,
      `${w.durationFrames} frames is shorter than minimum ${plannedDur} frames needed to turn (${turnFrames}) + accelerate/cruise/brake (${moveFrames}) + settle (${settleFrames})`,
    );
  }
  const totalFrames = w.durationFrames ?? plannedDur;
  const Tmove = (moveFrames - 1) / fps;
  const alpha = Traw / Tmove;

  const basePlan: DynamicPlan = {
    moveFrames, settleFrames, Tmove, Traw, Tacc, Tcruise, Tdec, D, Dacc, Ddec, vc, aPeak, aAcc, aDec, alpha, gPx, vScale,
    maxFroude: dyn.maxFroude, runFroude: dyn.runFroude, compressionRatio: dyn.compressionRatio,
    liftRatio: gait.liftRatio, runLiftRatio: dyn.runLiftRatio,
    steps: 2, stepTimes: [], swings: [], stances: [], flights: [],
  };

  // 1. Số bước N suy từ tích phân QUÃNG ĐƯỜNG Φ_dist = ∫ ds / L_step(v): đi bộ dùng đúng strideRatio; chạy kéo dài sải theo
  //    runBlend; nền trơn hãm lâu hơn không sinh thêm bước giả.
  // 2. Tiến độ bước P(t) = (1 − β)·Φ_dist(t)/Φ_dist(T) + β·(t/T) (β = 0.20, bất biến theo thời lượng T): giữ bước đầu/cuối
  //    gọn gàng mà KHÔNG bao giờ nén thời gian các bước giữa kỳ khi T tăng trên mặt trơn.
  const GRID = 1024;
  const distCum = new Float64Array(GRID + 1);
  const stepLenAt = (v: number) => {
    const fr = v / vScale;
    const rb = fr <= dyn.runFroude ? 0 : smoothstep((fr - dyn.runFroude) / (dyn.maxFroude - dyn.runFroude));
    return Lw * (gait.strideRatio + (dyn.maxStrideRatio - gait.strideRatio) * rb);
  };
  let prevArc = 0;
  for (let g = 1; g <= GRID; g++) {
    const tG = (g / GRID) * Tmove;
    const tMid = ((g - 0.5) / GRID) * Tmove;
    const curArc = evalProfile(basePlan, tG).arc;
    const { v } = evalProfile(basePlan, tMid);
    distCum[g] = distCum[g - 1]! + Math.max(0, curArc - prevArc) / stepLenAt(v);
    prevArc = curArc;
  }
  const distSteps = distCum[GRID]!;
  const BETA = 0.2;
  const phi = new Float64Array(GRID + 1);
  for (let g = 1; g <= GRID; g++) {
    phi[g] = (1 - BETA) * (distCum[g]! / Math.max(1e-12, distSteps)) + BETA * (g / GRID);
  }
  const invertPhi = (targetNorm: number): number => {
    if (targetNorm <= 0) return 0;
    if (targetNorm >= 1) return Tmove;
    let lo = 0, hi = GRID;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (phi[mid]! <= targetNorm) lo = mid;
      else hi = mid;
    }
    const f = (targetNorm - phi[lo]!) / Math.max(1e-12, phi[hi]! - phi[lo]!);
    return ((lo + f) / GRID) * Tmove;
  };

  let N = Math.max(2, 2 * Math.ceil((distSteps + 1 - 1e-6) / 2));
  const Rw = gait.reachRatio * Lw;
  let stepTimes: number[] = [];
  let stepArcs: number[] = [];
  while (true) {
    stepTimes = Array.from({ length: N + 1 }, (_, i) => (i === 0 ? 0 : i === N ? Tmove : invertPhi((i - 0.5) / (N - 1))));
    stepArcs = stepTimes.map((t) => evalProfile(basePlan, t).arc);
    let maxReach = Math.max(stepArcs[1]!, D - stepArcs[N - 1]!);
    for (let i = 1; i <= N - 2; i++) maxReach = Math.max(maxReach, (stepArcs[i + 1]! - stepArcs[i]!) / 2);
    if (maxReach <= 0.58 * Rw || N >= moveFrames) break;
    N += 2;
  }
  if (moveFrames < N * 2) {
    fail('WALK_TOO_SHORT', where, `${moveFrames} move frames for ${N} steps (need ≥ 2 frames/step)`);
  }

  // Vị trí đặt chân trụ S^(i) dọc cung: S^(0)=0, S^(i)=(u_i+u_{i+1})/2 với 1≤i≤N−2, S^(N−1)=D.
  const S = Array.from({ length: N }, (_, i) => (i === 0 ? 0 : i === N - 1 ? D : 0.5 * (stepArcs[i]! + stepArcs[i + 1]!)));
  const runBlendOf = (i: number) => {
    if (i >= N - 2) return 0; // hai bước ghì hãm cuối chuyển về chống mặt đất để dừng vững tại đích
    const dt = stepTimes[i + 1]! - stepTimes[i]!;
    const vi = dt > 0 ? (stepArcs[i + 1]! - stepArcs[i]!) / dt : 0;
    const fri = vi / vScale;
    return fri <= dyn.runFroude ? 0 : smoothstep((fri - dyn.runFroude) / (dyn.maxFroude - dyn.runFroude));
  };
  const rho = Array.from({ length: N }, (_, i) => runBlendOf(i));
  const sigma = rho.map((r) => 1 - r * (1 - dyn.minStanceRatio));

  const swings: LegSwingInterval[] = [];
  for (let i = 0; i < N; i++) {
    const leg = (i % 2) as 0 | 1;
    const tOff = i === 0 ? 0 : stepTimes[i - 1]! + sigma[i - 1]! * (stepTimes[i]! - stepTimes[i - 1]!);
    const tOn = stepTimes[i]! + (gait.swingRatio + rho[i]! * (1 - gait.swingRatio)) * (stepTimes[i + 1]! - stepTimes[i]!);
    const fromShift = i === 0 ? 0 : S[i - 1]!;
    const toShift = i <= N - 2 ? S[i + 1]! : D;
    swings.push({ leg, tOff, tOn, fromShift, toShift, runBlend: Math.max(rho[i]!, i > 0 ? rho[i - 1]! : 0) });
  }

  // Khoảng chân trụ của từng chân = phần bù của các khoảng vung của chính chân đó trên [0, Tmove].
  const stances: StanceInterval[] = [];
  for (const leg of [0, 1] as const) {
    const legSw = swings.filter((sw) => sw.leg === leg);
    let curT = 0;
    let curShift = 0;
    for (const sw of legSw) {
      if (sw.tOff > curT + 1e-9) {
        stances.push({ leg, t0: curT, t1: sw.tOff, shift: curShift, runBlend: sw.runBlend });
      }
      curT = sw.tOn;
      curShift = sw.toShift;
    }
    if (Tmove > curT + 1e-9) {
      stances.push({ leg, t0: curT, t1: Tmove, shift: curShift, runBlend: 0 });
    }
  }

  // Cửa sổ bay: bước j mà chân trụ (1 − j%2) rời đất trước khi chân đang vung (j%2) chạm đất.
  const flights: FlightWindow[] = [];
  for (let j = 0; j <= N - 2; j++) {
    const t0 = stepTimes[j]! + sigma[j]! * (stepTimes[j + 1]! - stepTimes[j]!);
    const t1 = swings[j]!.tOn;
    if (t1 > t0 + 1e-6) {
      const e0 = evalProfile(basePlan, t0);
      const e1 = evalProfile(basePlan, t1);
      flights.push({
        t0,
        t1,
        takeoffLeg: (1 - (j % 2)) as 0 | 1,
        takeoffShift: S[j]!,
        landingLeg: (j % 2) as 0 | 1,
        landingShift: swings[j]!.toShift,
        rootArc0: e0.arc,
        rootArc1: e1.arc,
        speedNorm0: Math.min(1, e0.v / vScale / dyn.maxFroude),
        speedNorm1: Math.min(1, e1.v / vScale / dyn.maxFroude),
        accelG0: e0.a / gPx,
        accelG1: e1.a / gPx,
      });
    }
  }

  basePlan.steps = N;
  basePlan.stepTimes = stepTimes;
  basePlan.swings = swings;
  basePlan.stances = stances;
  basePlan.flights = flights;
  return { plan: basePlan, totalFrames };
}

const segCache = new WeakMap<Film, Map<number, WalkSegment[]>>();

/** Vị trí x của nhân vật theo các lần đi, nhảy và mốc bàn giao sau đẩy/kéo — vị trí thật để quay mặt tương đối, không đệ quy qua lần quay. */
function walkOnlyX(film: Film, ci: number, frame: number): number {
  const c = film.data.characters[ci]!;
  const L = rigLegLength(film, ci);
  const gait = film.rigs.get(c.pack)?.data.gait;
  let curSurfaceId = c.on;
  let x = c.x;
  let sign: 1 | -1 = c.facing === 'right' ? 1 : -1;
  const items = [
    ...handoverEvents(film.data.interactions, c.id, film.data.output.durationFrames).map((h) => ({ start: h.start, walk: undefined, jump: undefined, handover: h })),
    ...film.data.walks.filter((v) => v.character === c.id).map((w) => ({ start: w.start, walk: w, jump: undefined, handover: undefined })),
    ...(film.data.jumps ?? []).filter((v) => v.character === c.id).map((j) => ({ start: j.start, walk: undefined, jump: j, handover: undefined })),
  ].sort((a, b) => a.start - b.start);
  for (const it of items) {
    if (it.handover) {
      if (frame >= it.handover.start) {
        x = it.handover.x;
        sign = it.handover.sign;
      }
      continue;
    }
    if (it.jump) {
      const jp = planSingleJump(film, ci, it.jump, curSurfaceId, x, sign, L, `film.jumps(${c.id}@${it.jump.start})`);
      if (frame >= jp.end) {
        x = jp.finalX;
        sign = jp.dir;
        curSurfaceId = jp.finalSurfaceId;
      } else if (frame >= jp.start) {
        return sampleJump(film, ci, jp, Math.max(jp.crouchStart, frame)).rootX;
      }
      continue;
    }
    const w = it.walk!;
    const T = groundOf(film, ci, curSurfaceId);
    const dir: 1 | -1 = w.toX > x ? 1 : -1;
    const turnFrames = gait && dir !== sign ? gait.turnFrames : 0;
    const D = Math.abs(T.arc(w.toX) - T.arc(x));
    const dur =
      'speed' in w && w.speed !== undefined
        ? buildDynamicPlan(film, ci, w as Film['data']['walks'][number] & { speed: number }, x, D, turnFrames, L, `film.walks(${c.id}@${w.start})`, curSurfaceId).totalFrames
        : w.durationFrames!;
    if (frame >= w.start + dur) {
      x = w.toX;
      sign = dir;
    } else if (frame >= w.start) {
      return x + (w.toX - x) * ((frame - w.start) / dur);
    }
  }
  return x;
}

/** Hướng của một lần quay: tuyệt đối, hoặc về phía nhân vật/đạo cụ ở frame bắt đầu (giữ hướng cũ nếu trùng x). */
function faceSign(film: Film, ci: number, face: NonNullable<Film['data']['turns']>[number]['face'], x: number, frame: number, current: 1 | -1): 1 | -1 {
  if (face === 'left') return -1;
  if (face === 'right') return 1;
  let tx: number;
  if ('character' in face) {
    const oi = film.data.characters.findIndex((c) => c.id === face.character);
    if (oi < 0 || oi === ci) fail('FILM_UNKNOWN_REF', `film.turns(${film.data.characters[ci]!.id}@${frame}).face`, `character "${face.character}" is not another character`);
    tx = walkOnlyX(film, oi, frame);
  } else {
    if (!film.data.props.some((p) => p.id === face.prop)) fail('FILM_UNKNOWN_REF', `film.turns(${film.data.characters[ci]!.id}@${frame}).face`, `prop "${face.prop}" does not exist`);
    const seg = segmentAt(film, face.prop, frame);
    const holder = seg.holders[seg.holders.length - 1];
    if (holder && holder.ci === ci) fail('ACTION_PRECONDITION', `film.turns(${film.data.characters[ci]!.id}@${frame}).face`, `cannot turn to face "${face.prop}" while holding it`);
    tx = holder ? walkOnlyX(film, holder.ci, frame) : restPivot(film, face.prop, frame)[0];
  }
  return tx === x ? current : tx > x ? 1 : -1;
}

/**
 * Chuỗi locomotion của nhân vật: các lần đi (`film.walks`), nhảy (`film.jumps`) và quay tại chỗ (`film.turns`) theo thời gian.
 * Quay: không đổi x; lật như tờ giấy trong durationFrames (mặc định gait.turnFrames) nếu đổi hướng, không thì giữ nguyên.
 * `upTo`: chỉ dựng các sự kiện bắt đầu ≤ upTo (mỗi đoạn chỉ phụ thuộc các đoạn TRƯỚC nó ⇒ các đoạn trả về y hệt bản đầy
 * đủ). Cần cho quay mặt về một đạo cụ đã thả (face.prop): tư thế ở frame f không được đòi pose đạo cụ ở frame > f
 * (thế giới vật lý chung tính tăng dần — src/physics/drop.ts).
 */
export function walkSegments(film: Film, ci: number, legLength: number, upTo = Infinity): WalkSegment[] {
  if (upTo === Infinity) {
    const hit = segCache.get(film)?.get(ci);
    if (hit) return hit;
  }
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const gait = rig.data.gait;
  const walks = film.data.walks.filter((w) => w.character === c.id);
  const turns = (film.data.turns ?? []).filter((t) => t.character === c.id);
  const jumps = (film.data.jumps ?? []).filter((j) => j.character === c.id);
  if ((walks.length > 0 || jumps.length > 0 || turns.some((t) => t.durationFrames === undefined)) && !gait) {
    fail('ACTION_PRECONDITION', `film.walks/turns(${c.id})`, `rig ${rig.data.id} has no gait`);
  }
  // Mốc bàn giao từ đẩy/kéo (A1): xếp TRƯỚC sự kiện cùng frame (sort ổn định) — bước kế bắt đầu từ vị trí sau đẩy.
  const handovers = handoverEvents(film.data.interactions, c.id, film.data.output.durationFrames);
  const events = [
    ...handovers.map((h) => ({ start: h.start, walk: undefined, turn: undefined, jump: undefined, handover: h })),
    ...walks.map((w) => ({ start: w.start, walk: w, turn: undefined, jump: undefined, handover: undefined })),
    ...turns.map((t) => ({ start: t.start, walk: undefined, turn: t, jump: undefined, handover: undefined })),
    ...jumps.map((j) => ({ start: j.start, walk: undefined, turn: undefined, jump: j, handover: undefined })),
  ].sort((a, b) => a.start - b.start).filter((e) => e.start <= upTo);
  let x = c.x;
  let sign: 1 | -1 = c.facing === 'right' ? 1 : -1;
  let curSurfaceId = c.on;
  const out = events.map(({ walk: w, turn: t, jump: j, handover: h }) => {
    if (h) {
      const seg: WalkSegment = { start: h.start, end: h.start, fromX: x, toX: h.x, fromSign: sign, dir: h.sign, turnFrames: 0, steps: 0, surfaceId: curSurfaceId };
      x = h.x;
      sign = h.sign;
      return seg;
    }
    if (t) {
      const dir = faceSign(film, ci, t.face, x, t.start, sign);
      const dur = t.durationFrames ?? gait!.turnFrames;
      const seg: WalkSegment = { start: t.start, end: t.start + dur, fromX: x, toX: x, fromSign: sign, dir, turnFrames: dir !== sign ? dur : 0, steps: 0, surfaceId: curSurfaceId };
      sign = dir;
      return seg;
    }
    if (j) {
      const where = `film.jumps(${c.id}@${j.start})`;
      const jp = planSingleJump(film, ci, j, curSurfaceId, x, sign, legLength, where);
      const seg: WalkSegment = {
        start: jp.start,
        end: jp.end,
        fromX: x,
        toX: jp.finalX,
        fromSign: sign,
        dir: jp.dir,
        turnFrames: jp.turnFrames,
        steps: 0,
        surfaceId: jp.finalSurfaceId,
        jump: jp,
      };
      x = jp.finalX;
      sign = jp.dir;
      curSurfaceId = jp.finalSurfaceId;
      return seg;
    }
    const where = `film.walks(${c.id}@${w!.start})`;
    const surf = film.data.stage.surfaces.find((s) => s.id === curSurfaceId)!;
    if (w!.toX < surf.x0 || w!.toX > surf.x1) {
      fail('FILM_NOT_ON_SURFACE', `${where}.toX`, `${w!.toX} outside surface "${surf.id}" [${surf.x0}, ${surf.x1}]`);
    }
    const T = terrainOf(surf);
    const D = Math.abs(T.arc(w!.toX) - T.arc(x)); // quãng đường dọc mặt đỡ (phẳng: |toX − x|)
    if (D === 0) fail('FILM_SCHEMA', where, 'toX equals the current position');
    const dir: 1 | -1 = w!.toX > x ? 1 : -1;
    const turnFrames = dir !== sign ? gait!.turnFrames : 0;

    const plane = surf.plane ?? 'main';
    const samePlaneObs = (film.data.stage.obstacles ?? []).filter((o) => (o.plane ?? 'main') === plane);
    if (samePlaneObs.length > 0) {
      const box = characterBodyBox(film, ci);
      const samples = Math.max(1, Math.ceil(Math.abs(w!.toX - x) / 4));
      for (let sIdx = 1; sIdx <= samples; sIdx++) {
        const sx = x + (w!.toX - x) * (sIdx / samples);
        const gy = T.height(sx);
        const leftX = sx - box.halfWidth;
        const rightX = sx + box.halfWidth;
        const botY = gy + 2;
        const topY = gy + box.footBelowHip + box.headAboveHip;
        for (const o of samePlaneObs) {
          if (rightX > o.x0 && leftX < o.x1 && topY > o.y0 && botY < o.y1) {
            const safeX = dir > 0 ? o.x0 - box.halfWidth - 2 : o.x1 + box.halfWidth + 2;
            fail(
              'WALK_OBSTRUCTED',
              where,
              `${c.id} walking from x=${x.toFixed(1)} to x=${w!.toX.toFixed(1)} on "${surf.id}" hits obstacle "${o.id}" [${o.x0}..${o.x1}, ${o.y0}..${o.y1}]; stop at x ${dir > 0 ? '≤' : '≥'} ${safeX.toFixed(1)} or jump over it`,
            );
          }
        }
      }
    }

    if ('speed' in w! && w!.speed !== undefined) {
      const { plan, totalFrames } = buildDynamicPlan(film, ci, w! as Film['data']['walks'][number] & { speed: number }, x, D, turnFrames, legLength, where, curSurfaceId);
      const brakeFrames = Math.max(1, Math.round((plan.Tdec / plan.Traw) * (plan.moveFrames - 1)));
      const seg: WalkSegment = {
        start: w!.start,
        end: w!.start + totalFrames,
        fromX: x,
        toX: w!.toX,
        fromSign: sign,
        dir,
        turnFrames,
        steps: plan.steps,
        brakeDistance: plan.Ddec,
        brakeFrames,
        surfaceId: curSurfaceId,
        dynamic: plan,
      };
      x = w!.toX;
      sign = dir;
      return seg;
    }

    const dur = w!.durationFrames!;
    const steps = Math.max(2, 2 * Math.ceil(D / (gait!.strideRatio * legLength * c.scale)));
    if (dur - turnFrames < steps * 2) {
      fail('WALK_TOO_SHORT', where, `${dur} frames for ${turnFrames} turn + ${steps} steps (structural floor ${turnFrames + steps * 2}: ≥ 2 frames/step)`);
    }
    const seg: WalkSegment = { start: w!.start, end: w!.start + dur, fromX: x, toX: w!.toX, fromSign: sign, dir, turnFrames, steps, surfaceId: curSurfaceId };
    x = w!.toX;
    sign = dir;
    return seg;
  });
  if (upTo === Infinity) {
    let m = segCache.get(film);
    if (!m) segCache.set(film, (m = new Map()));
    m.set(ci, out);
  }
  return out;
}

function sampleDynamicWalk(film: Film, ci: number, s: WalkSegment, kMove: number, legLength: number): WalkState {
  const p = s.dynamic!;
  const fps = film.data.output.fps;
  const T = groundOf(film, ci, s.surfaceId);
  const u0 = T.arc(s.fromX);

  // Sau khi đã chạm đích toX: pha settle hấp thụ quán tính hãm trên hai chân khóa cứng tại toX.
  if (kMove >= p.moveFrames) {
    const kSettle = kMove - p.moveFrames;
    const uSettle = p.settleFrames > 1 ? Math.min(1, kSettle / (p.settleFrames - 1)) : 1;
    const etaPeak = Math.min(1, p.vc / p.vScale / p.maxFroude);
    const carriageDrop = 0.036 * legLength * (1 - ease('inOutSine', uSettle));
    const comp = uSettle < 1 ? 0.35 * p.compressionRatio * legLength * etaPeak * Math.sin(Math.PI * uSettle) ** 2 : 0;
    const shift: [number, number] = [s.dir * p.D, s.dir * p.D];
    const swing: LegSwing = { leg: 0, e: 1, from: s.dir * p.D, to: s.dir * p.D };
    return {
      rootX: s.toX,
      fx: s.dir,
      ...(s.surfaceId ? { surfaceId: s.surfaceId } : {}),
      step: { lead: 0, shift, lift: [0, 0], seg: s, swing, swings: [null, null] },
      stepPhase: p.steps,
      dynamic: { speed: 0, froude: 0, speedNorm: 0, runBlend: 0, accelG: 0, carriageDrop, compression: comp },
    };
  }

  const t = kMove / fps;
  const { arc, v, a } = evalProfile(p, t);
  const froude = v / p.vScale;
  const speedNorm = Math.max(0, Math.min(1, froude / p.maxFroude));
  const runBlend = froude <= p.runFroude ? 0 : smoothstep((froude - p.runFroude) / (p.maxFroude - p.runFroude));
  const accelG = a / p.gPx;

  // Tiến độ bước liên tục stepPhase ∈ [0, steps] theo bảng stepTimes.
  let stepIdx = 0;
  while (stepIdx + 1 < p.steps && p.stepTimes[stepIdx + 1]! <= t) stepIdx++;
  const dtStep = Math.max(1e-9, p.stepTimes[stepIdx + 1]! - p.stepTimes[stepIdx]!);
  const stepPhase = Math.min(p.steps, stepIdx + (t - p.stepTimes[stepIdx]!) / dtStep);

  const shift: [number, number] = [0, 0];
  const lift: [number, number] = [0, 0];
  const swings: [LegSwing | null, LegSwing | null] = [null, null];

  for (const leg of [0, 1] as const) {
    const activeSw = p.swings.find((sw) => sw.leg === leg && t > sw.tOff + 1e-9 && t < sw.tOn - 1e-9);
    if (activeSw) {
      const u = (t - activeSw.tOff) / (activeSw.tOn - activeSw.tOff);
      const e = smoothSwing(u);
      shift[leg] = s.dir * (activeSw.fromShift + (activeSw.toShift - activeSw.fromShift) * e);
      const sRun = Math.sin(Math.PI * u);
      const walkWave = sRun * sRun;
      const runWave = sRun * Math.sqrt(sRun);
      const amp = p.liftRatio * (1 - activeSw.runBlend) * walkWave + p.runLiftRatio * activeSw.runBlend * runWave;
      lift[leg] = legLength * amp;
      swings[leg] = { leg, e, u, from: s.dir * activeSw.fromShift, to: s.dir * activeSw.toShift };
    } else {
      // Chân đang đứng trụ: lấy mốc shift cố định của pha chống bao hàm t.
      let plantedShift = 0;
      for (const sw of p.swings) {
        if (sw.leg === leg && t >= sw.tOn - 1e-9) plantedShift = sw.toShift;
      }
      shift[leg] = s.dir * plantedShift;
      lift[leg] = 0;
    }
  }

  const flightWin = p.flights.find((fl) => t > fl.t0 + 1e-9 && t < fl.t1 - 1e-9);
  const startRamp = ease('inOutSine', Math.min(1, kMove / Math.max(8, Math.round(0.55 * fps))));
  const carriageDrop = (0.032 + 0.072 * speedNorm) * legLength * startRamp;
  let compression = 0;
  if (!flightWin) {
    // Trong pha chống: nén gối hấp thụ trọng lượng theo tiến độ pha chống hiện hành.
    for (const st of p.stances) {
      if (t >= st.t0 - 1e-9 && t <= st.t1 + 1e-9 && st.t1 > st.t0 + 1e-9) {
        const uSt = Math.max(0, Math.min(1, (t - st.t0) / (st.t1 - st.t0)));
        const cVal = p.compressionRatio * legLength * (0.35 + 0.65 * st.runBlend) * Math.sin(Math.PI * uSt) ** 2;
        compression = Math.max(compression, cVal);
      }
    }
  }

  const primarySwing = swings[stepIdx % 2] ?? swings[1 - (stepIdx % 2)] ?? { leg: (stepIdx % 2) as 0 | 1, e: 1, from: shift[stepIdx % 2]!, to: shift[stepIdx % 2]! };
  const rx = kMove === p.moveFrames - 1 ? s.toX : T.xAt(u0 + s.dir * arc);

  return {
    rootX: rx,
    fx: s.dir,
    ...(s.surfaceId ? { surfaceId: s.surfaceId } : {}),
    step: { lead: 0, shift, lift, seg: s, swing: primarySwing, swings },
    stepPhase,
    dynamic: {
      speed: v,
      froude,
      speedNorm,
      runBlend,
      accelG,
      carriageDrop,
      compression,
      ...(flightWin ? { flight: { window: flightWin, t, gPx: p.gPx } } : {}),
    },
  };
}

export function walkState(film: Film, ci: number, frame: number, legLength: number, liftRatio: number, swingRatio: number): WalkState {
  const c = film.data.characters[ci]!;
  const segs = walkSegments(film, ci, legLength, frame); // chỉ các đoạn đã bắt đầu — đoạn sau không ảnh hưởng frame này
  let rootX = c.x;
  let fx: number = c.facing === 'right' ? 1 : -1;
  let surfaceId = c.on;
  for (const s of segs) {
    if (frame < s.start) break;
    if (frame >= s.end) {
      rootX = s.toX;
      fx = s.dir;
      if (s.surfaceId) surfaceId = s.surfaceId;
      continue;
    }
    const k = frame - s.start;
    if (s.jump) {
      if (k < s.turnFrames) return { rootX: s.fromX, fx: flipFx(s.fromSign, k, s.turnFrames), stepPhase: 0, surfaceId: s.jump.fromSurfaceId };
      const js = sampleJump(film, ci, s.jump, frame);
      return { rootX: js.rootX, fx: s.dir, stepPhase: 0, surfaceId: js.surfaceId, jump: js };
    }
    const activeSurf = s.surfaceId ?? surfaceId;
    if (k < s.turnFrames) return { rootX: s.fromX, fx: flipFx(s.fromSign, k, s.turnFrames), stepPhase: 0, surfaceId: activeSurf };
    if (s.steps === 0) return { rootX: s.fromX, fx: s.dir, stepPhase: 0, surfaceId: activeSurf }; // quay tại chỗ đã xong / không cần lật
    if (s.dynamic) return sampleDynamicWalk(film, ci, s, k - s.turnFrames, legLength);
    const T = groundOf(film, ci, activeSurf);
    const u0 = T.arc(s.fromX);
    const D = Math.abs(T.arc(s.toX) - u0);
    const stride = (2 * D) / s.steps;
    const tau = ((k - s.turnFrames) / (s.end - s.start - s.turnFrames - 1)) * s.steps; // ∈ [0, steps]; frame cuối = đủ bước
    const i = Math.min(Math.floor(tau), s.steps - 1);
    const u = Math.min(1, (tau - i) / swingRatio);
    const lead: 0 | 1 = 0;
    const done = [Math.ceil(i / 2), Math.floor(i / 2)]; // số bước đã xong của chân dẫn (bước chẵn) và chân sau (bước lẻ)
    const moving = i % 2 === 0 ? 0 : 1;
    const shift: [number, number] = [done[0]! * stride, done[1]! * stride];
    const lift: [number, number] = [0, 0];
    const e = ease('inOutSine', u);
    const swing = { leg: moving as 0 | 1, e, from: done[moving]! * stride * s.dir, to: (done[moving]! + 1) * stride * s.dir };
    shift[moving] += e * stride;
    lift[moving] = liftRatio * legLength * Math.sin(Math.PI * u) ** 2; // sin²: nhấc/hạ êm (đạo hàm 0 ở hai đầu)
    shift[0] *= s.dir;
    shift[1] *= s.dir;
    const rx = T.xAt(u0 + s.dir * D * ease('inOutSine', tau / s.steps));
    return { rootX: rx, fx: s.dir, surfaceId: activeSurf, step: { lead, shift, lift, seg: s, swing }, stepPhase: tau };
  }
  return { rootX, fx, stepPhase: 0, ...(surfaceId !== c.on ? { surfaceId } : {}) };
}

/**
 * Hệ số hướng nhìn ở frame thứ k (0-based) của một lần lật dài T frame — dùng chung cho `turns` và `walks` đổi chiều.
 * fx = from·cos(π·inOutSine(u)), u = w((k+1)/T): co như tờ giấy, êm ở hai đầu; frame cuối (k = T−1) u = 1 → ±1.
 *
 * Điểm đổi mặt u = ½ (fx = 0) là lúc tờ giấy nghiêng hẳn: hình bề ngang 0 — vẽ ra là MẤT nhân vật, nên không bao giờ
 * được lấy mẫu. T lẻ: (k+1)/T không bao giờ bằng ½ — điểm đó nằm đúng giữa hai frame; w(x) = x. T chẵn: mẫu
 * k+1 = T/2 rơi đúng vào ½, nên thời gian được dời mượt nửa frame ở giữa:
 *   w(x) = x + (½/T)·sin²(πx)   (w(0) = 0, w(1) = 1, đơn điệu vì π/(2T) < 1; dời 0 ở hai đầu, ½ frame ở giữa).
 * Đổi mặt khi đó nằm giữa hai frame (cách ½/T và ≈ ½/T), mẫu gần nhất cách điểm nghiêng hẳn ≥ nửa frame như T lẻ,
 * và bước thời gian đổi mượt (không có bước dài đột ngột làm đồ cầm tay giật). Không hằng số: chỉ suy từ T.
 */
export function flipFx(from: number, k: number, T: number): number {
  const x = (k + 1) / T;
  const u = T % 2 === 0 ? x + (0.5 / T) * Math.sin(Math.PI * x) ** 2 : x;
  return from * Math.cos(Math.PI * ease('inOutSine', u));
}

/** Includes launch, flight and braking, excluding the in-place turn before a step. */
export function locomotionAt(film: Film, ci: number, frame: number): boolean {
  return walkSegments(film, ci, rigLegLength(film,ci),frame)
    .some(s => frame >= s.start + s.turnFrames && frame < s.end && (s.jump || s.toX !== s.fromX));
}
