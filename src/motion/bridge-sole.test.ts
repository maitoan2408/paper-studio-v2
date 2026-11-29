/**
 * Hậu kiểm Codex @3ef8885 — bridgeVisibleSole: khe hở nét giày phải xét TOÀN BỘ CẠNH của từng vòng khép kín, không chỉ
 * đỉnh. Ba phép đo độc lập nhau: (1) solver footprint.ts ringClearance — điểm ứng viên theo cạnh; (2) QA footing.ts
 * pairwiseClearance — theo cặp (cạnh giày, đoạn mặt) trên SceneFrame; (3) lấy mẫu dày 0,05 px dọc mọi cạnh (trong test).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadFilm, type Film } from '../schema/film.ts';
import { footFromFrame, pairwiseClearance, stancePhases } from './footing.ts';
import { ringClearance } from './footprint.ts';
import { terrainOf, type Terrain } from '../core/terrain.ts';
import { sampleFrame } from '../scene/sample.ts';
import type { V2 } from '../core/space.ts';

const tmp = mkdtempSync(join(tmpdir(), 'ps-sole-'));
const variant = (id: string, edit: (d: any) => void) => {
  const d = JSON.parse(readFileSync(`examples/films/${id}.json`, 'utf8'));
  edit(d);
  d.id = `${id}-v${Math.random().toString(36).slice(2, 8)}`;
  const p = join(tmp, `${d.id}.json`);
  writeFileSync(p, JSON.stringify(d));
  return () => loadFilm(p, 'assets');
};
const code = (c: string, re?: RegExp) => (e: Error) => e.message.startsWith(`${c}:`) && (!re || re.test(e.message));
/** Fixture trong STATE: m3-bridge-high, walks = [], chỉ đổi vòm của bridge-front. */
const bump = (arch: { from: number; to: number; rise: number }) => variant('m3-bridge-high', (d) => {
  d.walks = [];
  d.stage.surfaces.find((s: any) => s.id === 'bridge-front').arch = arch;
});

/** (3) Lấy mẫu dày dọc mọi cạnh của mọi vòng — phép đo thứ ba, độc lập với hai phép theo điểm ứng viên. */
function denseClearance(T: Terrain, rings: V2[][], step = 0.05): number {
  let g = Infinity;
  for (const ring of rings) ring.forEach((P, i) => {
    const Q = ring[(i + 1) % ring.length]!;
    const n = Math.max(1, Math.ceil(Math.hypot(Q[0] - P[0], Q[1] - P[1]) / step));
    for (let k = 0; k <= n; k++) {
      const x = P[0] + ((Q[0] - P[0]) * k) / n, y = P[1] + ((Q[1] - P[1]) * k) / n;
      if (x >= T.x0 && x <= T.x1) g = Math.min(g, y - T.height(x));
    }
  });
  return g;
}

test('synthetic: a terrain peak between two shoe vertices is caught by both edge methods (vertex-only would miss it)', () => {
  // giày = hình vuông [0, 10] × [1, 6]; gờ nhọn cao 3 tại x 5 (giữa hai đỉnh đáy x 0 và x 10)
  const T = terrainOf({ id: 'syn', y: 0, x0: -50, x1: 50, arch: { from: 4, to: 6, rise: 3 } });
  const shoe: V2[][] = [[[0, 1], [10, 1], [10, 6], [0, 6]]];
  const vertexOnly = Math.min(...shoe[0]!.map((q) => q[1] - T.height(q[0])));
  assert.equal(vertexOnly, 1);
  const a = ringClearance(T, shoe), b = pairwiseClearance(T.points, shoe), c = denseClearance(T, shoe);
  assert.deepEqual([a.gap, a.at], [-2, 5]);
  assert.deepEqual([b.gap, b.at], [-2, 5]);
  assert.ok(Math.abs(c - -2) < 1e-9);
  // hai vòng: cạnh không được nối giữa hai vòng khác nhau (vòng thứ hai nằm cao, không đổi kết quả)
  assert.equal(ringClearance(T, [...shoe, [[20, 30], [30, 30], [30, 40]]]).gap, -2);
});

