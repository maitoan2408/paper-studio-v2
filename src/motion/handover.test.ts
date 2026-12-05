/**
 * Gói A1 (phiếu 02-12-2026): bàn giao từ tương tác đẩy/kéo sang ý định kế tiếp.
 *
 * Ca tối thiểu trên bản cha 9e29918 (fixture phiếu, dựng lại ở examples/intents/push-handover/; sau A0 dùng biến thể
 * trong tầm push-turn-setup-in-reach.json — bàn x 800, gốc cây x 1150): Lan đẩy, bị chặn, đứng x≈700; turnTo về Tam
 * báo SUCCESS với fromX = toX = 560 nhưng sprite vẫn hướng phải tới hết phim; moveTo(520) báo SUCCESS mà Lan vẫn ở 700.
 * Nguyên nhân: override của tương tác ghi tới HẾT PHIM, chuỗi di chuyển vẫn tính từ vị trí TRƯỚC khi đẩy, compiler báo
 * kết quả theo dữ liệu khai báo chứ không theo cảnh cuối.
 *
 * Hợp đồng: tương tác trả quyền điều khiển ở controlEnd (hết lực + nhả tay); vị trí/hướng sau đẩy được giữ (dịch chuyển
 * tích lũy, không bật về 140 px) và là điểm bắt đầu của ý định kế; mỗi lệnh được kiểm lại trên cảnh cuối.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compilePhysicsIntents, type PhysicsIntent } from './intent.ts';
import { characterState, contactWorld } from './character.ts';
import { loadFilm, type Film, type FilmData } from '../schema/film.ts';
import { sampleFrame } from '../scene/sample.ts';
import { interactionBake } from '../physics/interact.ts';
import { propPivot } from './props.ts';
import { auditFilmOverlaps } from '../audit/overlap-oracle.ts';

const DIR = 'examples/intents/push-handover';
const setup = (mutate: (d: FilmData) => void = () => {}): FilmData => {
  const d = JSON.parse(readFileSync(`${DIR}/push-turn-setup-in-reach.json`, 'utf8')) as FilmData;
  mutate(d);
  return d;
};
const intentsOf = (file: string): PhysicsIntent[] => JSON.parse(readFileSync(`${DIR}/${file}`, 'utf8'));
const PUSH = intentsOf('push-turn-intents.json')[0]!;
const compile = (d: FilmData, intents: PhysicsIntent[]) => {
  const res = compilePhysicsIntents(d, intents, { assetsRoot: 'assets' });
  assert.notEqual(res.status, 'FAILED', JSON.stringify(res.steps));
  return res;
};
const ciOf = (film: Film, id: string) => film.data.characters.findIndex((c) => c.id === id);
const torsoScaleX = (film: Film, id: string, fr: number) => sampleFrame(film, fr).sprites.find((s) => s.id === `${id}/torso`)!.scaleX;
const soles = (film: Film, ci: number, fr: number) => film.rigs.get(film.data.characters[ci]!.pack)!.data.ground.map((g) => contactWorld(film, ci, fr, g));

/** Bàn giao liên tục: gốc, hướng và đế chân không nhảy ở frame trả quyền điều khiển. */
function assertContinuousHandover(film: Film, id: string, label: string): void {
  const spec = film.data.interactions!.find((x) => (x.type === 'push' || x.type === 'pull') && x.character === id)!;
  const b = interactionBake(film, spec.id).push!;
  const ci = ciOf(film, id);
  const ce = b.controlEnd;
  const before = characterState(film, ci, ce - 1), after = characterState(film, ci, ce);
  assert.ok(Math.abs(after.root[0] - before.root[0]) < 1e-6, `${label}: root jumps ${(after.root[0] - before.root[0]).toFixed(3)} px at handover f${ce}`);
  assert.equal(after.fx, before.fx, `${label}: facing flips at handover f${ce}`);
  const s0 = soles(film, ci, ce - 1), s1 = soles(film, ci, ce);
  s0.forEach((p, k) => assert.ok(Math.hypot(p[0] - s1[k]![0], p[1] - s1[k]![1]) < 0.5, `${label}: sole ${k} jumps at handover f${ce}`));
}

