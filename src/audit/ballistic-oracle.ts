/**
 * Pha 2.2 — Bộ kiểm quỹ đạo đạn đạo (khớp parabol bình phương tối thiểu) & thời điểm chạm sàn thị giác trên đầu ra `SceneFrame`.
 *
 * Phạm vi độc lập với bộ mô phỏng:
 *  - Oracle chỉ dùng `sampleFrame` (đầu ra `SceneFrame` cần chấm) cùng dữ liệu khai báo `film.data` và manifest/rig JSON;
 *    KHÔNG dùng collider, bake hay solver của engine (`src/physics/*`, `src/motion/*`, `src/rig/*`, `src/core/hull.ts`,
 *    `src/core/outline.ts`, `src/core/triangulate.ts`).
 *  - Tự khớp đa thức bậc 2 $y(t) = a t^2 + b t + c$ bằng hệ phương trình chuẩn OLS ⇒ suy ngược gia tốc trọng trường thực tế
 *    $g_{\text{fit}} = -2a$, vận tốc đầu $v_{y0} = b$, hệ số xác định $R^2$, sai số dư lớn nhất (px) và frame chạm mặt đỡ thị giác.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sampleFrame, type Camera, type SceneFrame, type Sprite } from '../scene/sample.ts';
import type { Film } from '../schema/film.ts';

type Pt = [number, number];

export interface ParabolaFitResult {
  sampleCount: number;
  a: number;
  b: number;
  c: number;
  gFitPxPerSec2: number;
  vy0FitPxPerSec: number;
  y0FitPx: number;
  vxFitPxPerSec: number;
  x0FitPx: number;
  apexFitPx: number;
  rSquaredY: number;
  maxResidualYPx: number;
  maxResidualXPx: number;
}

export interface PropFreeFallAudit {
  propId: string;
  surfaceId: string;
  releaseFrame: number;
  visualTouchdownFrame: number;
  freeFallFrameCount: number;
  elapsedFallSec: number;
  fit: ParabolaFitResult;
  firstBounceApexAboveSurfacePx: number;
  settledBoxBottomGapPx: number;
  settledInkBottomGapPx: number;
  postRestMaxJitterPx: number;
  postRestMaxJitterDeg: number;
}

export interface CharacterJumpAudit {
  charId: string;
  airStartVisual: number;
  airEndVisual: number;
  visualTouchdownFrame: number;
  airborneFrameCount: number;
  flightDurationSec: number;
  fit: ParabolaFitResult;
  minAirborneSoleClearancePx: number;
  minPostLandSoleClearancePx: number;
}

function mapSpriteArtToScreen(s: Sprite, pt: Pt): Pt {
  const vx = (pt[0] - s.pivot[0]) * s.scaleX;
  const vy = (pt[1] - s.pivot[1]) * s.scale;
  const r = (s.rot * Math.PI) / 180;
  const cs = Math.cos(r);
  const sn = Math.sin(r);
  return [s.x + (s.paperX ?? 1) * (vx * cs - vy * sn), s.y + vx * sn + vy * cs];
}

function unprojectScreenPoint(
  W: number,
  H: number,
  cam0: { x: number; y: number; zoom: number },
  cam: Camera,
  sx: number,
  sy: number,
  depth: number,
): Pt {
  const p = 1 / (1 + depth);
  const zoomL = cam0.zoom * (1 + (cam.zoom / cam0.zoom - 1) * p);
  const dx = (sx - W / 2) / zoomL;
  const dy = (H / 2 - sy) / zoomL;
  return [dx + cam0.x + (cam.x - cam0.x) * p, dy + cam0.y + (cam.y - cam0.y) * p];
}

function surfaceHeightAt(s: Film['data']['stage']['surfaces'][number], wx: number): number {
  const cx = Math.max(s.x0, Math.min(s.x1, wx));
  if (s.arch && cx >= s.arch.from && cx <= s.arch.to) {
    const u = (cx - s.arch.from) / (s.arch.to - s.arch.from);
    return s.y + s.arch.rise * 4 * u * (1 - u);
  }
  return s.y;
}

function parseSvgOutlinePointsIndependent(svgFile: string, bodyPaths?: readonly number[]): Pt[] {
  const text = readFileSync(svgFile, 'utf8');
  const perElement: Pt[][] = [];
  for (const m of text.matchAll(/<path\b([^>]*)>/gi)) {
    const attrs = m[1]!;
    if (/\bfill\s*=\s*["']none["']/i.test(attrs) || /\bfill\s*:\s*none\b/i.test(attrs)) continue;
    const dm = attrs.match(/\bd\s*=\s*["']([^"']+)["']/i);
    if (!dm) continue;
    const tokens = dm[1]!.match(/[A-Za-z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) ?? [];
    const pts: Pt[] = [];
    let cmd = '';
    let idx = 0;
    let cur: Pt = [0, 0];
    while (idx < tokens.length) {
      const tk = tokens[idx]!;
      if (/[A-Za-z]/.test(tk)) {
        cmd = tk;
        idx++;
        if (cmd === 'Z' || cmd === 'z') continue;
      }
      if (cmd === 'M' || cmd === 'L') {
        cur = [Number(tokens[idx]), Number(tokens[idx + 1])];
        idx += 2;
        pts.push(cur);
        if (cmd === 'M') cmd = 'L';
      } else if (cmd === 'H') {
        cur = [Number(tokens[idx]), cur[1]];
        idx += 1;
        pts.push(cur);
      } else if (cmd === 'V') {
        cur = [cur[0], Number(tokens[idx])];
        idx += 1;
        pts.push(cur);
      } else if (cmd === 'Q') {
        const cx = Number(tokens[idx]);
        const cy = Number(tokens[idx + 1]);
        const ex = Number(tokens[idx + 2]);
        const ey = Number(tokens[idx + 3]);
        idx += 4;
        const [sx, sy] = cur;
        for (let k = 1; k <= 8; k++) {
          const u = k / 8;
          const mu = 1 - u;
          cur = [mu * mu * sx + 2 * mu * u * cx + u * u * ex, mu * mu * sy + 2 * mu * u * cy + u * u * ey];
          pts.push(cur);
        }
      } else {
        break;
      }
    }
    if (pts.length > 0) perElement.push(pts);
  }
  const selected =
    bodyPaths && bodyPaths.length > 0
      ? bodyPaths.filter((i) => i >= 0 && i < perElement.length).map((i) => perElement[i]!)
      : perElement;
  return selected.flat();
}

/** Giải hệ tuyến tính 3×3 bằng khử Gauss chọn phần tử trụ tối đa. */
function solve3x3(A: [number[], number[], number[]], rhs: [number, number, number]): [number, number, number] {
  const M = [
    [A[0][0]!, A[0][1]!, A[0][2]!, rhs[0]],
    [A[1][0]!, A[1][1]!, A[1][2]!, rhs[1]],
    [A[2][0]!, A[2][1]!, A[2][2]!, rhs[2]],
  ];
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) {
      if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    }
    if (piv !== col) {
      const tmp = M[col]!;
      M[col] = M[piv]!;
      M[piv] = tmp;
    }
    const diag = M[col]![col]!;
    if (Math.abs(diag) < 1e-15) throw new Error('Singular Vandermonde system in fitBallisticParabola');
    for (let c = col; c < 4; c++) M[col]![c]! /= diag;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = M[r]![col]!;
      for (let c = col; c < 4; c++) M[r]![c]! -= f * M[col]![c]!;
    }
  }
  return [M[0]![3]!, M[1]![3]!, M[2]![3]!];
}

