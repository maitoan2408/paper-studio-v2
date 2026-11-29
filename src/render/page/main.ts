/**
 * Trang render (chạy trong Chromium). Code này là của repo; dữ liệu lấy từ /scene.json.
 * Chỉ đặt window.studio.ready = true và định nghĩa window.__hf SAU KHI: mọi texture đã tải,
 * khớp SHA-256, decode xong, upload lên GPU và shader đã warm-up. Lỗi → window.studio.error = "CODE: chi tiết".
 */
import * as THREE from 'three';
import type { DrawnFrame, DrawnSprite, PageAsset, PageConfig, PageShadow } from '../types.ts';
import type { SceneFrame, Sprite } from '../../scene/sample.ts';

interface Hf {
  frameCount: number;
  seek(frame: number): Promise<{ state: DrawnFrame; rgba: string }>;
}
const w = window as unknown as Window & { studio: { ready: boolean; error: string | null }; __hf?: Hf };
w.studio = { ready: false, error: null };

class PageError extends Error {}
const err = (code: string, detail: string) => new PageError(`${code}: ${detail}`);

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function fetchVerified(url: string, sha: string, timeoutMs: number): Promise<ArrayBuffer> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let body: ArrayBuffer;
  try {
    const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw err('ASSET_HTTP', `${url} → HTTP ${r.status}`);
    body = await r.arrayBuffer();
  } catch (e) {
    if (e instanceof PageError) throw e;
    if (ctl.signal.aborted) throw err('ASSET_TIMEOUT', `${url} not loaded within ${timeoutMs} ms`);
    throw err('ASSET_HTTP', `${url}: ${String(e)}`);
  } finally {
    clearTimeout(timer);
  }
  const actual = hex(await crypto.subtle.digest('SHA-256', body));
  if (actual !== sha) throw err('ASSET_HASH', `${url} has sha256 ${actual}, expected ${sha}`);
  return body;
}

async function decodeSvg(bytes: ArrayBuffer, a: PageAsset): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
    } catch (e) {
      throw err('ASSET_DECODE', `${a.url}: ${String(e)}`);
    }
    if (img.naturalWidth === 0 || img.naturalHeight === 0) throw err('ASSET_DECODE', `${a.url}: zero-size image`);
    const c = document.createElement('canvas');
    c.width = Math.round(a.width * a.raster);
    c.height = Math.round(a.height * a.raster);
    const ctx = c.getContext('2d');
    if (!ctx) throw err('ASSET_DECODE', 'no 2d context');
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function makeTexture(canvas: HTMLCanvasElement, userData: Record<string, unknown>): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(canvas);
  t.flipY = false; // hàng 0 của canvas = đỉnh art = y nhỏ trong không gian màn hình y-xuống
  t.colorSpace = THREE.SRGBColorSpace;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.userData = userData;
  return t;
}

/** Bóng: hình bóng đen của art, blur bằng canvas filter, có viền đệm. */
function makeShadow(src: HTMLCanvasElement, a: PageAsset, s: PageShadow) {
  const blurPx = s.blurArt * a.raster;
  const pad = Math.ceil(blurPx * 3);
  const sil = document.createElement('canvas');
  sil.width = src.width;
  sil.height = src.height;
  const sctx = sil.getContext('2d')!;
  sctx.drawImage(src, 0, 0);
  sctx.globalCompositeOperation = 'source-in';
  sctx.fillStyle = '#000';
  sctx.fillRect(0, 0, sil.width, sil.height);
  const c = document.createElement('canvas');
  c.width = src.width + 2 * pad;
  c.height = src.height + 2 * pad;
  const ctx = c.getContext('2d')!;
  ctx.filter = blurPx > 0 ? `blur(${blurPx}px)` : 'none';
  ctx.drawImage(sil, pad, pad);
  const padArt = pad / a.raster;
  const geometry = planeAt(a.width + 2 * padArt, a.height + 2 * padArt, a.pivot[0] + padArt, a.pivot[1] + padArt);
  return { texture: makeTexture(c, { sha256: s.sha256, blurArt: s.blurArt }), geometry };
}

/** Mặt phẳng w×h px art, pivot (px,py) ở gốc tọa độ (không gian y-xuống). */
function planeAt(w: number, h: number, px: number, py: number): THREE.PlaneGeometry {
  return new THREE.PlaneGeometry(w, h).translate(w / 2 - px, h / 2 - py, 0) as THREE.PlaneGeometry;
}

