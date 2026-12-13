import { forwardKinematics, contactPoint, restPose } from '../rig/pose.ts';
import { z } from 'zod';
import { fail, parseWith } from '../core/errors.ts';
import { artToLocal, length } from '../core/space.ts';
import type { ArtPack } from './art-pack.ts';
import { AnchorName } from './art-pack.ts';
import { Id, Vec2, firstDuplicate } from './common.ts';

/** Id xương: tên + hậu tố bên tùy chọn (`forearm.l`). */
export const BoneId = z.string().regex(/^[a-z][a-z0-9-]*(\.[lr])?$/, 'bone id must match ^[a-z][a-z0-9-]*(\\.[lr])?$');
const RoleName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/, 'role name must be valid identifier');
const Angle = z.number().finite().min(-180).max(180);

const BoneSchema = z
  .object({
    id: BoneId,
    parent: BoneId.nullable(),
    attach: AnchorName.nullable(),
    limits: z.object({ min: Angle, max: Angle }).strict(),
    /** Tốc độ xoay khớp tối đa (độ/frame) — NGƯỠNG DUY NHẤT cho tính liên tục của xương này. */
    maxDegPerFrame: z.number().finite().positive().max(90),
    z: z.number().int().min(-100).max(100),
  })
  .strict();

const SkinSchema = z.object({ default: Id, variants: z.record(Id, Id).optional() }).strict();

/**
 * Chuỗi IK 2 xương: upper → lower → end, contact nằm trên `end`.
 * bend = +1/−1: khớp giữa (khuỷu/gối) nằm về phía góc dương/âm của đường gốc→đích (local nhân vật, y-lên).
 * endWorldAngle: nếu có, xương `end` giữ góc thế giới này (vd. bàn chân phẳng = 0); nếu không, `end` giữ góc khớp FK.
 */
const IkChainSchema = z
  .object({ upper: BoneId, lower: BoneId, end: BoneId, contact: AnchorName, bend: z.union([z.literal(1), z.literal(-1)]), endWorldAngle: Angle.optional() })
  .strict();

const LeanBoneSchema = z
  .object({
    bone: BoneId,
    /** Góc nghiêng (độ, local nhân vật) ở tốc độ Froude = maxFroude. */
    speedDeg: z.number().finite().min(-45).max(45),
    /** Góc nghiêng thêm (độ) cho mỗi 1g gia tốc dọc mặt (dương khi tăng tốc, âm khi hãm). */
    accelDegPerG: z.number().finite().min(-60).max(60),
  })
  .strict();

const LimbSwingSchema = z
  .object({
    bone: BoneId,
    /** Biên độ đung đưa theo nhịp bước khi đi bộ → chạy (độ; hai bên ngược dấu để vung đối bên). */
    walkDeg: z.number().finite().min(-60).max(60),
    runDeg: z.number().finite().min(-90).max(90),
    /** Góc gập nền cộng thêm khi chạy ở maxFroude (vd. gập khuỷu về trước). */
    runBiasDeg: z.number().finite().min(-120).max(120),
    /** Độ trễ pha theo phần của một bước (∈ [0, 1]) để tạo follow-through quán tính. */
    phaseLag: z.number().finite().min(0).max(1),
  })
  .strict();

const DynamicsSchema = z
  .object({
    /** Ngưỡng số Froude không thứ nguyên Fr = v / √(g·L) bắt đầu chuyển từ đi bộ sang chạy (có pha bay). */
    runFroude: z.number().finite().positive().max(2),
    /** Tốc độ Froude tối đa khả dĩ của rig (vượt ngưỡng ⇒ LOCOMOTION_OVERSPEED). */
    maxFroude: z.number().finite().positive().max(5),
    /** Tỷ lệ sải bước tối đa khi chạy hết tốc lực (theo chiều dài chân L; ≥ strideRatio). */
    maxStrideRatio: z.number().finite().positive().max(2),
    /** Tỷ lệ thời gian chống chân nhỏ nhất mỗi bước khi chạy (∈ [0.25, 0.95]; phần còn lại là pha bay). */
    minStanceRatio: z.number().finite().min(0.25).max(0.95),
    /** Độ nhấc chân tối đa khi chạy (tỷ lệ theo L). */
    runLiftRatio: z.number().finite().min(0).max(0.75),
    /** Gia tốc đẩy/hãm sinh học tối đa (theo đơn vị g); thực tế bị chặn thêm bởi ma sát mặt đỡ μ·g. */
    maxAccelG: z.number().finite().positive().max(3),
    /** Độ nhún hông chịu tải khi chân trụ hấp thụ lực đáp (tỷ lệ theo L). */
    compressionRatio: z.number().finite().min(0).max(0.25),
    leanBones: z.array(LeanBoneSchema),
    limbSwing: z.array(LimbSwingSchema),
  })
  .strict();

