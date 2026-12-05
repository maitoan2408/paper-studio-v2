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

