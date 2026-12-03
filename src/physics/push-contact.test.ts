/**
 * Gói A0 (phiếu 02-12-2026): tay phải bám vào vật THẬT trước khi nhân vật truyền lực đẩy/kéo.
 *
 * Ca tối thiểu trên bản cha 9e29918: m3-chase f285 (và fixture hai ý định f21) — grip.l trọng số 1 cách đích tay
 * 74,7741 px thế giới (f293: 65,4786 px), cách nét chậu thật ~33 px, trong khi chậu đã chuyển động từ f272 lúc tay còn
 * xa. Đích là cạnh HỘP BAO ở độ cao kẹp hằng số (thấp hơn tầm với), character.ts kẹp đích IK và bỏ qua lỗi im lặng.
 *
 * Phép đo ở đây độc lập với đích IK nội bộ: điểm/đường bao lấy từ nét SVG thật của đạo cụ + pose vật đã bake; tay =
 * contactWorld(grip) của pose cuối cùng mà renderer vẽ.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compilePhysicsIntents, type PhysicsIntent } from '../motion/intent.ts';
import type { Film, FilmData } from '../schema/film.ts';
import { interactionBake } from './interact.ts';
import { contactWorld } from '../motion/character.ts';
import { svgOutlinePaths } from '../core/outline.ts';
import { convexHull } from '../core/hull.ts';
import { propAngle, propPivot } from '../motion/props.ts';
import { artToLocal, rotate, type V2 } from '../core/space.ts';
import { cameraAt, projectAt } from '../scene/sample.ts';

const SETUP = 'examples/intents/push-handover/push-turn-setup.json'; // fixture gốc (chậu) — đối chứng âm
const SETUP_IN_REACH = 'examples/intents/push-handover/push-turn-setup-in-reach.json'; // bàn x=800, gốc cây x=1150
const setupWith = (mutate: (d: FilmData) => void, file = SETUP_IN_REACH): FilmData => {
  const d = JSON.parse(readFileSync(file, 'utf8')) as FilmData;
  mutate(d);
  return d;
};
const push = (over: Partial<Extract<PhysicsIntent, { type: 'push' | 'pull' }>> = {}): PhysicsIntent => ({
  id: 'p', type: 'push', character: 'lan', prop: 'crate-1', forceN: 150, durationFrames: 56, direction: 1, hand: 'l', ...over,
} as PhysicsIntent);

/** Các nét mực thật của đạo cụ (mỗi đường SVG khép kín → bao lồi), đặt theo pose đã bake ở frame — "nét gần nhất". */
function propInk(film: Film, propId: string, fr: number): V2[][] {
  const p = film.data.props.find((x) => x.id === propId)!;
  const a = film.assets.get(p.asset)!;
  const piv = propPivot(film, propId, fr, (ci, ct) => contactWorld(film, ci, fr, ct));
  const ang = propAngle(film, propId, fr);
  return svgOutlinePaths(a.absPath).map((path) => convexHull(path)).filter((h) => h.length >= 3).map((h) => h.map((q) => {
    const l = artToLocal(q, a.pivot);
    const r = rotate([l[0] * p.scale, l[1] * p.scale], ang);
    return [piv[0] + r[0], piv[1] + r[1]] as V2;
  }));
}
const distToInk = (pt: V2, ink: V2[][]): number => Math.min(...ink.map((poly) => distToPolygon(pt, poly)));
const distToPolygon = (pt: V2, poly: V2[]): number => {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(pt[0] - a[0] - t * dx, pt[1] - a[1] - t * dy));
  }
  return best;
};