const JumpPoseBoneSchema = z
  .object({
    bone: BoneId,
    crouchDeg: z.number().finite().min(-90).max(90),
    takeoffDeg: z.number().finite().min(-90).max(90),
    apexDeg: z.number().finite().min(-90).max(90),
    landDeg: z.number().finite().min(-90).max(90),
  })
  .strict();

const JumpSpecSchema = z
  .object({
    /** Vận tốc đứng giậm tối đa theo đơn vị √(g·L_world) — tự scale theo tỷ lệ nhân vật. */
    maxLaunchVyRatio: z.number().finite().positive().max(3),
    /** Vận tốc ngang nhảy tối đa theo đơn vị √(g·L_world). */
    maxLaunchVxRatio: z.number().finite().positive().max(2.5),
    /** Độ hạ hông lúc khuỵu lấy đà (tỷ lệ theo L). */
    crouchRatio: z.number().finite().min(0.02).max(0.45),
    /** Độ hạ hông hấp thụ lực tối đa khi tiếp đất (tỷ lệ theo L). */
    landCompressionRatio: z.number().finite().min(0.02).max(0.45),
    /** Thời lượng pha lấy đà và pha hấp thụ tiếp đất (giây). */
    crouchSec: z.number().finite().min(0.08).max(1.0),
    recoverSec: z.number().finite().min(0.08).max(1.5),
    /** Độ co gối/nhấc chân giữa đỉnh bay (tỷ lệ theo L). */
    tuckRatio: z.number().finite().min(0).max(0.45),
    /** Tư thế thân/tay theo 4 giai đoạn nhảy — hoàn toàn từ dữ liệu xương. */
    poseBones: z.array(JumpPoseBoneSchema),
  })
  .strict();

/** Tham số dáng đi, tính theo tỷ lệ chiều dài chân (lấy từ art) — không có số đo tuyệt đối. */
const GaitSchema = z
  .object({
    view: Id.optional(),
    strideRatio: z.number().finite().positive().max(1.5),
    liftRatio: z.number().finite().min(0).max(0.5),
    reachRatio: z.number().finite().min(0.8).max(0.999),
    /** Phần đầu mỗi bước bàn chân di chuyển; phần còn lại cả hai chân cùng trụ (không có frame nào hai chân cùng trượt). */
    swingRatio: z.number().finite().min(0.3).max(0.9),
    turnFrames: z.number().int().min(1).max(48),
    /** Xương đung đưa theo nhịp bước (cùng chiều, ±armSwingDeg) — dữ liệu, không gắn tên trong code. */
    swingBones: z.array(BoneId),
    armSwingDeg: z.number().finite().min(0).max(45),
    /** Động lực học Đi → Chạy → Hãm (M3 mở rộng đợt 2, tùy chọn). */
    dynamics: DynamicsSchema.optional(),
    /** Động lực học Nhảy đạn đạo & đáp (M3 mở rộng đợt 3, tùy chọn). */
    jump: JumpSpecSchema.optional(),
    /** Trường mở rộng v5.1 (tùy chọn): bám đường cong sàn & retarget tỷ lệ chân. */
    lockToTravel: z.boolean().optional(),
    strideScaleByLegLength: z.boolean().optional(),
    resetToRest: z.boolean().optional(),
    groundCurve: z.array(Vec2).min(2).optional(),
  })
  .strict();

const HandTransitionSchema = z
  .object({
    sequence: z.array(Id).min(1),
    maxWristDegPerFrame: z.number().finite().positive().max(22.5),
  })
  .strict();

const FollowThroughSchema = z
  .object({
    chain: z.array(BoneId).min(1),
    phaseLag: z.number().finite().min(0).max(5),
    damping: z.number().finite().min(0).max(1),
  })
  .strict();

