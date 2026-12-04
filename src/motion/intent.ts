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
import { dropBake } from '../physics/drop.ts';
import { pushControlEnd } from './handover.ts';
import { characterState, contactWorld } from './character.ts';
import { propPivot } from './props.ts';
import { interactionBake } from '../physics/interact.ts';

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
        const dur = intent.durationFrames;
        const speed = intent.speed ?? (dur === undefined ? 115 : undefined);
        nextDraft.walks.push({
          character: intent.character,
          start: startFrame,
          toX: intent.toX,
          ...(dur !== undefined ? { durationFrames: dur } : {}),
          ...(speed !== undefined ? { speed } : {}),
        });
        expectedEnd = dur !== undefined ? startFrame + dur : startFrame + 160;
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
        const reason = e instanceof Error ? e.message : String(e);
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
    m.fromX = Number(s0.root[0].toFixed(1));
    m.toX = Number(s1.root[0].toFixed(1));
    let miss = '';
    if (intent.type === 'moveTo' && Math.abs(s1.root[0] - intent.toX) > MOVE_TOL_PX) {
      miss = `${intent.character} ends at x=${s1.root[0].toFixed(2)} at frame ${st.endFrame}, target ${intent.toX} (tolerance ${MOVE_TOL_PX} px)`;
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
