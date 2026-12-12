/**
 * Mang tải, đối trọng tư thế và va chạm vật cản khi bê đồ (M3 mở rộng — Đợt 4).
 *
 * Hàm thuần theo frame từ `propTimeline` và dữ liệu `rig.carry`:
 *  - Kiểm quá tải sớm (`LOAD_OVERWEIGHT`): khối lượng đạo cụ > maxOneHandKg × strength (khi cầm 1 tay) hoặc
 *    > maxTwoHandKg × strength (khi cầm 2 tay). Khi quá tải 1 tay nhưng trong tầm 2 tay → gợi ý dùng 2 tay.
 *  - Tính hệ số tải trơn theo thời gian (lọc cửa sổ cosine bề rộng `loadBlendSec`) để nghiêng đối trọng
 *    (`counterbalanceBones`) và nhún gối (`loadSquatRatio`) chuyển tiếp êm qua frame grip/handover/release.
 *  - Kiểm vật đang cầm vướng vật cản tĩnh cùng mặt phẳng (`CARRY_OBSTRUCTED`).
 *  - Trích đường bao lồi thật của SVG (`propOutlineArt`) cho `outlineCollider: true`.
 */
import { join } from 'node:path';
import { fail } from '../core/errors.ts';
import { convexHull, polygonArea } from '../core/hull.ts';
import { svgFilledElements, svgOutlinePaths } from '../core/outline.ts';
import { artToLocal, rotate, type V2 } from '../core/space.ts';
import { triangulateFilledElements, type Tri2 } from '../core/triangulate.ts';
import type { Asset } from '../schema/art-pack.ts';
import type { Film } from '../schema/film.ts';
import { propAngle, propPivot, propTimeline, segmentAt } from './props.ts';

export interface CharacterLoad {
  /** Hệ số tải trơn ∈ [0, 1] (0 = không mang vật có massKg, 1 = mang tối đa khả năng tay đang dùng). */
  loadRatio: number;
  /** Độ hạ hông chịu tải (px art, ≥ 0). */
  squatArt: number;
  /** Góc nghiêng đối trọng cộng thêm cho từng xương trong `rig.carry.counterbalanceBones`. */
  boneOffsets: Map<string, number>;
}

const outlineCache = new Map<string, V2[]>();

/** Bao lồi các điểm nét vẽ thật của asset SVG (tọa độ art, y-xuống), cache theo sha256. */
export function propOutlineArt(film: Film, propId: string): V2[] {
  const p = film.data.props.find((x) => x.id === propId)!;
  const a = film.assets.get(p.asset)!;
  const hit = outlineCache.get(a.sha256);
  if (hit) return hit;
  const pack = film.packs.get(a.packId)!;
  const pts = svgOutlinePaths(join(pack.dir, a.file)).flat();
  const hull = convexHull(pts);
  outlineCache.set(a.sha256, hull);
  return hull;
}

export interface PropBodyShape {
  /** Danh sách các phần tử `<path>` tô kín cấu thành thân chịu lực; mỗi phần tử gồm các subpath `M…Z` (chẵn–lẻ trừ lỗ). */
  elements: V2[][][];
  /** Chỉ số phần tử `<path>` tương ứng trong file SVG. */
  indices: number[];
  /** Bao lồi tổng hợp của toàn bộ thân chịu lực (tọa độ art, y-xuống). */
  hull: V2[];
}

const bodyShapeCache = new Map<string, PropBodyShape>();

/**
 * Hình học vật liệu chịu lực của đạo cụ (tọa độ art, y-xuống):
 *  - Nếu `prop.bodyPaths` hoặc `asset.bodyPaths` được khai báo: lấy hợp của đúng các phần tử `<path>` tô kín đó.
 *  - Mặc định: lấy phần tử `<path>` tô kín có diện tích bao lồi lớn nhất (giữ nguyên toàn bộ các subpath lỗ thủng bên trong
 *    phần tử đó theo quy tắc chẵn–lẻ, đồng thời loại bỏ các nét hở / `fill="none"`).
 */