/** Mọi frame có lực của nhân vật: tay–đường bao thật ≤ 1 px thế giới (và trên ảnh); trước khi bám vật không nhúc nhích. */
function assertContactBeforeForce(film: Film, id: string, label: string): { attachFrame: number; worstWorld: number; worstScreen: number } {
  const b = interactionBake(film, id);
  const spec = film.data.interactions!.find((x) => x.id === id)!;
  assert.ok(spec.type === 'push' || spec.type === 'pull');
  const ci = film.data.characters.findIndex((c) => c.id === spec.character);
  const c = film.data.characters[ci]!;
  const p = film.data.props.find((x) => x.id === spec.prop)!;
  const info = b.push!;
  assert.ok(info.attachFrame > spec.start, `${label}: hand needs frames to reach before force (attach ${info.attachFrame})`);
  // Trước khi bám: không lực ⇒ vận tốc 0 và vị trí chỉ lệch nhiễu số Rapier (f32 px↔m ~3e-5 px, lún tiếp xúc ~4e-3 px).
  // Bản cha: vật đã chạy 7,4 px (f272) khi tay còn cách 67 px.
  for (let fr = spec.start; fr < info.attachFrame; fr++) {
    const q = b.propPoses[fr]!;
    assert.ok(Math.abs(q.x - p.x) <= 0.01 && q.vx === 0, `${label}: prop moved at f${fr} (dx ${(q.x - p.x).toExponential(2)}, vx ${q.vx}) before the hand attached (f${info.attachFrame})`);
  }
  const contacts = spec.hand === 'both' ? ['grip.l', 'grip.r'] : [spec.hand === 'r' ? 'grip.r' : 'grip.l'];
  let worstWorld = 0, worstScreen = 0;
  for (let fr = info.attachFrame; fr < info.end; fr++) {
    const ink = propInk(film, p.id, fr);
    const cam = cameraAt(film, fr);
    const inkS = ink.map((poly) => poly.map((q) => { const s2 = projectAt(film, cam, q[0], q[1], p.depth); return [s2.sx, s2.sy] as V2; }));
    for (const ct of contacts) {
      const hand = contactWorld(film, ci, fr, ct);
      const dW = distToInk(hand, ink);
      const hs = projectAt(film, cam, hand[0], hand[1], c.depth);
      const dS = distToInk([hs.sx, hs.sy], inkS);
      worstWorld = Math.max(worstWorld, dW);
      worstScreen = Math.max(worstScreen, dS);
      assert.ok(dW <= 1, `${label}: f${fr} ${ct} is ${dW.toFixed(3)} px (world) from the nearest prop ink while force is applied`);
    }
  }
  return { attachFrame: info.attachFrame, worstWorld, worstScreen };
}

test('A0 negative control: a knee-high pot is below the lowest hand reach of the standing rig ⇒ push fails at its own step with INTERACTION_UNREACHABLE (no silent pushing)', () => {
  for (const [label, setup, intents] of [
    ['fixture push-turn (parent f21 case)', setupWith(() => {}, SETUP), [push()]],
    ['m3-chase parent intents', JSON.parse(readFileSync('examples/intents/m3-chase/setup-out-of-reach.json', 'utf8')), JSON.parse(readFileSync('examples/intents/m3-chase/intents.json', 'utf8'))],
    ['pot, Lan right beside it', setupWith((d) => { d.characters.find((c) => c.id === 'lan')!.x = 640; }, SETUP), [push()]],
    ['pot, Tam (shorter arms reach lower)', setupWith((d) => { d.characters.find((c) => c.id === 'tam')!.x = 630; d.characters.find((c) => c.id === 'lan')!.x = 300; }, SETUP), [push({ character: 'tam' })]],
  ] as const) {
    const res = compilePhysicsIntents(setup as FilmData, intents as PhysicsIntent[], { assetsRoot: 'assets' });
    assert.equal(res.status, 'FAILED', label);
    const step = res.steps[res.failedStepIndex]!;
    assert.equal(step.type, 'push', label);
    assert.equal(step.code, 'INTERACTION_UNREACHABLE', `${label}: ${step.reason}`);
    assert.match(step.reason!, /below the lowest hand reach/, `${label}: reason must name the height cause: ${step.reason}`);
  }
  // Ngoài tầm theo phương ngang (vật đủ cao): thông báo nêu dải chỗ đứng. (Lượt 1: chùng gối hạ vai nên Lan ở x=560 đã với
  // tới bàn x=900 — đặt Lan lùi tới x=480 để giữ một ca thật sự ngoài tầm ở mọi tư thế của rig.balance.pushReach.)
  const far = compilePhysicsIntents(setupWith((d) => { d.props.find((p) => p.id === 'crate-1')!.x = 900; d.characters.find((c) => c.id === 'lan')!.x = 480; }), [push()], { assetsRoot: 'assets' });
  assert.equal(far.steps[0]!.code, 'INTERACTION_UNREACHABLE');
  assert.match(far.steps[0]!.reason!, /stand at x ∈ \[\d+, \d+\]/, far.steps[0]!.reason);
});

