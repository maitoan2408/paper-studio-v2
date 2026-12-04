/**
 * Phiếu 03-12-2026: contactAnchor nằm ở vùng trong suốt mà nhân vật vẫn truyền lực đẩy/kéo.
 *
 * Bản cha e116b68 (fixture push-turn-setup-in-reach, Lan x=530, đẩy crate-1 bằng tay trái, +1, 150 N, 56 frame): anchor
 * `air`=[0,72] — tay không bao giờ chạm nét bàn, nhưng engine bám f15, bàn chạy f18, trượt 140 px, WALL_BLOCKED f50; ở f20
 * grip cách anchor 1,8e−9 px nhưng cách nét thật 29,73 px. Cùng lớp lỗi: kéo (Tam), anchor trong chỗ lõm của vật lõm, và
 * điểm chọn tự động trên bao lồi rơi vào miệng chỗ lõm (thùng chữ C ×1,3: tay cách nét 20,8 px vẫn đẩy).
 *
 * Hợp đồng: điểm tay (anchor khai báo hoặc điểm tự động) phải cách ĐA GIÁC THẬT, tô kín, của vòng SVG thân chịu lực ≤
 * CONTACT_TOL_PX (1 px thế giới) sau pivot/scale/rotation; sai ⇒ FAILED `INTERACTION_CONTACT_OFF_BODY` trước mọi lực, không
 * tự dời anchor. Phép đo ở đây độc lập với hàm kiểm và với đích tay: grip = anchor `grip` trên sprite bàn tay của
 * SceneFrame, nét = các vòng SVG gốc của sprite đạo cụ (push-test-helpers traceRingContact).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compilePhysicsIntents, type PhysicsIntent } from '../motion/intent.ts';
import type { FilmData } from '../schema/film.ts';
import { distToFilledPolygon } from '../core/hull.ts';
import { rotate, type V2 } from '../core/space.ts';
import { sampleAll, sceneFramesSha256 } from '../render/render.ts';
import { makeAnchorFixture, traceRingContact, type RingTrace } from './push-test-helpers.ts';

const SETUP = 'examples/intents/push-handover/push-turn-setup-in-reach.json';
const fx = makeAnchorFixture();
const OPT = { assetsRoot: fx.assetsRoot };
/** Cảnh của phiếu: pack sample-m0 ghim SHA bản sao có anchor; `who` đứng ở x, người kia lùi về x=150 (mặc định Lan x=530). */
const scene = (mutate: (d: FilmData) => void = () => {}): FilmData => {
  const d = JSON.parse(readFileSync(SETUP, 'utf8')) as FilmData;
  d.packs.find((p) => p.id === 'sample-m0')!.manifestSha256 = fx.manifestSha256;
  d.characters.find((c) => c.id === 'lan')!.x = 530;
  mutate(d);
  return d;
};
const stand = (who: string, x: number) => (d: FilmData) => { for (const c of d.characters) c.x = c.id === who ? x : 150; };
const push = (over: Record<string, unknown>): PhysicsIntent => ({
  id: 'p', type: 'push', character: 'lan', prop: 'crate-1', forceN: 150, durationFrames: 56, direction: 1, hand: 'l', ...over,
} as PhysicsIntent);

function assertRejected(d: FilmData, intent: PhysicsIntent, anchor: string, dist: string, label: string): void {
  const res = compilePhysicsIntents(d, [intent], OPT);
  const st = res.steps[0]!;
  assert.equal(res.status, 'FAILED', `${label}: ${JSON.stringify(st)}`);
  assert.equal(st.code, 'INTERACTION_CONTACT_OFF_BODY', `${label}: ${st.reason}`);
  // Không có bước mô phỏng mới: bước lỗi không sinh phim (không có bước hợp lệ trước đó).
  assert.equal(res.film, undefined, `${label}: a failed first step must not produce a film`);
  for (const part of [`anchor "${anchor}"`, 'prop "crate-1"', `${dist} px world`, 'allowed ≤ 1 px']) assert.ok(st.reason!.includes(part), `${label}: reason lacks ${part}: ${st.reason}`);
}