test('A1 push → turnTo(face Tam): Lan turns LEFT in place at the pushed position; CLI report, pose and drawing agree', () => {
  const res = compile(setup(), intentsOf('push-turn-intents.json'));
  const film = res.film!;
  const lan = ciOf(film, 'lan');
  const b = interactionBake(film, 'lan-push-crate').push!;
  const pushedX = characterState(film, lan, b.controlEnd - 1).root[0];
  assert.ok(Math.abs(pushedX - 700) < 1, `pushed position ${pushedX}`);
  const turn = res.steps.find((s) => s.id === 'lan-turn-to-tam')!;
  assert.equal(turn.status, 'SUCCESS');
  assert.ok(Math.abs(Number(turn.metrics!.fromX) - pushedX) < 0.1 && Math.abs(Number(turn.metrics!.toX) - pushedX) < 0.1, `report ${JSON.stringify(turn.metrics)} vs pose ${pushedX}`);
  assert.equal(turn.metrics!.face, 'left');
  for (let fr = turn.startFrame; fr <= turn.endFrame + 10; fr++) {
    const st = characterState(film, lan, fr);
    assert.ok(Math.abs(st.root[0] - pushedX) < 1e-6, `f${fr}: centre drifts to ${st.root[0]} during the turn`);
  }
  const end = turn.endFrame + 1;
  assert.equal(characterState(film, lan, end).fx, -1, 'Lan faces left (towards Tam at x 420) after the turn');
  assert.ok(torsoScaleX(film, 'lan', end) < 0, 'drawn mirrored (facing left)');
  assert.equal(characterState(film, lan, film.data.output.durationFrames - 1).fx, -1, 'still facing left at the last frame');
  assertContinuousHandover(film, 'lan', 'push→turn');
});

test('A1 push → moveTo(520, 125 frames): walks FROM the pushed position to the target; mid-way and end checked; seek = sequential', () => {
  const res = compile(setup(), intentsOf('push-move-intents.json'));
  const film = res.film!;
  const lan = ciOf(film, 'lan');
  const mv = res.steps.find((s) => s.id === 'lan-move-back')!;
  assert.equal(mv.status, 'SUCCESS');
  assert.ok(Math.abs(Number(mv.metrics!.fromX) - 700) < 1, `fromX ${mv.metrics!.fromX}`);
  const startX = characterState(film, lan, mv.startFrame).root[0];
  const mid = characterState(film, lan, Math.floor((mv.startFrame + mv.endFrame) / 2)).root[0];
  const endX = characterState(film, lan, mv.endFrame).root[0];
  assert.ok(Math.abs(startX - 700) < 1, `starts at ${startX}`);
  assert.ok(mid < startX - 30 && mid > 520 + 30, `mid-way x ${mid}`);
  assert.ok(Math.abs(endX - 520) <= 0.5, `ends at ${endX}, target 520`);
  assert.equal(characterState(film, lan, film.data.output.durationFrames - 1).root[0], endX);
  assertContinuousHandover(film, 'lan', 'push→move');
  // Tua thẳng tới frame giữa/cuối trên film mới nạp = phát tuần tự từ đầu.
  const dir = mkdtempSync(join(tmpdir(), 'ps-handover-'));
  writeFileSync(join(dir, 'f.json'), JSON.stringify(res.filmData));
  const fresh = loadFilm(join(dir, 'f.json'), 'assets');
  const probe = [mv.endFrame, Math.floor((mv.startFrame + mv.endFrame) / 2), mv.startFrame];
  const direct = probe.map((fr) => JSON.stringify(sampleFrame(fresh, fr)));
  const seq = new Map<number, string>();
  for (let fr = 0; fr <= mv.endFrame; fr++) { const s = JSON.stringify(sampleFrame(film, fr)); if (probe.includes(fr)) seq.set(fr, s); }
  probe.forEach((fr, k) => assert.equal(direct[k], seq.get(fr), `seek f${fr} ≠ sequential`));
});

