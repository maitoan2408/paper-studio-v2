/**
 * M3 mở rộng — đợt 1: nhân vật đi qua cầu cong cứng. Mọi ca qua loadFilm (file → validate → dựng pose); số đo bằng
 * src/motion/footing.ts. Hai phim mẫu: m3-bridge-low (rise 30, Tam trái→phải, Lan phải→trái) và m3-bridge-high (rise 55,
 * đổi chiều). Ngưỡng (PLAN, đợt 1): sai số pháp tuyến điểm đế chịu tải ≤ 0,5 px, trượt tiếp tuyến tích lũy ≤ 1 px mỗi pha trụ.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadFilm, type Film } from '../schema/film.ts';
import { stancePhases } from './footing.ts';
import { contactWorld } from './character.ts';
import { terrainOf } from '../core/terrain.ts';
import { sampleFrame } from '../scene/sample.ts';
import { canonicalSha256 } from '../core/hash.ts';
import { dropBake } from '../physics/drop.ts';
import { propPolygon } from '../physics/hits.ts';
import { compareState, expectedState } from '../render/state.ts';

const NORMAL_MAX_PX = 0.5;
const SLIP_MAX_PX = 1;
const tmp = mkdtempSync(join(tmpdir(), 'ps-bridge-'));
const raw = (id: string) => JSON.parse(readFileSync(`examples/films/${id}.json`, 'utf8'));
const variant = (id: string, edit: (d: any) => void) => {
  const d = raw(id);
  edit(d);
  const p = join(tmp, `${d.id}-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(d));
  return () => loadFilm(p, 'assets');
};
const code = (c: string, re?: RegExp) => (e: Error) => e.message.startsWith(`${c}:`) && (!re || re.test(e.message));

/** Kiểm ngưỡng tiếp xúc cho mọi nhân vật của film; trả số đo xấu nhất để báo cáo. */
function footing(f: Film) {
  return f.data.characters.map((c, ci) => {
    const ph = stancePhases(f, ci);
    assert.ok(ph.length >= 4, `${c.id}: ${ph.length} stance phases`);
    for (const p of ph) {
      assert.ok(p.maxNormal <= NORMAL_MAX_PX, `${f.data.id} ${c.id} ${p.contact} f${p.maxNormalFrame}: normal ${p.maxNormal}`);
      assert.ok(p.slip <= SLIP_MAX_PX, `${f.data.id} ${c.id} ${p.contact} f${p.from}–${p.to}: slip ${p.slip}`);
    }
    return { who: c.id, phases: ph.length, normal: Math.max(...ph.map((p) => p.maxNormal)), slip: Math.max(...ph.map((p) => p.slip)), gapMin: Math.min(...ph.map((p) => p.gapMin)), gapMax: Math.max(...ph.map((p) => p.gapMax)) };
  });
}

for (const id of ['m3-bridge-low', 'm3-bridge-high']) {
  test(`${id}: Tam and Lan cross the rigid arch both ways — loaded sole on the surface (≤ 0.5 px), no slip along it (≤ 1 px per stance)`, () => {
    const f = loadFilm(`examples/films/${id}.json`, 'assets');
    const res = footing(f);
    // cả hai thật sự đi qua đỉnh cầu: x đầu/cuối ở hai phía khác nhau của vòm, có pha trụ trên phần cong
    for (const c of f.data.characters) {
      const w = f.data.walks.find((x) => x.character === c.id)!;
      assert.ok(Math.sign(c.x) === -Math.sign(w.toX) && Math.abs(c.x) > 220 && Math.abs(w.toX) > 220, `${c.id} crosses`);
    }
    for (const r of res) assert.ok(r.phases >= 10, `${r.who}: ${r.phases} phases`);
  });
}

test('flat control: the same scene without the arch — feet at y 0, the loaded sole exactly on the floor', () => {
  const f = variant('m3-bridge-low', (d) => { d.id = 'bridge-flat'; for (const s of d.stage.surfaces) delete s.arch; })();
  const res = footing(f);
  for (let ci = 0; ci < 2; ci++) for (const fr of [0, 100, 200, 329]) for (const c of ['sole.l', 'sole.r']) {
    const w = f.data.walks[ci]!;
    if (fr < w.start || fr >= w.start + w.durationFrames!) assert.ok(Math.abs(contactWorld(f, ci, fr, c)[1]) < 1e-9, `${fr} ${c}`);
  }
  // đế nhìn thấy trên mặt phẳng: hình giày cao hơn anchor sole đúng 1 px art (art demo-cast) × scale
  assert.ok(Math.abs(res[0]!.gapMin - 1.4) < 1e-6 && Math.abs(res[1]!.gapMin - 1.1) < 1e-6, JSON.stringify(res));
});