const CounterbalanceBoneSchema = z
  .object({
    bone: BoneId,
    /** Góc nghiêng đối trọng (độ) tại 100% tải trọng tay đang dùng. */
    maxLoadDeg: z.number().finite().min(-45).max(45),
  })
  .strict();

const CarrySpecSchema = z
  .object({
    /** Khối lượng tối đa mang bằng 1 tay (kg); nhân với character.strength. */
    maxOneHandKg: z.number().finite().positive().max(200),
    /** Khối lượng tối đa mang bằng 2 tay (kg); phải ≥ maxOneHandKg. */
    maxTwoHandKg: z.number().finite().positive().max(500),
    /** Độ hạ hông chịu tải tối đa (tỷ lệ theo L) tại 100% tải. */
    loadSquatRatio: z.number().finite().min(0).max(0.25),
    /** Thời gian trộn mượt khi nhận/trao/buông tải (giây). */
    loadBlendSec: z.number().finite().min(0.05).max(1.5),
    /** Tỷ lệ giảm tốc độ chạy/đi tối đa khi mang 100% tải (0..0.7). */
    speedPenaltyRatio: z.number().finite().min(0).max(0.7).optional(),
    counterbalanceBones: z.array(CounterbalanceBoneSchema),
  })
  .strict();

const BalanceBoneSchema = z
  .object({
    bone: BoneId,
    /** Góc nghiêng tối đa (độ) khi đẩy/kéo hoặc phản xạ va chạm. */
    deg: z.number().finite().min(-45).max(45),
  })
  .strict();

const BalanceSpecSchema = z
  .object({
    /** Khối lượng cơ thể tham chiếu ở scale 1.0 (kg) — tự nhân theo tỷ lệ nhân vật. */
    bodyMassKg: z.number().finite().positive().max(300),
    /** Lực đẩy/kéo tối đa (N) ở strength 1.0; vượt ngưỡng → fail closed INTERACTION_OVERFORCE. */
    maxPushForceN: z.number().finite().positive().max(5000),
    /** Xung lực tối đa (N·s) trụ vững tại chỗ (giật thân trên có tắt dần, chân không nhấc). */
    braceImpulseNs: z.number().finite().positive().max(2000),
    /** Xung lực tối đa (N·s) hồi phục bằng 1–2 bước bù trên mặt đỡ; vượt ngưỡng này → ngã đa đoạn Rapier có khớp. */
    recoverImpulseNs: z.number().finite().positive().max(5000),
    /** Chiều dài bước bù tối đa theo tỷ lệ chiều dài chân L. */
    recoveryStepRatio: z.number().finite().min(0.2).max(1.2),
    /** Xương nghiêng theo chiều đẩy/kéo (dữ liệu, không hardcode tên xương). */
    jointLimits: z.record(BoneId,z.object({min:Angle,max:Angle}).strict()).optional(),
    pushBones: z.array(BalanceBoneSchema),
    /** Xương giật lùi theo chiều xung lực khi chịu va chạm. */
    recoilBones: z.array(BalanceBoneSchema),
    /** Tập xương tham gia mô phỏng ngã đa đoạn Rapier (mặc định toàn bộ rig.order). */
    fallBones: z.array(BoneId).optional(),
    /** Vật liệu & khớp của ragdoll khi ngã (dữ liệu, không hằng số trong code). */
    fall: z
      .object({
        /** Ma sát khớp ("trương lực cơ"): motor vận tốc 0 với hệ số = jointDampingPerKg × khối lượng đốt con (N·m·s/rad/kg). */
        jointDampingPerKg: z.number().finite().min(0).max(100),
        linearDamping: z.number().finite().min(0).max(20),
        angularDamping: z.number().finite().min(0).max(20),
        friction: z.number().finite().min(0).max(5),
        restitution: z.number().finite().min(0).max(1),
        /** Chuỗi rig.ik chỉ gập một chiều khi ngã (vd. gối): xương `lower` không duỗi quá hyperextensionDeg ngược chiều gập (suy từ `bend`). */
        oneWayChains: z.array(z.string().min(1).max(64)),
        hyperextensionDeg: z.number().finite().min(0).max(45),
      })
      .strict(),
    /** Tư thế với tay khi đẩy/kéo (Lượt 1): các mức chùng gối (hạ hông = tỷ lệ × chiều dài chân) và mức nghiêng thân
     * (bội số của pushBones) được phép thử, theo thứ tự ít gắng sức trước. Thiếu ⇒ chỉ chùng 0,035 × chân, không nghiêng thêm. */
    pushReach: z
      .object({
        squatRatios: z.array(z.number().finite().min(0).max(0.6)).min(1).max(12),
        leanScales: z.array(z.number().finite().min(0).max(2)).min(1).max(6),
      })
      .strict()
      .optional(),
  })
  .strict();

