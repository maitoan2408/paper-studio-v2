/**
 * Lượt 1 (03-12-2026): tay chạm thật rồi mới đẩy — tư thế với tay trong giới hạn khớp của rig hiện tại.
 *
 * Đo qua pipeline phim thật (compilePhysicsIntents → bake → SceneFrame), độc lập với đích IK nội bộ (push-test-helpers):
 * pha vươn (vật đứng yên) → chạm nét SVG thật + lực (≤ 1 px thế giới, đối chiếu cả sprite đã render) → nhả (vật có thể trôi).
 * Ma trận: Lan/Tam × điểm tì ngang gối / giữa đùi / hông / ngực (bàn của cảnh, đổi scale), đổi chiều, kéo, bị chặn,
 * ngoài tầm. Ca "với tới" phải SẠCH: không phần cơ thể nào (trừ cánh tay đang bám) chồng nét vật trong cả tương tác.
 * Độ cao gối/hông/vai lấy từ FK của chính rig — không có số đo riêng theo tên nhân vật trong src/.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compilePhysicsIntents, type PhysicsIntent } from '../motion/intent.ts';
import type { Film, FilmData } from '../schema/film.ts';
import { characterState } from '../motion/character.ts';
import { forwardKinematics } from '../rig/pose.ts';
import { propBodyOutlineArt } from '../motion/load.ts';
import { artToLocal } from '../core/space.ts';
import { traceContact, bodyPropOverlaps, describeOverlaps, type ContactTrace } from './push-test-helpers.ts';

const SETUP = 'examples/intents/push-handover/push-turn-setup-in-reach.json'; // bàn x=800 trên gờ y=45, gốc cây x=1150
const OPT = { assetsRoot: 'assets' };
const base = (): FilmData => JSON.parse(readFileSync(SETUP, 'utf8')) as FilmData;
const push = (character: string, over: Record<string, unknown> = {}): PhysicsIntent => ({
  id: 'p', type: 'push', character, prop: 'crate-1', forceN: 150, durationFrames: 56, direction: 1, hand: 'l', ...over,
} as PhysicsIntent);

type Height = 'knee' | 'thigh' | 'hip' | 'chest';
/** Độ cao (trên mặt gờ) của gối, giữa đùi = gối + 0,55·(hông − gối), hông, ngực = hông + 0,7·(vai − hông), theo FK đứng. */
function bodyHeights(film: Film, who: string): Record<Height, number> {
  const ci = film.data.characters.findIndex((c) => c.id === who);
  const c = film.data.characters[ci]!;
  const st = characterState(film, ci, 0);
  const rig = film.rigs.get(c.pack)!;
  const fk = forwardKinematics(rig, film.packs.get(c.pack)!, c.character, { angle: (b) => st.angles.get(b)!, variant: (b) => st.variants.get(b) ?? 'default' });
  const surfY = film.data.stage.surfaces.find((s) => s.id === c.on)!.y;
  const y = (b: string) => st.root[1] + fk.find((q) => q.bone === b)!.pos[1] * c.scale - surfY;
  const hip = y('thigh.l');
  const knee = y('shin.l');
  return { knee, thigh: knee + 0.55 * (hip - knee), hip, chest: hip + 0.7 * (y('upper-arm.l') - hip) };
}

/**
 * Bàn của cảnh, scale để tâm dải thân chịu lực đúng độ cao đích; mép gần cách gốc nhân vật `gap` px. Người kia đứng xa,
 * gốc cây dời ra x+700 để vật phóng to không chồng vật cản (cảnh dựng sai — Rapier sẽ đẩy bật vật trước khi có lực).
 */
function scene(who: string, height: Height, gap: number, mutate: (d: FilmData) => void = () => {}): FilmData {
  const d0 = base();
  const f0 = compilePhysicsIntents(d0, [], OPT).film!;
  const h = bodyHeights(f0, who)[height];
  const asset = f0.assets.get(f0.data.props.find((p) => p.id === 'crate-1')!.asset)!;
  const body = propBodyOutlineArt(f0, 'crate-1').map((q) => artToLocal(q, asset.pivot));
  const mid = (Math.min(...body.map((q) => q[1])) + Math.max(...body.map((q) => q[1]))) / 2;
  const xMin = Math.min(...body.map((q) => q[0]));
  const d = base();
  for (const ch of d.characters) ch.x = ch.id === who ? 500 : 150;
  for (const o of d.stage.obstacles ?? []) { o.x0 += 700; o.x1 += 700; }
  const prop = d.props.find((p) => p.id === 'crate-1')!;
  prop.scale = Math.round((h / mid) * 1000) / 1000;
  prop.x = Math.round(500 + gap - xMin * prop.scale);
  mutate(d);
  return d;
}

