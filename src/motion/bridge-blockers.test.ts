/**
 * Hậu kiểm Codex @cbc4032 — bốn ca BLOCKED của đợt cầu (docs/STATE.json). Mọi ca qua loadFilm; số đo bằng
 * src/motion/footing.ts (SceneFrame + hình học mặt đỡ, độc lập với lời giải tạo dáng). Ngưỡng mỗi pha trụ: |pháp tuyến
 * anchor sole| ≤ 0,5 px, trượt dọc mặt ≤ 1 px; đế nhìn thấy: khoảng hở nhỏ nhất của nét giày ∈ [−0,5, nền phẳng + 0,5] px.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadFilm, type Film } from '../schema/film.ts';
import { stancePhases, type StancePhase } from './footing.ts';
import { terrainOf } from '../core/terrain.ts';
import { dropBake } from '../physics/drop.ts';
import { propPolygon } from '../physics/hits.ts';

const NORMAL_MAX_PX = 0.5, SLIP_MAX_PX = 1, GAP_TOL_PX = 0.5;
/** Khoảng hở nền của nét giày trên mặt phẳng = (đáy nét − anchor sole) của art demo-cast (1 px art) × scale. */
const baseGap = (f: Film, who: string) => f.data.characters.find((c) => c.id === who)!.scale * 1;
const tmp = mkdtempSync(join(tmpdir(), 'ps-bridge-b-'));
const variant = (id: string, edit: (d: any) => void) => {
  const d = JSON.parse(readFileSync(`examples/films/${id}.json`, 'utf8'));
  edit(d);
  d.id = `${id}-v${Math.random().toString(36).slice(2, 8)}`;
  const p = join(tmp, `${d.id}.json`);
  writeFileSync(p, JSON.stringify(d));
  return () => loadFilm(p, 'assets');
};
const code = (c: string, re?: RegExp) => (e: Error) => e.message.startsWith(`${c}:`) && (!re || re.test(e.message));
const fmt = (p: StancePhase) => `${p.character} ${p.contact} f${p.from}–${p.to}`;

/** Ngưỡng anchor/trượt (+ nét giày nếu `sole`) cho mọi pha trụ của mọi nhân vật; trả các pha để báo cáo. */
function check(f: Film, sole = true): StancePhase[] {
  const all: StancePhase[] = [];
  f.data.characters.forEach((c, ci) => {
    for (const p of stancePhases(f, ci)) {
      assert.ok(p.maxNormal <= NORMAL_MAX_PX, `${fmt(p)}: normal ${p.maxNormal} @f${p.maxNormalFrame}`);
      assert.ok(p.slip <= SLIP_MAX_PX, `${fmt(p)}: slip ${p.slip.toFixed(5)} (step ${p.maxStepSlip.toFixed(5)} @f${p.maxStepSlipFrame})`);
      if (sole) {
        assert.ok(p.gapMin >= -GAP_TOL_PX, `${fmt(p)}: shoe sinks ${p.gapMin.toFixed(4)} px @f${p.gapMinFrame}`);
        assert.ok(p.gapMax <= baseGap(f, c.id) + GAP_TOL_PX, `${fmt(p)}: shoe floats ${p.gapMax.toFixed(4)} px @f${p.gapMaxFrame} (flat ${baseGap(f, c.id)})`);
      }
      all.push(p);
    }
  });
  return all;
}

// ─── 1. dừng / khởi hành giữa dốc: chỗ trụ liên tục giữa bước cuối và pose đứng ───────────────────────────────────────
test('stop on the slope (high, Tam walk.toX 200 / 180): the planted soles do not slide when the last step becomes the standing pose', () => {
  for (const toX of [200, 180]) check(variant('m3-bridge-high', (d) => (d.walks[0].toX = toX))(), false);
});

