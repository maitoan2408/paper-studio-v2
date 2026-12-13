import { postureCandidates, type Posture } from '../motion/posture.ts';
import { svgOutlinePoints } from '../core/outline.ts';
import { segmentAt } from '../motion/props.ts';
import { checkViewSwitch } from '../audit/view-switch.ts';
/**
 * Film — tọa độ thế giới: px tại 1080p, y hướng LÊN, gốc ở giữa sàn; góc độ, dương = ngược chiều kim đồng hồ.
 * physics (M3 đợt 1): chỉ THẢ TỰ DO (drop) — xem src/physics/drop.ts. Đặt có kiểm soát (bind.place) và trao tay không
 * dùng physics; mọi kết hợp mơ hồ bị từ chối (PHYSICS_CONFLICT, PHYSICS_NOT_FREE…).
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { fail, parseWith, readJsonFile, StudioError } from '../core/errors.ts';
import { EASING_NAMES } from '../motion/easing.ts';
import { characterState, contactWorld } from '../motion/character.ts';
import { groundOf, rigLegLength, walkSegments } from '../motion/walk.ts';

import { checkHeldAboveSurface, checkPlacements, checkLiftClearance, checkProps, propTimeline } from '../motion/props.ts';
import { checkCarryLoads, checkCarryObstacles } from '../motion/load.ts';
import { usesActive, capabilityGaps, validateAction, type ActionClip } from './action.ts';
import { checkPickups, dropBake, disposeWorld } from '../physics/drop.ts';
import { interactionBake, interactionWorld, isInteractionSpecValid, isRagdollFrame } from '../physics/interact.ts';
import { checkFallingProps } from '../physics/hits.ts';
import { cameraAt, projectAt } from '../scene/sample.ts';
import { AnchorName, loadArtPack, type ArtPack, type Asset } from './art-pack.ts';
import { BoneId, validateRig, type Rig } from './rig.ts';
import { Finite, Id, Semver, Sha256, firstDuplicate } from './common.ts';
import { convexHull, polygonArea } from '../core/hull.ts';
import { svgFilledElements } from '../core/outline.ts';

export const MAX_FRAMES = 24 * 600;
const Frame = z.number().int().min(0);
const Depth = z.number().finite().min(0).max(1000);
const Ease = z.enum(EASING_NAMES);

const Shadow = z
  .object({ dx: Finite, dy: Finite, blur: z.number().finite().min(0).max(100), opacity: z.number().finite().min(0).max(1) })
  .strict();

const Layer = z
  .object({ id: Id, asset: Id, x: Finite, y: Finite, scale: z.number().finite().positive(), rotation: Finite, depth: Depth, shadow: Shadow.optional() })
  .strict();
/**
 * Mặt đỡ: phẳng `{y, x0, x1}`, hoặc thêm `arch` — cầu cong cứng trên [from, to] (độ cao y + rise·sin(π·t), rời rạc
 * thành đường gấp khúc dùng chung cho chân, collider và hình vẽ: src/core/terrain.ts). Mặt cong phải có `friction` (hệ số
 * bám cho bước chân: dốc tối đa đi được = atan(friction)). `look` (tùy chọn) vẽ mặt từ cùng đường gấp khúc: dải dày
 * `thickness` px thế giới, màu `fill`, ở `depth`.
 */
