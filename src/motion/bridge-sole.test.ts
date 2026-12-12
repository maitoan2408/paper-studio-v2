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
import { loadFilm, type Film, type FilmData } from '../schema/film.ts';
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

/**
 * Phép đo độc lập A1 trực tiếp từ `SceneFrame` (`sf.sprites` + `sf.shapes`):
 *  - Chiếu các vòng khép kín của đế giày qua `spriteToScreen` rồi đổi ngược về hệ thế giới;
 *  - Đọc đường gấp khúc mặt cầu trực tiếp từ `sf.shapes` trong `SceneFrame` (nửa trên của đa giác dải mặt cầu vẽ ra;
 *    nếu mặt phẳng không khai `look` thì lấy đoạn phẳng `[x0, y] → [x1, y]`);
 *  - Xét giao của TỪNG CẠNH khép kín của đế giày với đường dọc qua mỗi đỉnh mặt cầu, VÀ NGƯỢC LẠI (đường dọc qua mỗi
 *    đỉnh đế giày cắt từng đoạn mặt cầu); đồng thời đo khoảng cách Euclid có dấu cạnh–cạnh (`edgeDist`).
 */
function independentSceneFrameSoleClearance(
  film: Film,
  sf: ReturnType<typeof sampleFrame>,
  ci: number,
  contact: 'sole.l' | 'sole.r',
): { verticalGap: number; verticalAtX: number; edgeDist: number } {
  const c = film.data.characters[ci]!;
  const ft = footFromFrame(film, sf, ci, contact);
  const surf = film.data.stage.surfaces.find((s) => s.id === c.on)!;
  const shape = sf.shapes?.find((sh) => sh.id === surf.id);
  const surfDepth = surf.look?.depth ?? c.depth;
  const { width: W, height: H } = film.data.output;
  const cam = sf.camera;
  const cam0 = film.data.camera.keys[0]!;
  const p = 1 / (1 + surfDepth);
  const z = cam0.zoom * (1 + (cam.zoom / cam0.zoom - 1) * p);
  const unproj = (pt: V2): V2 => [
    (pt[0] - W / 2) / z + cam0.x + (cam.x - cam0.x) * p,
    -(pt[1] - H / 2) / z + cam0.y + (cam.y - cam0.y) * p,
  ];
  const bridgePts: V2[] = shape
    ? shape.points.slice(0, shape.points.length / 2).map(unproj)
    : [[surf.x0, surf.y], [surf.x1, surf.y]];

  let verticalGap = Infinity;
  let verticalAtX = NaN;
  const evalVerticalAt = (shoeA: V2, shoeB: V2, surfA: V2, surfB: V2, x: number) => {
    const sy =
      shoeA[0] === shoeB[0]
        ? Math.min(shoeA[1], shoeB[1])
        : shoeA[1] + ((x - shoeA[0]) / (shoeB[0] - shoeA[0])) * (shoeB[1] - shoeA[1]);
    const by =
      surfA[0] === surfB[0]
        ? Math.max(surfA[1], surfB[1])
        : surfA[1] + ((x - surfA[0]) / (surfB[0] - surfA[0])) * (surfB[1] - surfA[1]);
    const g = sy - by;
    if (g < verticalGap) {
      verticalGap = g;
      verticalAtX = x;
    }
  };

  // (1) Đường dọc qua mỗi đỉnh mặt cầu cắt từng cạnh khép kín của đế giày:
  for (const ring of ft.outline) {
    for (let i = 0; i < ring.length; i++) {
      const P = ring[i]!, Q = ring[(i + 1) % ring.length]!;
      const sLo = Math.min(P[0], Q[0]), sHi = Math.max(P[0], Q[0]);
      for (let j = 0; j + 1 < bridgePts.length; j++) {
        const A = bridgePts[j]!, B = bridgePts[j + 1]!;
        const bLo = Math.min(A[0], B[0]), bHi = Math.max(A[0], B[0]);
        for (const vx of [A[0], B[0]]) {
          if (vx >= sLo - 1e-9 && vx <= sHi + 1e-9 && vx >= bLo - 1e-9 && vx <= bHi + 1e-9) {
            evalVerticalAt(P, Q, A, B, Math.max(Math.max(sLo, bLo), Math.min(Math.min(sHi, bHi), vx)));
          }
        }
        // (2) Ngược lại: đường dọc qua mỗi đỉnh đế giày cắt từng đoạn mặt cầu:
        for (const ux of [P[0], Q[0]]) {
          if (ux >= sLo - 1e-9 && ux <= sHi + 1e-9 && ux >= bLo - 1e-9 && ux <= bHi + 1e-9) {
            evalVerticalAt(P, Q, A, B, Math.max(Math.max(sLo, bLo), Math.min(Math.min(sHi, bHi), ux)));
          }
        }
      }
    }
  }

  // Khoảng cách Euclid có dấu cạnh–cạnh (âm khi cạnh giày lún dưới đoạn mặt cầu, dương = khoảng cách đoạn–đoạn 2D):
  const ptSegDist = (pt: V2, a: V2, b: V2): number => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    if (l2 === 0) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
    const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / l2));
    return Math.hypot(pt[0] - (a[0] + t * dx), pt[1] - (a[1] + t * dy));
  };
  let edgeDist = Infinity;
  if (verticalGap < 0) {
    for (const ring of ft.outline) {
      for (let i = 0; i < ring.length; i++) {
        const P = ring[i]!, Q = ring[(i + 1) % ring.length]!;
        const sLo = Math.min(P[0], Q[0]), sHi = Math.max(P[0], Q[0]);
        const shoeY = (x: number) => (sLo === sHi ? Math.min(P[1], Q[1]) : P[1] + ((x - P[0]) / (Q[0] - P[0])) * (Q[1] - P[1]));
        for (let j = 0; j + 1 < bridgePts.length; j++) {
          const A = bridgePts[j]!, B = bridgePts[j + 1]!;
          const lo = Math.max(sLo, A[0]), hi = Math.min(sHi, B[0]);
          if (lo > hi) continue;
          const cosSlope = (B[0] - A[0]) / Math.hypot(B[0] - A[0], B[1] - A[1]);
          for (const x of [lo, hi]) {
            const by = A[1] + ((x - A[0]) / (B[0] - A[0])) * (B[1] - A[1]);
            const dn = (shoeY(x) - by) * cosSlope;
            if (dn < edgeDist) edgeDist = dn;
          }
        }
      }
    }
  } else {
    const xMin = bridgePts[0]![0], xMax = bridgePts.at(-1)![0];
    for (const ring of ft.outline) {
      for (let i = 0; i < ring.length; i++) {
        const P = ring[i]!, Q = ring[(i + 1) % ring.length]!;
        if (Math.max(P[0], Q[0]) < xMin || Math.min(P[0], Q[0]) > xMax) continue;
        for (let j = 0; j + 1 < bridgePts.length; j++) {
          const A = bridgePts[j]!, B = bridgePts[j + 1]!;
          const d = Math.min(ptSegDist(P, A, B), ptSegDist(Q, A, B), ptSegDist(A, P, Q), ptSegDist(B, P, Q));
          if (d < edgeDist) edgeDist = d;
        }
      }
    }
  }
  return { verticalGap, verticalAtX, edgeDist };
}