async function init(): Promise<void> {
  const cfgRes = await fetch('/scene.json', { cache: 'no-store' });
  if (!cfgRes.ok) throw err('RENDER_CONFIG', `/scene.json → HTTP ${cfgRes.status}`);
  const cfg = (await cfgRes.json()) as PageConfig;

  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(cfg.width, cfg.height, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0x000000, 1);
  // top=0, bottom=H: camera y-xuống, khớp SceneFrame. Lật trục → mặt sau hiện ra, nên dùng DoubleSide.
  const camera = new THREE.OrthographicCamera(0, cfg.width, 0, cfg.height, -1, 1);

  // Tải song song; lỗi đầu tiên thắng.
  const loaded = await Promise.all(
    cfg.assets.map(async (a) => ({ a, canvas: await decodeSvg(await fetchVerified(a.url, a.sha256, cfg.assetTimeoutMs), a) })),
  );
  const tex = new Map<string, { texture: THREE.Texture; geometry: THREE.PlaneGeometry }>();
  const canvases = new Map<string, HTMLCanvasElement>();
  for (const { a, canvas: c } of loaded) {
    tex.set(a.sha256, { texture: makeTexture(c, { sha256: a.sha256 }), geometry: planeAt(a.width, a.height, a.pivot[0], a.pivot[1]) });
    canvases.set(a.sha256, c);
  }
  const assetBySha = new Map(cfg.assets.map((a) => [a.sha256, a]));
  const shadows = new Map<string, { texture: THREE.Texture; geometry: THREE.PlaneGeometry }>();
  for (const s of cfg.shadows) {
    const a = assetBySha.get(s.sha256);
    const c = canvases.get(s.sha256);
    if (!a || !c) throw err('RENDER_CONFIG', `shadow for unknown asset ${s.sha256}`);
    shadows.set(`${s.sha256}:${s.blurArt}`, makeShadow(c, a, s));
  }
  for (const t of [...tex.values(), ...shadows.values()]) renderer.initTexture(t.texture);

  const draw = (f: SceneFrame): THREE.Scene => {
    const scene = new THREE.Scene();
    let order = 0;
    // Mỗi sprite = node (vị trí pivot + co ngang paperX trên màn hình) chứa mesh (xoay + scaleX/scale theo art).
    // Co của node áp SAU khi xoay — đúng spriteToScreen (lật như tờ giấy); paperX = 1 → node chỉ tịnh tiến.
    const mesh = (t: { texture: THREE.Texture; geometry: THREE.PlaneGeometry }, s: Sprite, opacity: number, color: number, x: number, y: number) => {
      const m = new THREE.Mesh(
        t.geometry,
        new THREE.MeshBasicMaterial({ map: t.texture, color, transparent: true, opacity, depthTest: false, depthWrite: false, side: THREE.DoubleSide }),
      );
      m.renderOrder = order++;
      m.rotation.z = (s.rot * Math.PI) / 180;
      m.scale.set(s.scaleX, s.scale, 1);
      const node = new THREE.Object3D();
      node.position.set(x, y, 0);
      node.scale.set(s.paperX ?? 1, 1, 1);
      node.add(m);
      return { node, m };
    };
    // Hình phẳng (mặt đỡ có look): mesh từ đa giác điểm màn hình, chèn theo `before` vào thứ tự vẽ của sprite.
    const shapes = f.shapes ?? [];
    let si = 0;
    const drawShapesBefore = (idx: number) => {
      while (si < shapes.length && shapes[si]!.before === idx) {
        const h = shapes[si++]!;
        // Đỉnh = đúng các điểm theo thứ tự (đọc lại được); tam giác hóa bằng earcut của three (ShapeUtils).
        const contour = h.points.map((p) => new THREE.Vector2(p[0], p[1]));
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(h.points.flatMap((p) => [p[0], p[1], 0]), 3));
        geo.setIndex(THREE.ShapeUtils.triangulateShape(contour, []).flat());
        // Color('#rrggbb') hiểu là sRGB và tự đổi sang không gian làm việc tuyến tính (giống texture sRGB của sprite).
        // transparent: true (opacity 1) để nằm CÙNG danh sách vẽ với sprite (đều trong suốt) — three vẽ mọi vật opaque
        // trước rồi mới tới vật trong suốt, nên một mesh opaque sẽ bị sprite nền vẽ đè bất kể renderOrder.
        const op = h.opacity ?? 1;
        const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: new THREE.Color(h.fill), transparent: true, opacity: op, depthTest: false, depthWrite: false, side: THREE.DoubleSide }));
        m.renderOrder = order++;
        m.userData = { shape: h.id, before: h.before, fill: h.fill, n: h.points.length };
        scene.add(m);
      }
    };
    f.sprites.forEach((s, idx) => {
      drawShapesBefore(idx);
      const t = tex.get(s.assetSha256);
      if (!t) throw err('RENDER_CONFIG', `frame ${f.frame}: texture ${s.assetSha256} not loaded`);
      // Thứ tự tạo (renderOrder) giữ như trước: mesh chính rồi mới tới bóng.
      const main = mesh(t, s, s.opacity, 0xffffff, s.x, s.y);
      main.node.userData = { id: s.id, mesh: main.m };
      if (s.shadow) {
        const blurArt = Math.round(s.shadow.blur / s.scale);
        const st = shadows.get(`${s.assetSha256}:${blurArt}`);
        if (!st) throw err('RENDER_CONFIG', `frame ${f.frame}: shadow ${s.assetSha256}:${blurArt} not prepared`);
        const sh = mesh(st, s, s.shadow.opacity, 0x000000, s.x + s.shadow.dx, s.y + s.shadow.dy);
        main.node.userData.shadow = sh.node;
        scene.add(sh.node);
      }
      scene.add(main.node);
    });
    drawShapesBefore(f.sprites.length);
    if (si !== shapes.length) throw err('RENDER_CONFIG', `frame ${f.frame}: shape ${shapes[si]!.id} has before=${shapes[si]!.before} out of order`);
    return scene;
  };

  /** Đọc state từ chính các đối tượng Three.js đã vẽ. */
  const readBack = (frame: number, scene: THREE.Scene): DrawnFrame => {
    const sprites: DrawnSprite[] = [];
    const nodes = scene.children
      .filter((n) => n.userData.id !== undefined)
      .sort((p, q) => (p.userData.mesh as THREE.Mesh).renderOrder - (q.userData.mesh as THREE.Mesh).renderOrder);
    for (const n of nodes) {
      const m = n.userData.mesh as THREE.Mesh;
      const mat = m.material as THREE.MeshBasicMaterial;
      const sh = n.userData.shadow as THREE.Object3D | undefined;
      const shMat = (sh?.children[0] as THREE.Mesh | undefined)?.material as THREE.MeshBasicMaterial | undefined;
      sprites.push({
        id: n.userData.id as string,
        sha256: mat.map!.userData.sha256 as string,
        x: n.position.x,
        y: n.position.y,
        rot: (m.rotation.z * 180) / Math.PI,
        scale: m.scale.y,
        scaleX: m.scale.x,
        paperX: n.scale.x,
        opacity: mat.opacity,
        shadow:
          sh && shMat
            ? { dx: sh.position.x - n.position.x, dy: sh.position.y - n.position.y, blurArt: shMat.map!.userData.blurArt as number, opacity: shMat.opacity }
            : null,
      });
    }
    // Hình phẳng: đọc lại đỉnh từ thuộc tính position của geometry đã dựng (đúng thứ tự điểm).
    const shapeMeshes = scene.children.filter((n): n is THREE.Mesh => n.userData.shape !== undefined).sort((p, q) => p.renderOrder - q.renderOrder);
    if (shapeMeshes.length === 0) return { frame, sprites };
    const shapes = shapeMeshes.map((m) => {
      const pos = m.geometry.getAttribute('position');
      const mat = m.material as THREE.MeshBasicMaterial;
      const n = m.userData.n as number;
      const points: [number, number][] = [];
      for (let i = 0; i < n; i++) points.push([pos.getX(i), pos.getY(i)]);
      return {
        id: m.userData.shape as string,
        before: m.userData.before as number,
        fill: m.userData.fill as string,
        ...(mat.opacity < 1 ? { opacity: mat.opacity } : {}),
        points,
      };
    });
    return { frame, sprites, shapes };
  };

  const gl = renderer.getContext();
  const pixels = new Uint8Array(cfg.width * cfg.height * 4);
  const flipped = new Uint8Array(pixels.length);
  const render = (frame: number) => {
    const f = cfg.frames[frame];
    if (!f || f.frame !== frame) throw err('RENDER_SEEK', `frame ${frame} not in 0..${cfg.frames.length - 1}`);
    const scene = draw(f);
    renderer.render(scene, camera);
    const state = readBack(frame, scene);
    scene.traverse((o) => {
      if (o instanceof THREE.Mesh) (o.material as THREE.Material).dispose();
    });
    return state;
  };

  // Warm-up: biên dịch shader và vẽ thử frame 0 trước khi báo sẵn sàng.
  const warm = draw(cfg.frames[0]!);
  renderer.compile(warm, camera);
  renderer.render(warm, camera);

  w.__hf = {
    frameCount: cfg.frames.length,
    async seek(frame: number) {
      const state = render(frame);
      gl.readPixels(0, 0, cfg.width, cfg.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      const row = cfg.width * 4;
      for (let y = 0; y < cfg.height; y++) flipped.set(pixels.subarray((cfg.height - 1 - y) * row, (cfg.height - y) * row), y * row);
      return { state, rgba: toBase64(flipped) };
    },
  };
  w.studio.ready = true;
}

function toBase64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (native) return native.call(bytes);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

window.addEventListener('error', (e) => {
  if (!w.studio.ready && !w.studio.error) w.studio.error = `PAGE_ERROR: ${e.message}`;
});
init().catch((e: unknown) => {
  w.studio.error = e instanceof PageError ? e.message : `PAGE_ERROR: ${String(e)}`;
});