const HexColor = z.string().regex(/^#[0-9a-f]{6}$/);

const Surface = z
  .object({
    id: Id, y: Finite, x0: Finite, x1: Finite,
    arch: z.object({ from: Finite, to: Finite, rise: Finite }).strict().optional(),
    friction: z.number().finite().positive().max(10).optional(),
    /** Mặt phẳng tương tác vật lý (mặc định 'main'): hai đối tượng khác mặt phẳng không va chạm nhau. */
    plane: Id.optional(),
    look: z.object({ fill: HexColor, thickness: z.number().finite().positive().max(1000), depth: Depth }).strict().optional(),
  })
  .strict();

/** Vật cản tĩnh (trần, tường, bục chắn) dùng chung cho quét nhảy (Đợt 3) và va chạm Rapier (Đợt 4–5). */
const Obstacle = z
  .object({
    id: Id,
    x0: Finite,
    x1: Finite,
    y0: Finite,
    y1: Finite,
    plane: Id.optional(),
    look: z.object({ fill: HexColor, depth: Depth }).strict().optional(),
  })
  .strict();
export type ObstacleSpec = z.output<typeof Obstacle>;

/** Bóng tiếp xúc động dưới chân nhân vật / đạo cụ trên mặt đỡ, co và mờ theo độ cao bay. */
const ContactShadows = z
  .object({
    fill: HexColor.optional(),
    opacity: z.number().finite().min(0.02).max(0.9).optional(),
    radiusScale: z.number().finite().positive().max(3).optional(),
  })
  .strict();

const Prop = z
  .object({
    id: Id, asset: Id, x: Finite, y: Finite, scale: z.number().finite().positive(), rotation: Finite, depth: Depth,
    on: Id.optional(), shadow: Shadow.optional(),
    /** Khối lượng đạo cụ (kg, tùy chọn): điều khiển đối trọng tư thế, giới hạn mang 1/2 tay (Đợt 4) và đẩy/kéo (Đợt 5). */
    massKg: z.number().finite().positive().max(1000).optional(),
    /** Dùng đường bao nét vẽ SVG thật thay khung hộp art (khử khoảng hở lề SVG khi đặt & rơi). */
    outlineCollider: z.boolean().optional(),
    /** Ghi đè danh sách chỉ số phần tử `<path>` tô kín chịu lực cho riêng đạo cụ này (mặc định: theo asset hoặc path lớn nhất). */
    bodyPaths: z.array(z.number().int().min(0)).min(1).max(64).optional(),
  })
  .strict();
/**
 * Thả tự do (M3): mục timeline `release` phải chứa sự kiện release của NGƯỜI CẦM CUỐI CÙNG và không có bind.place.
 * Đơn vị: gravity m/s², pxPerMeter = px thế giới mỗi mét (tỷ lệ của cảnh), density kg/m² (2D), friction/restitution
 * không thứ nguyên (Rapier). Va chạm đợt 1: chỉ mặt đỡ `onto` (khối tĩnh trên [x0, x1], mặt trên tại y của mặt đỡ).
 */
/**
 * Hình va chạm của đạo cụ khi rơi (M3). Mặc định (bỏ trống) = `box`: khung art × scale (hoặc `outline` nếu prop.outlineCollider).
 * `hull`: bao lồi của các điểm trong TỌA ĐỘ ART (px, gốc trên-trái, y xuống — như anchors), × scale của đạo cụ.
 * `outline`: tự động lấy bao lồi từ nét vẽ SVG thật của asset (src/core/outline.ts).
 */
const Collider = z.union([
  z.object({ type: z.literal('box') }).strict(),
  z.object({ type: z.literal('outline') }).strict(),
  z.object({ type: z.literal('hull'), points: z.array(z.tuple([Finite, Finite])).min(3).max(64) }).strict(),
]);
export type ColliderSpec = z.output<typeof Collider>;
/** Diện tích bao lồi của các điểm 2D (bao lồi dùng chung với phép kiểm va chạm — src/core/hull.ts). */
export function convexHullArea(points: readonly (readonly [number, number])[]): number {
  return polygonArea(convexHull(points));
}
const Drop = z
  .object({
    id: Id,
    prop: Id,
    release: z.number().int().min(0),
    onto: Id,
    world: z.object({ gravity: z.number().finite().positive().max(100), pxPerMeter: z.number().finite().positive().max(10000) }).strict(),
    body: z
      .object({
        massKg: z.number().finite().positive().max(500).optional(),
        density: z.number().finite().positive().optional(),
        friction: z.number().finite().min(0).max(2),
        restitution: z.number().finite().min(0).max(1),
        collider: Collider.optional(),
      })
      .strict(),
  })
  .strict();
export type DropSpec = z.output<typeof Drop>;
const Character = z
  .object({ id: Id, pack: Id, rig: Id, character: Id, view: Id.optional(), x: Finite, scale: z.number().finite().positive().max(10), depth: Depth, facing: z.enum(['left', 'right']), on: Id })
  .strict();
const CameraKey = z.object({ frame: Frame, x: Finite, y: Finite, zoom: z.number().finite().positive().max(20), ease: Ease.optional() }).strict();
const TimelineItem = z
  .object({
    character: Id, clip: Id, start: Frame, durationFrames: z.number().int().min(1),
    bind: z
      .object({
        active: z.enum(['l', 'r']).optional(),
        roles: z.record(Id, Id).optional(),
        /** Điểm thế giới cho kênh reach {point}. */
        points: z.record(Id, z.union([z.object({ x: Finite, y: Finite }).strict(), z.object({ use: Id }).strict()])).optional(),
        /** Nơi đặt đạo cụ khi thả mà không còn ai cầm. */
        place: z.object({ surface: Id, x: Finite }).strict().optional(),
      })
      .strict(),
    blendIn: z.number().int().min(0).optional(),
    blendOut: z.number().int().min(0).optional(),
    /** Lớp cộng dồn: chồng clip chỉ bị cấm trong cùng lớp. */
    layer: z.number().int().min(0).max(7).optional(),
    /** Số lần lặp clip trong durationFrames. */
    repeat: z.number().int().min(1).max(100).optional(),
  })
  .strict();

/** Điểm tương tác giải theo neo + ràng buộc (src/motion/interaction.ts). */
const PointSpec = z
  .object({
    anchors: z
      .array(
        z.union([
          z.object({ character: Id, bone: BoneId, anchor: AnchorName, weight: z.number().finite().positive().optional() }).strict(),
          z.object({ prop: Id, anchor: AnchorName, weight: z.number().finite().positive().optional() }).strict(),
        ]),
      )
      .min(1),
    reach: z.array(z.object({ character: Id, contact: AnchorName, bend: z.enum(['rig', 'flip']).optional() }).strict()).min(1),
    clearance: z.array(z.object({ prop: Id, anchor: AnchorName }).strict()).optional(),
    frame: Frame.optional(),
  })
  .strict();

/** Quay tại chỗ: hướng tuyệt đối hoặc về phía nhân vật/đạo cụ (tính tại frame bắt đầu). */
const Turn = z
  .object({
    character: Id,
    start: Frame,
    durationFrames: z.number().int().min(2).optional(),
    face: z.union([z.enum(['left', 'right']), z.object({ character: Id }).strict(), z.object({ prop: Id }).strict()]),
  })
  .strict();

const WorldSpec = z
  .object({ gravity: z.number().finite().positive().max(100), pxPerMeter: z.number().finite().positive().max(10000) })
  .strict();

const Walk = z
  .object({
    character: Id,
    start: Frame,
    durationFrames: z.number().int().min(2).optional(),
    toX: Finite,
    /** Tốc độ hành trình mong muốn dọc mặt đỡ (px thế giới/giây). Khi có `speed`, bật động lực học Đi → Chạy → Hãm. */
    speed: z.number().finite().positive().max(20000).optional(),
  })
  .strict();

/** Nhảy đạn đạo qua khe / bậc (M3 mở rộng đợt 3) — cùng chuỗi locomotion với walks & turns. */
const Jump = z
  .object({
    character: Id,
    start: Frame,
    toSurface: Id,
    toX: Finite,
    /** Khoảng cao đỉnh bay trên max(y0, y1) (px thế giới, tùy chọn). */
    apexClearance: z.number().finite().positive().max(2000).optional(),
    /** strict (mặc định): đích bắt buộc phải đáp vững; allowEdgeFall: cho phép chạm mép mất trụ và rơi xuống fallOnto. */
    mode: z.enum(['strict', 'allowEdgeFall']).optional(),
    fallOnto: Id.optional(),
  })
  .strict();
export type JumpSpec = z.output<typeof Jump>;

/** Tương tác vật lý hai chiều: đẩy/kéo đạo cụ trên mặt đỡ có ma sát & tường chắn (M3 mở rộng đợt 5). */
const PushPullInteraction = z
  .object({
    type: z.enum(['push', 'pull']),
    id: Id,
    character: Id,
    prop: Id,
    start: Frame,
    durationFrames: z.number().int().min(4).max(MAX_FRAMES),
    /** Lực tác dụng (N); phải ≤ rig.balance.maxPushForceN × strength (fail closed INTERACTION_OVERFORCE). */
    forceN: z.number().finite().positive().max(10000),
    direction: z.union([z.literal(1), z.literal(-1)]).optional(),
    hand: z.enum(['l', 'r', 'both']).optional(),
    propFriction: z.number().finite().min(0.01).max(2).optional(),
    /** Anchor của asset đạo cụ làm điểm tay bám (tùy chọn). Mặc định: điểm trên đường bao nét SVG thật, phía đối diện nhân
     * vật, ở độ cao với tới được gần tâm vật nhất (src/physics/interact.ts). */
    contactAnchor: AnchorName.optional(),
    /** Vị trí/hướng THẬT của nhân vật khi tương tác trả quyền điều khiển (controlEnd = hết lực + 12 frame nhả tay), làm
     * điểm bắt đầu cho walks/turns/jumps sau đó. Compiler ghi từ mô phỏng; validator đối chiếu (INTERACTION_HANDOVER_*).
     * Không có và không có di chuyển nào sau ⇒ nhân vật đứng yên ở vị trí đã dịch tới hết phim. */
    handover: z.object({ x: Finite, facing: z.enum(['left', 'right']) }).strict().optional(),
  })
  .strict();

/** Tương tác va chạm đạo cụ bay vào nhân vật: lướt qua lớp khác / trụ vững / bước bù / ngã đa đoạn Rapier (M3 mở rộng đợt 5). */
const ImpactInteraction = z
  .object({
    type: z.literal('impact'),
    id: Id,
    prop: Id,
    target: Id,
    launchFrame: Frame,
    velocity: z.tuple([Finite, Finite]),
    angularVel: Finite.optional(),
    plane: Id.optional(),
    onto: Id,
    body: z
      .object({
        massKg: z.number().finite().positive().max(500).optional(),
        density: z.number().finite().positive().max(100).optional(),
        friction: z.number().finite().min(0).max(2),
        restitution: z.number().finite().min(0).max(1),
        collider: Collider.optional(),
      })
      .strict(),
    /** Chỉ khi khai báo true mới cho phép vật phóng trượt mục tiêu (hit=false); mặc định fail-closed với IMPACT_TARGET_MISSED. */
    allowMiss: z.boolean().optional(),
    /** Vị trí/hướng và frame trả quyền điều khiển sau phản ứng trụ vững / bước bù (brace/recover) cho chuỗi locomotion kế tiếp. */
    handover: z.object({ frame: Frame, x: Finite, facing: z.enum(['left', 'right']) }).strict().optional(),
  })
  .strict();

const Interaction = z.discriminatedUnion('type', [PushPullInteraction, ImpactInteraction]);
export type PushPullSpec = z.output<typeof PushPullInteraction>;
export type ImpactSpec = z.output<typeof ImpactInteraction>;
export type InteractionSpec = z.output<typeof Interaction>;

export const FilmSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: Id,
    output: z.object({ width: z.literal(1920), height: z.literal(1080), fps: z.literal(24), durationFrames: z.number().int().min(1).max(MAX_FRAMES) }).strict(),
    packs: z.array(z.object({ id: Id, version: Semver, manifestSha256: Sha256 }).strict()).min(1),
    world: WorldSpec.optional(),
    stage: z
      .object({
        layers: z.array(Layer),
        surfaces: z.array(Surface),
        obstacles: z.array(Obstacle).optional(),
        contactShadows: ContactShadows.optional(),
      })
      .strict(),
    props: z.array(Prop),
    characters: z.array(Character),
    camera: z.object({ keys: z.array(CameraKey).min(1) }).strict(),
    timeline: z.array(TimelineItem),
    walks: z.array(Walk),
    turns: z.array(Turn).optional(),
    jumps: z.array(Jump).optional(),
    interactions: z.array(Interaction).optional(),
    points: z.record(Id, PointSpec).optional(),
    physics: z.array(Drop),
  })
  .strict();