test('Việc A (A1–A3): ma trận Tam & Lan × sole.l & sole.r × gờ hẹp / pha vung chân / dốc lớn / vòm thấp / vòm cao / mặt phẳng + báo rõ tên hành động, frame, khe hở', async () => {
  const { compilePhysicsIntents } = await import('./intent.ts');
  const { loadArtPack } = await import('../schema/art-pack.ts');
  const { loadPackMotion } = await import('../schema/film.ts');

  // 1. Gờ hẹp nằm GIỮA hai đỉnh liên tiếp của cạnh đế cho cả 4 tổ hợp (Tam/Lan × sole.l/sole.r):
  //    - rise = 4: bất khả thi ⇒ FOOT_PENETRATION phải nêu rõ tên hành động (action=standing), frame và khe hở (clearance);
  //    - rise = 2: khả thi ⇒ qua loadFilm và phép đo độc lập từ SceneFrame (sf.shapes + sf.sprites) đạt ≥ −0.5 px;
  //    - đối chứng dời gờ sang [−2, 2] rise = 4 ⇒ khe hở đúng bằng nền phẳng (+1.40 Tam / +1.10 Lan).
  const narrowCases: [string, 'sole.l' | 'sole.r', string, number, number, number][] = [
    ['tam', 'sole.l', 'bridge-front', 242, 246, 1.4],
    ['tam', 'sole.r', 'bridge-front', 331, 335, 1.4],
    ['lan', 'sole.l', 'bridge-back', -267, -263, 1.1],
    ['lan', 'sole.r', 'bridge-back', -319.9, -316.9, 1.1],
  ];
  for (const [who, leg, surfId, x0, x1, flatExpected] of narrowCases) {
    assert.throws(
      variant('m3-bridge-high', (d) => {
        d.walks = [];
        const s = d.stage.surfaces.find((x: any) => x.id === surfId);
        s.arch = { from: x0, to: x1, rise: 4 };
        s.friction = 5;
      }),
      (e: unknown) => {
        if (!(e instanceof Error) || !e.message.startsWith(`FOOT_PENETRATION: ${who}.leg.${leg.slice(-1)} `)) return false;
        assert.match(e.message, /action=standing/, `expected action=standing in ${who} ${leg}: ${e.message}`);
        assert.match(e.message, /frame 0/, `expected frame 0 in ${who} ${leg}: ${e.message}`);
        assert.match(e.message, /clearance=-\d+\.\d{3} px/, `expected signed clearance px in ${who} ${leg}: ${e.message}`);
        return true;
      },
    );

    const fRise2 = variant('m3-bridge-high', (d) => {
      d.walks = [];
      const s = d.stage.surfaces.find((x: any) => x.id === surfId);
      s.arch = { from: x0, to: x1, rise: 2 };
      s.friction = 5;
    })();
    const ci = fRise2.data.characters.findIndex((c) => c.id === who);
    const ind2 = independentSceneFrameSoleClearance(fRise2, sampleFrame(fRise2, 0), ci, leg);
    assert.ok(ind2.verticalGap >= -0.5 && ind2.verticalGap <= flatExpected + 0.5, `${who} ${leg} rise=2 verticalGap=${ind2.verticalGap}`);
    assert.ok(ind2.edgeDist >= -0.5, `${who} ${leg} rise=2 edgeDist=${ind2.edgeDist}`);
  }

  const fCtrl = bump({ from: -2, to: 2, rise: 4 })();
  for (const [who, expected] of [['tam', 1.4], ['lan', 1.1]] as const) {
    const ci = fCtrl.data.characters.findIndex((c) => c.id === who);
    for (const leg of ['sole.l', 'sole.r'] as const) {
      const ind = independentSceneFrameSoleClearance(fCtrl, sampleFrame(fCtrl, 0), ci, leg);
      assert.ok(Math.abs(ind.verticalGap - expected) < 1e-6, `control [-2,2] ${who} ${leg}: ${ind.verticalGap}`);
      assert.ok(Math.abs(ind.edgeDist - expected) < 1e-6, `control [-2,2] edgeDist ${who} ${leg}: ${ind.edgeDist}`);
    }
  }

  // 2. Đi bộ qua gờ hẹp mà hai bước trụ giạng qua gờ nhưng bàn chân ĐANG VUNG (lift > 0) quệt xuyên đỉnh gờ:
  //    cả validator (walks) lẫn compiler (moveTo) phải bắt FOOT_PENETRATION trên ĐÚNG nhân vật đó kèm tên hành động, frame và khe hở!
  for (const [who, surfId, fromX, toX] of [
    ['tam', 'bridge-front', -6, 6],
    ['lan', 'bridge-back', 10, 22],
  ] as const) {
    assert.throws(
      variant('m3-bridge-low', (d) => {
        const N = 390;
        d.output.durationFrames = N;
        d.camera.keys.at(-1).frame = N - 1;
        for (const t of d.timeline) t.durationFrames = N;
        for (const w of d.walks) w.durationFrames = 350;
        for (const s of d.stage.surfaces) {
          if (s.id === surfId) { s.arch = { from: fromX, to: toX, rise: 6 }; s.friction = 5; }
          else delete s.arch;
        }
      }),
      (e: unknown) => {
        if (!(e instanceof Error) || !e.message.startsWith(`FOOT_PENETRATION: ${who}.leg.`)) return false;
        assert.match(e.message, /action=film\.walks\[\d+\] \(walk\)/, `expected walk action name for ${who}: ${e.message}`);
        assert.match(e.message, /frame \d+/, `expected frame in ${who}: ${e.message}`);
        assert.match(e.message, /clearance=-\d+\.\d{3} px/, `expected signed clearance in ${who}: ${e.message}`);
        return true;
      },
    );
  }

  // Qua compilePhysicsIntents (moveTo trên mặt cong xuong-giay): phải trả FAILED / FOOT_PENETRATION kèm id & loại intent!
  {
    const samplePack = loadArtPack('assets/sample-m0');
    const xuongPack = loadArtPack('assets/xuong-giay');
    const xuongMotion = loadPackMotion(xuongPack);
    for (const [who, scale, startX, goalX, bumpRange] of [
      ['tam', 1.3, 180, -180, [-6, 6] as const],
      ['lan', 1.08, -180, 180, [-6, 6] as const],
    ] as const) {
      const setup: FilmData = {
        schemaVersion: 1,
        id: `intent-bump-${who}`,
        output: { width: 1920, height: 1080, fps: 24, durationFrames: 60 },
        packs: [
          { id: 'sample-m0', version: '0.1.0', manifestSha256: samplePack.manifestSha256 },
          { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
        ],
        world: { gravity: 9.81, pxPerMeter: 140 },
        stage: {
          layers: [],
          surfaces: [
            {
              id: 'bridge',
              y: 0,
              x0: -600,
              x1: 600,
              arch: { from: bumpRange[0], to: bumpRange[1], rise: 16 },
              friction: 5,
              look: { fill: '#5b4a3f', thickness: 40, depth: 1 },
            },
          ],
        },
        props: [],
        characters: [
          {
            id: who,
            pack: 'xuong-giay',
            rig: 'biped-demo',
            character: who,
            x: startX,
            scale,
            depth: 1,
            facing: (goalX > startX ? 'right' : 'left') as 'left' | 'right',
            on: 'bridge',
          },
        ],
        camera: {
          keys: [
            { frame: 0, x: 0, y: 120, zoom: 1, ease: 'linear' as const },
            { frame: 59, x: 0, y: 120, zoom: 1 },
          ],
        },
        timeline: [],
        walks: [],
        physics: [],
      };
      const res = compilePhysicsIntents(
        setup,
        [{ id: `${who}-cross-spike`, type: 'moveTo', character: who, toX: goalX, speed: 62 }],
        {
          packs: new Map([['sample-m0', samplePack], ['xuong-giay', xuongPack]]),
          rigs: new Map([['xuong-giay', xuongMotion.rig!]]),
          clips: new Map([['sample-m0', new Map()], ['xuong-giay', xuongMotion.clips]]),
        },
      );
      assert.equal(res.status, 'FAILED', `expected moveTo over 16px spike to fail for ${who}`);
      assert.equal(res.steps[0]?.code, 'FOOT_PENETRATION', `${who}: got ${res.steps[0]?.code}: ${res.steps[0]?.reason}`);
      assert.ok(res.steps[0]?.reason?.includes(`${who}-cross-spike`), `reason must include intent id: ${res.steps[0]?.reason}`);
      assert.match(res.steps[0]!.reason!, /frame \d+/);
      assert.match(res.steps[0]!.reason!, /clearance=-\d+\.\d{3} px/);
    }
  }

  // 3. Dốc lớn hợp lệ trong giới hạn ma sát & giới hạn khớp cổ chân (|θ| ≈ 51°, hướng xuống dốc facing='right' ở x=225, friction = 2.0):
  //    đế giày nằm áp sát mặt dốc với khoảng cách vuông góc cạnh–cạnh đúng bằng nền phẳng (+1.4000 Tam / +1.1000 Lan),
  //    KHÔNG bị báo nhầm là "nổi trên mặt" (trên 5aef1a7 báo lỗi giả floats 2.25 px > 1.90)!
  for (const [who, xPos, expectedPerp] of [
    ['tam', 225, 1.4],
    ['lan', 225, 1.1],
  ] as const) {
    const fSteep = variant('m3-bridge-high', (d) => {
      d.walks = [];
      for (const c of d.characters) {
        if (c.id === who) {
          c.x = xPos;
          c.facing = 'right';
        } else {
          c.x = -400;
        }
      }
      for (const s of d.stage.surfaces) if (s.arch) { s.arch = { from: 0, to: 300, rise: 130 }; s.friction = 2.0; }
    })();
    const ci = fSteep.data.characters.findIndex((c) => c.id === who);
    for (const leg of ['sole.l', 'sole.r'] as const) {
      const ind = independentSceneFrameSoleClearance(fSteep, sampleFrame(fSteep, 0), ci, leg);
      assert.ok(ind.edgeDist >= -0.5 && ind.edgeDist <= expectedPerp + 0.5, `steep ${who} ${leg} edgeDist=${ind.edgeDist}`);
    }
  }

  // 4. Quét TOÀN BỘ frame (cả pha trụ lẫn pha vung chân) bằng phép đo độc lập SceneFrame (sf.shapes + sf.sprites)
  //    cho Tam & Lan × sole.l & sole.r trên vòm thấp (m3-bridge-low), vòm cao (m3-bridge-high) và mặt phẳng:
  for (const [label, f] of [
    ['m3-bridge-low', loadFilm('examples/films/m3-bridge-low.json', 'assets')],
    ['m3-bridge-high', loadFilm('examples/films/m3-bridge-high.json', 'assets')],
    ['flat', variant('m3-bridge-low', (d) => { for (const s of d.stage.surfaces) delete s.arch; })()],
  ] as const) {
    f.data.characters.forEach((c, ci) => {
      for (let fr = 0; fr < f.data.output.durationFrames; fr++) {
        const sf = sampleFrame(f, fr);
        for (const leg of ['sole.l', 'sole.r'] as const) {
          const ind = independentSceneFrameSoleClearance(f, sf, ci, leg);
          assert.ok(
            ind.verticalGap >= -0.5 && ind.edgeDist >= -0.5,
            `${label} ${c.id} ${leg} f${fr}: verticalGap=${ind.verticalGap.toFixed(4)} edgeDist=${ind.edgeDist.toFixed(4)}`,
          );
        }
      }
    });
  }
});

test('chân thật sự lơ lửng trên dốc (~30° và ~51°, Tam và Lan): bắt đúng FOOT_PENETRATION "floats" ở cả hai phía ngưỡng flat0 / cos θ + 0.5', async () => {
  const { cpSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { loadArtPack } = await import('../schema/art-pack.ts');
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');

  const baseFilm = JSON.parse(readFileSync('examples/films/m3-bridge-high.json', 'utf8'));
  let seq = 0;

  // (A) Giữa mặt dốc liên tục (x0 = -900, x1 = 900, không chạm mép): đế ủng có hõm vòm (gót & mũi vẫn chạm đúng flat0 = 1.40 px
  //     cho Tam scale=1.4 và flat0 = 1.10 px cho Lan scale=1.1 trên mặt phẳng). Trên dốc lồi ~30° và ~51°:
  //     - ngay dưới ngưỡng flat0 / cos θ + 0.5 (nhưng > flat0 + 0.5 phẳng!) ⇒ hợp lệ, ba phép đo độc lập khớp nhau;
  //     - ngay trên ngưỡng flat0 / cos θ + 0.5 ⇒ bị chặn FOOT_PENETRATION "floats <hữu hạn> px above" kèm ngưỡng chính xác.
  const makeBootAssets = (tamCutoutHalfW: number, lanCutoutHalfW: number) => {
    const dir = join(tmp, `boot-assets-${++seq}`);
    cpSync('assets/sample-m0', join(dir, 'sample-m0'), { recursive: true });
    cpSync('assets/demo-cast', join(dir, 'demo-cast'), { recursive: true });
    const tamSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 70 32" width="70" height="32"><path d="M10 28 L${35 - tamCutoutHalfW} 28 L${35 - tamCutoutHalfW} 18 L${35 + tamCutoutHalfW} 18 L${35 + tamCutoutHalfW} 28 L60 28 L60 4 L10 4 Z" fill="#2a2230"/></svg>\n`;
    const lanSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 62 32" width="62" height="32"><path d="M8 28 L${31 - lanCutoutHalfW} 28 L${31 - lanCutoutHalfW} 22 L${31 + lanCutoutHalfW} 22 L${31 + lanCutoutHalfW} 28 L54 28 L54 4 L8 4 Z" fill="#231c22"/></svg>\n`;
    writeFileSync(join(dir, 'demo-cast/body/tam-foot.svg'), tamSvg);
    writeFileSync(join(dir, 'demo-cast/body/lan-foot.svg'), lanSvg);
    const mfPath = join(dir, 'demo-cast/manifest.json');
    const mf = JSON.parse(readFileSync(mfPath, 'utf8'));
    mf.assets.find((a: any) => a.id === 'tam-foot').sha256 = sha(tamSvg);
    mf.assets.find((a: any) => a.id === 'lan-foot').sha256 = sha(lanSvg);
    writeFileSync(mfPath, JSON.stringify(mf, null, 2));
    return { dir, manifestSha256: loadArtPack(join(dir, 'demo-cast')).manifestSha256 };
  };

  // Tam (~30° và ~51°, sole.l trên sườn dốc +29.99° và +51.29°, sole.r trên đoạn phẳng x = -42.2):
  for (const [degExpected, rise, wBelow, wAbove] of [
    [30, 59.65, 17, 18],
    [51, 123.6, 19, 20],
  ] as const) {
    const belowAssets = makeBootAssets(wBelow, 20);
    const aboveAssets = makeBootAssets(wAbove, 20);
    const buildTam = (assetsInfo: { dir: string; manifestSha256: string }) => {
      const d = structuredClone(baseFilm);
      d.id = `tam-float-${++seq}`;
      d.walks = [];
      d.packs.find((pk: any) => pk.id === 'demo-cast').manifestSha256 = assetsInfo.manifestSha256;
      for (const c of d.characters) {
        if (c.id === 'tam') { c.x = -12; c.facing = 'right'; }
        else { c.x = -450; c.facing = 'right'; }
      }
      for (const s of d.stage.surfaces) if (s.arch) { s.x0 = -900; s.x1 = 900; s.arch = { from: 0, to: 300, rise }; s.friction = 2.5; }
      const p = join(tmp, `${d.id}.json`);
      writeFileSync(p, JSON.stringify(d));
      return () => loadFilm(p, assetsInfo.dir);
    };

    const fOk = buildTam(belowAssets)();
    const surf = fOk.data.stage.surfaces.find((s) => s.id === 'bridge-front')!;
    const T = terrainOf(surf);
    const ftOk = footFromFrame(fOk, sampleFrame(fOk, 0), 0, 'sole.l');
    const segDeg = Math.abs(T.segmentDeg(ftOk.sole[0]));
    assert.ok(Math.abs(segDeg - degExpected) < 1.5, `Tam slope ${segDeg.toFixed(2)}° vs ~${degExpected}°`);
    const maxGap = 1.4 / Math.cos((segDeg * Math.PI) / 180) + 0.5;
    const indOk = independentSceneFrameSoleClearance(fOk, sampleFrame(fOk, 0), 0, 'sole.l');
    // Phía dưới ngưỡng: hợp lệ dù lớn hơn ngưỡng phẳng 1.90 px, và sát dưới flat0/cos θ + 0.5:
    assert.ok(indOk.verticalGap > 1.9 && indOk.verticalGap <= maxGap, `Tam ~${degExpected}° below: ${indOk.verticalGap} vs (1.90, ${maxGap}]`);

    assert.throws(buildTam(aboveAssets), (e: unknown) => {
      if (!(e instanceof Error) || !e.message.startsWith('FOOT_PENETRATION: tam.leg.l frame 0 —')) return false;
      assert.match(e.message, /floats \d+\.\d{3} px above the surface at x=-?\d+\.\d\d/);
      assert.ok(e.message.includes(`allowed -0.5 … ${maxGap.toFixed(2)} px; flat clearance 1.40`), e.message);
      assert.match(e.message, /\[action=standing, frame=0, clearance=\d+\.\d{3} px\]/);
      return true;
    });
  }

  // Lan (~30° và ~51°, sole.r trên sườn dốc -30.00° và -51.00° giữa mặt [-900, 900]):
  {
    const lanBootAssets = makeBootAssets(16, 16);
    // Đọc restArc của sole.r Lan trên mặt phẳng:
    const dFlat = structuredClone(baseFilm);
    dFlat.id = `lan-flat-ref-${++seq}`;
    dFlat.walks = [];
    dFlat.packs.find((pk: any) => pk.id === 'demo-cast').manifestSha256 = lanBootAssets.manifestSha256;
    for (const c of dFlat.characters) {
      if (c.id === 'lan') { c.x = 0; c.facing = 'right'; }
      else { c.x = -750; c.facing = 'right'; }
    }
    for (const s of dFlat.stage.surfaces) delete s.arch;
    const pFlat = join(tmp, `${dFlat.id}.json`);
    writeFileSync(pFlat, JSON.stringify(dFlat));
    const fFlat = loadFilm(pFlat, lanBootAssets.dir);
    const lanIdx = fFlat.data.characters.findIndex((c) => c.id === 'lan');
    const restArcR = footFromFrame(fFlat, sampleFrame(fFlat, 0), lanIdx, 'sole.r').sole[0];

    for (const [degExpected, spanBelow, riseBelow, spanAbove, riseAbove] of [
      [30, 205, 102.05, 190, 94.25],
      [51, 220, 237.91, 205, 218.26],
    ] as const) {
      const buildLan = (halfSpan: number, rise: number) => {
        const soleRX = Math.round(0.52 * halfSpan);
        const T = terrainOf({ id: 'bridge-back', y: 0, x0: -900, x1: 900, arch: { from: -halfSpan, to: halfSpan, rise } });
        const cx = T.xAt(T.arc(soleRX) - restArcR);
        const d = structuredClone(baseFilm);
        d.id = `lan-float-${++seq}`;
        d.walks = [];
        d.packs.find((pk: any) => pk.id === 'demo-cast').manifestSha256 = lanBootAssets.manifestSha256;
        for (const c of d.characters) {
          if (c.id === 'lan') { c.x = cx; c.facing = 'right'; }
          else { c.x = -750; c.facing = 'right'; }
        }
        for (const s of d.stage.surfaces) if (s.arch) { s.x0 = -900; s.x1 = 900; s.arch = { from: -halfSpan, to: halfSpan, rise }; s.friction = 5.0; }
        const p = join(tmp, `${d.id}.json`);
        writeFileSync(p, JSON.stringify(d));
        return { load: () => loadFilm(p, lanBootAssets.dir), T };
      };

      const below = buildLan(spanBelow, riseBelow);
      const fOk = below.load();
      const ftOk = footFromFrame(fOk, sampleFrame(fOk, 0), lanIdx, 'sole.r');
      const segDeg = Math.abs(below.T.segmentDeg(ftOk.sole[0]));
      assert.ok(Math.abs(segDeg - degExpected) < 0.5, `Lan slope ${segDeg.toFixed(2)}° vs ~${degExpected}°`);
      const maxGap = 1.1 / Math.cos((segDeg * Math.PI) / 180) + 0.5;
      const indOk = independentSceneFrameSoleClearance(fOk, sampleFrame(fOk, 0), lanIdx, 'sole.r');
      assert.ok(indOk.verticalGap > 1.6 && indOk.verticalGap <= maxGap, `Lan ~${degExpected}° below: ${indOk.verticalGap} vs (1.60, ${maxGap}]`);

      const above = buildLan(spanAbove, riseAbove);
      assert.throws(above.load, (e: unknown) => {
        if (!(e instanceof Error) || !e.message.startsWith('FOOT_PENETRATION: lan.leg.r frame 0 —')) return false;
        assert.match(e.message, /floats \d+\.\d{3} px above the surface at x=-?\d+\.\d\d/);
        assert.ok(e.message.includes(`allowed -0.5 … ${maxGap.toFixed(2)} px; flat clearance 1.10`), e.message);
        assert.match(e.message, /\[action=standing, frame=0, clearance=\d+\.\d{3} px\]/);
        return true;
      });
    }
  }

  // (B) Trên chính pack demo-cast nguyên bản (không sửa SVG): sát mép chân dốc x1 = 300 ở ~30° và ~51° cho cả Tam và Lan,
  //     kiểm tra cả hai phía ngưỡng flat0 / cos θ + 0.5 và đảm bảo không bao giờ chọn góc lật qua -90° cho gap=Infinity / x=NaN.
  {
    const fRef = variant('m3-bridge-high', (d) => {
      d.walks = [];
      for (const c of d.characters) { c.x = 0; c.facing = 'right'; }
      for (const s of d.stage.surfaces) delete s.arch;
    })();
    const tamRestL = footFromFrame(fRef, sampleFrame(fRef, 0), 0, 'sole.l').sole[0];
    const lanRestL = footFromFrame(fRef, sampleFrame(fRef, 0), 1, 'sole.l').sole[0];

    for (const [who, ci, restArcL, flat0, degExpected, rise, soleBelow, soleAbove] of [
      ['tam', 0, tamRestL, 1.4, 30, 55.2, 298.85, 298.9],
      ['lan', 1, lanRestL, 1.1, 30, 55.2, 299.1, 299.15],
      ['lan', 1, lanRestL, 1.1, 51, 118.2, 298.9, 298.95],
    ] as const) {
      const surfId = who === 'tam' ? 'bridge-front' : 'bridge-back';
      const T = terrainOf({ id: surfId, y: 0, x0: -600, x1: 300, arch: { from: 0, to: 300, rise } });
      const runAt = (soleX: number) =>
        variant('m3-bridge-high', (d) => {
          d.walks = [];
          const cx = T.xAt(T.arc(soleX) - restArcL);
          for (const c of d.characters) {
            if (c.id === who) { c.x = cx; c.facing = 'right'; }
            else { c.x = -450; c.facing = 'right'; }
          }
          for (const s of d.stage.surfaces) if (s.arch) { s.x0 = -600; s.x1 = 300; s.arch = { from: 0, to: 300, rise }; s.friction = 2.5; }
        });

      const fBelow = runAt(soleBelow)();
      const segDeg = Math.abs(T.segmentDeg(soleBelow));
      assert.ok(Math.abs(segDeg - degExpected) < 0.25, `${who} demo slope ${segDeg}`);
      const maxGap = flat0 / Math.cos((segDeg * Math.PI) / 180) + 0.5;
      const indBelow = independentSceneFrameSoleClearance(fBelow, sampleFrame(fBelow, 0), ci, 'sole.l');
      assert.ok(indBelow.verticalGap <= maxGap && indBelow.verticalGap >= -0.5, `${who} ~${degExpected}° below: ${indBelow.verticalGap}`);

      assert.throws(runAt(soleAbove), (e: unknown) => {
        if (!(e instanceof Error) || !e.message.startsWith(`FOOT_PENETRATION: ${who}.leg.l frame 0 —`)) return false;
        assert.match(e.message, /floats \d+\.\d{3} px above the surface at x=300\.00/, `must report finite float gap (not Infinity/NaN): ${e.message}`);
        assert.ok(e.message.includes(`allowed -0.5 … ${maxGap.toFixed(2)} px`), e.message);
        return true;
      });
    }

    // Tam demo-cast tại ~51° sát mép x1 = 300 (sole.l = 298.65): phải báo floats hữu hạn tại x=300.00 (trước đây trả Infinity / NaN):
    const T51 = terrainOf({ id: 'bridge-front', y: 0, x0: -600, x1: 300, arch: { from: 0, to: 300, rise: 118.2 } });
    assert.throws(
      variant('m3-bridge-high', (d) => {
        d.walks = [];
        const cx = T51.xAt(T51.arc(298.65) - tamRestL);
        for (const c of d.characters) {
          if (c.id === 'tam') { c.x = cx; c.facing = 'right'; }
          else { c.x = -450; c.facing = 'right'; }
        }
        for (const s of d.stage.surfaces) if (s.arch) { s.x0 = -600; s.x1 = 300; s.arch = { from: 0, to: 300, rise: 118.2 }; s.friction = 2.5; }
      }),
      (e: unknown) => {
        if (!(e instanceof Error) || !e.message.startsWith('FOOT_PENETRATION: tam.leg.l frame 0 —')) return false;
        assert.match(e.message, /floats \d+\.\d{3} px above the surface at x=300\.00/, `must report finite float gap for Tam 51°: ${e.message}`);
        return true;
      },
    );
  }
});
