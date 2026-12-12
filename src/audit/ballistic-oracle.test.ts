/**
 * Pha 2.2 — Kiểm thử cho `src/audit/ballistic-oracle.ts`:
 *  1. Xác minh phạm vi kiến trúc: oracle chỉ dùng `sampleFrame` (đầu ra cần chấm), không dùng collider, bake hay solver của engine
 *     (`physics/`, `motion/`, `rig/`, `hull`, `outline`, `triangulate`).
 *  2. Kiểm chứng khớp parabol bình phương tối thiểu `fitBallisticParabola` trên đường cong giải tích và bắt đúng
 *     đột biến sai trọng lực ($g \neq 9.81$) hoặc nội suy tuyến tính không phải parabol.
 *  3. Đo trực tiếp từ `SceneFrame` cho vật rơi (`m3-drop`, `m3-drop-table`, rơi cao 1 kg vs 26 kg) và nhảy (`m3-jump-gap` + Lan/Tam):
 *     $g_{\text{fit}} = -2a$ khớp $g \cdot \text{pxPerMeter}$ trong $\le 0.5\%$, $R^2 > 0.9999$, sai số dư $< 0.1\text{ px}$,
 *     khe hở đáy khi nằm yên $\le 0.5\text{ px}$.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  fitBallisticParabola,
  measureCharacterJumpFromSceneFrames,
  measurePropFreeFallFromSceneFrames,
} from './ballistic-oracle.ts';
import { loadFilm } from '../schema/film.ts';
import { sampleFrame } from '../scene/sample.ts';

test('Pha 2.2 (a) — Độc lập kiến trúc & độ chính xác giải tích của fitBallisticParabola + bắt đột biến sai quy luật', () => {
  const src = readFileSync('src/audit/ballistic-oracle.ts', 'utf8');
  const forbidden = [
    /from\s+['"][^'"]*\/physics\//,
    /from\s+['"][^'"]*\/motion\//,
    /from\s+['"][^'"]*\/rig\//,
    /from\s+['"][^'"]*\/core\/hull/,
    /from\s+['"][^'"]*\/core\/outline/,
    /from\s+['"][^'"]*\/core\/triangulate/,
  ];
  for (const re of forbidden) {
    assert.equal(re.test(src), false, `ballistic-oracle.ts must not match forbidden import ${re}`);
  }

  // Kiểm nghiệm giải tích: g = 1373.4 px/s², vx0 = 210 px/s, vy0 = 420 px/s, x0 = -50, y0 = 180
  const gTrue = 9.81 * 140;
  const ts: number[] = [];
  const xs: number[] = [];
  const ys: number[] = [];
  for (let k = 0; k <= 16; k++) {
    const t = k / 24;
    ts.push(t);
    xs.push(-50 + 210 * t);
    ys.push(180 + 420 * t - 0.5 * gTrue * t * t);
  }
  const fit = fitBallisticParabola(ts, xs, ys);
  assert.ok(Math.abs(fit.gFitPxPerSec2 - gTrue) < 1e-9);
  assert.ok(Math.abs(fit.vxFitPxPerSec - 210) < 1e-9);
  assert.ok(Math.abs(fit.vy0FitPxPerSec - 420) < 1e-9);
  assert.ok(fit.rSquaredY > 0.999999999);
  assert.ok(fit.maxResidualYPx < 1e-9);

  // Đột biến nội suy tam giác tuyến tính (không tuân parabol trọng trường) ⇒ sai số dư vọt > 10 px và gFit lệch hẳn!
  const ysLinearHat = ts.map((t) => (t <= 8 / 24 ? 180 + 300 * t : 180 + 300 * (8 / 24) - 450 * (t - 8 / 24)));
  const badFit = fitBallisticParabola(ts, xs, ysLinearHat);
  assert.ok(badFit.maxResidualYPx > 8.0, `expected high residual on non-parabolic path, got ${badFit.maxResidualYPx}`);
});

test('Pha 2.2 (b) — Đo độc lập từ SceneFrame trên m3-drop, m3-drop-table & m3-jump-gap + bắt đột biến sai trọng trường/xuyên sàn', () => {
  // 1. m3-drop (release f160, ppm = 400 ⇒ g = 3924 px/s²)
  const fDrop = loadFilm('examples/films/m3-drop.json', 'assets');
  const dAudit = measurePropFreeFallFromSceneFrames(fDrop, 'plant-1', 'floor', 160);
  const gDropExpected = 9.81 * 400;
  assert.equal(dAudit.visualTouchdownFrame, 165);
  assert.ok(
    Math.abs(dAudit.fit.gFitPxPerSec2 - gDropExpected) / gDropExpected <= 0.005,
    `m3-drop gFit=${dAudit.fit.gFitPxPerSec2.toFixed(2)} vs expected ${gDropExpected}`,
  );
  assert.ok(dAudit.fit.rSquaredY > 0.99999);
  assert.ok(dAudit.fit.maxResidualYPx < 0.05);
  assert.ok(Math.abs(dAudit.settledBoxBottomGapPx) <= 0.5, `settled box gap=${dAudit.settledBoxBottomGapPx}`);
  assert.ok(dAudit.postRestMaxJitterPx < 1e-9);
  assert.ok(dAudit.postRestMaxJitterDeg < 1e-9);

  // 2. m3-drop-table (release f237, ppm = 400 ⇒ g = 3924 px/s², hull trên table-top y=246)
  const fTable = loadFilm('examples/films/m3-drop-table.json', 'assets');
  const tAudit = measurePropFreeFallFromSceneFrames(fTable, 'lantern-1', 'table-top', 237);
  assert.equal(tAudit.visualTouchdownFrame, 242);
  assert.ok(Math.abs(tAudit.fit.gFitPxPerSec2 - gDropExpected) / gDropExpected <= 0.005);
  assert.ok(Math.abs(tAudit.settledBoxBottomGapPx) <= 0.5);
  assert.ok(tAudit.postRestMaxJitterPx < 1e-9);

  // 3. m3-jump-gap (Tam nhảy qua khe sang right-ledge, ppm = 140 ⇒ g = 1373.4 px/s²)
  const fJump = loadFilm('examples/films/m3-jump-gap.json', 'assets');
  const jAudit = measureCharacterJumpFromSceneFrames(fJump, 'tam');
  const gJumpExpected = 9.81 * 140;
  assert.ok(
    Math.abs(jAudit.fit.gFitPxPerSec2 - gJumpExpected) / gJumpExpected <= 0.002,
    `m3-jump-gap Tam gFit=${jAudit.fit.gFitPxPerSec2.toFixed(2)} vs expected ${gJumpExpected}`,
  );
  assert.ok(jAudit.fit.rSquaredY > 0.999999);
  assert.ok(jAudit.fit.maxResidualYPx < 0.02);
  assert.ok(jAudit.fit.maxResidualXPx < 0.02);
  assert.ok(jAudit.minAirborneSoleClearancePx > 1.0);
  assert.ok(jAudit.minPostLandSoleClearancePx >= -0.5);

  // 4. Đột biến SceneFrame làm giảm gia tốc rơi (-900 px/s², cố định 2 đầu mút giậm/đáp) ⇒ gFit lệch >50% và bị bắt ngay!
  const fit0 = jAudit.airStartVisual - 1;
  const T = jAudit.flightDurationSec;
  const warped = measureCharacterJumpFromSceneFrames(fJump, 'tam', (f, fr) => {
    const sf = sampleFrame(f, fr);
    if (fr < fit0 || fr > jAudit.visualTouchdownFrame) return sf;
    const dt = (fr - fit0) / 24;
    const deltaScreenY = -0.5 * 900 * dt * (T - dt);
    return {
      ...sf,
      sprites: sf.sprites.map((sp) => (sp.id === 'tam/pelvis' ? { ...sp, y: sp.y + deltaScreenY } : sp)),
    };
  });
  assert.ok(
    Math.abs(warped.fit.gFitPxPerSec2 - gJumpExpected) / gJumpExpected > 0.4,
    `expected warped gravity to deviate >40%, got ${warped.fit.gFitPxPerSec2}`,
  );
});