const CharacterSchema = z
  .object({
    id: Id,
    views: z.array(Id).optional(),
    skin: z.record(BoneId, SkinSchema),
    rest: z.record(BoneId, Angle),
    /** Hệ số sức mạnh tương đối của nhân vật (mặc định 1.0) — nhân vào ngưỡng mang tải / đẩy. */
    strength: z.number().finite().positive().max(10).optional(),
  })
  .strict();

const RigSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: Id,
    nearSide: z.enum(['l','r']).optional(),
    views: z.object({
      default: Id,
      list: z.record(Id,z.object({variants:z.record(BoneId,Id),z:z.record(z.string(),z.number().finite())}).strict()),
    }).strict().optional(),
    sides: z.tuple([z.literal('l'), z.literal('r')]),
    boneMapping: z.record(RoleName, BoneId).optional(),
    bones: z.array(BoneSchema).min(1),
    contacts: z.record(AnchorName, z.object({ bone: BoneId, anchor: AnchorName }).strict()),
    /** Contact chạm mặt đỡ khi đứng (vd. sole.l, sole.r): dùng để đặt nhân vật đúng sàn. */
    ground: z.array(AnchorName).min(1),
    ik: z.record(BoneId, IkChainSchema).optional(),
    handTransition: HandTransitionSchema.optional(),
    followThrough: FollowThroughSchema.optional(),
    gait: GaitSchema.optional(),
    reachPosture: z.object({
      squatRatios: z.array(z.number().min(0).max(0.6)).min(1).max(12),
      leanScales: z.array(z.number().min(0).max(2)).min(1).max(6),
      leanBones: z.array(BalanceBoneSchema).min(1),
    }).strict().optional(),
    /** Hợp đồng mang tải & đối trọng tư thế (M3 mở rộng đợt 4, tùy chọn). */
    carry: CarrySpecSchema.optional(),
    /** Hợp đồng đẩy/kéo, va chạm & thăng bằng đa đoạn (M3 mở rộng đợt 5, tùy chọn). */
    balance: BalanceSpecSchema.optional(),
    characters: z.array(CharacterSchema).min(1),
  })
  .strict();

export type RigData = z.output<typeof RigSchema>;
export type Bone = z.output<typeof BoneSchema>;

export interface CharacterInfo {
  id: string;
  /** Độ dài suy ra từ art: |anchor attach − pivot| trên asset default của xương cha. Khóa = id xương con. */
  boneLengths: ReadonlyMap<string, number>;
}

export interface Rig {
  data: RigData;
  /** Xương theo thứ tự cha trước con. */
  order: readonly Bone[];
  characters: ReadonlyMap<string, CharacterInfo>;
}