export type FilmData = z.output<typeof FilmSchema>;
type ReachKey = Extract<ActionClip['channels'][number],{prop:'reach'}>['keys'];
type ReachChoice = Posture & { direction: number; keys: ReachKey[] };
export interface Film {
  postures?: ReadonlyMap<number, ReachChoice>;
  data: FilmData;
  /** Asset đã phân giải (id → asset) cho layers và props. */
  assets: ReadonlyMap<string, Asset & { packId: string }>;
  packs: ReadonlyMap<string, ArtPack>;
  /** packId → rig của pack (nếu pack có rig.json). */
  rigs: ReadonlyMap<string, Rig>;
  /** packId → (clipId → clip). */
  clips: ReadonlyMap<string, ReadonlyMap<string, ActionClip>>;
}

/** Nạp rig.json và actions/*.json của một pack (nếu có). */
export function loadPackMotion(pack: ArtPack): { rig?: Rig; clips: Map<string, ActionClip> } {
  const rigFile = join(pack.dir, 'rig.json');
  const actionsDir = join(pack.dir, 'actions');
  const clips = new Map<string, ActionClip>();
  const files = existsSync(actionsDir) ? readdirSync(actionsDir).filter((f) => f.endsWith('.json')).sort() : [];
  if (!existsSync(rigFile)) {
    if (files.length > 0) fail('RIG_SCHEMA', rigFile, 'pack has actions but no rig.json');
    return { clips };
  }
  const rig = validateRig(readJsonFile(rigFile), pack);
  for (const f of files) {
    const clip = validateAction(readJsonFile(join(actionsDir, f)), rig);
    if (`${clip.id}.json` !== f) fail('ACTION_SCHEMA', join(actionsDir, f), `clip id "${clip.id}" must equal file name`);
    clips.set(clip.id, clip);
  }
  return { rig, clips };
}

/** Đọc film và nạp các art pack nó tham chiếu từ `assetsRoot/<packId>`. */
export function loadFilm(file: string, assetsRoot: string): Film {
  const raw = readJsonFile(file);
  const ids = parseWith(z.object({ packs: z.array(z.object({ id: Id }).loose()) }).loose(), raw, 'FILM_SCHEMA', 'film');
  const packs = new Map<string, ArtPack>();
  for (const p of ids.packs) {
    try {
      packs.set(p.id, loadArtPack(join(assetsRoot, p.id)));
    } catch (e) {
      if ((e as { code?: string }).code === 'JSON_FILE_MISSING') fail('FILM_PACK_NOT_FOUND', `film.packs.${p.id}`, `no pack at ${join(assetsRoot, p.id)}`);
      throw e;
    }
  }
  const rigs = new Map<string, Rig>();
  const clips = new Map<string, Map<string, ActionClip>>();
  for (const [id, pack] of packs) {
    const m = loadPackMotion(pack);
    if (m.rig) rigs.set(id, m.rig);
    clips.set(id, m.clips);
  }
  return validateFilm(raw, packs, rigs, clips);
}