/** Khớp bình phương tối thiểu độc lập $x(t) = v_x t + x_0$ và $y(t) = a t^2 + b t + c$ trên dãy mẫu thời gian $t_i$ (giây). */
export function fitBallisticParabola(
  timesSec: readonly number[],
  xs: readonly number[],
  ys: readonly number[],
): ParabolaFitResult {
  const n = timesSec.length;
  if (n < 3) {
    throw new Error(`fitBallisticParabola requires at least 3 samples, got ${n}`);
  }
  const t0 = timesSec[0]!;
  const ts = timesSec.map((t) => t - t0);

  let s1 = 0, s2 = 0, s3 = 0, s4 = 0;
  let sy = 0, sty = 0, st2y = 0;
  let sx = 0, stx = 0;
  for (let i = 0; i < n; i++) {
    const t = ts[i]!;
    const t2 = t * t;
    const x = xs[i]!;
    const y = ys[i]!;
    s1 += t;
    s2 += t2;
    s3 += t2 * t;
    s4 += t2 * t2;
    sy += y;
    sty += t * y;
    st2y += t2 * y;
    sx += x;
    stx += t * x;
  }

  const [a, b, c] = solve3x3(
    [
      [s4, s3, s2],
      [s3, s2, s1],
      [s2, s1, n],
    ],
    [st2y, sty, sy],
  );

  const denomX = n * s2 - s1 * s1;
  const vxFitPxPerSec = Math.abs(denomX) > 1e-15 ? (n * stx - s1 * sx) / denomX : 0;
  const x0FitPx = (sx - vxFitPxPerSec * s1) / n;

  const meanY = sy / n;
  let ssTot = 0;
  let ssRes = 0;
  let maxResidualYPx = 0;
  let maxResidualXPx = 0;
  for (let i = 0; i < n; i++) {
    const t = ts[i]!;
    const yPred = a * t * t + b * t + c;
    const xPred = vxFitPxPerSec * t + x0FitPx;
    const ry = Math.abs(ys[i]! - yPred);
    const rx = Math.abs(xs[i]! - xPred);
    if (ry > maxResidualYPx) maxResidualYPx = ry;
    if (rx > maxResidualXPx) maxResidualXPx = rx;
    ssRes += (ys[i]! - yPred) ** 2;
    ssTot += (ys[i]! - meanY) ** 2;
  }

  const rSquaredY = ssTot > 1e-12 ? 1 - ssRes / ssTot : 1;
  const apexFitPx = b > 0 && a < -1e-9 ? c - (b * b) / (4 * a) : Math.max(...ys.map((_, i) => a * ts[i]! * ts[i]! + b * ts[i]! + c));

  return {
    sampleCount: n,
    a,
    b,
    c,
    gFitPxPerSec2: -2 * a,
    vy0FitPxPerSec: b,
    y0FitPx: c,
    vxFitPxPerSec,
    x0FitPx,
    apexFitPx,
    rSquaredY,
    maxResidualYPx,
    maxResidualXPx,
  };
}