export function validateRig(raw: unknown, pack: ArtPack): Rig {
  const data = parseWith(RigSchema, raw, 'RIG_SCHEMA', 'rig');
  const bones = new Map(data.bones.map((b) => [b.id, b]));
  const dupBone = firstDuplicate(data.bones.map((b) => b.id));
  if (dupBone) fail('RIG_SCHEMA', 'rig.bones', `duplicate bone id "${dupBone}"`);
  const dupChar = firstDuplicate(data.characters.map((c) => c.id));
  if (dupChar) fail('RIG_SCHEMA', 'rig.characters', `duplicate character id "${dupChar}"`);

  // Cấu trúc cây.
  for (const b of data.bones) {
    const where = `rig.bones.${b.id}`;
    if (b.parent !== null && !bones.has(b.parent)) fail('RIG_UNKNOWN_PARENT', where, `parent "${b.parent}" does not exist`);
    if ((b.parent === null) !== (b.attach === null)) fail('RIG_SCHEMA', where, 'attach must be null exactly when parent is null');
    if (!(b.limits.min < b.limits.max)) fail('RIG_LIMIT_INVALID', `${where}.limits`, `min ${b.limits.min} must be < max ${b.limits.max}`);
  }
  const roots = data.bones.filter((b) => b.parent === null);
  if (roots.length !== 1) fail('RIG_ROOT_COUNT', 'rig.bones', `expected exactly 1 root, found ${roots.length}`);
  const order = topoOrder(data.bones);

  // Xương hai bên phải có cặp đối xứng (để @active = l/r luôn hợp lệ).
  for (const b of data.bones) {
    const m = /^(.*)\.([lr])$/.exec(b.id);
    if (!m) continue;
    const twin = `${m[1]}.${m[2] === 'l' ? 'r' : 'l'}`;
    if (!bones.has(twin)) fail('RIG_SIDE_UNPAIRED', `rig.bones.${b.id}`, `missing mirrored bone "${twin}"`);
  }

  for (const [role, bId] of Object.entries(data.boneMapping ?? {})) {
    if (!bones.has(bId)) fail('RIG_BONEMAPPING_INVALID', `rig.boneMapping.${role}`, `mapped bone "${bId}" does not exist`);
  }
  for (const bId of data.followThrough?.chain ?? []) {
    if (!bones.has(bId)) fail('RIG_UNKNOWN_PARENT', 'rig.followThrough.chain', `bone "${bId}" does not exist`);
  }
  for (const [name, c] of Object.entries(data.contacts)) {
    if (!bones.has(c.bone)) fail('RIG_UNKNOWN_PARENT', `rig.contacts.${name}`, `bone "${c.bone}" does not exist`);
  }
  for (const g of data.ground) if (!data.contacts[g]) fail('RIG_UNKNOWN_PARENT', 'rig.ground', `contact "${g}" does not exist`);
  for (const [name, ch] of Object.entries(data.ik ?? {})) {
    const where = `rig.ik.${name}`;
    const u = bones.get(ch.upper);
    const l = bones.get(ch.lower);
    const e = bones.get(ch.end);
    if (!u || !l || !e) fail('RIG_IK_INVALID', where, 'upper/lower/end must be existing bones');
    if (l.parent !== u.id || e.parent !== l.id) fail('RIG_IK_INVALID', where, `chain must be parent→child: ${ch.upper} → ${ch.lower} → ${ch.end}`);
    if (data.contacts[ch.contact]?.bone !== ch.end) fail('RIG_IK_INVALID', where, `contact "${ch.contact}" must be on bone "${ch.end}"`);
  }
  for (const b of data.gait?.swingBones ?? []) if (!bones.has(b)) fail('RIG_UNKNOWN_PARENT', 'rig.gait.swingBones', `bone "${b}" does not exist`);
  if (data.gait?.dynamics) {
    const dyn = data.gait.dynamics;
    if (!(dyn.maxFroude > dyn.runFroude)) fail('RIG_SCHEMA', 'rig.gait.dynamics.maxFroude', `maxFroude ${dyn.maxFroude} must exceed runFroude ${dyn.runFroude}`);
    if (dyn.maxStrideRatio < data.gait.strideRatio) {
      fail('RIG_SCHEMA', 'rig.gait.dynamics.maxStrideRatio', `maxStrideRatio ${dyn.maxStrideRatio} must be ≥ strideRatio ${data.gait.strideRatio}`);
    }
    for (const lb of dyn.leanBones) if (!bones.has(lb.bone)) fail('RIG_UNKNOWN_PARENT', 'rig.gait.dynamics.leanBones', `bone "${lb.bone}" does not exist`);
    for (const ls of dyn.limbSwing) if (!bones.has(ls.bone)) fail('RIG_UNKNOWN_PARENT', 'rig.gait.dynamics.limbSwing', `bone "${ls.bone}" does not exist`);
  }
  if (data.gait?.jump) {
    for (const pb of data.gait.jump.poseBones) {
      if (!bones.has(pb.bone)) fail('RIG_UNKNOWN_PARENT', 'rig.gait.jump.poseBones', `bone "${pb.bone}" does not exist`);
    }
  }
  if (data.carry) {
    if (data.carry.maxTwoHandKg < data.carry.maxOneHandKg) {
      fail('RIG_SCHEMA', 'rig.carry.maxTwoHandKg', `maxTwoHandKg ${data.carry.maxTwoHandKg} must be ≥ maxOneHandKg ${data.carry.maxOneHandKg}`);
    }
    for (const cb of data.carry.counterbalanceBones) {
      if (!bones.has(cb.bone)) fail('RIG_UNKNOWN_PARENT', 'rig.carry.counterbalanceBones', `bone "${cb.bone}" does not exist`);
    }
  }
  if (data.balance) {
    if (!(data.balance.recoverImpulseNs > data.balance.braceImpulseNs)) {
      fail('RIG_SCHEMA', 'rig.balance.recoverImpulseNs', `recoverImpulseNs ${data.balance.recoverImpulseNs} must exceed braceImpulseNs ${data.balance.braceImpulseNs}`);
    }
    for (const [bone,limit] of Object.entries(data.balance.jointLimits ?? {})) {
      const b = bones.get(bone);
      if (!b || limit.min >= limit.max || limit.min < b.limits.min || limit.max > b.limits.max)
        fail('RIG_SCHEMA','balance.jointLimits',bone+' must stay inside joint bounds');
    }
    for (const pb of data.balance.pushBones) {
      if (!bones.has(pb.bone)) fail('RIG_UNKNOWN_PARENT', 'rig.balance.pushBones', `bone "${pb.bone}" does not exist`);
    }
    for (const rb of data.balance.recoilBones) {
      if (!bones.has(rb.bone)) fail('RIG_UNKNOWN_PARENT', 'rig.balance.recoilBones', `bone "${rb.bone}" does not exist`);
    }
    for (const fb of data.balance.fallBones ?? []) {
      if (!bones.has(fb)) fail('RIG_UNKNOWN_PARENT', 'rig.balance.fallBones', `bone "${fb}" does not exist`);
    }
    for (const ch of data.balance.fall.oneWayChains) {
      if (!data.ik?.[ch]) fail('RIG_SCHEMA', 'rig.balance.fall.oneWayChains', `ik chain "${ch}" does not exist`);
    }
  }
  if (data.gait?.groundCurve) {
    for (let i = 1; i < data.gait.groundCurve.length; i++) {
      if (!(data.gait.groundCurve[i]![0] > data.gait.groundCurve[i - 1]![0])) {
        fail('RIG_SCHEMA', `rig.gait.groundCurve[${i}]`, 'groundCurve X coordinates must be strictly increasing');
      }
    }
  }

  const characters = new Map<string, CharacterInfo>();
  for (const ch of data.characters) characters.set(ch.id, validateCharacter(ch, data, bones, order, pack));
  const rig = { data, order, characters };
  if (data.reachPosture && !data.gait) fail('RIG_SCHEMA','reachPosture','requires leg gait');
  for (const b of data.reachPosture?.leanBones ?? []) if (!bones.has(b.bone)) fail('RIG_SCHEMA','reachPosture.leanBones',b.bone);
  validateViews(rig, pack);
  return rig;
}