test('A1 rest phase: no next intent ⇒ person and prop stay where the push left them; a next intent after a long wait starts from there; the other character acts independently', () => {
  const only = compile(setup(), [PUSH]);
  const f = only.film!;
  const lan = ciOf(f, 'lan');
  const last = f.data.output.durationFrames - 1;
  const b = interactionBake(f, 'lan-push-crate').push!;
  assert.ok(Math.abs(characterState(f, lan, last).root[0] - characterState(f, lan, b.controlEnd - 1).root[0]) < 1e-6, 'person stays at the pushed position');
  const hand = (ci: number, ct: string) => contactWorld(f, ci, last, ct);
  assert.ok(Math.abs(propPivot(f, 'crate-1', last, hand)[0] - (800 + b.displacementPx)) < 1e-6, 'prop stays where it was blocked');

  const waited = compile(setup(), [PUSH, { id: 'late-move', type: 'moveTo', character: 'lan', toX: 600, durationFrames: 90, gapFrames: 60 } as PhysicsIntent]);
  const w = waited.film!;
  const mv = waited.steps[1]!;
  const lw = ciOf(w, 'lan');
  const ce = interactionBake(w, 'lan-push-crate').push!.controlEnd;
  for (let fr = ce; fr <= mv.startFrame; fr++) assert.ok(Math.abs(characterState(w, lw, fr).root[0] - 700) < 1, `f${fr}: rest position`);
  assert.ok(Math.abs(characterState(w, lw, mv.endFrame).root[0] - 600) <= 0.5);

  const both = compile(setup(), [PUSH, { id: 'tam-walk', type: 'moveTo', character: 'tam', toX: 250, durationFrames: 90, start: 40 } as PhysicsIntent, { id: 'lan-turn', type: 'turnTo', character: 'lan', face: { character: 'tam' } } as PhysicsIntent]);
  const bf = both.film!;
  const tam = ciOf(bf, 'tam');
  assert.ok(Math.abs(characterState(bf, tam, 130).root[0] - 250) <= 0.5, 'Tam reaches his target while Lan pushes/rests');
  const lt = both.steps[2]!;
  assert.equal(characterState(bf, ciOf(bf, 'lan'), lt.endFrame + 1).fx, -1, 'Lan turns towards Tam (real pose, Tam at 250)');
});

test('A1 variants: pull without/with a wall, turn then walk, direction and character swap', () => {
  // Kéo (Lan lùi sang trái) rồi đi tiếp sang phải.
  const pull = compile(setup(), [{ ...PUSH, type: 'pull', direction: -1, forceN: 120 } as PhysicsIntent, { id: 'go', type: 'moveTo', character: 'lan', toX: 520, durationFrames: 80 } as PhysicsIntent]);
  const pf = pull.film!;
  const pb = interactionBake(pf, 'lan-push-crate').push!;
  assert.ok(pb.charDisplacementPx < -30);
  assert.ok(Math.abs(Number(pull.steps[1]!.metrics!.fromX) - (560 + pb.charDisplacementPx)) < 1);
  assert.ok(Math.abs(characterState(pf, ciOf(pf, 'lan'), pull.steps[1]!.endFrame).root[0] - 520) <= 0.5);
  assertContinuousHandover(pf, 'lan', 'pull→move');
  // Kéo bị tường phía sau chặn.
  const pullWall = compile(setup((d) => { d.stage.obstacles!.push({ id: 'back-wall', x0: 470, x1: 490, y0: 45, y1: 300, plane: 'main' }); }), [{ ...PUSH, type: 'pull', direction: -1, forceN: 120 } as PhysicsIntent, { id: 'turn', type: 'turnTo', character: 'lan', face: 'left' } as PhysicsIntent]);
  assertContinuousHandover(pullWall.film!, 'lan', 'pull-wall→turn');
  // Đẩy không có tường (vật trượt xa, rồi nhả) → quay → đi.
  const free = compile(setup((d) => { d.stage.obstacles = d.stage.obstacles!.filter((o) => o.id !== 'stump'); }), [PUSH, { id: 't', type: 'turnTo', character: 'lan', face: 'left' } as PhysicsIntent, { id: 'w', type: 'moveTo', character: 'lan', toX: 500, durationFrames: 90 } as PhysicsIntent]);
  const ff = free.film!;
  const fl = ciOf(ff, 'lan');
  const fb = interactionBake(ff, 'lan-push-crate').push!;
  assert.equal(fb.blockedByWall, false);
  assert.ok(Math.abs(Number(free.steps[1]!.metrics!.fromX) - (560 + fb.charDisplacementPx)) < 1);
  assert.ok(Math.abs(characterState(ff, fl, free.steps[2]!.endFrame).root[0] - 500) <= 0.5);
  assertContinuousHandover(ff, 'lan', 'push-free→turn→walk');
  // Hoán nhân vật + đổi hướng: Tam đẩy bàn bằng tay trái rồi quay về phía Lan và đi.
  const swap = compile(setup((d) => {
    d.characters.find((c) => c.id === 'tam')!.x = 500;
    d.characters.find((c) => c.id === 'lan')!.x = 250;
    d.props.find((p) => p.id === 'crate-1')!.x = 850;
    d.stage.obstacles = d.stage.obstacles!.filter((o) => o.id !== 'stump');
  }), [{ ...PUSH, character: 'tam' } as PhysicsIntent, { id: 'tt', type: 'turnTo', character: 'tam', face: { character: 'lan' } } as PhysicsIntent, { id: 'tw', type: 'moveTo', character: 'tam', toX: 420, durationFrames: 110 } as PhysicsIntent]);
  const sf = swap.film!;
  const st = ciOf(sf, 'tam');
  assert.equal(characterState(sf, st, swap.steps[1]!.endFrame + 1).fx, -1);
  assert.ok(Math.abs(characterState(sf, st, swap.steps[2]!.endFrame).root[0] - 420) <= 0.5);
  assertContinuousHandover(sf, 'tam', 'tam push→turn→walk');
});

