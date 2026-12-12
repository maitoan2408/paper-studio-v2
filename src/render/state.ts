import { fail } from '../core/errors.ts';
import type { SceneFrame, Sprite } from '../scene/sample.ts';
import type { DrawnFrame, DrawnSprite } from './types.ts';

/** Bán kính blur bóng đổ theo px art, làm tròn — cùng công thức Node và trang dùng để chọn texture bóng. */
export function shadowBlurArt(s: Sprite): number {
  return s.shadow ? Math.round(s.shadow.blur / s.scale) : 0;
}

/** State mà trang phải vẽ cho SceneFrame này. */
export function expectedState(f: SceneFrame): DrawnFrame {
  return {
    frame: f.frame,
    ...(f.shapes
      ? {
          shapes: f.shapes.map((h) => ({
            id: h.id,
            before: h.before,
            fill: h.fill,
            ...(h.opacity !== undefined && h.opacity < 1 ? { opacity: h.opacity } : {}),
            points: h.points.map((p) => [p[0], p[1]] as [number, number]),
          })),
        }
      : {}),
    sprites: f.sprites.map(
      (s): DrawnSprite => ({
        id: s.id,
        sha256: s.assetSha256,
        x: s.x,
        y: s.y,
        rot: s.rot,
        scale: s.scale,
        scaleX: s.scaleX,
        paperX: s.paperX ?? 1,
        opacity: s.opacity,
        shadow: s.shadow ? { dx: s.shadow.dx, dy: s.shadow.dy, blurArt: shadowBlurArt(s), opacity: s.shadow.opacity } : null,
      }),
    ),
  };
}

/** Sai số số thực khi đổi độ↔radian và qua Object3D; không phải ngưỡng chất lượng. */
const EPS = 1e-6;
/** Điểm hình phẳng đi qua Float32Array của geometry WebGL: sai số làm tròn float32 ở tọa độ ≤ vài nghìn px. */
const SHAPE_EPS = 1e-3;

export function compareState(expected: DrawnFrame, drawn: DrawnFrame): void {
  const at = `frame ${expected.frame}`;
  if (drawn.frame !== expected.frame) fail('RENDER_STATE_MISMATCH', at, `browser drew frame ${drawn.frame}`);
  if (drawn.sprites.length !== expected.sprites.length) {
    fail('RENDER_STATE_MISMATCH', at, `browser drew ${drawn.sprites.length} sprites, expected ${expected.sprites.length}`);
  }
  const es = expected.shapes ?? [], ds = drawn.shapes ?? [];
  if (es.length !== ds.length) fail('RENDER_STATE_MISMATCH', at, `browser drew ${ds.length} shapes, expected ${es.length}`);
  es.forEach((e, i) => {
    const d = ds[i]!;
    const where = `${at} shape[${i}](${e.id})`;
    if (d.id !== e.id || d.before !== e.before || d.fill !== e.fill || d.points.length !== e.points.length) fail('RENDER_STATE_MISMATCH', where, `drew ${d.id} before ${d.before} ${d.fill} with ${d.points.length} points`);
    if (!(Math.abs((d.opacity ?? 1) - (e.opacity ?? 1)) <= EPS)) fail('RENDER_STATE_MISMATCH', `${where}.opacity`, `drew ${d.opacity ?? 1}, expected ${e.opacity ?? 1}`);
    e.points.forEach((p, k) => {
      const q = d.points[k]!;
      if (!(Math.abs(q[0] - p[0]) <= SHAPE_EPS && Math.abs(q[1] - p[1]) <= SHAPE_EPS)) fail('RENDER_STATE_MISMATCH', `${where}.points[${k}]`, `drew (${q[0]}, ${q[1]}), expected (${p[0]}, ${p[1]})`);
    });
  });
  expected.sprites.forEach((e, i) => {
    const d = drawn.sprites[i]!;
    const where = `${at} sprite[${i}](${e.id})`;
    if (d.id !== e.id || d.sha256 !== e.sha256) {
      fail('RENDER_STATE_MISMATCH', where, `drew ${d.id}/${d.sha256.slice(0, 12)}`);
    }
    for (const k of ['x', 'y', 'rot', 'scale', 'scaleX', 'paperX', 'opacity'] as const) {
      if (!(Math.abs(d[k] - e[k]) <= EPS)) fail('RENDER_STATE_MISMATCH', `${where}.${k}`, `drew ${d[k]}, expected ${e[k]}`);
    }
    if ((d.shadow === null) !== (e.shadow === null)) fail('RENDER_STATE_MISMATCH', `${where}.shadow`, 'presence differs');
    if (d.shadow && e.shadow) {
      if (d.shadow.blurArt !== e.shadow.blurArt) fail('RENDER_STATE_MISMATCH', `${where}.shadow.blurArt`, `${d.shadow.blurArt} != ${e.shadow.blurArt}`);
      for (const k of ['dx', 'dy', 'opacity'] as const) {
        if (!(Math.abs(d.shadow[k] - e.shadow[k]) <= EPS)) fail('RENDER_STATE_MISMATCH', `${where}.shadow.${k}`, `drew ${d.shadow[k]}, expected ${e.shadow[k]}`);
      }
    }
  });
}