test('the engine re-plans the footing when the curvature or the character scale changes (no per-frame hand edits)', () => {
  // thời lượng đi là dữ liệu dàn cảnh: nhân vật nhỏ hơn bước ngắn hơn ⇒ nhiều bước hơn trên cùng quãng (giới hạn tốc độ khớp)
  for (const [rise, tam, lan, dur] of [[40, 1.4, 1.1, 300], [30, 1.25, 1.0, 420], [55, 1.5, 1.15, 300]] as const) {
    const f = variant('m3-bridge-low', (d) => {
      d.id = `bridge-r${rise}`;
      for (const s of d.stage.surfaces) if (s.arch) s.arch.rise = rise;
      d.characters.find((c: any) => c.id === 'tam').scale = tam;
      d.characters.find((c: any) => c.id === 'lan').scale = lan;
      const N = dur + 40;
      d.output.durationFrames = N;
      d.camera.keys.at(-1).frame = N - 1;
      for (const t of d.timeline) t.durationFrames = N;
      for (const w of d.walks) w.durationFrames = dur;
    })();
    footing(f);
    // điểm đế trụ ở đỉnh cầu nằm đúng độ cao mới của mặt
    const T = terrainOf(f.data.stage.surfaces.find((s) => s.id === 'bridge-front')!);
    assert.ok(Math.abs(T.height(0) - rise) < 1e-9);
  }
});

test('rejected: a gap between two surfaces — the lead foot would land beyond the edge (WALK_OFF_SURFACE names the gap)', () => {
  const load = variant('m3-bridge-low', (d) => {
    d.id = 'bridge-gap';
    // cầu trước kết thúc ở x 250 (sau chân vòm 220), bờ xa bắt đầu ở 290: khe 40 px; Tam đi tới mép (x 245)
    // chỉ còn Tam và làn trước (bỏ sàn, làn sau và Lan — không mặt nào khác phủ khe)
    d.stage.surfaces = d.stage.surfaces.filter((x: any) => x.id === 'bridge-front');
    d.characters = d.characters.filter((c: any) => c.id === 'tam');
    d.walks = d.walks.filter((w: any) => w.character === 'tam');
    d.timeline = d.timeline.filter((t: any) => t.character === 'tam');
    const s = d.stage.surfaces.find((x: any) => x.id === 'bridge-front');
    s.x1 = 250;
    d.stage.surfaces.push({ id: 'far-bank', y: 0, x0: 290, x1: 900 });
    d.walks.find((w: any) => w.character === 'tam').toX = 245;
  });
  assert.throws(load, code('WALK_OFF_SURFACE', /tam\.leg\.[lr] frame \d+ — foot at x=2[5-9]\d\.\d is beyond the edge of "bridge-front" \[-900, 250\] \(a gap of 40\.0 px to "far-bank"; the character walks on "bridge-front" only\)$/));
});

test('rejected: walking off the end of the bridge (WALK_OFF_SURFACE at the edge, no other surface)', () => {
  const load = variant('m3-bridge-low', (d) => {
    d.id = 'bridge-edge';
    // cả hai làn cầu kết thúc ở x 305, không còn mặt nào khác: Tam đi tới 300 ⇒ mũi chân trước vượt mép
    for (const s of d.stage.surfaces) if (s.id !== 'floor') s.x1 = 305;
    d.stage.surfaces = d.stage.surfaces.filter((s: any) => s.id !== 'floor');
  });
  assert.throws(load, code('WALK_OFF_SURFACE', /tam\.leg\.[lr] frame \d+ — foot at x=3\d\d\.\d is beyond the edge of "bridge-front" \[-900, 305\]$/));
});

test('rejected: a section too steep for the grip (WALK_TOO_STEEP: slope vs atan(friction))', () => {
  const load = variant('m3-bridge-low', (d) => { d.id = 'bridge-steep'; for (const s of d.stage.surfaces) if (s.arch) s.friction = 0.2; });
  assert.throws(load, code('WALK_TOO_STEEP', /frame \d+ — the loaded sole at x=-?\d+\.\d stands on a -?1[1-2]\.\d° segment > 11\.3° \(atan of friction 0\.2 on "bridge-(front|back)"\)/));
});

