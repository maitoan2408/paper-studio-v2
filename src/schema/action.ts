/**
 * Action clip — BẢN NHÁP v0 (được phép đổi ở M1/M2).
 * Thời gian chuẩn hóa t ∈ [0,1]; thời lượng thật do film quyết định.
 * `@active` trong tên xương/contact được film gán thành `l` hoặc `r`; validator kiểm cả hai bên.
 * Kiểm ở mức film (lấy mẫu mọi frame): ACTION_PRECONDITION, ACTION_LIMIT_EXCEEDED, ACTION_SPEED_EXCEEDED
 * (ngưỡng tốc độ theo từng xương trong rig.json, gồm cả bàn tay khi thả).
 */
import { z } from 'zod';
import { fail, parseWith } from '../core/errors.ts';
import { EASING_NAMES } from '../motion/easing.ts';
import { Id } from './common.ts';
import { AnchorName } from './art-pack.ts';
import type { Rig } from './rig.ts';

/** Dời đích reach (px art của nhân vật): x theo hướng nhìn, y lên. */
const Offset = z.object({ x: z.number().finite().min(-1000).max(1000), y: z.number().finite().min(-1000).max(1000) }).strict();
const Ref = z.string().regex(/^[a-z][a-z0-9-]*(\.([lr]|@active))?$/, 'must be name, name.l, name.r or name.@active');
const T = z.number().finite().min(0).max(1);
const Ease = z.enum(EASING_NAMES);

const NumKey = z.object({ t: T, v: z.number().finite(), ease: Ease.optional() }).strict();
const VariantKey = z.object({ t: T, v: z.union([Id, z.literal('default')]), ease: z.literal('step').optional() }).strict();

const Channel = z.discriminatedUnion('prop', [
  z.object({prop:z.literal('view'),mode:z.literal('absolute'),keys:z.array(VariantKey).min(1)}).strict(),
  z.object({prop:z.literal('layer'),bone:Ref,mode:z.literal('absolute'),
    keys:z.array(VariantKey.extend({v:z.enum(['default','near','far'])})).min(1)}).strict(),
  z.object({ bone: Ref, prop: z.literal('rotation'), mode: z.enum(['offset', 'absolute']), keys: z.array(NumKey).min(1) }).strict(),
  z.object({ bone: Ref, prop: z.enum(['rootX', 'rootY']), mode: z.enum(['offset', 'absolute']), keys: z.array(NumKey).min(1) }).strict(),
  z.object({ bone: Ref, prop: z.literal('variant'), mode: z.literal('absolute'), keys: z.array(VariantKey).min(1) }).strict(),
  /** Bóp ngang sprite của xương quanh pivot (1 = không bóp; dùng khi đổi variant, như lật tờ giấy). */
  /**
   * Với tới bằng IK: đưa `contact` (vd. grip.@active) tới đích với trọng số keys ∈ [0,1].
   * Đích: {point} = bind.points[point]; {role, anchor} = anchor của đạo cụ đang NẰM YÊN;
   * {role, anchor, at:'place'} = vị trí anchor khi đạo cụ được đặt tại bind.place;
   * `offset` {x, y} (px art của nhân vật; x theo hướng nhìn, đối xứng gương khi @active = r; y lên; mặc định 0) dời đích — vd. nhấc đồ thẳng lên khỏi chỗ
   * nằm, rồi kéo về phía người, trước khi hạ xuống (đường đi gồm các đoạn thẳng khi trộn các đích);
   * `clear` (chỉ đích đạo cụ) = dời thêm về phía người `clear` × bề ngang của chính đạo cụ — đủ để rời chỗ nằm, không gắn số px;
   * {bone, anchor} = anchor trên art xương của CHÍNH nhân vật (vd. torso @ carry.@active — tư thế bê đồ đi theo thân).
   */
  z
    .object({
      prop: z.literal('reach'),
      contact: Ref,
      target: z.union([
        z.object({ point: Id }).strict(),
        z.object({ role: Id, anchor: AnchorName, at: z.literal('place').optional(), offset: Offset.optional(), clear: z.number().finite().min(0).max(4).optional() }).strict(),
        z.object({ bone: Ref, anchor: Ref, offset: Offset.optional() }).strict(),
      ]),
      mode: z.literal('absolute'),
      keys: z.array(z.object({ t: T, v: z.number().finite().min(0).max(1), ease: Ease.optional() }).strict()).min(1),
      /**
       * Chiều gập khớp giữa: 'rig' (mặc định, theo rig.json) hoặc 'flip' (ngược lại) — vd. bê đồ bên hông cần khuỷu
       * chìa ra ngoài. Trên CÙNG một chuỗi, hai kênh khác chiều không được cùng có trọng số ở một frame
       * (IK_BEND_CONFLICT): chuyển chiều phải đi qua FK, tránh trộn hai nghiệm ngược chiều (quét tay).
       */
      bend: z.enum(['rig', 'flip']).optional(),
    })
    .strict(),
  z.object({ bone: Ref, prop: z.literal('squashX'), mode: z.literal('absolute'), keys: z.array(z.object({ t: T, v: z.number().finite().min(0.05).max(1), ease: Ease.optional() }).strict()).min(1) }).strict(),
]);