export function propBodyShapeArt(film: Film, propId: string): PropBodyShape {
  const p = film.data.props.find((x) => x.id === propId)!;
  const a = film.assets.get(p.asset)!;
  const wanted = p.bodyPaths ?? a.bodyPaths;
  const key = `${a.sha256}:${wanted ? wanted.join(',') : 'auto'}`;
  const hit = bodyShapeCache.get(key);
  if (hit) return hit;

  const pack = film.packs.get(a.packId)!;
  const all = svgFilledElements(join(pack.dir, a.file));
  if (all.length === 0) fail('PROP_OUTLINE_EMPTY', `asset ${a.id}`, 'no filled closed <path> element');

  let elements: V2[][][];
  let indices: number[];
  if (wanted) {
    for (const idx of wanted) {
      if (idx < 0 || idx >= all.length) {
        fail('PROP_BODY_PATH_RANGE', `prop ${p.id}`, `bodyPaths index ${idx} out of range for ${all.length} filled <path> element(s) in ${a.file}`);
      }
    }
    indices = [...wanted];
    elements = indices.map((idx) => all[idx]!);
  } else {
    let bestIdx = -1;
    let bestArea = -1;
    all.forEach((subpaths, idx) => {
      const h = convexHull(subpaths.flat());
      const area = polygonArea(h);
      if (area > bestArea + 1e-9) {
        bestArea = area;
        bestIdx = idx;
      }
    });
    if (bestIdx < 0) fail('PROP_OUTLINE_EMPTY', `asset ${a.id}`, 'no closed outline path with area');
    indices = [bestIdx];
    elements = [all[bestIdx]!];
  }
  const hull = convexHull(elements.flat(2));
  if (hull.length < 3 || polygonArea(hull) <= 0) {
    fail('PROP_OUTLINE_EMPTY', `asset ${a.id}`, 'load-bearing outline hull has no area');
  }
  const out: PropBodyShape = { elements, indices, hull };
  bodyShapeCache.set(key, out);
  return out;
}

/** Vòng ngoài của phần tử chịu lực đầu tiên (giữ tương thích API cũ). */
export function propBodyRingArt(film: Film, propId: string): { ring: V2[]; index: number } {
  const s = propBodyShapeArt(film, propId);
  return { ring: s.elements[0]![0]!, index: s.indices[0]! };
}

/** Bao lồi của thân chịu lực (dải cao hình học của thân, KHÔNG phải vùng vật liệu đặc). */
export function propBodyOutlineArt(film: Film, propId: string): V2[] {
  return propBodyShapeArt(film, propId).hull;
}

const solidElementsCache = new Map<string, V2[][][]>();
const solidTrisCache = new Map<string, Tri2[]>();
const assetTrisCache = new Map<string, Tri2[]>();

/**
 * Các phần tử `<path>` tô kín tạo nên khối đặc va chạm vật lý của đạo cụ (tọa độ art, y-xuống):
 *  - Nếu `prop.bodyPaths ?? asset.bodyPaths` khai báo: lấy đúng các phần tử chỉ định (bảo toàn lỗ thủng subpath).
 *  - Mặc định: lấy toàn bộ các phần tử `<path>` tô kín của SVG (vd. cả mặt bàn, yếm bàn và các chân bàn; loại bỏ `fill="none"`).
 */
export function propSolidElementsArt(film: Film, propId: string): V2[][][] {
  const p = film.data.props.find((x) => x.id === propId)!;
  const a = film.assets.get(p.asset)!;
  const wanted = p.bodyPaths ?? a.bodyPaths;
  const key = `${a.sha256}:${wanted ? wanted.join(',') : 'all-filled'}`;
  const hit = solidElementsCache.get(key);
  if (hit) return hit;

  const pack = film.packs.get(a.packId)!;
  const all = svgFilledElements(join(pack.dir, a.file));
  if (all.length === 0) fail('PROP_OUTLINE_EMPTY', `asset ${a.id}`, 'no filled closed <path> element');

  let elements: V2[][][];
  if (wanted) {
    for (const idx of wanted) {
      if (idx < 0 || idx >= all.length) {
        fail('PROP_BODY_PATH_RANGE', `prop ${p.id}`, `bodyPaths index ${idx} out of range for ${all.length} filled <path> element(s) in ${a.file}`);
      }
    }
    elements = wanted.map((idx) => all[idx]!);
  } else {
    elements = all;
  }
  solidElementsCache.set(key, elements);
  return elements;
}

/** Lưới tam giác (tọa độ art, y-xuống, bảo toàn chỗ lõm & lỗ thủng) của khối đặc đạo cụ. */
export function propSolidTrianglesArt(film: Film, propId: string): Tri2[] {
  const p = film.data.props.find((x) => x.id === propId)!;
  const a = film.assets.get(p.asset)!;
  const wanted = p.bodyPaths ?? a.bodyPaths;
  const key = `${a.sha256}:${wanted ? wanted.join(',') : 'all-filled'}`;
  const hit = solidTrisCache.get(key);
  if (hit) return hit;
  const tris = triangulateFilledElements(propSolidElementsArt(film, propId));
  if (tris.length === 0) fail('PHYSICS_COLLIDER', `prop ${p.id}`, `asset "${a.id}" solid body triangulation is empty`);
  solidTrisCache.set(key, tris);
  return tris;
}

