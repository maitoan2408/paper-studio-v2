import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { fail, parseWith, readJsonFile } from '../core/errors.ts';
import { canonicalSha256, sha256Hex } from '../core/hash.ts';
import { Id, Semver, Sha256, Vec2, firstDuplicate } from './common.ts';
import { svgFilledElements } from '../core/outline.ts';
import { checkSvg } from './svg.ts';

export const MAX_SVG_BYTES = 2 * 1024 * 1024;
export const AnchorName = z.string().regex(/^[a-z][a-z0-9-]*(\.[lr])?$/, 'anchor name must match ^[a-z][a-z0-9-]*(\\.[lr])?$');
export const Category = z.enum([
  'background', 'surface', 'prop', 'body', 'hand', 'head', 'fx',
  'limb', 'foot', 'face', 'tail',
]);

const PaperFlexSchema = z
  .object({
    mode: z.enum(['wing_cup', 'cloth_billow', 'tail_wave', 'branch_sway']).optional(),
    amp: z.number().finite().optional(),
    freq: z.number().finite().optional(),
    phase: z.number().finite().optional(),
    anchor: z.enum(['edges', 'bottom']).optional(),
    ampX: z.number().finite().optional(),
    ampZ: z.number().finite().optional(),
    swayDeg: z.number().finite().optional(),
    curlDeg: z.number().finite().optional(),
  })
  .strict();

const CardstockSchema = z
  .object({
    thickness: z.number().finite().positive().max(2.5).optional(),
    bevel: z.number().finite().min(0).max(0.5).optional(),
    edgeColor: z.string().min(1).max(64).optional(),
    roughness: z.number().finite().min(0).max(1).optional(),
    normalScale: z.number().finite().min(0).max(4).optional(),
    translucency: z.number().finite().min(0).max(1).optional(),
    paperFlex: PaperFlexSchema.optional(),
  })
  .strict();

const Scene3dRefSchema = z
  .object({
    file: z.string().min(1).max(256),
    sha256: Sha256,
  })
  .strict();

const AssetSchema = z
  .object({
    id: Id,
    file: z.string().min(1).max(256),
    width: z.number().int().min(1).max(8192),
    height: z.number().int().min(1).max(8192),
    pivot: Vec2,
    anchors: z.record(AnchorName, Vec2),
    category: Category,
    cardstock: CardstockSchema.optional(),
    /** Chỉ số các phần tử `<path>` tô kín cấu thành thân chịu lực (mặc định: phần tử có bao lồi lớn nhất). */
    bodyPaths: z.array(z.number().int().min(0)).min(1).max(64).optional(),
    sha256: Sha256,
  })
  .strict();

const ManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: Id,
    version: Semver,
    scene3d: Scene3dRefSchema.optional(),
    assets: z.array(AssetSchema).min(1),
  })
  .strict();

export type Asset = z.output<typeof AssetSchema> & { absPath: string };
export interface Scene3dRef {
  file: string;
  sha256: string;
  absPath: string;
}
export interface ArtPack {
  id: string;
  version: string;
  dir: string;
  /** SHA-256 của manifest dạng JSON canonical (đã gồm sha256 của từng file art). */
  manifestSha256: string;
  scene3d?: Scene3dRef;
  assets: ReadonlyMap<string, Asset>;
}