/** Tay chạm nét SVG gốc trước khi vật nhúc nhích, giữ ≤ 1 px suốt pha lực. */
function assertTouchesInk(t: RingTrace, label: string, maxGap = 1): void {
  assert.ok(t.firstTouchFrame >= 0, `${label}: the grip never touches the real ink (${JSON.stringify(t)})`);
  assert.ok(t.firstTouchFrame <= t.attachFrame, `${label}: force attaches f${t.attachFrame} before the grip touches ink f${t.firstTouchFrame}`);
  assert.ok(t.propMoveFrame > t.firstTouchFrame, `${label}: prop moves f${t.propMoveFrame} before touch f${t.firstTouchFrame}`);
  assert.ok(t.maxForceGap <= maxGap + 1e-6, `${label}: grip ${t.maxForceGap.toFixed(3)} px from ink at f${t.maxForceGapFrame} while pushing`);
}

test('anchor: off-ink contactAnchor "air" is rejected before force; "edge" on the load-bearing edge pushes into the wall', () => {
  assertRejected(scene(), push({ contactAnchor: 'air' }), 'air', '29.81', 'lan air');
  const res = compilePhysicsIntents(scene(), [push({ contactAnchor: 'edge' })], OPT);
  const st = res.steps[0]!;
  assert.equal(st.code, 'WALL_BLOCKED', JSON.stringify(st)); // đẩy hợp lệ vào gốc cây vẫn là kết quả đúng
  const t = traceRingContact(res.film!, 'p');
  assertTouchesInk(t, 'lan edge');
  assert.deepEqual([t.firstTouchFrame, t.attachFrame, t.propMoveFrame], [14, 15, 18]);
});

test('anchor: pull uses the same contract (Tam: "air" rejected, "edge" pulls with the hand on the ink)', () => {
  assertRejected(scene(stand('tam', 460)), push({ type: 'pull', character: 'tam', direction: -1, forceN: 120, contactAnchor: 'air' }), 'air', '29.81', 'tam pull air');
  const res = compilePhysicsIntents(scene(stand('tam', 460)), [push({ type: 'pull', character: 'tam', direction: -1, forceN: 120, contactAnchor: 'edge' })], OPT);
  assert.equal(res.status, 'SUCCESS', JSON.stringify(res.steps));
  assertTouchesInk(traceRingContact(res.film!, 'p'), 'tam pull edge');
});

test('anchor: tolerance is 1 px WORLD after scale — both sides of the threshold, two characters', () => {
  // out115 lệch 1,1/1,15 art: ở scale 1 là 0,957 px (hợp lệ), ở scale 1,15 là 1,10 px (bị chặn); in115 ở scale 1,15 là 0,90 px.
  const s1 = compilePhysicsIntents(scene(), [push({ contactAnchor: 'out115' })], OPT);
  assert.equal(s1.steps[0]!.code, 'WALL_BLOCKED', JSON.stringify(s1.steps));
  assertTouchesInk(traceRingContact(s1.film!, 'p'), 'lan out115 ×1');
  const big = (who: string) => scene((d) => { stand(who, 440)(d); d.props.find((p) => p.id === 'crate-1')!.scale = 1.15; });
  for (const who of ['lan', 'tam']) {
    assertRejected(big(who), push({ character: who, contactAnchor: 'out115' }), 'out115', '1.10', `${who} out115 ×1.15`);
    const ok = compilePhysicsIntents(big(who), [push({ character: who, contactAnchor: 'in115' })], OPT);
    assert.equal(ok.steps[0]!.code, 'WALL_BLOCKED', `${who}: ${JSON.stringify(ok.steps)}`);
    const t = traceRingContact(ok.film!, 'p');
    assertTouchesInk(t, `${who} in115 ×1.15`);
    assert.ok(Math.abs(t.maxForceGap - 0.9) < 1e-6, `${who}: measured ${t.maxForceGap}`);
  }
});

test('anchor: a concavity inside the convex hull is not material (C-shaped crate, anchor and automatic contact)', () => {
  const cCrate = (x: number, scale: number) => scene((d) => {
    stand('lan', x)(d);
    const p = d.props.find((q) => q.id === 'crate-1')!;
    p.asset = 'c-crate';
    p.scale = scale;
  });
  // Miệng chỗ lõm nằm trên bao lồi nhưng cách thành trong 16 px art.
  assertRejected(cCrate(680, 1), push({ contactAnchor: 'notch' }), 'notch', '16.00', 'C notch');
  const back = compilePhysicsIntents(cCrate(680, 1), [push({ contactAnchor: 'back' })], OPT);
  assert.equal(back.status, 'SUCCESS', JSON.stringify(back.steps));
  assertTouchesInk(traceRingContact(back.film!, 'p'), 'C back (inner wall)');
  // Tự động (không khai báo anchor): ×1,3 chỉ với tới dải chỗ lõm — bản cha bám miệng lõm (cách nét 20,8 px) vẫn đẩy.
  for (const x of [600, 640]) {
    const auto = compilePhysicsIntents(cCrate(x, 1.3), [push({})], OPT);
    assert.equal(auto.status, 'SUCCESS', JSON.stringify(auto.steps));
    assertTouchesInk(traceRingContact(auto.film!, 'p'), `C auto ×1.3 x${x}`);
  }
});