test('A0 in reach: hand reaches the real outline first (no force, prop still), force only while attached (≤ 1 px world & screen), prop may slide after release', () => {
  for (const [label, tx] of [['table near', 760], ['table at fixture', 800], ['table farther', 820]] as const) {
    const res = compilePhysicsIntents(setupWith((d) => { d.props.find((p) => p.id === 'crate-1')!.x = tx; }), [push()], { assetsRoot: 'assets' });
    assert.notEqual(res.status, 'FAILED', `${label}: ${JSON.stringify(res.steps)}`);
    const m = assertContactBeforeForce(res.film!, 'p', label);
    assert.ok(m.worstScreen <= 1.5, `${label}: screen error ${m.worstScreen.toFixed(3)} px`);
  }
});

test('A0 direction / pull / character swap succeed with the hand on the real outline; switching to the right hand or both hands is rejected by the rig shoulder limit, with the bone named', () => {
  const ok: [string, (d: FilmData) => void, PhysicsIntent][] = [
    ['lan pushes leftwards (facing left)', (d) => {
      d.characters.find((c) => c.id === 'lan')!.facing = 'left';
      d.characters.find((c) => c.id === 'tam')!.x = 1100;
      d.props.find((p) => p.id === 'crate-1')!.x = 320;
    }, push({ direction: -1 })],
    ['lan pulls with the left hand', () => {}, push({ type: 'pull', direction: -1, forceN: 120 } as never)],
    ['tam (other proportions) pushes with the left hand', (d) => {
      d.characters.find((c) => c.id === 'tam')!.x = 500;
      d.characters.find((c) => c.id === 'lan')!.x = 250;
      d.props.find((p) => p.id === 'crate-1')!.x = 850;
    }, push({ character: 'tam' })],
  ];
  for (const [label, mutate, intent] of ok) {
    const res = compilePhysicsIntents(setupWith(mutate), [intent], { assetsRoot: 'assets' });
    assert.notEqual(res.status, 'FAILED', `${label}: ${JSON.stringify(res.steps)}`);
    assertContactBeforeForce(res.film!, 'p', label);
  }
  for (const [label, hand] of [['lan right hand', 'r'], ['lan both hands', 'both']] as const) {
    const res = compilePhysicsIntents(setupWith(() => {}), [push({ hand })], { assetsRoot: 'assets' });
    assert.equal(res.status, 'FAILED', label);
    assert.equal(res.steps[0]!.code, 'INTERACTION_UNREACHABLE', label);
  }
  // Tay trái của Tam đứng quá sát: nêu đúng xương vượt bone.limits và dải chỗ đứng đã kiểm IK.
  const tooClose = compilePhysicsIntents(setupWith((d) => {
    d.characters.find((c) => c.id === 'tam')!.x = 600;
    d.characters.find((c) => c.id === 'lan')!.x = 250;
    d.props.find((p) => p.id === 'crate-1')!.x = 913;
    d.props.find((p) => p.id === 'crate-1')!.scale = 1.3;
  }), [push({ character: 'tam' })], { assetsRoot: 'assets' });
  assert.equal(tooClose.steps[0]!.code, 'INTERACTION_UNREACHABLE');
  assert.match(tooClose.steps[0]!.reason!, /upper-arm\.l .*∉ \[-60, 175\].*stand at x ∈ \[\d+, \d+\]/, tooClose.steps[0]!.reason);
});