/** Lưới tam giác silhouette SVG tô kín thật của một asset nhân vật/đạo cụ (tọa độ art, y-xuống, dùng chung nguồn với SceneFrame). */
export function assetSolidTrianglesArt(asset: Asset): Tri2[] {
  const key = `${asset.sha256}:${asset.bodyPaths ? asset.bodyPaths.join(',') : 'all-filled'}`;
  const hit = assetTrisCache.get(key);
  if (hit) return hit;
  const all = svgFilledElements(asset.absPath);
  const elements = asset.bodyPaths ? asset.bodyPaths.map((idx) => all[idx]!) : all;
  const tris = triangulateFilledElements(elements);
  assetTrisCache.set(key, tris);
  return tris;
}

/** Kiểm giới hạn tải trọng của mọi lần cầm/trao/bê trong phim (fail closed LOAD_OVERWEIGHT). */
export function checkCarryLoads(film: Film): void {
  const tl = propTimeline(film);
  for (const p of film.data.props) {
    if (p.massKg === undefined) continue;
    const segs = tl.get(p.id) ?? [];
    for (const seg of segs) {
      if (seg.holders.length === 0) continue;
      const byChar = new Map<number, number>();
      for (const h of seg.holders) byChar.set(h.ci, (byChar.get(h.ci) ?? 0) + 1);
      const distinctHolders = byChar.size;
      const share = p.massKg / distinctHolders;
      for (const [ci, hands] of byChar) {
        const c = film.data.characters[ci]!;
        const rig = film.rigs.get(c.pack);
        const carry = rig?.data.carry;
        if (!carry) continue;
        const strength = rig!.data.characters.find((x) => x.id === c.character)?.strength ?? 1;
        const cap1 = carry.maxOneHandKg * strength;
        const cap2 = carry.maxTwoHandKg * strength;
        const cap = hands >= 2 ? cap2 : cap1;
        if (share > cap + 1e-9) {
          const hint =
            hands === 1 && share <= cap2 + 1e-9
              ? `; use two hands (up to ${cap2.toFixed(1)} kg) or reduce massKg`
              : `; exceeds 2-hand limit (${cap2.toFixed(1)} kg)`;
          fail(
            'LOAD_OVERWEIGHT',
            `film.props(${p.id}) frame ${seg.from}`,
            `${c.id} cannot carry "${p.id}" (${share.toFixed(1)} kg) with ${hands} hand${hands > 1 ? 's' : ''} (max ${cap.toFixed(1)} kg)${hint}`,
          );
        }
      }
    }
  }
}

/** Hệ số tải thô (chưa lọc mượt) của nhân vật ci ở frame fr ∈ [0, N-1]. */
function rawLoadAt(film: Film, ci: number, fr: number): number {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack);
  const carry = rig?.data.carry;
  if (!carry) return 0;
  const strength = rig!.data.characters.find((x) => x.id === c.character)?.strength ?? 1;
  const cap1 = carry.maxOneHandKg * strength;
  const cap2 = carry.maxTwoHandKg * strength;
  let totalRatio = 0;
  for (const p of film.data.props) {
    if (p.massKg === undefined) continue;
    const seg = segmentAt(film, p.id, fr);
    if (seg.holders.length === 0) continue;
    let myHands = 0;
    const chars = new Set<number>();
    for (const h of seg.holders) {
      chars.add(h.ci);
      if (h.ci === ci) myHands++;
    }
    if (myHands === 0) continue;
    const share = p.massKg / chars.size;
    const cap = myHands >= 2 ? cap2 : cap1;
    totalRatio += share / cap;
  }
  return Math.min(1, totalRatio);
}

const loadCurveCache = new WeakMap<Film, Map<number, Float64Array>>();

/** Đường cong hệ số tải đã lọc mượt theo cửa sổ cosine `loadBlendSec` cho toàn phim — O(N), cache 1 lần mỗi film. */
function smoothedLoadCurve(film: Film, ci: number): Float64Array {
  let byChar = loadCurveCache.get(film);
  if (!byChar) loadCurveCache.set(film, (byChar = new Map()));
  const hit = byChar.get(ci);
  if (hit) return hit;

  const N = film.data.output.durationFrames;
  const out = new Float64Array(N);
  const c = film.data.characters[ci]!;
  const carry = film.rigs.get(c.pack)?.data.carry;
  if (!carry || !film.data.props.some((p) => p.massKg !== undefined)) {
    byChar.set(ci, out);
    return out;
  }

  const raw = new Float64Array(N);
  let any = false;
  for (let fr = 0; fr < N; fr++) {
    const v = rawLoadAt(film, ci, fr);
    raw[fr] = v;
    if (v > 0) any = true;
  }
  if (!any) {
    byChar.set(ci, out);
    return out;
  }

  const fps = film.data.output.fps;
  const win = Math.max(6, Math.round(carry.loadBlendSec * fps));
  for (let fr = 0; fr < N; fr++) {
    let num = 0;
    let den = 0;
    for (let d = 0; d <= win; d++) {
      const k = fr - d;
      const v = k >= 0 ? raw[k]! : 0;
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * (d + 1)) / (win + 3)));
      num += w * v;
      den += w;
    }
    out[fr] = den > 0 ? num / den : 0;
  }
  byChar.set(ci, out);
  return out;
}