/** Đổi thời lượng lần đi của Tam (walks[0]) và kéo dài phim tương ứng — thời lượng là dữ liệu dàn cảnh. */
const tamWalk = (d: any, dur: number) => {
  const N = dur + 40;
  d.output.durationFrames = N; d.camera.keys.at(-1).frame = N - 1;
  for (const t of d.timeline) t.durationFrames = N;
  d.walks[0].durationFrames = dur;
};

test('start on the slope, both directions, and the flat control', () => {
  // Tam đứng giữa sườn vòm (x ±100, đã quay sẵn theo hướng đi) rồi đi xuống chân vòm — hai chiều; đối chứng: không vòm.
  // (Lật hướng ngay trên dốc vượt tốc độ khớp cả ở 90e2426: góc bàn chân theo dốc đổi dấu khi lật như tờ giấy — giới hạn ghi trong bàn giao.)
  for (const [x, toX] of [[100, 300], [-100, -300], [100, -300]] as const) {
    check(variant('m3-bridge-high', (d) => {
      const t = d.characters.find((c: any) => c.id === 'tam');
      t.x = x; t.facing = toX > x ? 'right' : 'left'; d.walks[0].toX = toX;
      tamWalk(d, x === 100 && toX === -300 ? 340 : 280);
    })(), false);
  }
  check(variant('m3-bridge-high', (d) => { d.walks[0].toX = 200; for (const s of d.stage.surfaces) delete s.arch; })(), false);
});

// ─── 2. dốc chịu tải thật: đoạn phẳng cạnh chân vòm không bị coi là dốc ─────────────────────────────────────────────
test('standing on the flat approach next to the arch is valid even with a low grip (friction 0.1)', () => {
  const f = variant('m3-bridge-high', (d) => { d.walks = []; d.stage.surfaces.find((s: any) => s.id === 'bridge-front').friction = 0.1; })();
  assert.ok(f);
});

test('a slope steeper than the grip still blocks: standing on the arch flank, and walking over it', () => {
  // x 150 trên vòm high: dốc đoạn ≈ −19°; atan(0.1) = 5,7°
  assert.throws(variant('m3-bridge-high', (d) => {
    d.walks = []; d.characters.find((c: any) => c.id === 'tam').x = 150;
    d.stage.surfaces.find((s: any) => s.id === 'bridge-front').friction = 0.1;
  }), code('WALK_TOO_STEEP', /tam\.leg\.[lr] frame 0 — the loaded sole at x=\d+\.\d stands on a -?1\d\.\d° segment > 5\.7°/));
  assert.throws(variant('m3-bridge-high', (d) => { d.stage.surfaces.find((s: any) => s.id === 'bridge-front').friction = 0.3; }), code('WALK_TOO_STEEP', /> 16\.7°/));
});

// ─── 3. độ phân giải vòm: giữ đỉnh hoặc từ chối ─────────────────────────────────────────────────────────────────────
test('a small arch keeps its crown: from 0 to 4, rise 2 ⇒ height(2) = 2; the polyline stays within 0.05 px of the arch', () => {
  const small = (friction: number) => variant('m3-bridge-low', (d) => {
    const s = d.stage.surfaces.find((x: any) => x.id === 'bridge-front');
    s.arch = { from: 0, to: 4, rise: 2 };
    s.friction = friction;
  });
  // vòm 4 px cao 2: sườn dốc tới ±57° — với friction 0,8 (38,7°) chân trụ trên sườn bị chặn, có nêu x và độ dốc đoạn
  assert.throws(small(0.8), code('WALK_TOO_STEEP', /the loaded sole at x=[0-4]\.\d stands on a -?[4-5]\d\.\d° segment > 38\.7°/));
  // đủ bám (friction 2 ⇒ 63,4°): đi qua được, đỉnh còn nguyên dưới chân
  const f = small(2)();
  check(f);
  const T = terrainOf(f.data.stage.surfaces.find((s) => s.id === 'bridge-front')!);
  assert.equal(T.height(2), 2);
  for (const span of [3.99, 4, 4.01, 7.99, 8, 8.01, 440]) for (const rise of [2, -2, 55, -55, 0.5]) {
    const T2 = terrainOf({ id: 's', y: 10, x0: -500, x1: 500, arch: { from: 0, to: span, rise } });
    assert.equal(T2.height(span / 2), 10 + rise, `crown span ${span} rise ${rise}`);
    for (let k = 0; k <= 400; k++) {
      const x = (span * k) / 400;
      const dev = Math.abs(T2.height(x) - (10 + rise * Math.sin((Math.PI * x) / span)));
      assert.ok(dev <= 0.05 + 1e-12, `span ${span} rise ${rise} x ${x}: ${dev}`);
    }
  }
});