test('anchor: automatic contact on the scene table still touches the real ink (Lan push, Tam pull)', () => {
  const lan = compilePhysicsIntents(scene(), [push({})], OPT);
  assert.equal(lan.steps[0]!.code, 'WALL_BLOCKED', JSON.stringify(lan.steps));
  assertTouchesInk(traceRingContact(lan.film!, 'p'), 'lan auto');
  const tam = compilePhysicsIntents(scene(stand('tam', 460)), [push({ type: 'pull', character: 'tam', direction: -1, forceN: 120 })], OPT);
  assert.equal(tam.status, 'SUCCESS', JSON.stringify(tam.steps));
  assertTouchesInk(traceRingContact(tam.film!, 'p'), 'tam auto pull');
});

test('anchor: a rejected step leaves the film built by earlier valid steps unchanged', () => {
  const first = push({ id: 'pull-ok', type: 'pull', character: 'tam', direction: -1, forceN: 120, contactAnchor: 'edge' });
  const alone = compilePhysicsIntents(scene(stand('tam', 460)), [first], OPT);
  assert.equal(alone.status, 'SUCCESS', JSON.stringify(alone.steps));
  const both = compilePhysicsIntents(scene(stand('tam', 460)), [first, push({ id: 'push-air', contactAnchor: 'air' })], OPT);
  assert.equal(both.status, 'FAILED');
  assert.equal(both.failedStepIndex, 1);
  assert.equal(both.steps[1]!.code, 'INTERACTION_CONTACT_OFF_BODY', JSON.stringify(both.steps[1]));
  // So SceneFrame thật của mọi frame (nhánh FAILED của compiler trả bản nháp còn mảng rỗng turns/jumps — cùng một phim).
  assert.equal(sceneFramesSha256(sampleAll(both.film!)), sceneFramesSha256(sampleAll(alone.film!)), 'the failed step must not alter the already-built film');
  assert.deepEqual(both.filmData!.interactions, alone.filmData!.interactions);
});

test('distToFilledPolygon: concavity is empty, inside is 0, rotation-invariant after the same transform', () => {
  const c: V2[] = [[0, 0], [120, 0], [120, 220], [0, 220], [0, 150], [16, 150], [16, 40], [0, 40]];
  assert.equal(distToFilledPolygon([60, 100], c), 0);
  assert.equal(distToFilledPolygon([0, 95], c), 16); // miệng lõm, trên bao lồi
  assert.equal(distToFilledPolygon([16, 95], c), 0); // thành trong
  assert.ok(Math.abs(distToFilledPolygon([-0.9, 20], c) - 0.9) < 1e-12);
  for (const deg of [17, -90, 133]) {
    const r = c.map((q) => rotate(q, deg));
    assert.ok(Math.abs(distToFilledPolygon(rotate([0, 95], deg), r) - 16) < 1e-9, `rotation ${deg}`);
    assert.equal(distToFilledPolygon(rotate([60, 100], deg), r), 0);
  }
});

