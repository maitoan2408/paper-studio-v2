/**
 * Bộ biên dịch ý định vật lý tổng quát (M3 mở rộng — Đợt 6).
 *
 * Biến danh sách ý định có kiểu (`moveTo`, `turnTo`, `jumpTo`, `pickUp`, `carry`, `place`, `drop`, `push`, `pull`, `impact`)
 * thành dữ liệu `FilmData` + `Film` hợp lệ bằng CHÍNH bộ lập chuyển động, validator (`validateFilm`) và thế giới Rapier
 * như khi dựng tay — KHÔNG có công thức riêng hay hardcode cho nhân vật, đạo cụ hay chủ đề nào.
 *
 * Đặc tính cốt lõi:
 *  - Biên dịch tăng dần từng ý định và gọi `validateFilm` thật sau mỗi bước.
 *  - Nếu một ý định bất khả thi (vd. khe quá rộng `JUMP_UNREACHABLE`, vật quá nặng `LOAD_OVERWEIGHT`,
 *    vật cản chắn đường `JUMP_OBSTRUCTED`/`CARRY_OBSTRUCTED`, quá lực `INTERACTION_OVERFORCE`, ngoài tầm với `IK_UNREACHABLE`),
 *    dừng ngay tại ĐÚNG bước lỗi với `status: 'FAILED'`, `code` và `reason` rõ ràng.
 *  - Nếu hành động hợp lệ nhưng bị gián đoạn bởi vật lý thế giới thực (vd. đẩy chạm tường `WALL_BLOCKED`,
 *    nhảy trượt mép rơi `EDGE_FALL`, va chạm mạnh ngã `IMPACT_FALL`), trả `status: 'INTERRUPTED'` kèm `code`/`metrics`
 *    nhưng vẫn giữ `filmData`/`film` hoàn chỉnh để render và kiểm chứng thị giác!
 *  - Hoàn toàn tổng quát: hoán đổi nhân vật, đổi scale, đổi độ cong cầu, đổi khối lượng đạo cụ, hoặc đưa vào
 *    nhân vật thứ 3 tạo thuần từ dữ liệu JSON đều chạy xuyên suốt không sửa một dòng `src/`.
 */
import { join } from 'node:path';
import { StudioError } from '../core/errors.ts';
import { convexHull } from '../core/hull.ts';
import { artToLocal, rotate, type V2 } from '../core/space.ts';
import { terrainOf } from '../core/terrain.ts';
import { loadArtPack, type ArtPack } from '../schema/art-pack.ts';
import type { ActionClip } from '../schema/action.ts';
import type { Rig } from '../schema/rig.ts';
import {
  loadPackMotion,
  MAX_FRAMES,
  validateFilm,
  type DropSpec,
  type Film,
  type FilmData,
  type ImpactSpec,
} from '../schema/film.ts';
import { rigLegLength, walkSegments } from './walk.ts';
import { characterBodyBox } from './jump.ts';
import { dropBake } from '../physics/drop.ts';
import { bodyParts, intersects } from '../physics/hits.ts';
import { pushControlEnd } from './handover.ts';
import { characterState, contactWorld } from './character.ts';
import { propOutlineArt } from './load.ts';
import { propAngle, propPivot, segmentAt } from './props.ts';
import { interactionBake, interactionPropPose, isRagdollFrame } from '../physics/interact.ts';

export type PhysicsIntent =
  | {
      type: 'moveTo';
      id?: string;
      character: string;
      toX: number;
      speed?: number;
      durationFrames?: number;
      start?: number;
      gapFrames?: number;
    }
  | {
      type: 'turnTo';
      id?: string;
      character: string;
      face: 'left' | 'right' | { character: string } | { prop: string };
      durationFrames?: number;
      start?: number;
      gapFrames?: number;
    }
  | {
      type: 'jumpTo';
      id?: string;
      character: string;
      toSurface: string;
      toX: number;
      apexClearance?: number;
      mode?: 'strict' | 'allowEdgeFall';
      fallOnto?: string;
      start?: number;
      gapFrames?: number;
    }
  | {
      type: 'pickUp';
      id?: string;
      character: string;
      prop: string;
      hand?: 'l' | 'r';
      clip?: string;
      holdClip?: string;
      role?: string;
      durationFrames?: number;
      start?: number;
      gapFrames?: number;
    }
  | {
      type: 'carry';
      id?: string;
      character: string;
      hand?: 'l' | 'r';
      clip?: string;
      durationFrames: number;
      start?: number;
      gapFrames?: number;
    }
  | {
      type: 'place';
      id?: string;
      character: string;
      prop: string;
      surface: string;
      x: number;
      hand?: 'l' | 'r';
      low?: boolean;
      clip?: string;
      role?: string;
      durationFrames?: number;
      start?: number;
      gapFrames?: number;
    }
  | {
      type: 'drop';
      id?: string;
      character: string;
      prop: string;
      onto: string;
      hand?: 'l' | 'r';
      point: [number, number];
      clip?: string;
      pointKey?: string;
      durationFrames?: number;
      body?: DropSpec['body'];
      start?: number;
      gapFrames?: number;
    }
  | {
      type: 'push' | 'pull';
      id?: string;
      character: string;
      prop: string;
      forceN: number;
      durationFrames: number;
      direction?: 1 | -1;
      hand?: 'l' | 'r' | 'both';
      propFriction?: number;
      /** Anchor đạo cụ làm điểm tay bám (tùy chọn, A0). */
      contactAnchor?: string;
      start?: number;
      gapFrames?: number;
    }
  | {
      type: 'impact';
      id?: string;
      prop: string;
      target: string;
      velocity: [number, number];
      angularVel?: number;
      plane?: string;
      onto: string;
      body: ImpactSpec['body'];
      /** Chỉ cho phép ném trượt mục tiêu (hit=false) khi khai báo rõ allowMiss: true; mặc định fail-closed IMPACT_TARGET_MISSED. */
      allowMiss?: boolean;
      start?: number;
      gapFrames?: number;
    };

/** Dung sai đích của moveTo khi kiểm lại trên cảnh cuối (px thế giới). */
export const MOVE_TOL_PX = 0.5;

export type IntentStatus = 'SUCCESS' | 'FAILED' | 'INTERRUPTED';