/**
 * Đo hoàn toàn độc lập từ `SceneFrame` cho đạo cụ rơi tự do:
 *  - Tìm frame chạm mặt đỡ thị giác đầu tiên (`visualTouchdownFrame`);
 *  - Khớp parabol trọng trường trên cửa sổ rơi tự do `[releaseFrame .. visualTouchdownFrame - 1]`;
 *  - Đo đỉnh nảy lần đầu trên mặt đỡ, khe hở đáy lúc nằm yên và độ rung sau nghỉ.
 */
export function measurePropFreeFallFromSceneFrames(
  film: Film,
  propId: string,
  surfaceId: string,
  releaseFrame: number,
  sampleFrameFn: (film: Film, frame: number) => SceneFrame = sampleFrame,
): PropFreeFallAudit {
  const N = film.data.output.durationFrames;
  const fps = film.data.output.fps;
  const W = film.data.output.width;
  const H = film.data.output.height;
  const cam0 = film.data.camera.keys[0]!;
  const p = film.data.props.find((x) => x.id === propId)!;
  const surf = film.data.stage.surfaces.find((s) => s.id === surfaceId)!;
  const asset = film.assets.get(p.asset)!;

  const boxCornersArt: Pt[] = [
    [0, 0],
    [asset.width, 0],
    [asset.width, asset.height],
    [0, asset.height],
  ];
  const inkPtsArt = parseSvgOutlinePointsIndependent(asset.absPath, p.bodyPaths ?? asset.bodyPaths);

  const wxs: number[] = [];
  const wys: number[] = [];
  const rots: number[] = [];
  const boxGaps: number[] = [];
  const inkGaps: number[] = [];
  const frames: number[] = [];

  for (let fr = releaseFrame; fr < N; fr++) {
    const sf = sampleFrameFn(film, fr);
    const sp = sf.sprites.find((s) => s.id === propId);
    if (!sp) break;
    const [wx, wy] = unprojectScreenPoint(W, H, cam0, sf.camera, sp.x, sp.y, p.depth);
    let minBoxWy = Infinity;
    for (const q of boxCornersArt) {
      const sq = mapSpriteArtToScreen(sp, q);
      const [, qWy] = unprojectScreenPoint(W, H, cam0, sf.camera, sq[0], sq[1], p.depth);
      if (qWy < minBoxWy) minBoxWy = qWy;
    }
    let minInkWy = Infinity;
    for (const q of inkPtsArt) {
      const sq = mapSpriteArtToScreen(sp, q);
      const [, qWy] = unprojectScreenPoint(W, H, cam0, sf.camera, sq[0], sq[1], p.depth);
      if (qWy < minInkWy) minInkWy = qWy;
    }
    const sTop = surfaceHeightAt(surf, wx);
    frames.push(fr);
    wxs.push(wx);
    wys.push(wy);
    rots.push(sp.rot);
    boxGaps.push(minBoxWy - sTop);
    inkGaps.push(minInkWy - sTop);
  }

  // Sử dụng đường đáy hiệu dụng (ink khi outlineCollider=true, box khi mặc định) để bắt frame chạm mặt đỡ thị giác đầu tiên.
  const effectiveGaps = p.outlineCollider ? inkGaps : boxGaps;
  let tdIdx = frames.length - 1;
  for (let i = 1; i < frames.length; i++) {
    const prevDy = i >= 2 ? wys[i - 1]! - wys[i - 2]! : -1;
    const curDy = wys[i]! - wys[i - 1]!;
    // Chạm mặt đỡ khi đáy cách mặt ≤ 1.5 px HOẶC vận tốc đứng nảy đảo chiều tăng vọt sau khi đang rơi xuống!
    if (effectiveGaps[i]! <= 1.5 || (i >= 2 && prevDy < -1.0 && curDy > prevDy + 2.0)) {
      tdIdx = i;
      break;
    }
  }

  const ffCount = Math.max(3, tdIdx);
  const fit = fitBallisticParabola(
    frames.slice(0, ffCount).map((fr) => fr / fps),
    wxs.slice(0, ffCount),
    wys.slice(0, ffCount),
  );

  // Tìm đỉnh nảy đầu tiên sau thời điểm chạm mặt đỡ thị giác
  let firstBounceApexAboveSurfacePx = 0;
  for (let i = tdIdx; i < effectiveGaps.length - 1; i++) {
    if (effectiveGaps[i]! > 3.0 && effectiveGaps[i]! >= (effectiveGaps[i - 1] ?? 0) && effectiveGaps[i]! > effectiveGaps[i + 1]!) {
      firstBounceApexAboveSurfacePx = effectiveGaps[i]!;
      break;
    }
  }

  // Đo khe hở lúc nghỉ và độ rung ở 6 frame cuối phim
  const tailStart = Math.max(0, frames.length - 6);
  const refWx = wxs.at(-1)!;
  const refWy = wys.at(-1)!;
  const refRot = rots.at(-1)!;
  let postRestMaxJitterPx = 0;
  let postRestMaxJitterDeg = 0;
  for (let i = tailStart; i < frames.length; i++) {
    postRestMaxJitterPx = Math.max(postRestMaxJitterPx, Math.hypot(wxs[i]! - refWx, wys[i]! - refWy));
    postRestMaxJitterDeg = Math.max(postRestMaxJitterDeg, Math.abs(rots[i]! - refRot));
  }

  const visualTouchdownFrame = frames[tdIdx]!;
  return {
    propId,
    surfaceId,
    releaseFrame,
    visualTouchdownFrame,
    freeFallFrameCount: tdIdx,
    elapsedFallSec: (visualTouchdownFrame - releaseFrame) / fps,
    fit,
    firstBounceApexAboveSurfacePx,
    settledBoxBottomGapPx: boxGaps.at(-1)!,
    settledInkBottomGapPx: inkGaps.at(-1)!,
    postRestMaxJitterPx,
    postRestMaxJitterDeg,
  };
}