export function validateFilm(
  raw: unknown,
  packs: ReadonlyMap<string, ArtPack>,
  rigs: ReadonlyMap<string, Rig> = new Map(),
  clips: ReadonlyMap<string, ReadonlyMap<string, ActionClip>> = new Map(),
): Film {
  const f = parseWith(FilmSchema, raw, 'FILM_SCHEMA', 'film');
  const N = f.output.durationFrames;

  const dup = firstDuplicate([
    ...f.stage.layers.map((x) => x.id),
    ...f.stage.surfaces.map((x) => x.id),
    ...(f.stage.obstacles ?? []).map((x) => x.id),
    ...f.props.map((x) => x.id),
    ...f.characters.map((x) => x.id),
  ]);
  if (dup) fail('FILM_DUP_ID', 'film', `id "${dup}" is used more than once`);
  const dupPack = firstDuplicate(f.packs.map((p) => p.id));
  if (dupPack) fail('FILM_DUP_ID', 'film.packs', `pack "${dupPack}" listed twice`);

  // Pack: đúng version, đúng hash.
  const assets = new Map<string, Asset & { packId: string }>();
  const owner = new Map<string, string[]>();
  for (const ref of f.packs) {
    const p = packs.get(ref.id);
    if (!p) fail('FILM_PACK_NOT_FOUND', `film.packs.${ref.id}`, 'pack not loaded');
    if (p.version !== ref.version) fail('FILM_PACK_NOT_FOUND', `film.packs.${ref.id}`, `film wants ${ref.version}, pack is ${p.version}`);
    if (p.manifestSha256 !== ref.manifestSha256) {
      fail('FILM_PACK_HASH', `film.packs.${ref.id}`, `manifest sha256 is ${p.manifestSha256}, film pins ${ref.manifestSha256}`);
    }
    for (const a of p.assets.values()) owner.set(a.id, [...(owner.get(a.id) ?? []), p.id]);
    for (const a of p.assets.values()) assets.set(a.id, { ...a, packId: p.id });
  }
  const needAsset = (id: string, where: string) => {
    const o = owner.get(id);
    if (!o) fail('FILM_UNKNOWN_REF', where, `asset "${id}" not in any listed pack`);
    if (o.length > 1) fail('FILM_UNKNOWN_REF', where, `asset "${id}" is ambiguous (packs: ${o.join(', ')})`);
  };
  f.stage.layers.forEach((l, i) => needAsset(l.asset, `film.stage.layers[${i}].asset`));
  f.props.forEach((p, i) => needAsset(p.asset, `film.props[${i}].asset`));

  const surfaces = new Map(f.stage.surfaces.map((s) => [s.id, s]));
  f.stage.surfaces.forEach((s, i) => {
    if (!(s.x0 < s.x1)) fail('FILM_SCHEMA', `film.stage.surfaces[${i}]`, `x0 ${s.x0} must be < x1 ${s.x1}`);
    if (s.arch) {
      const a = s.arch;
      if (!(s.x0 <= a.from && a.from < a.to && a.to <= s.x1)) fail('FILM_SCHEMA', `film.stage.surfaces[${i}].arch`, `need x0 ≤ from < to ≤ x1 (got ${a.from}, ${a.to} on [${s.x0}, ${s.x1}])`);
      if (a.rise === 0) fail('FILM_SCHEMA', `film.stage.surfaces[${i}].arch.rise`, 'rise 0 is a flat surface; omit arch');
      if (s.friction === undefined) fail('FILM_SCHEMA', `film.stage.surfaces[${i}].friction`, 'a curved surface needs friction (walkable slope limit = atan(friction))');
    }
  });
  (f.stage.obstacles ?? []).forEach((o, i) => {
    if (!(o.x0 < o.x1)) fail('FILM_SCHEMA', `film.stage.obstacles[${i}]`, `x0 ${o.x0} must be < x1 ${o.x1}`);
    if (!(o.y0 < o.y1)) fail('FILM_SCHEMA', `film.stage.obstacles[${i}]`, `y0 ${o.y0} must be < y1 ${o.y1}`);
  });
  f.props.forEach((p, i) => {
    if (p.bodyPaths) {
      const dupIdx = firstDuplicate(p.bodyPaths.map(String));
      if (dupIdx) fail('FILM_SCHEMA', `film.props[${i}].bodyPaths`, `duplicate path index ${dupIdx}`);
      const a = assets.get(p.asset)!;
      const filledCount = svgFilledElements(a.absPath).length;
      const outIdx = p.bodyPaths.find((idx) => idx >= filledCount);
      if (outIdx !== undefined) {
        fail('PROP_BODY_PATH_RANGE', `film.props[${i}](${p.id}).bodyPaths`, `index ${outIdx} out of range for ${filledCount} filled <path> element(s) in asset "${a.id}" (${a.file})`);
      }
    }
    if (p.on === undefined) return;
    const s = surfaces.get(p.on);
    if (!s) fail('FILM_UNKNOWN_REF', `film.props[${i}].on`, `surface "${p.on}" does not exist`);
    if (s.arch) fail('FILM_UNSUPPORTED', `film.props[${i}].on`, `props resting on the curved surface "${s.id}" are not supported yet (bridge batch 1 covers walking and drops)`);
    if (p.y !== s.y || p.x < s.x0 || p.x > s.x1) {
      fail('FILM_NOT_ON_SURFACE', `film.props[${i}]`, `pivot (${p.x}, ${p.y}) is not on surface "${s.id}" (y=${s.y}, x∈[${s.x0}, ${s.x1}])`);
    }
  });

  // Camera: key đầu ở frame 0, tăng nghiêm ngặt, trong thời lượng; ease trên mọi key trừ key cuối.
  const keys = f.camera.keys;
  keys.forEach((k, i) => {
    const where = `film.camera.keys[${i}]`;
    if (i === 0 && k.frame !== 0) fail('FILM_FRAME_RANGE', where, 'first camera key must be at frame 0');
    if (i > 0 && !(k.frame > keys[i - 1]!.frame)) fail('FILM_FRAME_RANGE', where, `frame ${k.frame} must be > previous`);
    if (k.frame >= N) fail('FILM_FRAME_RANGE', where, `frame ${k.frame} >= durationFrames ${N}`);
    if (i < keys.length - 1 && k.ease === undefined) fail('FILM_SCHEMA', `${where}.ease`, 'ease is required on every key except the last');
  });

  // Nhân vật: pack có trong film, rig + nhân vật tồn tại, đứng trên mặt đỡ có thật.
  f.characters.forEach((c, i) => {
    const where = `film.characters[${i}]`;
    if (!f.packs.some((p) => p.id === c.pack)) fail('FILM_UNKNOWN_REF', `${where}.pack`, `pack "${c.pack}" not listed in film.packs`);
    const rig = rigs.get(c.pack);
    if (!rig || rig.data.id !== c.rig) fail('FILM_UNKNOWN_REF', `${where}.rig`, `rig "${c.rig}" not in pack ${c.pack}`);
    if (!rig.characters.has(c.character)) fail('FILM_UNKNOWN_REF', `${where}.character`, `character "${c.character}" not in rig ${c.rig}`);
    if (c.view && !rig.data.views?.list[c.view]) fail('RIG_VIEW_UNKNOWN',where,c.view);
    if (c.view && !rig.data.characters.find(d => d.id === c.character)!.views?.includes(c.view))
      fail('ACTION_CAPABILITY_MISSING',where,c.character + ' needs view ' + c.view);
    const s = surfaces.get(c.on);
    if (!s) fail('FILM_UNKNOWN_REF', `${where}.on`, `surface "${c.on}" does not exist`);
    if (c.x < s.x0 || c.x > s.x1) fail('FILM_NOT_ON_SURFACE', where, `x=${c.x} outside surface "${s.id}" [${s.x0}, ${s.x1}]`);
  });
  const chars = new Map(f.characters.map((c) => [c.id, c]));
  const props = new Map(f.props.map((p) => [p.id, p]));
  f.timeline.forEach((t, i) => {
    const where = `film.timeline[${i}]`;
    const c = chars.get(t.character);
    if (!c) fail('FILM_UNKNOWN_REF', `${where}.character`, `character "${t.character}" does not exist`);
    const clip = clips.get(c.pack)?.get(t.clip);
    if (!clip) fail('FILM_UNKNOWN_REF', `${where}.clip`, `clip "${t.clip}" not in pack ${c.pack}`);
    if (clip.rig !== c.rig) fail('FILM_UNKNOWN_REF', `${where}.clip`, `clip rig "${clip.rig}" != character rig "${c.rig}"`);
    const needsSide = usesActive(clip);
    if (needsSide && !t.bind.active) fail('ACTION_PRECONDITION', `${where}.bind.active`, `clip "${t.clip}" needs a hand (l|r)`);
    const gaps = capabilityGaps(rigs.get(c.pack)!, c.character, clip, t.bind.active);
    if (gaps.length) fail('ACTION_CAPABILITY_MISSING', where + ' (' + t.clip + ')', gaps.join(', '));
    for (const need of clip.requires.props ?? []) {
      const propId = t.bind.roles?.[need.role];
      const p = propId === undefined ? undefined : props.get(propId);
      if (!p) fail('ACTION_PRECONDITION', `${where}.bind.roles.${need.role}`, `clip "${t.clip}" needs a prop for role "${need.role}"`);
      const a = assets.get(p.asset)!;
      for (const anchor of need.anchors) {
        if (!a.anchors[anchor]) fail('ACTION_PRECONDITION', `${where}.bind.roles.${need.role}`, `prop "${p.id}" (${a.id}) lacks anchor "${anchor}"`);
      }
    }
  });

  // Đi bộ / chạy: nhân vật có thật, trong thời lượng, không chồng nhau, điểm đến nằm trên mặt đỡ của nhân vật.
  const walkBy = new Map<string, { start: number; end: number; i: number }[]>();
  const hasJumps = (f.jumps?.length ?? 0) > 0;
  f.walks.forEach((w, i) => {
    const where = `film.walks[${i}]`;
    const c = chars.get(w.character);
    if (!c) fail('FILM_UNKNOWN_REF', `${where}.character`, `character "${w.character}" does not exist`);
    if (w.durationFrames === undefined && w.speed === undefined) {
      fail('FILM_SCHEMA', `${where}.durationFrames`, 'durationFrames is required unless speed is set');
    }
    if (w.durationFrames !== undefined && w.start + w.durationFrames > N) {
      fail('FILM_FRAME_RANGE', where, `ends at ${w.start + w.durationFrames} > durationFrames ${N}`);
    }
    if (!hasJumps) {
      const s = surfaces.get(c.on)!;
      if (w.toX < s.x0 || w.toX > s.x1) fail('FILM_NOT_ON_SURFACE', `${where}.toX`, `${w.toX} outside surface "${s.id}" [${s.x0}, ${s.x1}]`);
    }
    if (w.durationFrames !== undefined) {
      walkBy.set(w.character, [...(walkBy.get(w.character) ?? []), { start: w.start, end: w.start + w.durationFrames, i }]);
    }
  });

  // Nhảy đạn đạo (M3 mở rộng đợt 3): tham chiếu hợp lệ; kiểm khả năng/vật cản/chồng lấn trong checkFilm qua walkSegments.
  (f.jumps ?? []).forEach((j, k) => {
    const where = `film.jumps[${k}]`;
    if (!chars.has(j.character)) fail('FILM_UNKNOWN_REF', `${where}.character`, `character "${j.character}" does not exist`);
    const s = surfaces.get(j.toSurface);
    if (!s) fail('FILM_UNKNOWN_REF', `${where}.toSurface`, `surface "${j.toSurface}" does not exist`);
    if (j.fallOnto !== undefined && !surfaces.has(j.fallOnto)) {
      fail('FILM_UNKNOWN_REF', `${where}.fallOnto`, `surface "${j.fallOnto}" does not exist`);
    }
    if (j.mode === 'allowEdgeFall' && !j.fallOnto) {
      fail('FILM_SCHEMA', `${where}.fallOnto`, 'mode "allowEdgeFall" requires fallOnto surface');
    }
    if ((j.mode ?? 'strict') === 'strict' && (j.toX < s.x0 || j.toX > s.x1)) {
      fail('FILM_NOT_ON_SURFACE', `${where}.toX`, `${j.toX} outside target surface "${s.id}" [${s.x0}, ${s.x1}]`);
    }
    if (j.start >= N) fail('FILM_FRAME_RANGE', where, `start ${j.start} >= durationFrames ${N}`);
  });

  // Quay tại chỗ: cùng chuỗi locomotion với đi bộ — không chồng nhau trên cùng nhân vật.
  (f.turns ?? []).forEach((t, k) => {
    const where = `film.turns[${k}]`;
    if (!chars.has(t.character)) fail('FILM_UNKNOWN_REF', `${where}.character`, `character "${t.character}" does not exist`);
    if (typeof t.face === 'object' && ('character' in t.face ? !chars.has(t.face.character) : !props.has(t.face.prop))) {
      fail('FILM_UNKNOWN_REF', `${where}.face`, 'face target does not exist');
    }
    const c = chars.get(t.character)!;
    const dur = t.durationFrames ?? rigs.get(c.pack)?.data.gait?.turnFrames;
    if (dur === undefined) fail('ACTION_PRECONDITION', where, `rig of "${t.character}" has no gait; set durationFrames`);
    if (t.start + dur > N) fail('FILM_FRAME_RANGE', where, `ends at ${t.start + dur} > durationFrames ${N}`);
    walkBy.set(t.character, [...(walkBy.get(t.character) ?? []), { start: t.start, end: t.start + dur, i: 1000 + k }]);
  });
  for (const list of walkBy.values()) {
    list.sort((a, b) => a.start - b.start);
    for (let j = 1; j < list.length; j++) {
      const name = (i: number) => (i >= 1000 ? `turns[${i - 1000}]` : `walks[${i}]`);
      if (list[j]!.start < list[j - 1]!.end) fail('FILM_TIMELINE_OVERLAP', `film.${name(list[j]!.i)}`, `overlaps ${name(list[j - 1]!.i)}`);
    }
  }

  // Điểm tương tác: tham chiếu `use` và đặc tả phải trỏ tới thứ có thật (giải chi tiết khi lấy mẫu).
  const pointIds = new Set(Object.keys(f.points ?? {}));
  f.timeline.forEach((t, i) => {
    for (const [name, p] of Object.entries(t.bind.points ?? {})) {
      if ('use' in p && !pointIds.has(p.use)) fail('FILM_UNKNOWN_REF', `film.timeline[${i}].bind.points.${name}`, `interaction point "${p.use}" is not defined in film.points`);
    }
  });
  for (const [id, sp] of Object.entries(f.points ?? {})) {
    for (const a of sp.anchors) {
      if ('character' in a ? !chars.has(a.character) : !props.has(a.prop)) fail('FILM_UNKNOWN_REF', `film.points.${id}.anchors`, `unknown ${'character' in a ? `character "${a.character}"` : `prop "${a.prop}"`}`);
    }
    for (const r of sp.reach) if (!chars.has(r.character)) fail('FILM_UNKNOWN_REF', `film.points.${id}.reach`, `unknown character "${r.character}"`);
    for (const c of sp.clearance ?? []) if (!props.has(c.prop)) fail('FILM_UNKNOWN_REF', `film.points.${id}.clearance`, `unknown prop "${c.prop}"`);
    if (sp.frame !== undefined && sp.frame >= N) fail('FILM_FRAME_RANGE', `film.points.${id}.frame`, `${sp.frame} >= durationFrames ${N}`);
  }

  // Timeline: kiểm thời gian; chồng clip chỉ bị cấm trong cùng (nhân vật, lớp).
  const byChar = new Map<string, { start: number; end: number; i: number }[]>();
  f.timeline.forEach((t, i) => {
    const end = t.start + t.durationFrames;
    if (end > N) fail('FILM_FRAME_RANGE', `film.timeline[${i}]`, `ends at ${end} > durationFrames ${N}`);
    if ((t.blendIn ?? 0) > t.durationFrames) fail('FILM_FRAME_RANGE', `film.timeline[${i}].blendIn`, 'longer than the clip');
    const key = `${t.character}#${t.layer ?? 0}`;
    byChar.set(key, [...(byChar.get(key) ?? []), { start: t.start, end, i }]);
  });
  for (const list of byChar.values()) {
    list.sort((a, b) => a.start - b.start);
    for (let j = 1; j < list.length; j++) {
      const prev = list[j - 1]!;
      const cur = list[j]!;
      const blend = f.timeline[cur.i]!.blendIn ?? 0;
      if (cur.start < prev.end - blend) fail('FILM_TIMELINE_OVERLAP', `film.timeline[${cur.i}]`, `overlaps timeline[${prev.i}] by more than blendIn ${blend}`);
    }
  }

  // Thả tự do: tham chiếu hợp lệ, không trùng, không lẫn với đặt có kiểm soát (phần "người cầm cuối" kiểm trong propTimeline).
  const dropIds = firstDuplicate(f.physics.map((d) => d.id));
  if (dropIds) fail('FILM_DUP_ID', 'film.physics', `drop id "${dropIds}" is used more than once`);
  const dropItems = firstDuplicate(f.physics.map((d) => String(d.release)));
  if (dropItems) fail('PHYSICS_CONFLICT', 'film.physics', `timeline[${dropItems}] is referenced by two drops`);
  // Mọi drop chung MỘT thế giới Rapier (src/physics/drop.ts simulateWorld) ⇒ chung trọng lực và tỷ lệ px/m (kể cả film.world).
  f.physics.forEach((d, i) => {
    const w0 = f.world ?? f.physics[0]!.world;
    if (d.world.gravity !== w0.gravity || d.world.pxPerMeter !== w0.pxPerMeter) {
      fail('PHYSICS_CONFLICT', `film.physics[${i}].world`, `all drops share one world: gravity ${d.world.gravity} / pxPerMeter ${d.world.pxPerMeter} differ from ${f.world ? 'film.world' : 'film.physics[0]'} (${w0.gravity} / ${w0.pxPerMeter})`);
    }
  });
  f.physics.forEach((d, i) => {
    const where = `film.physics[${i}]`;
    if (!props.has(d.prop)) fail('FILM_UNKNOWN_REF', `${where}.prop`, `prop "${d.prop}" does not exist`);
    if (!surfaces.has(d.onto)) fail('FILM_UNKNOWN_REF', `${where}.onto`, `surface "${d.onto}" does not exist`);
    const it = f.timeline[d.release];
    if (!it) fail('FILM_UNKNOWN_REF', `${where}.release`, `timeline[${d.release}] does not exist`);
    const c = f.characters.find((x) => x.id === it.character)!;
    const clip = clips.get(c.pack)?.get(it.clip);
    if (!clip || !clip.events.some((e) => e.type === 'release')) fail('PHYSICS_NO_RELEASE', `${where}.release`, `timeline[${d.release}] (${it.clip}) has no release event`);
    if (it.bind.place) fail('PHYSICS_CONFLICT', `${where}.release`, `timeline[${d.release}] (${it.clip}) is a controlled place (bind.place); a drop must not set it`);
    const col = d.body.collider;
    if (col?.type === 'hull') {
      const a = assets.get(f.props.find((x) => x.id === d.prop)!.asset)!;
      col.points.forEach(([x, y], k) => {
        if (x < 0 || x > a.width || y < 0 || y > a.height) fail('PHYSICS_COLLIDER', `${where}.body.collider.points[${k}]`, `(${x}, ${y}) is outside the art frame ${a.width}×${a.height} of "${a.id}"`);
      });
      // Bao suy biến (thẳng hàng/trùng điểm) phải bị chặn TẠI ĐÂY: Rapier 0.21 không trả null như tài liệu mà panic trong
      // WASM ("unreachable"). Diện tích bao lồi (chuỗi đơn điệu Andrew) phải ≥ 1 px² art.
      const area = convexHullArea(col.points);
      if (area < 1) fail('PHYSICS_COLLIDER', `${where}.body.collider`, `hull of ${col.points.length} points has area ${area.toFixed(3)} px² (collinear or repeated points)`);
    }
  });

  // Tương tác vật lý hai chiều (M3 mở rộng đợt 5): id duy nhất, tham chiếu nhân vật/đạo cụ/mặt đỡ tồn tại, khung frame hợp lệ.
  const interList = f.interactions ?? [];
  const dupInter = firstDuplicate(interList.map((x) => x.id));
  if (dupInter) fail('FILM_DUP_ID', 'film.interactions', `interaction id "${dupInter}" is used more than once`);
  interList.forEach((it, i) => {
    const where = `film.interactions[${i}](${it.id})`;
    if (!props.has(it.prop)) fail('FILM_UNKNOWN_REF', `${where}.prop`, `prop "${it.prop}" does not exist`);
    const charId = it.type === 'impact' ? it.target : it.character;
    if (!chars.has(charId)) fail('FILM_UNKNOWN_REF', `${where}.${it.type === 'impact' ? 'target' : 'character'}`, `character "${charId}" does not exist`);
    if (it.type === 'impact' && !surfaces.has(it.onto)) fail('FILM_UNKNOWN_REF', `${where}.onto`, `surface "${it.onto}" does not exist`);
    if (it.type === 'impact' && it.body.collider?.type === 'hull') {
      const col = it.body.collider;
      const a = assets.get(f.props.find((x) => x.id === it.prop)!.asset)!;
      col.points.forEach(([x, y], k) => {
        if (x < 0 || x > a.width || y < 0 || y > a.height) {
          fail('PHYSICS_COLLIDER', `${where}.body.collider.points[${k}]`, `(${x}, ${y}) is outside the art frame ${a.width}×${a.height} of "${a.id}"`);
        }
      });
      const area = convexHullArea(col.points);
      if (area < 1) {
        fail('PHYSICS_COLLIDER', `${where}.body.collider`, `hull of ${col.points.length} points has area ${area.toFixed(3)} px² (collinear or repeated points)`);
      }
    }
    isInteractionSpecValid(it, f);
  });

  const film: Film = { data: f, assets, packs, rigs, clips };
  try {
    const choices = selectPostures(film);
    return checkFilm(choices.size ? {...film,postures:choices} : film, f, N);
  } catch (e) {
    // Film bị từ chối: thu hồi world vật lý đang mô phỏng dở (nếu có) trước khi ném lỗi.
    disposeWorld(film);
    throw e;
  }
}