test('bump fixture (STATE): arch {242, 246, rise 4} under Tam\'s loaded sole.l at f0 — no foot angle keeps the shoe out: FOOT_PENETRATION', () => {
  assert.throws(bump({ from: 242, to: 246, rise: 4 }), code('FOOT_PENETRATION', /^FOOT_PENETRATION: tam\.leg\.l frame 0 — with the loaded sole at x=246\.\d\d on "bridge-front", the drawn shoe \(tam-foot\) cuts [12]\.\d{3} px into the surface at x=24[3-5]\.\d\d for the best foot angle -?\d+\.\d\d° \(allowed -0\.5 … 1\.90 px; flat clearance 1\.40\): the ground under the shoe is too uneven/));
});

test('bump fixture, rise 2: the best angle keeps the whole shoe edge within the band — accepted, and all three measures agree', () => {
  const f = bump({ from: 242, to: 246, rise: 2 })();
  const ci = f.data.characters.findIndex((c) => c.id === 'tam');
  const sf = sampleFrame(f, 0);
  const ft = footFromFrame(f, sf, ci, 'sole.l');
  const T = terrainOf(f.data.stage.surfaces.find((s) => s.id === 'bridge-front')!);
  // sườn gờ dốc ~63°: lấy mẫu dày bước 0,01 px (sai số ≤ bước × độ dốc)
  const q = pairwiseClearance(T.points, ft.outline), s = ringClearance(T, ft.outline), d = denseClearance(T, ft.outline, 0.01);
  assert.ok(q.gap >= -0.5 && q.gap <= 1.9, `QA ${q.gap}`);
  assert.ok(Math.abs(q.gap - s.gap) < 1e-6 && Math.abs(q.gap - d) < 1e-3, `QA ${q.gap} solver-method ${s.gap} dense ${d}`);
});

test('control: the same bump moved to [−2, 2] (rise 4) is valid and the shoe sits at the flat clearance +1.40 px', () => {
  const f = bump({ from: -2, to: 2, rise: 4 })();
  const ci = f.data.characters.findIndex((c) => c.id === 'tam');
  const ph = stancePhases(f, ci, 0, 1).find((p) => p.contact === 'sole.l')!;
  assert.ok(Math.abs(ph.gapMin - 1.4) < 1e-6, `${ph.gapMin}`);
});

test('all three measures agree on every stance frame of the bridge films and the stop / scaled fixtures (whole-edge clearance)', () => {
  const films: [string, Film][] = [
    ['low', loadFilm('examples/films/m3-bridge-low.json', 'assets')],
    ['high', loadFilm('examples/films/m3-bridge-high.json', 'assets')],
    ['stop200', variant('m3-bridge-high', (d) => (d.walks[0].toX = 200))()],
    ['var55', variant('m3-bridge-low', (d) => {
      for (const s of d.stage.surfaces) if (s.arch) s.arch.rise = 55;
      d.characters.find((c: any) => c.id === 'tam').scale = 1.5;
      d.characters.find((c: any) => c.id === 'lan').scale = 1.15;
      d.output.durationFrames = 340; d.camera.keys.at(-1).frame = 339;
      for (const t of d.timeline) t.durationFrames = 340;
      for (const w of d.walks) w.durationFrames = 300;
    })()],
  ];
  for (const [name, f] of films) {
    f.data.characters.forEach((c, ci) => {
      const T = terrainOf(f.data.stage.surfaces.find((s) => s.id === c.on)!);
      for (const p of stancePhases(f, ci)) {
        for (const fr of new Set([p.from, p.gapMinFrame, p.to])) {
          const ft = footFromFrame(f, sampleFrame(f, fr), ci, p.contact);
          const q = pairwiseClearance(T.points, ft.outline).gap, s = ringClearance(T, ft.outline).gap, d = denseClearance(T, ft.outline);
          assert.ok(Math.abs(q - s) < 1e-6 && Math.abs(q - d) < 2e-3, `${name} ${c.id} ${p.contact} f${fr}: QA ${q} solver-method ${s} dense ${d}`);
          assert.ok(q >= -0.5 && q <= c.scale + 0.5, `${name} ${c.id} ${p.contact} f${fr}: ${q}`);
        }
      }
    });
  }
});