function assertClean(film: Film, label: string): void {
  const o = bodyPropOverlaps(film, 'p');
  assert.equal(o.size, 0, `${label}: body overlaps the prop ink: ${describeOverlaps(o)}`);
}
function assertThreePhases(t: ContactTrace, label: string): void {
  assert.ok(t.firstContactFrame > t.start, `${label}: reach phase missing (first contact f${t.firstContactFrame}, start f${t.start})`);
  assert.ok(t.firstContactFrame <= t.attachFrame, `${label}: hand not on the outline at attach f${t.attachFrame} (first contact f${t.firstContactFrame})`);
  assert.ok(t.forceStartFrame >= t.firstContactFrame, `${label}: prop moved at f${t.forceStartFrame} before the hand touched it (f${t.firstContactFrame})`);
  assert.ok(t.maxWorld <= 1, `${label}: grip–ink ${t.maxWorld.toFixed(4)} px world at f${t.maxWorldFrame} during force`);
  assert.ok(t.maxSprite <= 1, `${label}: rendered hand sprite grip–prop sprite ink ${t.maxSprite.toFixed(4)} px (world) at f${t.maxSpriteFrame}`);
  assert.ok(t.releaseFrame > t.end - 1, `${label}: hand left the outline before force ended (release f${t.releaseFrame}, end f${t.end})`);
}

// Chỗ đứng (mép thân chịu lực cách gốc `gap` px) = chỗ gần nhất vừa với tới vừa sạch, tìm bằng quét 10 px trên pipeline.
const REACHABLE: [string, Height, number, string][] = [
  ['lan', 'thigh', 100, '0.1/0.6'], ['lan', 'hip', 90, '0.035/0'], ['lan', 'chest', 160, '0.035/0'],
  ['tam', 'thigh', 110, '0.1/0.6'], ['tam', 'hip', 110, '0.035/0'], ['tam', 'chest', 160, '0.035/0'],
];

test('Lượt 1: Lan & Tam push the table at mid-thigh / hip / chest height — reach (still prop) → contact + force (≤ 1 px world, pose and rendered sprite) → release, body clear of the prop', () => {
  for (const [who, height, gap, posture] of REACHABLE) {
    const label = `${who} ${height}`;
    const res = compilePhysicsIntents(scene(who, height, gap), [push(who)], OPT);
    assert.equal(res.status, 'SUCCESS', `${label}: ${JSON.stringify(res.steps)}`);
    const t = traceContact(res.film!, 'p');
    assertThreePhases(t, label);
    assertClean(res.film!, label);
    // Giữa đùi chỉ với tới nhờ chùng gối + nghiêng thân (bản 094ca33: INTERACTION_UNREACHABLE); hông/ngực giữ tư thế đứng.
    assert.equal(`${t.posture.squatRatio}/${t.posture.leanScale}`, posture, label);
  }
});

test('Lượt 1 limit: knee height — the hand reaches only in the deepest posture, and then the thighs/shins overlap the prop at every reaching stance (rig has no waist bend)', () => {
  for (const gap of [60, 70]) {
    const res = compilePhysicsIntents(scene('lan', 'knee', gap), [push('lan')], OPT);
    assert.equal(res.status, 'SUCCESS', JSON.stringify(res.steps));
    const t = traceContact(res.film!, 'p');
    assertThreePhases(t, `lan knee gap ${gap}`);
    assert.equal(`${t.posture.squatRatio}/${t.posture.leanScale}`, '0.38/0.6');
    const o = bodyPropOverlaps(res.film!, 'p');
    assert.ok([...o.keys()].some((k) => /^(thigh|shin)\.l×/.test(k)), `gap ${gap}: ${describeOverlaps(o)}`);
  }
  // Lùi thêm 10 px (gap 80) là ngoài tầm ở mọi tư thế.
  const far = compilePhysicsIntents(scene('lan', 'knee', 80), [push('lan')], OPT);
  assert.equal(far.steps[0]!.code, 'INTERACTION_UNREACHABLE', far.steps[0]!.reason);
});