/** Các kiểm tra cần film đã dựng (chuyển động, đạo cụ, vật lý) — tách ra để validateFilm thu hồi world khi có lỗi. */
function checkFilm(film: Film, f: Film['data'], N: number): Film {
  propTimeline(film); // phát lại grip/release: HAND_BUSY, PROP_FLOATING, ACTION_EVENT_ORDER… báo sớm
  checkCarryLoads(film); // kiểm tải trọng 1/2 tay theo rig.carry & prop.massKg (LOAD_OVERWEIGHT)
  if (f.interactions?.length) interactionWorld(film); // bake tương tác hai chiều & va chạm (fail closed INTERACTION_OVERFORCE…)
  // Kiểm thời lượng & không chồng lấn của các đoạn đi/chạy động lực học (có `speed`) và nhảy (`jumps`).
  f.characters.forEach((c, ci) => {
    const hasDyn = f.walks.some((w) => w.character === c.id && w.speed !== undefined);
    const hasJump = (f.jumps ?? []).some((j) => j.character === c.id);
    if (!hasDyn && !hasJump) return;
    const segs = walkSegments(film, ci, rigLegLength(film, ci));
    segs.forEach((seg) => {
      if (seg.end > N) fail('FILM_FRAME_RANGE', `film.locomotion(${c.id}@${seg.start})`, `ends at ${seg.end} > durationFrames ${N}`);
    });
    for (let j = 1; j < segs.length; j++) {
      if (segs[j]!.start < segs[j - 1]!.end) {
        fail('FILM_TIMELINE_OVERLAP', `film.locomotion(${c.id}@${segs[j]!.start})`, `overlaps previous locomotion ending at ${segs[j - 1]!.end}`);
      }
    }
  });
  checkInteractionHandovers(film); // Reject overlapping locomotion before attributing its displacement to a view change.
  checkPickups(film); // nhặt lại sau rơi tự do: vật phải đang nằm yên và được đỡ ở frame trước grip (M3 việc 6)
  checkPlacements(film); // đặt có kiểm soát: khung đã xoay phải có phần nằm trên mặt đỡ (PROP_PLACE_OFF_SURFACE)
  // Giới hạn khớp + tốc độ xoay (ngưỡng riêng từng xương trong rig): lấy mẫu mọi frame của mọi nhân vật.
  // Lỗi do quá ngắn (WALK_TOO_SHORT, ACTION_SPEED_EXCEEDED) kèm số frame tối thiểu của mục gây lỗi (E3).
  f.characters.forEach((c, ci) => {
    const bad = motionFault(film, ci, 0, N);
    if (!bad) return;
    if (bad.code === 'WALK_TOO_SHORT') {
      const wi = f.walks.findIndex((w) => bad.path === `film.walks(${c.id}@${w.start})`);
      fail(bad.code, bad.path, `${bad.detail}${wi < 0 ? '' : hint(film, ci, 'walks', wi)}`);
    }
    if (bad.code === 'ACTION_SPEED_EXCEEDED') {
      const fr = bad.frame;
      const cands: string[] = [];
      f.walks.forEach((w, i) => {
        if (w.character === c.id && w.durationFrames !== undefined && fr >= w.start && fr <= w.start + w.durationFrames) cands.push(hint(film, ci, 'walks', i));
      });
      f.timeline.forEach((t, i) => { if (t.character === c.id && fr >= t.start && fr <= t.start + t.durationFrames) cands.push(hint(film, ci, 'timeline', i)); });
      fail(bad.code, bad.path, `${bad.detail}${cands.filter(Boolean).join(';') || '; no single item can be lengthened to fix this'}`);
    }
    fail(bad.code, bad.path, bad.detail);
  });
  checkParallaxFootSlip(film, N);
  for (let fr = 0; fr < N; fr++) {
    checkHeldAboveSurface(
      film,
      fr,
      (ci, contact) => contactWorld(film, ci, fr, contact),
      (ci) => characterState(film, ci, fr).walk.surfaceId ?? film.data.characters[ci]!.on,
    );
  }
  checkLiftClearance(film, (ci, contact, f) => contactWorld(film, ci, f, contact));
  checkProps(film, (ci, contact, fr) => contactWorld(film, ci, fr, contact));
  checkCarryObstacles(
    film,
    (ci, contact, fr) => contactWorld(film, ci, fr, contact),
    (ci, fr) => characterState(film, ci, fr).walk.surfaceId ?? film.data.characters[ci]!.on,
  );
  // Thả tự do: bake ngay khi dựng film (fail closed: PHYSICS_NOT_AT_REST, PHYSICS_NO_LANDING, PHYSICS_RELEASE_TOO_EARLY…).
  for (const d of f.physics) dropBake(film, d.id);
  // Vật đang rơi trúng nhân vật (M3 việc 5) — theo collider + quỹ đạo bake và vùng cơ thể theo pose rig.
  checkFallingProps(film);
  return film;
}