test('A1 validator: hand-written handover that disagrees with the simulation, or a later move without one, fails closed with the exact value', () => {
  const res = compile(setup(), intentsOf('push-turn-intents.json'));
  const good = res.filmData!;
  const push = good.interactions!.find((x) => x.id === 'lan-push-crate')! as Extract<NonNullable<FilmData['interactions']>[number], { type: 'push' | 'pull' }>;
  assert.ok(push.handover, 'compiler writes the handover');
  const dir = mkdtempSync(join(tmpdir(), 'ps-handover-'));
  const load = (d: FilmData) => { const p = join(dir, `${Math.random()}.json`); writeFileSync(p, JSON.stringify(d)); return loadFilm(p, 'assets'); };
  const wrong = structuredClone(good);
  (wrong.interactions!.find((x) => x.id === 'lan-push-crate') as typeof push).handover!.x += 3;
  assert.throws(() => load(wrong), (e: Error) => e.message.startsWith('INTERACTION_HANDOVER_MISMATCH:') && /x=700\.\d+/.test(e.message));
  const missing = structuredClone(good);
  delete (missing.interactions!.find((x) => x.id === 'lan-push-crate') as typeof push).handover;
  assert.throws(() => load(missing), (e: Error) => e.message.startsWith('INTERACTION_HANDOVER_REQUIRED:') && /x=700\.\d+/.test(e.message));
  const overlap = structuredClone(good);
  overlap.turns![0]!.start = push.start + 10;
  assert.throws(() => load(overlap), (e: Error) => e.message.startsWith('INTERACTION_LOCOMOTION_OVERLAP:'));
});

/** Bàn giao liên tục sau va chạm (brace / recover): gốc, hướng và đế chân không nhảy ở frame controlEnd. */
function assertContinuousImpactHandover(film: Film, interactionId: string, label: string): void {
  const b = interactionBake(film, interactionId);
  const info = b.impact!;
  const ci = ciOf(film, b.character);
  const ce = info.controlEnd;
  const before = characterState(film, ci, ce - 1), after = characterState(film, ci, ce);
  assert.ok(Math.abs(after.root[0] - before.root[0]) < 1e-6, `${label}: root jumps ${(after.root[0] - before.root[0]).toFixed(3)} px at impact handover f${ce}`);
  assert.equal(after.fx, before.fx, `${label}: facing flips at impact handover f${ce}`);
  const s0 = soles(film, ci, ce - 1), s1 = soles(film, ci, ce);
  s0.forEach((p, k) => assert.ok(Math.hypot(p[0] - s1[k]![0], p[1] - s1[k]![1]) < 0.5, `${label}: sole ${k} jumps at impact handover f${ce}`));
}