const Event = z.discriminatedUnion('type', [
  z.object({ t: T, type: z.literal('grip'), contact: Ref, target: Id, anchor: AnchorName.default('grip') }).strict(),
  z.object({ t: T, type: z.literal('release'), contact: Ref }).strict(),
  z.object({ t: T, type: z.literal('contact'), contact: Ref, surface: Id }).strict(),
]);

const ActionSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: Id,
    rig: Id,
    channels: z.array(Channel),
    events: z.array(Event),
    requires: z
      .object({
        hands: z.array(Ref).optional(),
        props: z.array(z.object({ role: Id, anchors: z.array(z.string()).min(1) }).strict()).optional(),
        contacts: z.array(Ref).optional(),
      })
      .strict(),
  })
  .strict();

export type ActionClip = z.output<typeof ActionSchema>;

const resolve = (ref: string, side: 'l' | 'r') => ref.replace('.@active', `.${side}`);

export function validateAction(raw: unknown, rig: Rig): ActionClip {
  const a = parseWith(ActionSchema, raw, 'ACTION_SCHEMA', 'action');
  if (a.rig !== rig.data.id) fail('ACTION_RIG_MISMATCH', 'action.rig', `clip targets rig "${a.rig}", got "${rig.data.id}"`);
  const bones = new Set(rig.order.map((b) => b.id));
  const root = rig.order[0]!.id;

  a.channels.forEach((ch, i) => {
    const where = `action.channels[${i}]`;
    ch.keys.forEach((k, j) => {
      if (j === 0 && k.t !== 0) fail('ACTION_KEYS_UNSORTED', `${where}.keys[0]`, 'first key must be at t=0');
      if (j > 0 && !(k.t > ch.keys[j - 1]!.t)) fail('ACTION_KEYS_UNSORTED', `${where}.keys[${j}]`, `t=${k.t} must be > previous t`);
      if (ch.prop !== 'view' && ch.prop !== 'layer' && ch.prop !== 'variant' && j < ch.keys.length - 1 && (k as { ease?: string }).ease === undefined) {
        fail('ACTION_SCHEMA', `${where}.keys[${j}].ease`, 'ease is required on every key except the last');
      }
    });
    if (ch.prop === 'view') {
      for (const k of ch.keys) if (!rig.data.views?.list[k.v]) fail('RIG_VIEW_UNKNOWN',where,k.v);
      return;
    }
    if (ch.prop === 'reach') {
      for (const side of rig.data.sides) {
        const c = resolve(ch.contact, side);
        if (!Object.values(rig.data.ik ?? {}).some((k) => k.contact === c)) {
          fail('ACTION_UNKNOWN_BONE', `${where}.contact`, `no IK chain ends at contact "${c}" in rig ${rig.data.id}`);
        }
      }
      return;
    }
    for (const side of rig.data.sides) {
      const bone = resolve(ch.bone, side);
      if (!bones.has(bone)) fail('ACTION_UNKNOWN_BONE', `${where}.bone`, `"${ch.bone}" → "${bone}" not in rig ${rig.data.id}`);
      if ((ch.prop === 'rootX' || ch.prop === 'rootY') && bone !== root) {
        fail('ACTION_UNKNOWN_BONE', `${where}.bone`, `${ch.prop} only applies to root bone "${root}"`);
      }

    }
  });

  const contactNames = new Set(Object.keys(rig.data.contacts));
  // Trong một clip: không grip hai lần hay release hai lần liên tiếp cùng một tay. Release đồ đã cầm từ clip
  // trước là hợp lệ — thứ tự cầm/thả xuyên clip được kiểm ở cấp film (props.ts).
  const last = new Map<string, 'grip' | 'release'>();
  a.events
    .map((e, i) => ({ e, i }))
    .sort((x, y) => x.e.t - y.e.t || x.i - y.i)
    .forEach(({ e, i }) => {
      const where = `action.events[${i}]`;
      for (const side of rig.data.sides) {
        const c = resolve(e.contact, side);
        if (!contactNames.has(c)) fail('ACTION_UNKNOWN_BONE', `${where}.contact`, `contact "${c}" not in rig ${rig.data.id}`);
      }
      if (e.type === 'grip' || e.type === 'release') {
        if (last.get(e.contact) === e.type) fail('ACTION_EVENT_ORDER', where, `"${e.contact}" ${e.type} twice in a row`);
        last.set(e.contact, e.type);
      }
    });

  for (const [k, list] of [['hands', a.requires.hands ?? []], ['contacts', a.requires.contacts ?? []]] as const) {
    for (const ref of list) {
      for (const side of rig.data.sides) {
        const r = resolve(ref, side);
        const ok = k === 'hands' ? bones.has(r) : contactNames.has(r);
        if (!ok) fail('ACTION_UNKNOWN_BONE', `action.requires.${k}`, `"${ref}" → "${r}" not in rig`);
      }
    }
  }
  const reasons: string[] = [];
  for (const c of rig.data.characters) {
    for (const side of usesActive(a) ? rig.data.sides : [undefined]) {
      const missing = capabilityGaps(rig, c.id, a, side);
      if (!missing.length) return a;
      reasons.push(c.id + '/' + (side ?? 'none') + ': ' + missing.join(', '));
    }
  }
  return fail('ACTION_UNSATISFIABLE', a.id, reasons.join(' | '));
}