/**
 * Bàn giao đẩy/kéo → chuỗi di chuyển (A1): trong cửa sổ điều khiển [start, controlEnd) không được có walk/turn/jump của
 * cùng nhân vật; `handover` phải trùng vị trí/hướng mô phỏng để lại; có di chuyển sau mà thiếu `handover` ⇒ lỗi kèm giá
 * trị đúng (không để nhân vật bật về vị trí trước khi đẩy hay bị override đè im lặng).
 */
function checkInteractionHandovers(film: Film): void {
  for (const spec of film.data.interactions ?? []) {
    const at = `film.interactions(${spec.id})`;
    if (spec.type !== 'impact') {
      const info = interactionBake(film, spec.id).push!;
      const expected = `handover: { "x": ${info.finalRootX}, "facing": "${info.facing}" }`;
      const later = [
        ...film.data.walks.filter((w) => w.character === spec.character).map((w) => ({ kind: 'walk', start: w.start })),
        ...(film.data.turns ?? []).filter((t) => t.character === spec.character).map((t) => ({ kind: 'turn', start: t.start })),
        ...(film.data.jumps ?? []).filter((j) => j.character === spec.character).map((j) => ({ kind: 'jump', start: j.start })),
      ];
      const inside = later.find((e) => e.start >= spec.start && e.start < info.controlEnd);
      if (inside) fail('INTERACTION_LOCOMOTION_OVERLAP', at, `${spec.character} ${inside.kind}@${inside.start} starts while the ${spec.type} still controls the character [${spec.start}, ${info.controlEnd}); start it at ≥ ${info.controlEnd}`);
      if (spec.handover) {
        if (Math.abs(spec.handover.x - info.finalRootX) > 1e-6 || spec.handover.facing !== info.facing) {
          fail('INTERACTION_HANDOVER_MISMATCH', `${at}.handover`, `{ x: ${spec.handover.x}, facing: ${spec.handover.facing} } ≠ simulation at frame ${info.controlEnd}: ${expected.replace('handover: ', '').replace(/"x": /, 'x=')}`);
        }
      } else if (later.some((e) => e.start >= info.controlEnd)) {
        fail('INTERACTION_HANDOVER_REQUIRED', at, `${spec.character} moves again after the ${spec.type}; declare where it hands over (frame ${info.controlEnd}): ${expected.replace(/"x": /, 'x=')}`);
      }
      continue;
    }

    const info = interactionBake(film, spec.id).impact!;
    const later = [
      ...film.data.walks.filter((w) => w.character === spec.target).map((w) => ({ kind: 'walk', start: w.start })),
      ...(film.data.turns ?? []).filter((t) => t.character === spec.target).map((t) => ({ kind: 'turn', start: t.start })),
      ...(film.data.jumps ?? []).filter((j) => j.character === spec.target).map((j) => ({ kind: 'jump', start: j.start })),
    ];
    if (info.reaction === 'fall') {
      if (spec.handover) {
        fail('INTERACTION_AFTER_FALL', `${at}.handover`, `${spec.target} fell into an articulated ragdoll at frame ${info.impactFrame} and cannot hand over to standing locomotion without a stand-up action`);
      }
      const afterFall = later.find((e) => e.start >= spec.launchFrame);
      if (afterFall) {
        fail('INTERACTION_AFTER_FALL', at, `${spec.target} fell at frame ${info.impactFrame} and cannot start ${afterFall.kind}@${afterFall.start} while lying on the surface (no stand-up action)`);
      }
    } else if (info.hit) {
      const inside = later.find((e) => e.start >= spec.launchFrame && e.start < info.controlEnd);
      if (inside) {
        fail('INTERACTION_LOCOMOTION_OVERLAP', at, `${spec.target} ${inside.kind}@${inside.start} starts while impact (${info.reaction}) still controls the character [${spec.launchFrame}, ${info.controlEnd}); start it at ≥ ${info.controlEnd}`);
      }
      if (spec.handover) {
        if (spec.handover.frame !== info.controlEnd || Math.abs(spec.handover.x - info.finalRootX) > 1e-6 || spec.handover.facing !== info.facing) {
          fail('INTERACTION_HANDOVER_MISMATCH', `${at}.handover`, `{ frame: ${spec.handover.frame}, x: ${spec.handover.x}, facing: ${spec.handover.facing} } ≠ simulation at frame ${info.controlEnd}: frame=${info.controlEnd}, x=${info.finalRootX}, facing=${info.facing}`);
        }
      } else if (later.some((e) => e.start >= info.controlEnd)) {
        fail('INTERACTION_HANDOVER_REQUIRED', at, `${spec.target} moves again after impact (${info.reaction}); declare where it hands over: { frame: ${info.controlEnd}, x: ${info.finalRootX}, facing: "${info.facing}" }`);
      }
    } else if (spec.handover) {
      fail('INTERACTION_HANDOVER_MISMATCH', `${at}.handover`, 'impact did not hit the target character; omit handover');
    }
  }
}