test('P2 compound SVG subpath hole & fill="none" stroke (Lan push & Tam pull on o-crate): hollow interior and unfilled strokes are rejected, solid pillar succeeds', () => {
  const oCrate = (who: string, x: number) => scene((d) => {
    stand(who, x)(d);
    const p = d.props.find((q) => q.id === 'crate-1')!;
    p.asset = 'o-crate';
  });
  // Lỗ thủng M40 30..120 180 Z: điểm [80, 75] nằm trọn trong tầm tay nhưng cách thành đặc gần nhất 40 px ⇒ phải bị từ chối trước mọi lực!
  assertRejected(oCrate('lan', 680), push({ contactAnchor: 'hole' }), 'hole', '40.00', 'lan o-crate hole');
  assertRejected(oCrate('tam', 660), push({ type: 'pull', character: 'tam', direction: -1, forceN: 120, contactAnchor: 'hole' }), 'hole', '40.00', 'tam o-crate hole');
  // Nét trang trí fill="none" (wire [4, 95] cách cột trái x=20 đúng 16 px) không phải vật liệu chịu lực.
  assertRejected(oCrate('lan', 650), push({ contactAnchor: 'wire' }), 'wire', '16.00', 'lan o-crate wire');
  // Cột trái đặc [20, 75] (x thế giới = 740, y = 190) hợp lệ cho cả đẩy lẫn kéo.
  const okPush = compilePhysicsIntents(oCrate('lan', 650), [push({ contactAnchor: 'frame-left' })], OPT);
  assert.equal(okPush.status, 'SUCCESS', JSON.stringify(okPush.steps));
  assertTouchesInk(traceRingContact(okPush.film!, 'p'), 'lan o-crate frame-left');
  const okPull = compilePhysicsIntents(oCrate('tam', 610), [push({ type: 'pull', character: 'tam', direction: -1, forceN: 120, contactAnchor: 'frame-left' })], OPT);
  assert.equal(okPull.status, 'SUCCESS', JSON.stringify(okPull.steps));
  assertTouchesInk(traceRingContact(okPull.film!, 'p'), 'tam o-crate frame-left');
});

test('P2 multi-path bodyPaths contract (table [0, 1, 2, 3] on Lan & Tam): tabletop lip and table leg are rejected when single-ring default is active, accepted when bodyPaths declares all rigid parts, and out-of-range index fails closed with PROP_BODY_PATH_RANGE', () => {
  // Mặc định (chỉ path lớn nhất = yếm bàn #2): top-lip (#3) và leg-mid (#0) nằm ngoài path #2 ⇒ bị từ chối.
  const noMulti = compilePhysicsIntents(scene(stand('lan', 490)), [push({ contactAnchor: 'top-lip' })], OPT);
  assert.equal(noMulti.steps[0]!.code, 'INTERACTION_CONTACT_OFF_BODY', JSON.stringify(noMulti.steps));
  const noLeg = compilePhysicsIntents(scene(stand('tam', 500)), [push({ character: 'tam', contactAnchor: 'leg-mid' })], OPT);
  assert.equal(noLeg.steps[0]!.code, 'INTERACTION_CONTACT_OFF_BODY', JSON.stringify(noLeg.steps));

  // Khai báo dữ liệu bodyPaths: [0, 1, 2, 3] trên đạo cụ bàn ⇒ cả mặt bàn (#3) lẫn chân bàn (#0) đều là vật liệu chịu lực hợp lệ!
  const withMulti = (who: string, x: number) => scene((d) => {
    stand(who, x)(d);
    (d.props.find((q) => q.id === 'crate-1') as unknown as { bodyPaths: number[] }).bodyPaths = [0, 1, 2, 3];
  });
  const lanTop = compilePhysicsIntents(withMulti('lan', 490), [push({ contactAnchor: 'top-lip' })], OPT);
  assert.equal(lanTop.steps[0]!.code, 'WALL_BLOCKED', JSON.stringify(lanTop.steps));
  assertTouchesInk(traceRingContact(lanTop.film!, 'p'), 'lan table top-lip');

  const tamLeg = compilePhysicsIntents(withMulti('tam', 500), [push({ type: 'pull', character: 'tam', direction: -1, forceN: 120, contactAnchor: 'leg-mid' })], OPT);
  assert.equal(tamLeg.status, 'SUCCESS', JSON.stringify(tamLeg.steps));
  assertTouchesInk(traceRingContact(tamLeg.film!, 'p'), 'tam table leg-mid');

  // Chỉ số bodyPaths vượt số phần tử <path> tô kín (table có 4 phần tử 0..3) ⇒ fail closed PROP_BODY_PATH_RANGE.
  const badIdx = scene((d) => {
    (d.props.find((q) => q.id === 'crate-1') as unknown as { bodyPaths: number[] }).bodyPaths = [0, 4];
  });
  const badRes = compilePhysicsIntents(badIdx, [push({})], OPT);
  assert.equal(badRes.status, 'FAILED');
  assert.equal(badRes.steps[0]!.code, 'PROP_BODY_PATH_RANGE', JSON.stringify(badRes.steps));
});