export interface CompiledIntentStep {
  index: number;
  id: string;
  type: PhysicsIntent['type'];
  character: string;
  status: IntentStatus;
  startFrame: number;
  endFrame: number;
  code?: string;
  reason?: string;
  metrics?: Record<string, number | string | boolean>;
}

export interface CompileIntentOptions {
  /** Thư mục gốc chứa các art pack (dùng khi không truyền sẵn packs/rigs/clips). */
  assetsRoot?: string;
  /** Cho phép truyền trực tiếp packs/rigs/clips đã nạp (hữu ích khi kiểm thử nhân vật tạo thuần dữ liệu in-memory). */
  packs?: ReadonlyMap<string, ArtPack>;
  rigs?: ReadonlyMap<string, Rig>;
  clips?: ReadonlyMap<string, ReadonlyMap<string, ActionClip>>;
  /** Tự động nới `output.durationFrames` khi chuỗi ý định dài hơn khung ban đầu (mặc định true). */
  autoExtendDuration?: boolean;
  /** Số frame nghỉ sau bước cuối cùng khi tự nới durationFrames (mặc định 24 = 1 s). */
  tailFrames?: number;
}

export interface IntentCompileResult {
  status: IntentStatus;
  failedStepIndex: number;
  steps: CompiledIntentStep[];
  filmData?: FilmData;
  film?: Film;
}

function resolveMotionResources(
  base: FilmData,
  opts: CompileIntentOptions,
): {
  packs: ReadonlyMap<string, ArtPack>;
  rigs: ReadonlyMap<string, Rig>;
  clips: ReadonlyMap<string, ReadonlyMap<string, ActionClip>>;
} {
  if (opts.packs && opts.rigs && opts.clips) {
    return { packs: opts.packs, rigs: opts.rigs, clips: opts.clips };
  }
  const root = opts.assetsRoot ?? 'assets';
  const packs = new Map<string, ArtPack>();
  const rigs = new Map<string, Rig>();
  const clips = new Map<string, Map<string, ActionClip>>();
  for (const p of base.packs) {
    const loaded = loadArtPack(join(root, p.id));
    packs.set(p.id, loaded);
    const m = loadPackMotion(loaded);
    if (m.rig) rigs.set(p.id, m.rig);
    clips.set(p.id, m.clips);
  }
  return { packs, rigs, clips };
}

function ensureDuration(draft: FilmData, minFrames: number, autoExtend: boolean): void {
  if (!autoExtend || minFrames <= draft.output.durationFrames) return;
  const next = Math.min(MAX_FRAMES, minFrames);
  draft.output.durationFrames = next;
  const keys = draft.camera.keys;
  if (keys.length >= 2) {
    const last = keys[keys.length - 1]!;
    if (last.frame < next - 1) last.frame = next - 1;
  }
}

/**
 * Biên dịch chuỗi ý định vật lý thành `FilmData` + `Film` đã kiểm chứng đầy đủ.
 * Mọi phép tính đường đi, nhảy đạn đạo, tải trọng, đẩy/kéo, va chạm và kiểm giới hạn khớp đều đi qua chính engine chuẩn.
 */