/** Validate manifest + mọi file art. Lỗi đầu tiên → StudioError, không bỏ qua asset nào. */
export function loadArtPack(dir: string): ArtPack {
  const raw = readJsonFile(join(dir, 'manifest.json'));
  const m = parseWith(ManifestSchema, raw, 'ART_SCHEMA', 'manifest');
  const dup = firstDuplicate(m.assets.map((a) => a.id));
  if (dup) fail('ART_DUPLICATE_ID', `manifest.assets`, `duplicate asset id "${dup}"`);

  const root = realpathSync(dir);
  let scene3d: Scene3dRef | undefined;
  if (m.scene3d) {
    const absPath = safePackFilePath(root, m.scene3d.file, '.json', 'manifest.scene3d');
    const bytes = readFileSync(absPath);
    const actual = sha256Hex(bytes);
    if (actual !== m.scene3d.sha256) {
      fail('ART_HASH_MISMATCH', 'manifest.scene3d', `file ${m.scene3d.file} has sha256 ${actual}, manifest says ${m.scene3d.sha256}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
      fail('ART_SCHEMA', 'manifest.scene3d', `invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!parsed || typeof parsed !== 'object' || (parsed as { schemaVersion?: unknown }).schemaVersion !== 1) {
      fail('ART_SCHEMA', 'manifest.scene3d.schemaVersion', 'expected schemaVersion === 1');
    }
    scene3d = { file: m.scene3d.file, sha256: m.scene3d.sha256, absPath };
  }

  const assets = new Map<string, Asset>();
  m.assets.forEach((a, i) => {
    const where = `manifest.assets[${i}](${a.id})`;
    const absPath = safePackFilePath(root, a.file, '.svg', where);
    const bytes = readFileSync(absPath);
    const actual = sha256Hex(bytes);
    if (actual !== a.sha256) fail('ART_HASH_MISMATCH', where, `file ${a.file} has sha256 ${actual}, manifest says ${a.sha256}`);

    const { viewBox } = checkSvg(bytes.toString('utf8'), `${where}.file`);
    const [vx, vy, vw, vh] = viewBox;
    if (vx !== 0 || vy !== 0 || vw !== a.width || vh !== a.height) {
      fail('ART_SIZE_MISMATCH', where, `viewBox "${viewBox.join(' ')}" != "0 0 ${a.width} ${a.height}"`);
    }
    const inBounds = ([x, y]: readonly [number, number]) => x >= 0 && y >= 0 && x <= a.width && y <= a.height;
    if (!inBounds(a.pivot)) fail('ART_ANCHOR_OUT_OF_BOUNDS', `${where}.pivot`, `[${a.pivot}] outside ${a.width}x${a.height}`);
    for (const [name, p] of Object.entries(a.anchors)) {
      if (!inBounds(p)) fail('ART_ANCHOR_OUT_OF_BOUNDS', `${where}.anchors.${name}`, `[${p}] outside ${a.width}x${a.height}`);
    }
    if (a.bodyPaths) {
      const dupIdx = firstDuplicate(a.bodyPaths.map(String));
      if (dupIdx) fail('ART_SCHEMA', `${where}.bodyPaths`, `duplicate path index ${dupIdx}`);
      const filledCount = svgFilledElements(absPath).length;
      const outIdx = a.bodyPaths.find((idx) => idx >= filledCount);
      if (outIdx !== undefined) {
        fail('PROP_BODY_PATH_RANGE', `${where}.bodyPaths`, `index ${outIdx} out of range for ${filledCount} filled <path> element(s) in ${a.file}`);
      }
    }
    assets.set(a.id, { ...a, absPath });
  });

  return {
    id: m.id,
    version: m.version,
    dir: root,
    manifestSha256: canonicalSha256(m),
    ...(scene3d ? { scene3d } : {}),
    assets,
  };
}

function safePackFilePath(root: string, file: string, requiredExt: '.svg' | '.json', where: string): string {
  const unsafe = (d: string): never => fail('ART_PATH_UNSAFE', `${where}.file`, `"${file}": ${d}`);
  if (isAbsolute(file) || file.includes('\\') || file.includes('\0')) unsafe('must be a relative POSIX path');
  if (file.split('/').some((p) => p === '..' || p === '.' || p === '')) unsafe('must not contain "..", "." or empty segments');
  if (!file.endsWith(requiredExt)) unsafe(`only ${requiredExt} files are allowed`);
  const abs = join(root, file);
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return fail('ART_FILE_MISSING', `${where}.file`, `"${file}" does not exist`);
  }
  if (!st.isFile()) unsafe('must be a regular file (no symlink/dir)');
  const rel = relative(root, realpathSync(abs));
  if (rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) unsafe('resolves outside the pack');
  if (st.size > MAX_SVG_BYTES) unsafe(`file is ${st.size} bytes > ${MAX_SVG_BYTES}`);
  return abs;
}