/** Ngưỡng trượt chân nhìn thấy trên màn hình (px khung xuất) — cùng ngưỡng trượt chân trụ của Đợt 1 (PLAN §6 M3). */
const PARALLAX_SLIP_PX = 0.5;

/**
 * Chân khóa đúng trong thế giới vẫn TRƯỢT TRÊN MÀN HÌNH nếu nhân vật vẽ ở depth khác mặt đỡ đang đứng (multiplane: lớp
 * depth d dịch theo camera với hệ số 1/(1+d)). Với mọi frame nhân vật đứng trên mặt có `look`, chiếu cùng điểm chân
 * (x gốc, mặt đất) ở depth nhân vật và depth mặt bằng chính hàm chiếu của renderer; lệch > 0,5 px ⇒ fail closed.
 * Bỏ qua frame bay (nhảy) và ngã ragdoll (không đứng trên mặt), mặt không vẽ (không có gì để trượt so với).
 */
function checkParallaxFootSlip(film: Film, N: number): void {
  const surfaces = new Map(film.data.stage.surfaces.map((s) => [s.id, s]));
  film.data.characters.forEach((c, ci) => {
    if (film.data.stage.surfaces.every((s) => s.look === undefined || s.look.depth === c.depth)) return;
    for (let fr = 0; fr < N; fr++) {
      if (isRagdollFrame(film, ci, fr)) continue;
      const st = characterState(film, ci, fr);
      if (st.walk.jump?.airborne) continue;
      const sid = st.walk.surfaceId ?? c.on;
      const s = surfaces.get(sid);
      if (!s?.look || s.look.depth === c.depth) continue;
      const x = st.root[0];
      const y = groundOf(film, ci, sid).height(x);
      const cam = cameraAt(film, fr);
      const a = projectAt(film, cam, x, y, c.depth);
      const b = projectAt(film, cam, x, y, s.look.depth);
      const slip = Math.hypot(a.sx - b.sx, a.sy - b.sy);
      if (slip > PARALLAX_SLIP_PX) {
        fail('PARALLAX_FOOT_SLIP', `film.characters[${ci}](${c.id}) frame ${fr}`, `drawn at depth ${c.depth} but stands on surface "${sid}" drawn at look.depth ${s.look.depth}: feet slide ${slip.toFixed(2)} px on screen (> ${PARALLAX_SLIP_PX}) as the camera moves — give the character the depth of its surface, or a surface drawn at its own depth`);
      }
    }
  });
}

interface MotionFault { code: string; path: string; detail: string; frame: number }