function validateCharacter(
  ch: RigData['characters'][number],
  rig: RigData,
  bones: ReadonlyMap<string, Bone>,
  order: readonly Bone[],
  pack: ArtPack,
): CharacterInfo {
  const at = `rig.characters.${ch.id}`;
  for (const id of [...Object.keys(ch.skin), ...Object.keys(ch.rest)]) {
    if (!bones.has(id)) fail('RIG_SKIN_INCOMPLETE', at, `unknown bone "${id}"`);
  }
  for (const b of order) {
    if (!ch.skin[b.id]) fail('RIG_SKIN_INCOMPLETE', `${at}.skin`, `no skin for bone "${b.id}"`);
    const rest = ch.rest[b.id];
    if (rest === undefined) fail('RIG_SKIN_INCOMPLETE', `${at}.rest`, `no rest angle for bone "${b.id}"`);
    if (rest < b.limits.min || rest > b.limits.max) {
      fail('RIG_REST_OUT_OF_LIMIT', `${at}.rest.${b.id}`, `${rest} outside [${b.limits.min}, ${b.limits.max}]`);
    }
  }
  const assetsOf = (boneId: string) => {
    const s = ch.skin[boneId]!;
    return [['default', s.default], ...Object.entries(s.variants ?? {})] as const;
  };
  for (const b of order) {
    for (const [variant, assetId] of assetsOf(b.id)) {
      if (!pack.assets.has(assetId)) fail('RIG_ASSET_MISSING', `${at}.skin.${b.id}.${variant}`, `asset "${assetId}" not in pack ${pack.id}`);
    }
  }

  // Mọi variant của xương cha phải có anchor gắn con; độ dài > 0.
  const boneLengths = new Map<string, number>();
  for (const b of order) {
    if (b.parent === null || b.attach === null) continue;
    for (const [variant, assetId] of assetsOf(b.parent)) {
      const a = pack.assets.get(assetId)!;
      const p = a.anchors[b.attach];
      if (!p) fail('RIG_ANCHOR_MISSING', `${at}.skin.${b.parent}.${variant}`, `asset "${assetId}" lacks anchor "${b.attach}" for child "${b.id}"`);
      const len = length(artToLocal(p, a.pivot));
      if (len === 0) fail('RIG_DEGENERATE_BONE', `${at}.skin.${b.parent}.${variant}`, `anchor "${b.attach}" coincides with pivot of "${assetId}"`);
      if (variant === 'default') boneLengths.set(b.id, len);
    }
  }
  for (const [name, c] of Object.entries(rig.contacts)) {
    for (const [variant, assetId] of assetsOf(c.bone)) {
      if (!pack.assets.get(assetId)!.anchors[c.anchor]) {
        fail('RIG_ANCHOR_MISSING', `${at}.skin.${c.bone}.${variant}`, `asset "${assetId}" lacks contact anchor "${c.anchor}" (${name})`);
      }
    }
  }
  return { id: ch.id, boneLengths };
}