test('feet and a falling prop use the same checked geometry on a small bump and a dip', () => {
  // gờ nhỏ rise 3 trên [−12, 12] dưới đường đi của Tam và Lan
  check(variant('m3-bridge-low', (d) => { for (const s of d.stage.surfaces) if (s.arch) s.arch = { from: -12, to: 12, rise: 3 }; tamWalk(d, 360); })());
  // chậu rơi xuống một máng lõm rise −20 trên [−320, −60]
  const f = variant('m3-drop', (d) => {
    d.output.durationFrames = 330; d.camera.keys.at(-1).frame = 329;
    for (const t of d.timeline) if (t.clip === 'idle-breath') t.durationFrames = 330;
    d.stage.surfaces.push({ id: 'dip', y: 0, x0: -400, x1: 100, arch: { from: -320, to: -60, rise: -20 }, friction: 0.8 });
    d.physics[0].onto = 'dip';
  })();
  const rest = dropBake(f, 'drop-plant').poses.at(-1)!;
  assert.deepEqual([rest.state, rest.supportedBy], ['rest', ['surface:dip']]);
  const T = terrainOf(f.data.stage.surfaces.find((s) => s.id === 'dip')!);
  const poly = propPolygon(f, 'drop-plant', [rest.x, rest.y], rest.angle);
  let gap = Infinity;
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length]!;
    for (let k = 0; k <= 400; k++) { const x = a[0] + ((b[0] - a[0]) * k) / 400, y = a[1] + ((b[1] - a[1]) * k) / 400; if (x >= T.x0 && x <= T.x1) gap = Math.min(gap, y - T.height(x)); }
  });
  assert.ok(gap > -1 && gap < 1, `box–dip gap ${gap}`);
});

// ─── 4. đế nhìn thấy: nét giày không lún, không nổi hơn nền phẳng ───────────────────────────────────────────────────
for (const id of ['m3-bridge-low', 'm3-bridge-high']) {
  test(`${id}: the drawn shoe neither sinks (≥ −0.5 px) nor floats above the flat baseline (+0.5 px), both people and directions`, () => {
    check(loadFilm(`examples/films/${id}.json`, 'assets'));
  });
}

test('the scaled variant (rise 55, Tam 1.5 / Lan 1.15, walk 300) and the flat control keep the shoe on the surface', () => {
  check(variant('m3-bridge-low', (d) => {
    for (const s of d.stage.surfaces) if (s.arch) s.arch.rise = 55;
    d.characters.find((c: any) => c.id === 'tam').scale = 1.5;
    d.characters.find((c: any) => c.id === 'lan').scale = 1.15;
    d.output.durationFrames = 340; d.camera.keys.at(-1).frame = 339;
    for (const t of d.timeline) t.durationFrames = 340;
    for (const w of d.walks) w.durationFrames = 300;
  })());
  const flat = check(variant('m3-bridge-low', (d) => { for (const s of d.stage.surfaces) delete s.arch; })());
  for (const p of flat) assert.ok(Math.abs(p.gapMin - (p.character === 'tam' ? 1.4 : 1.1)) < 1e-6 && Math.abs(p.gapMax - p.gapMin) < 1e-6, fmt(p));
});