export function compilePhysicsIntents(
  sceneSetup: FilmData,
  intents: readonly PhysicsIntent[],
  opts: CompileIntentOptions = {},
): IntentCompileResult {
  const autoExtend = opts.autoExtendDuration ?? true;
  const tailFrames = opts.tailFrames ?? 24;
  const { packs, rigs, clips } = resolveMotionResources(sceneSetup, opts);

  const draft: FilmData = structuredClone(sceneSetup);
  draft.timeline = [...draft.timeline];
  draft.walks = [...draft.walks];
  draft.turns = [...(draft.turns ?? [])];
  draft.jumps = [...(draft.jumps ?? [])];
  draft.interactions = [...(draft.interactions ?? [])];
  draft.physics = [...draft.physics];

  // Con trỏ thời gian và giữ tay cầm tự động theo từng nhân vật để ghép tuần tự không gãy pose giữa pickUp → place/drop.
  const cursor = new Map<string, number>();
  const autoCarry = new Map<string, { itemIndex: number; hand: 'l' | 'r' }>();
  for (const c of draft.characters) cursor.set(c.id, 4);

  const steps: CompiledIntentStep[] = [];
  let lastValidFilm: Film | undefined;
  let overallStatus: IntentStatus = 'SUCCESS';

  for (let i = 0; i < intents.length; i++) {
    const intent = intents[i]!;
    const charId = intent.type === 'impact' ? intent.target : intent.character;
    const stepId = intent.id ?? `intent-${i + 1}-${intent.type}`;
    const gap = intent.gapFrames ?? (intent.type === 'carry' || intent.type === 'place' || intent.type === 'drop' ? 0 : 2);
    const startFrame = intent.start ?? Math.max(0, (cursor.get(charId) ?? 0) + (i === 0 && intent.start === undefined ? 0 : gap));

    // Lưu bản nháp trước bước này để đảm bảo không làm hỏng trạng thái nếu bước lỗi.
    const nextDraft: FilmData = structuredClone(draft);
    const nextAutoCarry = new Map(autoCarry);
    let expectedEnd = startFrame + 24;
    let interactionId: string | undefined;
    let dropId: string | undefined;

    let walkBlockedInfo:
      | { blockedBy: string; stopX: number; requestedToX: number; holdInPlace?: boolean }
      | undefined;

    // Cắt/thu gọn clip carry tự động trước đó khi bước kế tiếp là carry/place/drop.
    const trimAutoCarryBefore = (ch: string, untilFrame: number) => {
      const ac = nextAutoCarry.get(ch);
      if (!ac) return;
      const item = nextDraft.timeline[ac.itemIndex]!;
      const keep = untilFrame - item.start;
      if (keep > 0) {
        item.durationFrames = keep;
      } else {
        nextDraft.timeline.splice(ac.itemIndex, 1);
        for (const [k, v] of nextAutoCarry) {
          if (v.itemIndex > ac.itemIndex) v.itemIndex--;
        }
      }
      nextAutoCarry.delete(ch);
    };

    switch (intent.type) {
      case 'moveTo': {
        let dur = intent.durationFrames;
        let speed = intent.speed ?? (dur === undefined ? 115 : undefined);
        let targetToX = intent.toX;

        // T4 (PLAN.md): nếu đường đi gặp vật cản tĩnh cùng plane hoặc đạo cụ vật lý đang nghỉ trên cùng mặt đỡ/lớp sâu,
        // tự hãm dừng an toàn trước vật (0 px chồng hình bodyParts) và trả INTERRUPTED / WALK_BLOCKED kèm frame va chạm.
        let baseFilm = lastValidFilm;
        if (!baseFilm) {
          try {
            const cleanDraft = structuredClone(draft);
            if (cleanDraft.turns?.length === 0) delete cleanDraft.turns;
            if (cleanDraft.jumps?.length === 0) delete cleanDraft.jumps;
            if (cleanDraft.interactions?.length === 0) delete cleanDraft.interactions;
            baseFilm = validateFilm(cleanDraft, packs, rigs, clips);
          } catch {
            baseFilm = undefined;
          }
        }
        const ci0 = baseFilm ? baseFilm.data.characters.findIndex((c) => c.id === intent.character) : -1;
        if (baseFilm && ci0 >= 0) {
          const cDef = baseFilm.data.characters[ci0]!;
          const rig0 = baseFilm.rigs.get(cDef.pack);
          const dyn = rig0?.data.gait?.dynamics;
          const wSpec = nextDraft.world ?? nextDraft.physics[0]?.world;
          const legLen = rigLegLength(baseFilm, ci0);
          const legWorld = legLen * cDef.scale;
          const overspeed =
            speed !== undefined &&
            dyn !== undefined &&
            wSpec !== undefined &&
            speed > dyn.maxFroude * Math.sqrt(wSpec.gravity * wSpec.pxPerMeter * legWorld) + 1e-9;

          const preF = Math.max(0, Math.min(startFrame - 1, baseFilm.data.output.durationFrames - 1));
          const preSt = characterState(baseFilm, ci0, preF);
          const fromX = preSt.root[0];
          const surfId = preSt.walk.surfaceId ?? cDef.on;
          const surf = nextDraft.stage.surfaces.find((s) => s.id === surfId);

          if (
            !overspeed &&
            !isRagdollFrame(baseFilm, ci0, preF) &&
            surf &&
            Math.abs(intent.toX - fromX) > 1e-6 &&
            intent.toX >= surf.x0 &&
            intent.toX <= surf.x1
          ) {
            const dir: 1 | -1 = intent.toX > fromX ? 1 : -1;
            const plane = surf.plane ?? 'main';
            const T = terrainOf(surf);
            const box = characterBodyBox(baseFilm, ci0);
            const charTopOff = box.footBelowHip + box.headAboveHip;

            interface WalkBarrier {
              key: string;
              poly: V2[];
              frontX: number;
            }
            const barriers: WalkBarrier[] = [];

            for (const o of nextDraft.stage.obstacles ?? []) {
              if ((o.plane ?? 'main') !== plane) continue;
              const midX = Math.max(surf.x0, Math.min(surf.x1, (o.x0 + o.x1) * 0.5));
              const gy = T.height(midX);
              if (o.y1 <= gy + 2 || o.y0 >= gy + charTopOff) continue;
              if (dir * ((o.x0 + o.x1) * 0.5 - fromX) <= 0) continue;
              barriers.push({
                key: `obstacle:${o.id}`,
                poly: [
                  [o.x0, o.y0],
                  [o.x1, o.y0],
                  [o.x1, o.y1],
                  [o.x0, o.y1],
                ],
                frontX: dir > 0 ? o.x0 : o.x1,
              });
            }

            for (const p of baseFilm.data.props) {
              if (Math.abs(cDef.depth - p.depth) > 0.15) continue;
              const seg = segmentAt(baseFilm, p.id, preF);
              if (seg.holders.length > 0 || seg.drop) continue;
              const pAsset = baseFilm.assets.get(p.asset)!;
              const isPhysicalProp = p.massKg !== undefined || Boolean(p.outlineCollider) || pAsset.category === 'prop';
              if (!isPhysicalProp) continue;

              const ip = interactionPropPose(baseFilm, p.id, preF);
              let propSurfId: string | undefined;
              if (ip) {
                let bestD = Infinity;
                for (const sCand of baseFilm.data.stage.surfaces) {
                  if ((sCand.plane ?? 'main') !== plane) continue;
                  if (ip.x < sCand.x0 - 2 || ip.x > sCand.x1 + 2) continue;
                  const dY = Math.abs(ip.y - terrainOf(sCand).height(Math.max(sCand.x0, Math.min(sCand.x1, ip.x))));
                  if (dY < bestD) {
                    bestD = dY;
                    propSurfId = sCand.id;
                  }
                }
              } else if (seg.placed) {
                propSurfId = seg.placed.surface;
              } else {
                propSurfId = p.on;
              }
              if (propSurfId !== surf.id) continue;

              const piv = propPivot(baseFilm, p.id, preF, (oci, ct) => contactWorld(baseFilm!, oci, preF, ct));
              const ang = propAngle(baseFilm, p.id, preF);
              const poly = convexHull(
                propOutlineArt(baseFilm, p.id).map((q) => {
                  const l = artToLocal(q, pAsset.pivot);
                  const r = rotate([l[0] * p.scale, l[1] * p.scale], ang);
                  return [piv[0] + r[0], piv[1] + r[1]] as V2;
                }),
              );
              const minX = Math.min(...poly.map((q) => q[0]));
              const maxX = Math.max(...poly.map((q) => q[0]));
              const minY = Math.min(...poly.map((q) => q[1]));
              const maxY = Math.max(...poly.map((q) => q[1]));
              const gy = T.height(Math.max(surf.x0, Math.min(surf.x1, (minX + maxX) * 0.5)));
              if (maxY <= gy + 2 || minY >= gy + charTopOff) continue;
              if (dir * ((minX + maxX) * 0.5 - fromX) <= 0) continue;
              barriers.push({
                key: `prop:${p.id}`,
                poly,
                frontX: dir > 0 ? minX : maxX,
              });
            }

            // Nếu hành động kế tiếp của chính nhân vật này là tương tác tay (push/pull/pickUp) lên một đạo cụ P và điểm dừng
            // toX đã nằm ngoài mặt trước của P (thân người không đi xuyên qua P), cho phép nhân vật tiến vào tầm tay với P.
            let nextInteractPropKey: string | undefined;
            for (let j = i + 1; j < intents.length; j++) {
              const nxt = intents[j]!;
              if ('character' in nxt && nxt.character === intent.character) {
                if (nxt.type === 'push' || nxt.type === 'pull' || nxt.type === 'pickUp') {
                  nextInteractPropKey = `prop:${nxt.prop}`;
                }
                break;
              }
            }

            barriers.sort((a, b) => dir * (a.frontX - b.frontX));
            const swingPad = box.halfWidth + 0.65 * legWorld;
            const relevant = barriers.filter((b) => {
              if (dir * (intent.toX - b.frontX) < -swingPad) return false;
              if (b.key === nextInteractPropKey && dir * (intent.toX - b.frontX) <= -(box.halfWidth + 2)) {
                return false;
              }
              return true;
            });

            const probeCandidate = (
              candX: number,
              allowCapBrakeSpeed: boolean,
            ): { ok: boolean; usedSpeed?: number; usedDur?: number; hitBy?: string; hardError?: boolean } => {
              let candSpeed = speed;
              let candDur = dur;
              const D = Math.abs(T.arc(candX) - T.arc(fromX));
              if (allowCapBrakeSpeed && candDur !== undefined && speed === undefined) {
                const fullD = Math.max(1, Math.abs(T.arc(intent.toX) - T.arc(fromX)));
                const minF = (rig0?.data.gait?.turnFrames ?? 4) + 6;
                candDur = Math.max(minF, Math.round(candDur * (D / fullD)));
              }
              for (let attempt = 0; attempt < 6; attempt++) {
                const probeDraft = structuredClone(nextDraft);
                probeDraft.walks.push({
                  character: intent.character,
                  start: startFrame,
                  toX: candX,
                  ...(candDur !== undefined ? { durationFrames: candDur } : {}),
                  ...(candSpeed !== undefined ? { speed: candSpeed } : {}),
                });
                const probeEnd = candDur !== undefined ? startFrame + candDur : startFrame + 160;
                ensureDuration(probeDraft, probeEnd + tailFrames, autoExtend);
                for (const ac of nextAutoCarry.values()) {
                  const it = probeDraft.timeline[ac.itemIndex]!;
                  it.durationFrames = Math.max(1, probeDraft.output.durationFrames - it.start);
                }
                if (probeDraft.turns?.length === 0) delete probeDraft.turns;
                if (probeDraft.jumps?.length === 0) delete probeDraft.jumps;
                if (probeDraft.interactions?.length === 0) delete probeDraft.interactions;

                try {
                  const pf = validateFilm(probeDraft, packs, rigs, clips);
                  const segs = walkSegments(pf, ci0, legLen);
                  const mSeg = segs.find((s) => s.start === startFrame) ?? segs[segs.length - 1];
                  const checkTo = Math.min(pf.data.output.durationFrames - 1, (mSeg ? mSeg.end : probeEnd) + 4);
                  for (let fr = startFrame; fr <= checkTo; fr++) {
                    const parts = bodyParts(pf, ci0, fr);
                    for (const b of relevant) {
                      if (parts.some((bp) => intersects(bp.poly, b.poly))) {
                        return { ok: false, hitBy: b.key };
                      }
                    }
                  }
                  return {
                    ok: true,
                    ...(candSpeed !== undefined ? { usedSpeed: candSpeed } : {}),
                    ...(candDur !== undefined ? { usedDur: candDur } : {}),
                  };
                } catch (e) {
                  if (
                    allowCapBrakeSpeed &&
                    e instanceof StudioError &&
                    e.code === 'WALK_BRAKE_SHORT' &&
                    candSpeed !== undefined
                  ) {
                    const mSafe = e.message.match(/speed ≤ ([0-9.]+)/);
                    candSpeed = mSafe ? Math.max(8, Number(mSafe[1]) * 0.97) : candSpeed * 0.82;
                    continue;
                  }
                  if (
                    allowCapBrakeSpeed &&
                    e instanceof StudioError &&
                    e.code === 'WALK_TOO_SHORT' &&
                    candDur !== undefined
                  ) {
                    candDur += 6;
                    continue;
                  }
                  if (
                    allowCapBrakeSpeed &&
                    e instanceof StudioError &&
                    e.code === 'ACTION_SPEED_EXCEEDED'
                  ) {
                    if (candSpeed !== undefined) {
                      candSpeed = Math.max(8, candSpeed * 0.85);
                      continue;
                    }
                    if (candDur !== undefined) {
                      candDur += 6;
                      continue;
                    }
                  }
                  if (e instanceof StudioError && e.code === 'WALK_OBSTRUCTED') {
                    return { ok: false, hitBy: relevant[0]?.key };
                  }
                  if (e instanceof StudioError && e.code === 'ACTION_LIMIT_EXCEEDED') {
                    return { ok: false };
                  }
                  return { ok: false, hardError: true };
                }
              }
              return { ok: false };
            };

            if (relevant.length > 0) {
              const nearest = relevant[0]!;
              const rawCrosses = dir * (intent.toX - nearest.frontX) >= -(box.halfWidth + 2);
              const rawProbe = rawCrosses ? { ok: false, hitBy: nearest.key } : probeCandidate(intent.toX, false);
              if (!rawProbe.ok && !rawProbe.hardError) {
                const blockedBy = rawProbe.hitBy ?? nearest.key;
                const refBarrier = relevant.find((b) => b.key === blockedBy) ?? nearest;
                const hiStop = refBarrier.frontX - dir * (box.halfWidth + 4);
                const maxBack = box.halfWidth + 0.85 * legWorld;
                let foundStop = false;
                let abortedHard = false;
                for (let backPx = 0; backPx <= maxBack; backPx += 6) {
                  const candX = hiStop - dir * backPx;
                  if (dir * (candX - fromX) <= 4) {
                    walkBlockedInfo = { blockedBy, stopX: fromX, requestedToX: intent.toX, holdInPlace: true };
                    foundStop = true;
                    break;
                  }
                  if (candX < surf.x0 || candX > surf.x1) continue;
                  const pr = probeCandidate(candX, true);
                  if (pr.hardError) {
                    abortedHard = true;
                    break;
                  }
                  if (pr.ok) {
                    // Tinh chỉnh nhị phân để dừng sát vật cản nhất mà vẫn 0 px chồng lấn
                    let bestX = candX;
                    let bestSpeed = pr.usedSpeed;
                    let bestDur = pr.usedDur;
                    if (backPx > 0) {
                      let loX = candX;
                      let hiX = candX + dir * 6;
                      for (let bit = 0; bit < 3; bit++) {
                        const midX = (loX + hiX) * 0.5;
                        const pm = probeCandidate(midX, true);
                        if (pm.ok) {
                          bestX = midX;
                          bestSpeed = pm.usedSpeed;
                          bestDur = pm.usedDur;
                          loX = midX;
                        } else {
                          hiX = midX;
                        }
                      }
                    }
                    targetToX = bestX;
                    speed = bestSpeed;
                    dur = bestDur;
                    walkBlockedInfo = { blockedBy, stopX: bestX, requestedToX: intent.toX };
                    foundStop = true;
                    break;
                  }
                }
                if (!foundStop && !abortedHard) {
                  walkBlockedInfo = { blockedBy, stopX: fromX, requestedToX: intent.toX, holdInPlace: true };
                }
              }
            }
          }
        }

        if (!walkBlockedInfo?.holdInPlace) {
          nextDraft.walks.push({
            character: intent.character,
            start: startFrame,
            toX: targetToX,
            ...(dur !== undefined ? { durationFrames: dur } : {}),
            ...(speed !== undefined ? { speed } : {}),
          });
          expectedEnd = dur !== undefined ? startFrame + dur : startFrame + 160;
        } else {
          expectedEnd = startFrame + 4;
        }
        ensureDuration(nextDraft, expectedEnd + tailFrames, autoExtend);
        break;
      }
      case 'turnTo': {
        const dur = intent.durationFrames;
        nextDraft.turns!.push({
          character: intent.character,
          start: startFrame,
          face: intent.face,
          ...(dur !== undefined ? { durationFrames: dur } : {}),
        });
        expectedEnd = startFrame + (dur ?? 12);
        ensureDuration(nextDraft, expectedEnd + tailFrames, autoExtend);
        break;
      }
      case 'jumpTo': {
        nextDraft.jumps!.push({
          character: intent.character,
          start: startFrame,
          toSurface: intent.toSurface,
          toX: intent.toX,
          ...(intent.apexClearance !== undefined ? { apexClearance: intent.apexClearance } : {}),
          ...(intent.mode !== undefined ? { mode: intent.mode } : {}),
          ...(intent.fallOnto !== undefined ? { fallOnto: intent.fallOnto } : {}),
        });
        expectedEnd = startFrame + 120;
        ensureDuration(nextDraft, expectedEnd + tailFrames, autoExtend);
        break;
      }
      case 'pickUp': {
        const dur = intent.durationFrames ?? 120;
        const hand = intent.hand ?? 'l';
        const role = intent.role ?? 'item';
        const holdClip = intent.holdClip ?? 'carry';
        nextDraft.timeline.push({
          character: intent.character,
          clip: intent.clip ?? 'pick-up',
          start: startFrame,
          durationFrames: dur,
          bind: { active: hand, roles: { [role]: intent.prop } },
          layer: 1,
        });
        expectedEnd = startFrame + dur;
        ensureDuration(nextDraft, expectedEnd + tailFrames, autoExtend);
        // Thêm clip carry giữ đồ cho tới hết phim (sẽ tự cắt gọn khi bước place/drop tới).
        const holdDur = Math.max(1, nextDraft.output.durationFrames - expectedEnd);
        const holdIdx = nextDraft.timeline.length;
        nextDraft.timeline.push({
          character: intent.character,
          clip: holdClip,
          start: expectedEnd,
          durationFrames: holdDur,
          bind: { active: hand },
          layer: 1,
        });
        nextAutoCarry.set(intent.character, { itemIndex: holdIdx, hand });
        break;
      }
      case 'carry': {
        const hand = intent.hand ?? nextAutoCarry.get(intent.character)?.hand ?? 'l';
        const carryClip = intent.clip ?? 'carry';
        trimAutoCarryBefore(intent.character, startFrame);
        nextDraft.timeline.push({
          character: intent.character,
          clip: carryClip,
          start: startFrame,
          durationFrames: intent.durationFrames,
          bind: { active: hand },
          layer: 1,
        });
        expectedEnd = startFrame + intent.durationFrames;
        ensureDuration(nextDraft, expectedEnd + tailFrames, autoExtend);
        const holdDur = Math.max(1, nextDraft.output.durationFrames - expectedEnd);
        const holdIdx = nextDraft.timeline.length;
        nextDraft.timeline.push({
          character: intent.character,
          clip: carryClip,
          start: expectedEnd,
          durationFrames: holdDur,
          bind: { active: hand },
          layer: 1,
        });
        nextAutoCarry.set(intent.character, { itemIndex: holdIdx, hand });
        break;
      }
      case 'place': {
        const dur = intent.durationFrames ?? 128;
        const hand = intent.hand ?? nextAutoCarry.get(intent.character)?.hand ?? 'l';
        const role = intent.role ?? 'item';
        trimAutoCarryBefore(intent.character, startFrame);
        nextDraft.timeline.push({
          character: intent.character,
          clip: intent.clip ?? (intent.low ? 'place-low' : 'place'),
          start: startFrame,
          durationFrames: dur,
          bind: {
            active: hand,
            roles: { [role]: intent.prop },
            place: { surface: intent.surface, x: intent.x },
          },
          layer: 1,
        });
        expectedEnd = startFrame + dur;
        ensureDuration(nextDraft, expectedEnd + tailFrames, autoExtend);
        break;
      }
      case 'drop': {
        const dur = intent.durationFrames ?? 84;
        const hand = intent.hand ?? nextAutoCarry.get(intent.character)?.hand ?? 'l';
        const ptKey = intent.pointKey ?? 'meet';
        trimAutoCarryBefore(intent.character, startFrame);
        const releaseIdx = nextDraft.timeline.length;
        nextDraft.timeline.push({
          character: intent.character,
          clip: intent.clip ?? 'give',
          start: startFrame,
          durationFrames: dur,
          bind: {
            active: hand,
            points: { [ptKey]: { x: intent.point[0], y: intent.point[1] } },
          },
          layer: 1,
        });
        dropId = `drop-${i + 1}`;
        nextDraft.physics.push({
          id: dropId,
          prop: intent.prop,
          release: releaseIdx,
          onto: intent.onto,
          world: nextDraft.world ?? { gravity: 9.81, pxPerMeter: 140 },
          body: intent.body ?? { density: 1.5, friction: 0.6, restitution: 0.15 },
        });
        expectedEnd = startFrame + dur + 72;
        ensureDuration(nextDraft, expectedEnd + tailFrames, autoExtend);
        break;
      }
      case 'push':
      case 'pull': {
        interactionId = stepId;
        nextDraft.interactions!.push({
          type: intent.type,
          id: interactionId,
          character: intent.character,
          prop: intent.prop,
          start: startFrame,
          durationFrames: intent.durationFrames,
          forceN: intent.forceN,
          ...(intent.direction !== undefined ? { direction: intent.direction } : {}),
          ...(intent.hand !== undefined ? { hand: intent.hand } : {}),
          ...(intent.propFriction !== undefined ? { propFriction: intent.propFriction } : {}),
          ...(intent.contactAnchor !== undefined ? { contactAnchor: intent.contactAnchor } : {}),
        });
        expectedEnd = pushControlEnd({ start: startFrame, durationFrames: intent.durationFrames }, Number.MAX_SAFE_INTEGER);
        ensureDuration(nextDraft, expectedEnd + tailFrames, autoExtend);
        break;
      }
      case 'impact': {
        interactionId = stepId;
        nextDraft.interactions!.push({
          type: 'impact',
          id: interactionId,
          prop: intent.prop,
          target: intent.target,
          launchFrame: startFrame,
          velocity: intent.velocity,
          ...(intent.angularVel !== undefined ? { angularVel: intent.angularVel } : {}),
          ...(intent.plane !== undefined ? { plane: intent.plane } : {}),
          onto: intent.onto,
          body: intent.body,
          ...(intent.allowMiss !== undefined ? { allowMiss: intent.allowMiss } : {}),
        });
        expectedEnd = startFrame + 96;
        ensureDuration(nextDraft, expectedEnd + tailFrames, autoExtend);
        break;
      }
    }

    // Cập nhật độ dài các clip autoCarry còn đang mở theo durationFrames mới của nextDraft.
    const syncAutoCarry = () => {
      for (const ac of nextAutoCarry.values()) {
        const it = nextDraft.timeline[ac.itemIndex]!;
        it.durationFrames = Math.max(1, nextDraft.output.durationFrames - it.start);
      }
    };
    syncAutoCarry();

    // Xóa các mảng tùy chọn rỗng nếu chưa dùng để JSON gọn gàng.
    if (nextDraft.turns?.length === 0) delete nextDraft.turns;
    if (nextDraft.jumps?.length === 0) delete nextDraft.jumps;
    if (nextDraft.interactions?.length === 0) delete nextDraft.interactions;

    // Kiểm chứng qua CHÍNH `validateFilm` chuẩn (tất cả IK, bone.limits, speed, jump sweep, carry load, Rapier!).
    // Nếu bước hợp lệ nhưng đạo cụ rơi/trượt cần thêm thời gian dừng nghỉ (`PHYSICS_NOT_AT_REST`), tự nới tới tối đa `MAX_FRAMES`.
    let validated: Film | undefined;
    while (true) {
      try {
        validated = validateFilm(nextDraft, packs, rigs, clips);
        break;
      } catch (e) {
        if (
          autoExtend &&
          e instanceof StudioError &&
          e.code === 'PHYSICS_NOT_AT_REST' &&
          nextDraft.output.durationFrames < MAX_FRAMES
        ) {
          ensureDuration(nextDraft, Math.min(MAX_FRAMES, nextDraft.output.durationFrames + 96), true);
          syncAutoCarry();
          continue;
        }
        const code = e instanceof StudioError ? e.code : 'INTENT_COMPILE_ERROR';
        const rawReason = e instanceof Error ? e.message : String(e);
        const reason =
          code === 'FOOT_PENETRATION' && !rawReason.includes(stepId)
            ? `${rawReason} [intent="${stepId}" (${intent.type})]`
            : rawReason;
        steps.push({
          index: i,
          id: stepId,
          type: intent.type,
          character: charId,
          status: 'FAILED',
          startFrame,
          endFrame: startFrame,
          code,
          reason,
        });
        return {
          status: 'FAILED',
          failedStepIndex: i,
          steps,
          ...(lastValidFilm ? { filmData: draft, film: lastValidFilm } : {}),
        };
      }
    }

    // Đẩy/kéo & va chạm hồi phục được (A1 / P3): ghi vị trí/hướng THẬT mô phỏng để lại làm mốc bàn giao cho bước kế, rồi kiểm lại phim.
    if ((intent.type === 'push' || intent.type === 'pull') && interactionId) {
      const info = interactionBake(validated, interactionId).push!;
      const spec = nextDraft.interactions!.find((x) => x.id === interactionId)! as Extract<NonNullable<FilmData['interactions']>[number], { type: 'push' | 'pull' }>;
      spec.handover = { x: info.finalRootX, facing: info.facing };
      try {
        validated = validateFilm(nextDraft, packs, rigs, clips);
      } catch (e) {
        steps.push({ index: i, id: stepId, type: intent.type, character: charId, status: 'FAILED', startFrame, endFrame: startFrame, code: e instanceof StudioError ? e.code : 'INTENT_COMPILE_ERROR', reason: e instanceof Error ? e.message : String(e) });
        return { status: 'FAILED', failedStepIndex: i, steps, ...(lastValidFilm ? { filmData: draft, film: lastValidFilm } : {}) };
      }
    } else if (intent.type === 'impact' && interactionId) {
      let info = interactionBake(validated, interactionId).impact!;
      if (info.hit && (info.reaction === 'brace' || info.reaction === 'recover')) {
        if (autoExtend && info.controlEnd >= nextDraft.output.durationFrames) {
          ensureDuration(nextDraft, info.controlEnd + 48 + tailFrames, autoExtend);
          syncAutoCarry();
          validated = validateFilm(nextDraft, packs, rigs, clips);
          info = interactionBake(validated, interactionId).impact!;
        }
        const spec = nextDraft.interactions!.find((x) => x.id === interactionId)! as Extract<NonNullable<FilmData['interactions']>[number], { type: 'impact' }>;
        spec.handover = { frame: info.controlEnd, x: info.finalRootX, facing: info.facing };
        try {
          validated = validateFilm(nextDraft, packs, rigs, clips);
        } catch (e) {
          steps.push({ index: i, id: stepId, type: intent.type, character: charId, status: 'FAILED', startFrame, endFrame: startFrame, code: e instanceof StudioError ? e.code : 'INTENT_COMPILE_ERROR', reason: e instanceof Error ? e.message : String(e) });
          return { status: 'FAILED', failedStepIndex: i, steps, ...(lastValidFilm ? { filmData: draft, film: lastValidFilm } : {}) };
        }
      }
    }

    // Bước hợp lệ → trích xuất thời điểm kết thúc thực & trạng thái gián đoạn vật lý (nếu có).
    let actualEnd = expectedEnd;
    let stepStatus: IntentStatus = 'SUCCESS';
    let stepCode: string | undefined;
    let stepReason: string | undefined;
    const metrics: Record<string, number | string | boolean> = {};
    const ci = validated.data.characters.findIndex((c) => c.id === charId);

    if (intent.type === 'moveTo' || intent.type === 'turnTo' || intent.type === 'jumpTo') {
      if (intent.type === 'moveTo' && walkBlockedInfo?.holdInPlace) {
        actualEnd = startFrame + 4;
        metrics.fromX = Number(walkBlockedInfo.stopX.toFixed(1));
        metrics.toX = Number(walkBlockedInfo.stopX.toFixed(1));
        metrics.stopX = Number(walkBlockedInfo.stopX.toFixed(1));
        metrics.requestedToX = walkBlockedInfo.requestedToX;
        metrics.blockedBy = walkBlockedInfo.blockedBy;
        metrics.blockedFrame = startFrame;
        stepStatus = 'INTERRUPTED';
        stepCode = 'WALK_BLOCKED';
        stepReason = `${charId} blocked by ${walkBlockedInfo.blockedBy} at frame ${startFrame}; held at x=${walkBlockedInfo.stopX.toFixed(1)}`;
      } else {
        const segs = walkSegments(validated, ci, rigLegLength(validated, ci));
        const matched = segs.find((s) => s.start === startFrame) ?? segs[segs.length - 1];
        if (matched) {
          actualEnd = matched.end;
          if (autoExtend && actualEnd + tailFrames > nextDraft.output.durationFrames) {
            ensureDuration(nextDraft, actualEnd + tailFrames, autoExtend);
            syncAutoCarry();
            validated = validateFilm(nextDraft, packs, rigs, clips);
          }
          metrics.fromX = Number(matched.fromX.toFixed(1));
          metrics.toX = Number(matched.toX.toFixed(1));
          if (intent.type === 'moveTo' && walkBlockedInfo) {
            const haltFrame = matched.dynamic
              ? matched.start + matched.turnFrames + matched.dynamic.moveFrames - 1
              : matched.end;
            metrics.stopX = Number(walkBlockedInfo.stopX.toFixed(1));
            metrics.requestedToX = walkBlockedInfo.requestedToX;
            metrics.blockedBy = walkBlockedInfo.blockedBy;
            metrics.blockedFrame = haltFrame;
            stepStatus = 'INTERRUPTED';
            stepCode = 'WALK_BLOCKED';
            stepReason = `${charId} braked before ${walkBlockedInfo.blockedBy} at frame ${haltFrame} (stopped at x=${walkBlockedInfo.stopX.toFixed(1)}, requested ${walkBlockedInfo.requestedToX})`;
          }
          if (matched.jump) {
            metrics.toSurface = matched.jump.finalSurfaceId;
            metrics.flightSec = Number((matched.jump.airFrames / validated.data.output.fps).toFixed(3));
            metrics.edgeFall = Boolean(matched.jump.edgeFall);
            if (matched.jump.edgeFall) {
              stepStatus = 'INTERRUPTED';
              stepCode = 'EDGE_FALL';
              stepReason = `${charId} slipped off "${intent.type === 'jumpTo' ? intent.toSurface : ''}" edge and fell onto "${matched.jump.finalSurfaceId}"`;
            }
          }
        }
      }
    } else if ((intent.type === 'push' || intent.type === 'pull') && interactionId) {
      const bake = interactionBake(validated, interactionId);
      const info = bake.push!;
      let lastMotionEnd = info.controlEnd;
      // Nếu đạo cụ chính hoặc đạo cụ bị đẩy dây chuyền rơi/trượt tiếp sau khi buông tay, lấy frame dừng nghỉ thực.
      const findMoveEnd = (poses: readonly ({ frame: number; x: number; y: number; angle: number } | undefined)[]) => {
        for (let k = poses.length - 1; k >= 1; k--) {
          const a = poses[k - 1], b = poses[k];
          if (!a || !b) continue;
          if (Math.hypot(b.x - a.x, b.y - a.y) > 0.05 || Math.abs(b.angle - a.angle) > 0.05) return b.frame + 1;
        }
        return 0;
      };
      lastMotionEnd = Math.max(lastMotionEnd, findMoveEnd(bake.propPoses));
      if (bake.secondaryPropPoses) {
        for (const sp of bake.secondaryPropPoses.values()) lastMotionEnd = Math.max(lastMotionEnd, findMoveEnd(sp));
      }
      actualEnd = info.controlEnd;
      if (lastMotionEnd > actualEnd) metrics.propRestFrame = lastMotionEnd;
      metrics.displacementPx = Number(info.displacementPx.toFixed(1));
      metrics.charDisplacementPx = Number(info.charDisplacementPx.toFixed(1));
      metrics.blockedByWall = info.blockedByWall;
      if (info.blockedByWall) {
        metrics.blockedFrame = info.blockedFrame;
        stepStatus = 'INTERRUPTED';
        stepCode = 'WALL_BLOCKED';
        stepReason = `prop "${intent.prop}" blocked by obstacle at frame ${info.blockedFrame}; ${charId} stopped`;
      }
    } else if (intent.type === 'impact' && interactionId) {
      const info = interactionBake(validated, interactionId).impact!;
      metrics.samePlane = info.samePlane;
      metrics.hit = info.hit;
      metrics.reaction = info.reaction;
      metrics.impulseNs = Number(info.impulseNs.toFixed(2));
      if (info.reaction === 'fall') {
        actualEnd = Math.max(info.fallRestFrame > 0 ? info.fallRestFrame : expectedEnd, startFrame + 60);
        metrics.minFloorClearancePx = Number(info.minFloorClearancePx.toFixed(3));
        metrics.fallRestFrame = info.fallRestFrame;
        stepStatus = 'INTERRUPTED';
        stepCode = 'IMPACT_FALL';
        stepReason = `${charId} knocked into articulated fall at frame ${info.impactFrame} (${info.impulseNs.toFixed(1)} N·s)`;
      } else if (info.reaction === 'recover') {
        actualEnd = info.controlEnd;
        metrics.recoverySteps = info.recoverySteps;
        metrics.recoveryDisplacementPx = Number(info.recoveryDisplacementPx.toFixed(1));
      } else if (info.reaction === 'brace') {
        actualEnd = info.controlEnd;
      } else {
        actualEnd = startFrame + 24;
        if (info.miss) {
          metrics.allowMiss = true;
          metrics.blockedBy = info.miss.blockedBy;
          metrics.closestDistancePx = info.miss.closestDistancePx;
        }
      }
    } else if (intent.type === 'drop' && dropId) {
      const b = dropBake(validated, dropId);
      actualEnd = Math.max(startFrame + (intent.durationFrames ?? 84), b.restFrame);
      metrics.landFrame = b.landFrame;
      metrics.restFrame = b.restFrame;
    }

    if (stepStatus === 'INTERRUPTED') overallStatus = 'INTERRUPTED';
    steps.push({
      index: i,
      id: stepId,
      type: intent.type,
      character: charId,
      status: stepStatus,
      startFrame,
      endFrame: actualEnd,
      ...(stepCode ? { code: stepCode } : {}),
      ...(stepReason ? { reason: stepReason } : {}),
      ...(Object.keys(metrics).length > 0 ? { metrics } : {}),
    });

    // Chấp nhận bản nháp & cập nhật con trỏ nhân vật.
    Object.assign(draft, nextDraft);
    draft.turns = [...(nextDraft.turns ?? [])];
    draft.jumps = [...(nextDraft.jumps ?? [])];
    draft.interactions = [...(nextDraft.interactions ?? [])];
    autoCarry.clear();
    for (const [k, v] of nextAutoCarry) autoCarry.set(k, v);
    cursor.set(charId, actualEnd);
    lastValidFilm = validated;
  }

  // Làm gọn độ dài phim cuối theo mốc kết thúc thực tế (cả nhân vật lẫn đạo cụ trượt/rơi) + tailFrames nếu autoExtend bật.
  if (autoExtend && steps.length > 0) {
    const maxEnd = Math.max(
      ...steps.map((s) => Math.max(s.endFrame, typeof s.metrics?.propRestFrame === 'number' ? s.metrics.propRestFrame : 0)),
    );
    const trimmed = Math.max(sceneSetup.output.durationFrames, Math.min(MAX_FRAMES, maxEnd + tailFrames));
    if (trimmed !== draft.output.durationFrames) {
      draft.output.durationFrames = trimmed;
      const keys = draft.camera.keys;
      if (keys.length >= 2) keys[keys.length - 1]!.frame = trimmed - 1;
      for (const ac of autoCarry.values()) {
        const it = draft.timeline[ac.itemIndex]!;
        it.durationFrames = Math.max(1, trimmed - it.start);
      }
    }
  }
  if (draft.turns?.length === 0) delete draft.turns;
  if (draft.jumps?.length === 0) delete draft.jumps;
  if (draft.interactions?.length === 0) delete draft.interactions;

  const finalFilm = validateFilm(draft, packs, rigs, clips);

  // Kết quả mỗi lệnh lấy từ CẢNH CUỐI (A1): pose thật sau khi ghép mọi bước — không tin số liệu khai báo.
  for (const st of steps) {
    const intent = intents[st.index]!;
    if (intent.type !== 'moveTo' && intent.type !== 'turnTo') continue;
    const ci = finalFilm.data.characters.findIndex((c) => c.id === intent.character);
    const at = (fr: number) => characterState(finalFilm, ci, Math.min(fr, finalFilm.data.output.durationFrames - 1));
    const s0 = at(st.startFrame), s1 = at(st.endFrame);
    const m = (st.metrics ??= {});
    const targetEndX = st.code === 'WALK_BLOCKED' && typeof m.stopX === 'number' ? m.stopX : intent.type === 'moveTo' ? intent.toX : 0;
    m.fromX = Number(s0.root[0].toFixed(1));
    m.toX = Number(s1.root[0].toFixed(1));
    let miss = '';
    if (intent.type === 'moveTo' && Math.abs(s1.root[0] - targetEndX) > MOVE_TOL_PX) {
      miss = `${intent.character} ends at x=${s1.root[0].toFixed(2)} at frame ${st.endFrame}, target ${targetEndX} (tolerance ${MOVE_TOL_PX} px)`;
    }
    if (intent.type === 'turnTo') {
      const face = intent.face;
      let want: 1 | -1 | 0;
      if (face === 'left' || face === 'right') want = face === 'left' ? -1 : 1;
      else {
        const tx = 'character' in face
          ? characterState(finalFilm, finalFilm.data.characters.findIndex((c) => c.id === face.character), st.startFrame).root[0]
          : propPivot(finalFilm, face.prop, st.startFrame, (oci, ct) => contactWorld(finalFilm, oci, st.startFrame, ct))[0];
        want = tx === s0.root[0] ? 0 : tx > s0.root[0] ? 1 : -1;
      }
      m.face = s1.fx > 0 ? 'right' : 'left';
      if (want !== 0 && Math.sign(s1.fx) !== want) {
        miss = `${intent.character} faces ${m.face} at frame ${st.endFrame}, expected ${want > 0 ? 'right' : 'left'} (target at the real pose of frame ${st.startFrame})`;
      }
    }
    if (miss) {
      st.status = 'FAILED';
      st.code = 'INTENT_NOT_ACHIEVED';
      st.reason = `INTENT_NOT_ACHIEVED: ${miss}`;
      return { status: 'FAILED', failedStepIndex: st.index, steps, filmData: draft, film: finalFilm };
    }
  }

  return {
    status: overallStatus,
    failedStepIndex: -1,
    steps,
    filmData: draft,
    film: finalFilm,
  };
}