test('Lượt 1: direction swap (Lan faces left, mid-thigh) and pull keep the hand on the real outline before force', () => {
  const left = scene('lan', 'thigh', 100, (d) => {
    const lan = d.characters.find((c) => c.id === 'lan')!;
    const prop = d.props.find((p) => p.id === 'crate-1')!;
    lan.facing = 'left';
    lan.x = 1000 + (1000 - 500); // gương qua x=1000: bàn nằm bên trái
    prop.x = 2000 - prop.x;
  });
  const resL = compilePhysicsIntents(left, [push('lan', { direction: -1 })], OPT);
  assert.equal(resL.status, 'SUCCESS', JSON.stringify(resL.steps));
  assertThreePhases(traceContact(resL.film!, 'p'), 'lan thigh facing left');
  assertClean(resL.film!, 'lan thigh facing left');

  // Kéo cần chỗ đứng xa hơn đẩy ~30 px: bàn đi theo người lùi nhưng chân trước còn đứng yên tới bước kế (gap 110–130:
  // foot.l chồng chân bàn vài frame) — giới hạn bước chân của pha kéo, ghi trong báo cáo Lượt 1.
  const pull = compilePhysicsIntents(scene('tam', 'hip', 140), [push('tam', { type: 'pull', direction: -1, forceN: 120 })], OPT);
  assert.equal(pull.status, 'SUCCESS', JSON.stringify(pull.steps));
  assertThreePhases(traceContact(pull.film!, 'p'), 'tam hip pull');
  assertClean(pull.film!, 'tam hip pull');
});

test('Lượt 1: blocked — the stump stops the table; contact holds up to the block, step reports WALL_BLOCKED', () => {
  const blocked = scene('lan', 'hip', 90, (d) => {
    const prop = d.props.find((p) => p.id === 'crate-1')!;
    for (const o of d.stage.obstacles ?? []) { o.x0 -= 700; o.x1 -= 700; }
    const stump = d.stage.obstacles!.find((o) => o.id === 'stump')!;
    stump.x0 = prop.x + 260; stump.x1 = stump.x0 + 40; // mép phải bàn (scale ~1,06) còn ~30 px tới gốc cây
  });
  const res = compilePhysicsIntents(blocked, [push('lan')], OPT);
  assert.equal(res.status, 'INTERRUPTED', JSON.stringify(res.steps));
  assert.equal(res.steps[0]!.code, 'WALL_BLOCKED');
  const t = traceContact(res.film!, 'p');
  assert.ok(t.blockedFrame >= t.attachFrame, `blocked f${t.blockedFrame}`);
  assertThreePhases(t, 'lan hip blocked');
  assertClean(res.film!, 'lan hip blocked');
});

test('Lượt 1: out of reach at every posture of rig.balance.pushReach — reason names the deepest posture and the joint limit', () => {
  // Tam, điểm tì ngang gối: thiếu tầm ~0,3 px ở tư thế sâu nhất (chùng 0,38·chân, nghiêng ×0,6); sâu hơn thì shin vượt ±120°.
  const tamKnee = compilePhysicsIntents(scene('tam', 'knee', 60), [push('tam')], OPT);
  assert.equal(tamKnee.status, 'FAILED');
  assert.equal(tamKnee.steps[0]!.code, 'INTERACTION_UNREACHABLE', tamKnee.steps[0]!.reason);
  assert.match(tamKnee.steps[0]!.reason!, /out of reach by \d+\.\d px world/);
  // Chậu thấp gốc (đối chứng): đỉnh thân chịu lực dưới tay thấp nhất kể cả khi chùng gối sâu nhất; nghiêng ×1 bị torso chặn.
  const pot = compilePhysicsIntents(JSON.parse(readFileSync('examples/intents/m3-chase/setup-out-of-reach.json', 'utf8')), JSON.parse(readFileSync('examples/intents/m3-chase/intents.json', 'utf8')), OPT);
  const step = pot.steps[pot.failedStepIndex]!;
  assert.equal(step.code, 'INTERACTION_UNREACHABLE');
  assert.match(step.reason!, /below the lowest hand reach y=\d+\.\d of this rig \(deepest allowed posture: knee squat 0\.38·leg, lean ×0\.6/, step.reason);
  assert.match(step.reason!, /torso -18\.9° ∉ \[-15, 15\]/, step.reason);
});