function topoOrder(list: readonly Bone[]): Bone[] {
  const children = new Map<string, Bone[]>();
  for (const b of list) if (b.parent !== null) children.set(b.parent, [...(children.get(b.parent) ?? []), b]);
  const out: Bone[] = [];
  const stack = list.filter((b) => b.parent === null);
  while (stack.length > 0) {
    const b = stack.pop()!;
    out.push(b);
    stack.push(...(children.get(b.id) ?? []).slice().reverse());
  }
  // Xương không tới được từ gốc ⇒ có chu trình.
  if (out.length !== list.length) {
    const reached = new Set(out.map((b) => b.id));
    const stuck = list.find((b) => !reached.has(b.id))!;
    fail('RIG_CYCLE', `rig.bones.${stuck.id}`, 'bone is part of a parent cycle');
  }
  return out;
}

function validateViews(rig: Rig, pack: ArtPack) {
  const {views, gait, characters, ground} = rig.data;
  const bones = new Set(rig.order.map(b => b.id));
  const check = (name: string) => {
    if (!views || !Object.hasOwn(views.list,name)) fail('RIG_VIEW_UNKNOWN',name,'declare view in rig.views.list');
  };
  if (gait?.view) check(gait.view);
  if (views) check(views.default);
  for (const [name,view] of Object.entries(views?.list ?? {})) {
    for (const key of Object.keys(view.variants)) if (!bones.has(key)) fail('RIG_VIEW_BAD_KEY',name,key);
    for (const key of Object.keys(view.z)) {
      if (bones.has(key)) continue;
      const pair = /^([a-z][a-z0-9-]*)@(near|far)$/.exec(key);
      if (!pair || !bones.has(pair[1]+'.l') || !bones.has(pair[1]+'.r') || !rig.data.nearSide)
        fail('RIG_VIEW_BAD_KEY', name, key + ' needs a bone pair and nearSide');
    }
  }
  for (const c of characters) {
    for (const name of c.views ?? []) check(name);
    if (!views) continue;
    if (!c.views?.includes(views.default)) fail('RIG_VIEW_DEFAULT_UNDECLARED',c.id,'declare ' + views.default);
    for (const name of c.views) {
      const variants = views.list[name]!.variants;
      for (const [b,v] of Object.entries(variants)) {
        if (v !== 'default' && !c.skin[b]?.variants?.[v]) fail('RIG_VIEW_INCOMPLETE',c.id+'.'+name,b+' needs '+v);
      }
      const parts = forwardKinematics(rig,pack,c.id,{...restPose(rig,c.id),variant:b => variants[b] ?? 'default'});
      const heights = ground.map(g => contactPoint(rig,parts,g)[1]);
      if (Math.max(...heights)-Math.min(...heights)>1e-6)
        fail('RIG_VIEW_GEOMETRY', c.id+'.'+name, 'align ground contacts at rest: '+heights.join(', '));
    }
  }
}