test('rejected at schema: a curved surface without friction, an arch outside the surface, a prop resting on the arch', () => {
  assert.throws(variant('m3-bridge-low', (d) => { delete d.stage.surfaces[1].friction; }), code('FILM_SCHEMA', /friction/));
  assert.throws(variant('m3-bridge-low', (d) => { d.stage.surfaces[1].arch.to = 950; }), code('FILM_SCHEMA', /arch/));
  assert.throws(variant('m3-bridge-low', (d) => { d.stage.surfaces[1].arch.rise = 0; }), code('FILM_SCHEMA', /rise 0/));
  assert.throws(variant('m3-bridge-low', (d) => { d.props = [{ id: 'pot', asset: 'plant', x: 0, y: 30, scale: 1, rotation: 0, depth: 1, on: 'bridge-front' }]; }), code('FILM_UNSUPPORTED', /props resting on the curved surface "bridge-front"/));
});

test('renderer contract: the bridge shapes are part of the expected drawn state and a wrong point is a mismatch', () => {
  const f = loadFilm('examples/films/m3-bridge-low.json', 'assets');
  const sf = sampleFrame(f, 40);
  const exp = expectedState(sf);
  assert.equal(exp.shapes!.length, 2);
  compareState(exp, structuredClone(exp)); // trùng: không lỗi
  const bad = structuredClone(exp);
  bad.shapes![1]!.points[5]![1] += 0.01;
  assert.throws(() => compareState(exp, bad), code('RENDER_STATE_MISMATCH', /shape\[1\]\(bridge-front\)\.points\[5\]/));
  // phim không có mặt được vẽ: không có trường shapes (SceneFrame và state cũ giữ nguyên)
  assert.equal('shapes' in sampleFrame(loadFilm('examples/films/m3-drop.json', 'assets'), 40), false);
});

test('a prop dropped onto the bridge lands on the same polyline (Rapier polyline collider = walking surface)', () => {
  // m3-drop: chậu buông f160 ở x ≈ −190; mặt đích "deck" là cầu cong rise 40 trên [−320, −60] (đáy y 0)
  const f = variant('m3-drop', (d) => {
    d.id = 'bridge-drop';
    d.output.durationFrames = 330; d.camera.keys.at(-1).frame = 329;
    for (const t of d.timeline) if (t.clip === 'idle-breath') t.durationFrames = 330;
    d.stage.surfaces.push({ id: 'deck', y: 0, x0: -400, x1: 100, arch: { from: -320, to: -60, rise: 40 }, friction: 0.8 });
    d.physics[0].onto = 'deck';
  })();
  const b = dropBake(f, 'drop-plant');
  const rest = b.poses.at(-1)!;
  assert.equal(rest.state, 'rest');
  assert.deepEqual(rest.supportedBy, ['surface:deck']);
  // hộp collider chạm đúng đường gấp khúc: khoảng hở nhỏ nhất theo phương đứng giữa CẠNH hộp (lấy mẫu 0,25 px) và mặt
  // ∈ (−1, 1) px (độ lún Rapier). Trên vòm lồi đáy phẳng chạm một điểm giữa cạnh, hai góc đáy hở.
  const T = terrainOf(f.data.stage.surfaces.find((s) => s.id === 'deck')!);
  const poly = propPolygon(f, 'drop-plant', [rest.x, rest.y], rest.angle);
  let gap = Infinity;
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length]!;
    const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.25);
    for (let k = 0; k <= n; k++) { const x = a[0] + ((b[0] - a[0]) * k) / n, y = a[1] + ((b[1] - a[1]) * k) / n; if (x >= T.x0 && x <= T.x1) gap = Math.min(gap, y - T.height(x)); }
  });
  assert.ok(gap > -1 && gap < 1, `box–deck gap ${gap}`);
  assert.ok(rest.y > 1, 'rests on the raised arch, above the flat base');
});

test('seeking straight into the crossing gives the same SceneFrame as playing in order (with the bridge shapes)', () => {
  const seq = loadFilm('examples/films/m3-bridge-high.json', 'assets');
  const N = seq.data.output.durationFrames;
  const inOrder = Array.from({ length: N }, (_, i) => canonicalSha256(sampleFrame(seq, i)));
  for (const fr of [150, 225, N - 1]) assert.equal(canonicalSha256(sampleFrame(loadFilm('examples/films/m3-bridge-high.json', 'assets'), fr)), inOrder[fr]);
  const sf = sampleFrame(seq, 150);
  assert.deepEqual(sf.shapes!.map((s) => [s.id, s.fill]), [['bridge-back', '#6e4a35'], ['bridge-front', '#8b5a36']]);
  assert.equal(sf.shapes![0]!.points.length, 2 * terrainOf(seq.data.stage.surfaces[2]!).points.length);
});