/**
 * Đo hoàn toàn độc lập từ `SceneFrame` cho cú nhảy của nhân vật (`pelvis` + 2 điểm tiếp đất `rig.ground` trên sprite bàn chân):
 *  - Tự phát hiện cửa sổ bay trên không khi CẢ HAI đế giày cao hơn mặt đất > 1.0 px;
 *  - Khớp parabol trọng trường trên `pelvis(t)` trong suốt pha bay;
 *  - Đo khoảng hở đế giày nhỏ nhất trên không và sau khi tiếp đất.
 */
export function measureCharacterJumpFromSceneFrames(
  film: Film,
  charId: string,
  sampleFrameFn: (film: Film, frame: number) => SceneFrame = sampleFrame,
): CharacterJumpAudit {
  const N = film.data.output.durationFrames;
  const fps = film.data.output.fps;
  const W = film.data.output.width;
  const H = film.data.output.height;
  const cam0 = film.data.camera.keys[0]!;
  const c = film.data.characters.find((x) => x.id === charId)!;
  const packDir = film.packs.get(c.pack)!.dir;
  const rigJson = JSON.parse(readFileSync(join(packDir, 'rig.json'), 'utf8')) as {
    ground: string[];
    contacts: Record<string, { bone: string; anchor: string }>;
  };
  const groundDefs = rigJson.ground.map((cid) => rigJson.contacts[cid]!);
  const startSurf = film.data.stage.surfaces.find((s) => s.id === c.on)!;
  const plane = startSurf.plane ?? 'main';
  const samePlaneSurfs = film.data.stage.surfaces.filter((s) => (s.plane ?? 'main') === plane);

  const pelvisWx: number[] = new Array(N);
  const pelvisWy: number[] = new Array(N);
  const minSoleClearance: number[] = new Array(N);

  for (let fr = 0; fr < N; fr++) {
    const sf = sampleFrameFn(film, fr);
    const pSp = sf.sprites.find((s) => s.id === `${charId}/pelvis`)!;
    const [pwx, pwy] = unprojectScreenPoint(W, H, cam0, sf.camera, pSp.x, pSp.y, c.depth);
    pelvisWx[fr] = pwx;
    pelvisWy[fr] = pwy;

    let minFootGap = Infinity;
    for (const gd of groundDefs) {
      const fSp = sf.sprites.find((s) => s.id === `${charId}/${gd.bone}`)!;
      const fAsset = film.assets.get(fSp.asset)!;
      const anchorArt = fAsset.anchors[gd.anchor]!;
      const scr = mapSpriteArtToScreen(fSp, [anchorArt[0], anchorArt[1]]);
      const [fwx, fwy] = unprojectScreenPoint(W, H, cam0, sf.camera, scr[0], scr[1], c.depth);
      // Tìm mặt đỡ cùng mặt phẳng ngay bên dưới bàn chân (hoặc gần nhất dưới pelvis)
      let groundY = -Infinity;
      for (const s of samePlaneSurfs) {
        if (fwx >= s.x0 - 4 && fwx <= s.x1 + 4) {
          const sy = surfaceHeightAt(s, fwx);
          if (sy <= pwy && sy > groundY) groundY = sy;
        }
      }
      if (!Number.isFinite(groundY)) {
        // Khi đang bay ngang qua khe hở giữa 2 bờ, so với cao độ của hai bờ liền kề
        groundY = Math.max(...samePlaneSurfs.filter((s) => surfaceHeightAt(s, fwx) <= pwy).map((s) => surfaceHeightAt(s, fwx)));
      }
      minFootGap = Math.min(minFootGap, fwy - groundY);
    }
    minSoleClearance[fr] = minFootGap;
  }

  // Chọn đoạn liên thông dài nhất mà cả hai chân đều rời mặt đất (> 1.0 px): đó chính là pha bay đạn đạo của cú nhảy!
  let bestStart = -1;
  let bestEnd = -1;
  let curStart = -1;
  for (let fr = 0; fr < N; fr++) {
    if (minSoleClearance[fr]! > 1.0) {
      if (curStart < 0) curStart = fr;
      if (fr - curStart > bestEnd - bestStart) {
        bestStart = curStart;
        bestEnd = fr;
      }
    } else {
      curStart = -1;
    }
  }
  if (bestStart < 0 || bestEnd - bestStart < 2) {
    throw new Error(`No airborne ballistic jump window detected on SceneFrame for character "${charId}"`);
  }

  // Bao gồm cả 2 mút giậm nhảy (`bestStart - 1`) và chạm đất (`bestEnd + 1`) vốn nằm đúng trên cùng parabol trọng trường!
  const fitStart = Math.max(0, bestStart - 1);
  const fitEnd = Math.min(N - 1, bestEnd + 1);
  const times: number[] = [];
  const xs: number[] = [];
  const ys: number[] = [];
  for (let fr = fitStart; fr <= fitEnd; fr++) {
    times.push(fr / fps);
    xs.push(pelvisWx[fr]!);
    ys.push(pelvisWy[fr]!);
  }
  const fit = fitBallisticParabola(times, xs, ys);

  let minAirborneSoleClearancePx = Infinity;
  for (let fr = bestStart; fr <= bestEnd; fr++) {
    minAirborneSoleClearancePx = Math.min(minAirborneSoleClearancePx, minSoleClearance[fr]!);
  }

  let minPostLandSoleClearancePx = Infinity;
  for (let fr = fitEnd; fr < Math.min(N, fitEnd + 24); fr++) {
    minPostLandSoleClearancePx = Math.min(minPostLandSoleClearancePx, minSoleClearance[fr]!);
  }

  return {
    charId,
    airStartVisual: bestStart,
    airEndVisual: bestEnd,
    visualTouchdownFrame: fitEnd,
    airborneFrameCount: bestEnd - bestStart + 1,
    flightDurationSec: (fitEnd - fitStart) / fps,
    fit,
    minAirborneSoleClearancePx,
    minPostLandSoleClearancePx,
  };
}