/** Lỗi chuyển động đầu tiên của nhân vật trong [from, to): giới hạn khớp, tốc độ xoay, hoặc lỗi dựng (vd. WALK_TOO_SHORT). */
function motionFault(film: Film, ci: number, from: number, to: number): MotionFault | undefined {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  let prev: Map<string, number> | undefined;
  let previous: ReturnType<typeof characterState> | undefined;
  for (let fr = Math.max(0, from); fr < to; fr++) {
    let angles: Map<string, number>;
    try {
      const state = characterState(film, ci, fr);
      if (previous && previous.view !== state.view) checkViewSwitch(film,ci,fr,previous,state);
      previous = state;
      angles = state.angles;
    } catch (e) {
      if (e instanceof StudioError) return { code: e.code, path: e.path, detail: e.detail, frame: fr };
      throw e;
    }
    const passiveFall = isRagdollFrame(film, ci, fr);
    const at = `film.characters[${ci}](${c.id}) frame ${fr}`;
    for (const b of rig.order) {
      const a = angles.get(b.id)!;
      if (!(passiveFall && b.parent === null) && (a < b.limits.min - 1e-9 || a > b.limits.max + 1e-9)) {
        return { code: 'ACTION_LIMIT_EXCEEDED', path: at, detail: `${b.id} = ${a.toFixed(2)}° outside [${b.limits.min}, ${b.limits.max}]`, frame: fr };
      }
      if (!passiveFall) {
        const d = prev ? Math.abs(a - prev.get(b.id)!) : 0;
        if (d > b.maxDegPerFrame + 1e-9) return { code: 'ACTION_SPEED_EXCEEDED', path: at, detail: `${b.id} turns ${d.toFixed(2)}°/frame > ${b.maxDegPerFrame}`, frame: fr };
      }
    }
    prev = angles;
  }
  return undefined;
}

/**
 * Số frame tối thiểu của một lần đi / một mục timeline để chuyển động của nhân vật trong đoạn đó qua được ràng buộc
 * của gait (số bước, lật hướng) và ngưỡng xương (giới hạn + tốc độ) — các mục khác giữ nguyên. Tìm nhị phân trên chính
 * bộ kiểm (không công thức xấp xỉ); trả '' nếu kéo dài tới max(4×, +10 s) vẫn không đủ (lỗi không do mục này).
 */
function hint(film: Film, ci: number, kind: 'walks' | 'timeline', index: number): string {
  const item = film.data[kind][index]!;
  const cur = item.durationFrames;
  if (cur === undefined) return '';
  const ok = (D: number) => {
    const data = {
      ...film.data,
      output: { ...film.data.output, durationFrames: Math.max(film.data.output.durationFrames, item.start + D + 2) },
      [kind]: film.data[kind].map((x, i) => (i === index ? { ...x, durationFrames: D } : x)),
    };
    const tmp: Film = { ...film, data };
    try {
      return !motionFault(tmp, ci, item.start - 1, item.start + D + 2);
    } finally {
      disposeWorld(tmp); // film tạm: world (nếu kiểm chuyển động cần pose đạo cụ đã thả) không sống quá phép thử
    }
  };
  let lo = cur;
  let hi = cur;
  do {
    lo = hi;
    hi = Math.ceil(hi * 1.25) + 1;
    if (hi > Math.max(4 * cur, cur + 10 * film.data.output.fps)) return '';
  } while (!ok(hi));
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ok(mid)) hi = mid;
    else lo = mid;
  }
  const what = kind === 'walks' ? `film.walks[${index}]` : `film.timeline[${index}] (${(item as { clip: string }).clip})`;
  return `; ${what} minimum ${hi} frames (now ${cur}) at gait + bone limits`;
}

/** Resolve the whole reach interval once. Sampling never depends on previous seeks. */
function selectPostures(film: Film) {
  const choices = new Map<number,ReachChoice>();
  const data = film.data;
  for (const [index,item] of data.timeline.entries()) {
    const ci = data.characters.findIndex(c => c.id === item.character);
    const c = data.characters[ci]!, rig = film.rigs.get(c.pack)!;
    const spec = rig.data.reachPosture;
    if (!spec) continue;
    const clip = film.clips.get(c.pack)!.get(item.clip)!;
    // Root height authored by the clip already controls a complete squat trajectory.
    if (clip.channels.some(ch => ch.prop === 'rootY')) continue;
    const reach = clip.channels.find(ch => ch.prop === 'reach' && 'role' in ch.target && !ch.target.offset && !ch.target.clear);
    if (reach?.prop !== 'reach' || !('role' in reach.target)) continue;
    const role = reach.target.role;
    const p = data.props.find(p => p.id === item.bind.roles?.[role]);
    if (!p) continue;
    const place = reach.target.at === 'place' ? item.bind.place : undefined;
    const surface = place?.surface ?? p.on;
    if (surface !== c.on) continue;
    const frame = item.start + Math.round((clip.events.find(e => e.type === 'grip' || e.type === 'release')?.t ?? 0.5)*(item.durationFrames-1));
    const seg = segmentAt(film,p.id,Math.max(0,frame-1));
    if (!place && (seg.drop || seg.placed || seg.holders.length)) continue;
    const targetX = place?.x ?? p.x;
    const state = characterState({...film,postures:choices},ci,Math.max(0,item.start-1));
    const dx = targetX-state.root[0];
    const direction = Math.sign(dx * state.fx) || 1;
    const asset = film.assets.get(p.asset)!;
    const edge = (side:number,points:number[]) => Math.max(...points.map(v=>v*side));
    const propHalf = edge(-Math.sign(dx)||1,svgOutlinePoints(asset.absPath).map(([x])=>(x-asset.pivot[0])*p.scale));
    const minDx = propHalf + Math.max(...rig.data.ground.map(g=>{
      const bone = rig.data.contacts[g]!.bone;
      const skin = rig.data.characters.find(a=>a.id===c.character)!.skin[bone]!;
      const foot = film.packs.get(c.pack)!.assets.get(skin.default)!;
      const anchor = foot.anchors[rig.data.contacts[g]!.anchor]!;
      return (contactWorld(film,ci,item.start,g,state)[0]-state.root[0])*direction*state.fx +
        edge(direction,svgOutlinePoints(foot.absPath).map(([x])=>(x-anchor[0])*c.scale));
    }));
    let last = 'shoe clearance';
    let found = false;
    if (Math.abs(dx)>minDx) for (const posture of postureCandidates(spec)) {
      choices.set(index,{...posture,direction,keys:clip.channels.flatMap(ch => ch.prop==='reach' && 'role' in ch.target && ch.target.role===role ? [ch.keys] : [])});
      const trial = {...film,postures:new Map(choices)};
      try {
        const bad = motionFault(trial,ci,item.start-1,item.start+item.durationFrames);
        if (!bad) {
          for (let f=item.start; f<item.start+item.durationFrames; f++) {
            checkHeldAboveSurface(trial,f,(i,k)=>contactWorld(trial,i,f,k),undefined,p.id);
          }
          found=true;
          break;
        }
        if (!['IK_UNREACHABLE','ACTION_LIMIT_EXCEEDED','ACTION_SPEED_EXCEEDED'].includes(bad.code))
          fail(bad.code,bad.path,bad.detail);
        last = bad.path+' '+bad.detail;
      } catch (e) {
        if (!(e instanceof StudioError && e.code === 'PROP_BELOW_SURFACE')) throw e;
        last=e.message;
      } finally { disposeWorld(trial); }
    }
    if (!found) fail('REACH_INFEASIBLE','film.timeline['+index+']',
      `dx=${Math.abs(dx).toFixed(2)} px needs >${minDx.toFixed(2)} px clearance, lean tried up to ${Math.max(...spec.leanScales)*Math.abs(spec.leanBones[0]!.deg)}°, squat up to ${Math.max(...spec.squatRatios)} leg lengths. ${last}`);
  }
  return choices;
}