/** Trạng thái đối trọng tư thế & hạ hông chịu tải của nhân vật ci ở frame (hàm thuần). */
export function characterLoadAt(film: Film, ci: number, frame: number, legLength: number): CharacterLoad {
  const boneOffsets = new Map<string, number>();
  const c = film.data.characters[ci]!;
  const carry = film.rigs.get(c.pack)?.data.carry;
  if (!carry) return { loadRatio: 0, squatArt: 0, boneOffsets };
  const curve = smoothedLoadCurve(film, ci);
  const loadRatio = curve[Math.max(0, Math.min(curve.length - 1, frame))] ?? 0;
  if (loadRatio <= 1e-6) return { loadRatio: 0, squatArt: 0, boneOffsets };

  for (const cb of carry.counterbalanceBones) {
    boneOffsets.set(cb.bone, cb.maxLoadDeg * loadRatio);
  }
  return {
    loadRatio,
    squatArt: carry.loadSquatRatio * legLength * loadRatio,
    boneOffsets,
  };
}

function convexPolygonsIntersect(a: readonly V2[], b: readonly V2[]): boolean {
  for (const poly of [a, b]) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i]!;
      const q = poly[(i + 1) % poly.length]!;
      const ax = -(q[1] - p[1]);
      const ay = q[0] - p[0];
      if (ax === 0 && ay === 0) continue;
      let a0 = Infinity, a1 = -Infinity;
      for (const v of a) {
        const pr = v[0] * ax + v[1] * ay;
        if (pr < a0) a0 = pr;
        if (pr > a1) a1 = pr;
      }
      let b0 = Infinity, b1 = -Infinity;
      for (const v of b) {
        const pr = v[0] * ax + v[1] * ay;
        if (pr < b0) b0 = pr;
        if (pr > b1) b1 = pr;
      }
      if (a1 <= b0 || b1 <= a0) return false;
    }
  }
  return true;
}

/** Kiểm mọi đạo cụ đang được cầm không xuyên vật cản tĩnh trên cùng mặt phẳng vật lý (fail closed CARRY_OBSTRUCTED). */
export function checkCarryObstacles(
  film: Film,
  hand: (ci: number, contact: string, frame: number) => V2,
  surfaceAt: (ci: number, frame: number) => string,
): void {
  const obstacles = film.data.stage.obstacles ?? [];
  if (obstacles.length === 0) return;
  const N = film.data.output.durationFrames;
  for (const p of film.data.props) {
    const a = film.assets.get(p.asset)!;
    const basePts: V2[] = p.outlineCollider
      ? propOutlineArt(film, p.id)
      : [[0, 0], [a.width, 0], [a.width, a.height], [0, a.height]];
    for (let fr = 0; fr < N; fr++) {
      const seg = segmentAt(film, p.id, fr);
      if (seg.holders.length === 0) continue;
      const owner = seg.holders[seg.holders.length - 1]!;
      const surf = film.data.stage.surfaces.find((s) => s.id === surfaceAt(owner.ci, fr))!;
      const plane = surf.plane ?? 'main';
      const relevant = obstacles.filter((o) => (o.plane ?? 'main') === plane);
      if (relevant.length === 0) continue;
      const piv = propPivot(film, p.id, fr, (ci, ct) => hand(ci, ct, fr));
      const ang = propAngle(film, p.id, fr);
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      const worldHull: V2[] = basePts.map((q) => {
        const l = artToLocal(q, a.pivot);
        const r = rotate([l[0] * p.scale, l[1] * p.scale], ang);
        const wx = piv[0] + r[0], wy = piv[1] + r[1];
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
        return [wx, wy] as V2;
      });
      for (const o of relevant) {
        if (maxX <= o.x0 || minX >= o.x1 || maxY <= o.y0 || minY >= o.y1) continue;
        const obsPoly: V2[] = [[o.x0, o.y0], [o.x1, o.y0], [o.x1, o.y1], [o.x0, o.y1]];
        if (convexPolygonsIntersect(worldHull, obsPoly)) {
          fail(
            'CARRY_OBSTRUCTED',
            `film.props(${p.id}) frame ${fr}`,
            `${film.data.characters[owner.ci]!.id} carries "${p.id}" [${minX.toFixed(1)}..${maxX.toFixed(1)}, ${minY.toFixed(1)}..${maxY.toFixed(1)}] into obstacle "${o.id}" [${o.x0}..${o.x1}, ${o.y0}..${o.y1}]`,
          );
        }
      }
    }
  }
}
