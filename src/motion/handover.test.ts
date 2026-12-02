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

test('A1.5 recorded repro (not fixed here): after an impact (recovery step or fall) the reaction still owns the character to the end; the compiler now reports INTENT_NOT_ACHIEVED at that step instead of a false SUCCESS', () => {
  // Bản cha 9e29918: cả ba ca báo SUCCESS (moveTo fromX 560 → toX 640) trong khi Lan đứng yên ở 479,5 (lùi) / 327,4 (ngã).
  // Mở rộng bàn giao cho phản ứng va chạm (lùi ⇒ handover; ngã ⇒ cần hành động đứng dậy) là đề xuất riêng chờ duyệt.
  for (const [label, mass, speed, next] of [
    ['recover → moveTo', 20, 900, { id: 'next', type: 'moveTo', character: 'lan', toX: 640, durationFrames: 70 }],
    ['recover → turnTo', 20, 900, { id: 'next', type: 'turnTo', character: 'lan', face: 'left' }],
    ['fall → moveTo', 26, 1400, { id: 'next', type: 'moveTo', character: 'lan', toX: 640, durationFrames: 70 }],
  ] as const) {
    const d = setup();
    d.props.push({ id: 'ball', asset: 'lantern', x: 900, y: 330, scale: 0.9, rotation: 0, depth: 1, massKg: mass });
    const res = compilePhysicsIntents(d, [
      { id: 'hit', type: 'impact', prop: 'ball', target: 'lan', velocity: [-speed, -60], angularVel: 60, plane: 'main', onto: 'ledge', body: { massKg: mass, friction: 0.65, restitution: 0.2 }, start: 8 } as PhysicsIntent,
      next as PhysicsIntent,
    ], { assetsRoot: 'assets' });
    assert.equal(res.status, 'FAILED', label);
    assert.equal(res.steps[res.failedStepIndex]!.id, 'next', label);
    assert.equal(res.steps[res.failedStepIndex]!.code, 'INTENT_NOT_ACHIEVED', `${label}: ${res.steps[res.failedStepIndex]!.reason}`);
  }
});