export function usesActive(clip: ActionClip): boolean {
  return JSON.stringify(clip).includes('.@active');
}

/** All requirements must hold for this exact binding. Environment checks belong to validateFilm. */
export function capabilityGaps(rig: Rig, id: string, clip: ActionClip, side?: 'l' | 'r'): string[] {
  const c = rig.data.characters.find(x => x.id === id)!;
  const gaps = new Set<string>();
  if (!side && usesActive(clip)) return ['bind.active required'];
  const ref = (name: string) => side ? resolve(name, side) : name;
  for (const hand of clip.requires.hands ?? []) if (!c.skin[ref(hand)]) gaps.add('missing hand ' + ref(hand));
  for (const contact of clip.requires.contacts ?? []) if (!rig.data.contacts[ref(contact)]) gaps.add('missing contact ' + ref(contact));
  for (const ch of clip.channels) {
    if (ch.prop === 'view') for (const k of ch.keys) {
      if (!c.views?.includes(k.v)) gaps.add('missing view '+k.v+' in '+id);
    }
    if (ch.prop !== 'variant') continue;
    const bone = ref(ch.bone);
    const variants = ['default', ...Object.keys(c.skin[bone]?.variants ?? {}).sort()];
    for (const k of ch.keys) if (!variants.includes(k.v)) {
      gaps.add(`character "${id}" has no variant "${k.v}" for bone "${bone}", available: ${variants.join(', ')}`);
    }
  }
  return [...gaps];
}