test('P3 (A1.5) post-impact handover (brace & recover on Lan & Tam): hands control cleanly to turnTo / moveTo with continuous feet; seek = sequential', () => {
  // 1. Lan bị va trung bình (recover lùi sang trái) → đi tiếp tới 360 & quay sang phải (giữ nguyên các đạo cụ gốc của cảnh ở phía phải).
  const makeImpactSetup = (
    who: 'lan' | 'tam',
    startX: number,
    fromDir: 1 | -1,
    mass: number,
    opts: { facing?: 'left' | 'right'; ballY?: number; outlineCollider?: boolean } = {},
  ) =>
    setup((d) => {
      for (const c of d.characters) {
        if (c.id === who) {
          c.x = startX;
          c.facing = opts.facing ?? (fromDir < 0 ? 'right' : 'left');
        } else {
          c.x = 1350;
        }
      }
      const crate = d.props.find((p) => p.id === 'crate-1')!;
      crate.x = 1520;
      const lf = d.props.find((p) => p.id === 'lantern-fall')!;
      lf.x = 1780;
      lf.y = 45;
      lf.on = 'ledge';
      d.props.push({
        id: 'ball',
        asset: 'lantern',
        x: startX - fromDir * 300,
        y: opts.ballY ?? 330,
        scale: 0.9,
        rotation: 0,
        depth: 1,
        massKg: mass,
        ...(opts.outlineCollider ? { outlineCollider: true } : {}),
      });
    });

  // Lan recover (−1) → moveTo(360) → turnTo(right)
  const lanRec = compile(makeImpactSetup('lan', 560, -1, 16), [
    { id: 'hit', type: 'impact', prop: 'ball', target: 'lan', velocity: [-900, -60], angularVel: 60, plane: 'main', onto: 'ledge', body: { massKg: 16, friction: 0.65, restitution: 0.2 }, start: 8 } as PhysicsIntent,
    { id: 'walk-clear', type: 'moveTo', character: 'lan', toX: 360, durationFrames: 80 } as PhysicsIntent,
    { id: 'look-right', type: 'turnTo', character: 'lan', face: 'right' } as PhysicsIntent,
  ]);
  const lf = lanRec.film!;
  assert.ok(lf.data.props.some((p) => p.id === 'crate-1'), 'original prop crate-1 must remain in scene');
  const lb = interactionBake(lf, 'hit').impact!;
  assert.equal(lb.reaction, 'recover');
  assert.ok(lb.recoveryDisplacementPx < -25, `expected leftward recovery step, got ${lb.recoveryDisplacementPx}`);
  assertContinuousImpactHandover(lf, 'hit', 'lan recover→walk');
  const lanWalk = lanRec.steps[1]!;
  assert.equal(lanWalk.status, 'SUCCESS');
  assert.ok(Math.abs(Number(lanWalk.metrics!.fromX) - lb.finalRootX) < 0.2, `walk starts from recovered x=${lb.finalRootX}, got ${lanWalk.metrics!.fromX}`);
  assert.ok(Math.abs(characterState(lf, ciOf(lf, 'lan'), lanWalk.endFrame).root[0] - 360) <= 0.5);
  assert.equal(characterState(lf, ciOf(lf, 'lan'), lanRec.steps[2]!.endFrame + 1).fx, 1);
  assert.equal(auditFilmOverlaps(lf).passed, true);

  // Tua ngẫu nhiên trên bản nạp mới = phát tuần tự từ đầu.
  const dir = mkdtempSync(join(tmpdir(), 'ps-p3-seek-'));
  writeFileSync(join(dir, 'f.json'), JSON.stringify(lanRec.filmData));
  const fresh = loadFilm(join(dir, 'f.json'), 'assets');
  for (const fr of [lanWalk.endFrame, lb.controlEnd, lb.controlEnd - 1, Math.floor((lanWalk.startFrame + lanWalk.endFrame) / 2)]) {
    assert.deepStrictEqual(sampleFrame(fresh, fr), sampleFrame(lf, fr), `seek f${fr} ≠ sequential`);
  }

  // 2. Tam (đang hướng phải) bị va từ trái sang phải (+1, recover) → turnTo('left') quay NGƯỢC về phía va chạm → moveTo(450) đi về phía đó,
  //    và va nhẹ (brace) → turnTo('left') → moveTo(400). Dữ liệu bóng đàn hồi/ma sát thấp bật hẳn qua x < 250 để trống hành lang bên trái;
  //    nếu bóng ít nảy nằm chắn ở x≈415 thì moveTo(450) bị dừng an toàn với WALK_BLOCKED.
  const tamBlocked = compilePhysicsIntents(
    makeImpactSetup('tam', 520, 1, 14, { facing: 'right', ballY: 330 }),
    [
      { id: 'hit-tam', type: 'impact', prop: 'ball', target: 'tam', velocity: [900, -60], angularVel: -60, plane: 'main', onto: 'ledge', body: { massKg: 14, friction: 0.65, restitution: 0.2 }, start: 8 },
      { id: 'tam-turn', type: 'turnTo', character: 'tam', face: 'left' },
      { id: 'tam-walk', type: 'moveTo', character: 'tam', toX: 450, durationFrames: 85 },
    ],
    { assetsRoot: 'assets' },
  );
  assert.equal(tamBlocked.steps[2]!.status, 'INTERRUPTED');
  assert.equal(tamBlocked.steps[2]!.code, 'WALK_BLOCKED');

  const tamRec = compile(makeImpactSetup('tam', 520, 1, 9.5, { facing: 'right', ballY: 250, outlineCollider: true }), [
    { id: 'hit-tam', type: 'impact', prop: 'ball', target: 'tam', velocity: [920, 20], angularVel: -60, plane: 'main', onto: 'ledge', body: { massKg: 9.5, friction: 0.22, restitution: 0.78 }, start: 8 } as PhysicsIntent,
    { id: 'tam-turn', type: 'turnTo', character: 'tam', face: 'left' } as PhysicsIntent,
    { id: 'tam-walk', type: 'moveTo', character: 'tam', toX: 450, durationFrames: 85 } as PhysicsIntent,
  ]);
  assert.equal(tamRec.status, 'SUCCESS');
  const tf = tamRec.film!;
  const tb = interactionBake(tf, 'hit-tam').impact!;
  assert.equal(tb.reaction, 'recover');
  assert.ok(tb.recoveryDisplacementPx > 25);
  assertContinuousImpactHandover(tf, 'hit-tam', 'tam recover→turn→walk');
  const tamCi = ciOf(tf, 'tam');
  assert.equal(characterState(tf, tamCi, tb.controlEnd - 1).fx, 1, 'Tam faces right (+1) before reverse turn');
  assert.equal(characterState(tf, tamCi, tamRec.steps[1]!.endFrame).fx, -1, 'Tam turns opposite (-1) toward impact source');
  assert.ok(Math.abs(characterState(tf, tamCi, tamRec.steps[2]!.endFrame).root[0] - 450) <= 0.5);
  assert.equal(auditFilmOverlaps(tf).passed, true);

  writeFileSync(join(dir, 'f-tam.json'), JSON.stringify(tamRec.filmData));
  const freshTam = loadFilm(join(dir, 'f-tam.json'), 'assets');
  const tamWalk = tamRec.steps[2]!;
  for (const fr of [tamWalk.endFrame, tb.controlEnd, tb.controlEnd - 1, Math.floor((tamWalk.startFrame + tamWalk.endFrame) / 2)]) {
    assert.deepStrictEqual(sampleFrame(freshTam, fr), sampleFrame(tf, fr), `Tam seek f${fr} ≠ sequential`);
  }

  const tamBrace = compile(makeImpactSetup('tam', 520, 1, 3, { facing: 'right', ballY: 250, outlineCollider: true }), [
    { id: 'brace-tam', type: 'impact', prop: 'ball', target: 'tam', velocity: [760, 20], angularVel: -40, plane: 'main', onto: 'ledge', body: { massKg: 3, friction: 0.22, restitution: 0.78 }, start: 8 } as PhysicsIntent,
    { id: 'tam-brace-turn', type: 'turnTo', character: 'tam', face: 'left' } as PhysicsIntent,
    { id: 'tam-go', type: 'moveTo', character: 'tam', toX: 400, durationFrames: 80 } as PhysicsIntent,
  ]);
  assert.equal(tamBrace.status, 'SUCCESS');
  const bf = tamBrace.film!;
  assert.equal(interactionBake(bf, 'brace-tam').impact!.reaction, 'brace');
  assertContinuousImpactHandover(bf, 'brace-tam', 'tam brace→turn→walk');
  assert.equal(characterState(bf, ciOf(bf, 'tam'), tamBrace.steps[1]!.endFrame).fx, -1);
  assert.ok(Math.abs(characterState(bf, ciOf(bf, 'tam'), tamBrace.steps[2]!.endFrame).root[0] - 400) <= 0.5);
  assert.equal(auditFilmOverlaps(bf).passed, true);
});

test('P3 (A1.5) validator & post-fall guard: tampered/missing impact handover fails closed, moving after fall fails with INTERACTION_AFTER_FALL (preserving scene props), and bystander in path fails with IMPACT_PATH_HITS_CHARACTER', () => {
  const d0 = setup((d) => {
    const crate = d.props.find((p) => p.id === 'crate-1')!;
    crate.x = 1520;
    const lf = d.props.find((p) => p.id === 'lantern-fall')!;
    lf.x = 1780;
    lf.y = 45;
    lf.on = 'ledge';
    d.props.push({ id: 'ball', asset: 'lantern', x: 860, y: 330, scale: 0.9, rotation: 0, depth: 1, massKg: 16 });
  });
  const ok = compile(d0, [
    { id: 'hit', type: 'impact', prop: 'ball', target: 'lan', velocity: [-900, -60], angularVel: 60, plane: 'main', onto: 'ledge', body: { massKg: 16, friction: 0.65, restitution: 0.2 }, start: 8 } as PhysicsIntent,
    { id: 'next', type: 'moveTo', character: 'lan', toX: 360, durationFrames: 80 } as PhysicsIntent,
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'ps-p3-val-'));
  const load = (d: FilmData) => { const p = join(dir, `${Math.random()}.json`); writeFileSync(p, JSON.stringify(d)); return loadFilm(p, 'assets'); };

  const wrongX = structuredClone(ok.filmData!);
  (wrongX.interactions![0] as any).handover.x += 5;
  assert.throws(() => load(wrongX), (e: Error) => e.message.startsWith('INTERACTION_HANDOVER_MISMATCH:'));

  const missing = structuredClone(ok.filmData!);
  delete (missing.interactions![0] as any).handover;
  assert.throws(() => load(missing), (e: Error) => e.message.startsWith('INTERACTION_HANDOVER_REQUIRED:'));

  const overlap = structuredClone(ok.filmData!);
  overlap.walks[0]!.start = 14;
  assert.throws(() => load(overlap), (e: Error) => e.message.startsWith('INTERACTION_LOCOMOTION_OVERLAP:'));

  // 1. Ngã đa đoạn (fall) với ĐẦY ĐỦ đạo cụ gốc (`crate-1` + `lantern-fall`, dùng `d.props.push` chứ không xóa đạo cụ):
  //    kiểm cả ca dời vị trí `crate-1` bằng dữ liệu LẪN ca vật phóng va trực tiếp vào `crate-1` trên đường bay qua `auditFilmOverlaps`.
  for (const [who, vx] of [['lan', -1400], ['tam', 1400]] as const) {
    const buildFallScene = () =>
      setup((d) => {
        for (const c of d.characters) c.x = c.id === who ? 560 : 1350;
        const crate = d.props.find((p) => p.id === 'crate-1')!;
        crate.x = 1520;
        const lf = d.props.find((p) => p.id === 'lantern-fall')!;
        lf.x = 1780;
        lf.y = 45;
        lf.on = 'ledge';
        d.props.push({ id: 'heavy', asset: 'lantern', x: who === 'lan' ? 900 : 220, y: 330, scale: 0.92, rotation: 0, depth: 1, massKg: 26, outlineCollider: true });
      });

    const fallOnly = compilePhysicsIntents(
      buildFallScene(),
      [{ id: 'ko', type: 'impact', prop: 'heavy', target: who, velocity: [vx, -60], angularVel: 60, plane: 'main', onto: 'ledge', body: { massKg: 26, friction: 0.65, restitution: 0.2 }, start: 8 }],
      { assetsRoot: 'assets' },
    );
    assert.ok(fallOnly.film, who);
    assert.ok(fallOnly.film!.data.props.some((p) => p.id === 'crate-1'), 'crate-1 preserved in scene');
    assert.equal(auditFilmOverlaps(fallOnly.film!).passed, true, `${who} fall overlap check`);

    const res = compilePhysicsIntents(
      buildFallScene(),
      [
        { id: 'ko', type: 'impact', prop: 'heavy', target: who, velocity: [vx, -60], angularVel: 60, plane: 'main', onto: 'ledge', body: { massKg: 26, friction: 0.65, restitution: 0.2 }, start: 8 } as PhysicsIntent,
        { id: 'try-walk', type: 'moveTo', character: who, toX: 640, durationFrames: 70 } as PhysicsIntent,
      ],
      { assetsRoot: 'assets' },
    );
    assert.equal(res.status, 'FAILED', who);
    assert.equal(res.failedStepIndex, 1, who);
    assert.equal(res.steps[1]!.code, 'INTERACTION_AFTER_FALL', `${who}: ${res.steps[1]!.reason}`);
  }

  // Ca vật phóng va trực tiếp vào `crate-1` gốc của cảnh rồi húc ngã Lan: kiểm va chạm đạo cụ–đạo cụ & 0 xuyên hình bằng `auditFilmOverlaps`.
  {
    const dCrateHit = setup((d) => {
      for (const c of d.characters) c.x = c.id === 'lan' ? 540 : 1350;
      const crate = d.props.find((p) => p.id === 'crate-1')!;
      crate.x = 740;
      crate.massKg = 2.0;
      crate.outlineCollider = true;
      const lf = d.props.find((p) => p.id === 'lantern-fall')!;
      lf.x = 1780;
      lf.y = 45;
      lf.on = 'ledge';
      d.props.push({ id: 'heavy', asset: 'lantern', x: 1000, y: 195, scale: 0.92, rotation: 0, depth: 1, massKg: 26, outlineCollider: true });
    });
    const rCrateHit = compilePhysicsIntents(
      dCrateHit,
      [{ id: 'ko-crate', type: 'impact', prop: 'heavy', target: 'lan', velocity: [-1650, 95], angularVel: 60, plane: 'main', onto: 'ledge', body: { massKg: 26, friction: 0.55, restitution: 0.25 }, start: 8 }],
      { assetsRoot: 'assets' },
    );
    assert.ok(rCrateHit.film, rCrateHit.steps[0]?.reason);
    const ibCrate = interactionBake(rCrateHit.film!, 'ko-crate');
    assert.equal(ibCrate.impact!.hit, true);
    assert.ok(ibCrate.propContacts?.some((c) => c.prop === 'crate-1'), 'heavy must record physical contact with crate-1');
    const repCrate = auditFilmOverlaps(rCrateHit.film!);
    assert.equal(repCrate.passed, true, `crate-1 collision overlap check: ${JSON.stringify(repCrate.violations.slice(0, 2))}`);
  }

  // 2. Test âm tính tường minh giữ dữ liệu cũ ở 3996afe (nhân vật không phải target đứng tại x=180 chắn đường bay):
  //    phải bị từ chối với IMPACT_PATH_HITS_CHARACTER kèm đúng id nhân vật ("lan"), bộ phận cơ thể và frame.
  {
    const dLegacyBystander = setup((d) => {
      for (const c of d.characters) c.x = c.id === 'tam' ? 560 : 180;
      const crate = d.props.find((p) => p.id === 'crate-1')!;
      crate.x = 1520;
      const lf = d.props.find((p) => p.id === 'lantern-fall')!;
      lf.x = 1780;
      lf.y = 45;
      lf.on = 'ledge';
      d.props.push({ id: 'heavy', asset: 'lantern', x: 220, y: 330, scale: 0.92, rotation: 0, depth: 1, massKg: 26 });
    });
    const rBystander = compilePhysicsIntents(
      dLegacyBystander,
      [{ id: 'ko-legacy', type: 'impact', prop: 'heavy', target: 'tam', velocity: [1400, -60], angularVel: 60, plane: 'main', onto: 'ledge', body: { massKg: 26, friction: 0.65, restitution: 0.2 }, start: 8 }],
      { assetsRoot: 'assets' },
    );
    assert.equal(rBystander.status, 'FAILED');
    assert.equal(rBystander.steps[0]!.code, 'IMPACT_PATH_HITS_CHARACTER');
    const reason = rBystander.steps[0]!.reason ?? '';
    assert.match(reason, /character "lan" \([a-z.-]+\) at frame \d+/, `expected character id, bone and frame in reason: ${reason}`);
  }
});
