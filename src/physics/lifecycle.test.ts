/**
 * U1 — Vòng đời đạo cụ thống nhất (Unified Prop Lifecycle):
 * Mọi trạng thái `đứng yên ↔ cầm/trao ↔ đặt ↔ thả rơi ↔ đẩy/kéo ↔ va chạm ↔ nhặt lại` đọc/ghi nối tiếp trên một dòng thời
 * gian duy nhất theo đạo cụ, không giật về vị trí gốc frame 0, chứng minh trên ≥2 nhân vật (Tam & Lan) và ≥2 đạo cụ.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadArtPack } from '../schema/art-pack.ts';
import { type FilmData } from '../schema/film.ts';
import { compilePhysicsIntents, type PhysicsIntent } from '../motion/intent.ts';
import { propAngle, propPivot } from '../motion/props.ts';
import { contactWorld } from '../motion/character.ts';
import { sampleFrame } from '../scene/sample.ts';

const packs = ['sample-m0', 'xuong-giay', 'demo-cast'].map((id) => {
  const p = loadArtPack(`assets/${id}`);
  return { id: p.id, version: p.version, manifestSha256: p.manifestSha256 };
});

function baseSetup(propAsset: 'lantern' | 'plant', propMassKg: number): FilmData {
  return {
    schemaVersion: 1,
    id: `u1-lifecycle-${propAsset}`,
    output: { width: 1920, height: 1080, fps: 24, durationFrames: 300 },
    packs: [packs[0]!, packs[1]!],
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [
        { id: 'floor', y: 0, x0: -1200, x1: 1200, friction: 0.85, plane: 'main' },
        { id: 'bench', y: 115, x0: -550, x1: 550, friction: 0.85, plane: 'main' },
      ],
      obstacles: [],
    },
    props: [
      {
        id: 'item-1',
        asset: propAsset,
        x: -280,
        y: 115,
        scale: 0.85,
        rotation: 0,
        depth: 1,
        on: 'bench',
        massKg: propMassKg,
        outlineCollider: true,
      },
    ],
    characters: [
      { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -435, scale: 1.4, depth: 1, facing: 'right', on: 'floor' },
      { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 260, scale: 1.1, depth: 1, facing: 'left', on: 'floor' },
    ],
    camera: { keys: [{ frame: 0, x: -40, y: 240, zoom: 1, ease: 'linear' }, { frame: 299, x: -20, y: 240, zoom: 1 }] },
    timeline: [],
    walks: [],
    physics: [],
  };
}

test('U1 chain 1 (Tam & Lan on lantern): pickUp → carry/moveTo → place → push → pull keeps continuous prop state', () => {
  const setup = baseSetup('lantern', 3.0);
  const intents: PhysicsIntent[] = [
    // 1. Tam nhặt đèn ở x = -280 trên bench, đi sang phải rồi đặt xuống bench tại x = -60
    { id: 'tam-pick', type: 'pickUp', character: 'tam', prop: 'item-1', hand: 'l', durationFrames: 124 },
    { id: 'tam-walk', type: 'moveTo', character: 'tam', toX: -215, speed: 110 },
    { id: 'tam-place', type: 'place', character: 'tam', prop: 'item-1', surface: 'bench', x: -60, hand: 'l', durationFrames: 136 },
    { id: 'tam-clear', type: 'moveTo', character: 'tam', toX: -320, speed: 110 },
    // 2. Lan đi tới đứng ở x = 65 (bên phải đèn đang ở x = -60) rồi ĐẨY đèn sang trái (KHÔNG được đọc nhầm x = -280 của frame 0!)
    { id: 'lan-approach', type: 'moveTo', character: 'lan', start: 330, toX: 65, speed: 120 },
    { id: 'lan-push-1', type: 'push', character: 'lan', prop: 'item-1', durationFrames: 36, forceN: 95, direction: -1, hand: 'l' },
    // 3. Ngay sau khi nhả tay, Lan bước theo tới x = -115 rồi KÉO ngược đèn sang phải (nối tiếp từ vị trí sau lan-push-1!)
    { id: 'lan-step-in', type: 'moveTo', character: 'lan', toX: -115, speed: 110 },
    { id: 'lan-pull-2', type: 'pull', character: 'lan', prop: 'item-1', durationFrames: 32, forceN: 85, direction: 1, hand: 'l' },
  ];

  const res = compilePhysicsIntents(setup, intents);
  assert.equal(res.status, 'SUCCESS', `compile failed at step ${res.failedStepIndex}: ${JSON.stringify(res.steps.at(-1))}`);
  const f = res.film!;
  const pivotAt = (fr: number) => propPivot(f, 'item-1', fr, (ci, ct) => contactWorld(f, ci, fr, ct));

  const placeStep = res.steps.find((s) => s.id === 'tam-place')!;
  const push1Step = res.steps.find((s) => s.id === 'lan-push-1')!;
  const pull2Step = res.steps.find((s) => s.id === 'lan-pull-2')!;

  const beforePush = pivotAt(push1Step.startFrame - 1);
  assert.ok(Math.abs(beforePush[0] - -60) < 1, `expected placed prop at x=-60 before push, got ${beforePush[0].toFixed(2)}`);

  const afterPush = pivotAt(push1Step.endFrame - 1);
  assert.ok(afterPush[0] < -90 && afterPush[0] > -300, `expected pushed prop in (-300, -90), got ${afterPush[0].toFixed(2)}`);

  const atPullStart = pivotAt(pull2Step.startFrame);
  assert.ok(Math.abs(atPullStart[0] - afterPush[0]) < 0.5, `pull jumped from ${afterPush[0].toFixed(2)} to ${atPullStart[0].toFixed(2)}`);
  const afterPull = pivotAt(pull2Step.endFrame - 1);
  assert.ok(afterPull[0] > afterPush[0] + 15, `expected pull to move prop right from ${afterPush[0].toFixed(2)}, got ${afterPull[0].toFixed(2)}`);

  for (let fr = 1; fr < f.data.output.durationFrames; fr++) {
    const p0 = pivotAt(fr - 1);
    const p1 = pivotAt(fr);
    const jump = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    assert.ok(jump < 25, `prop teleported ${jump.toFixed(2)} px between frame ${fr - 1} and ${fr} (${placeStep.endFrame})`);
  }
});

test('U1 chain 2 (plant variant): push → pickUp → place does NOT snap back to pushed spot on release', () => {
  const setup = baseSetup('plant', 2.0);
  setup.props[0]!.x = -260;
  setup.characters[0]!.x = -435;
  const intents: PhysicsIntent[] = [
    // 1. Tam đẩy chậu cây trên bench sang phải một đoạn ngắn
    { id: 'tam-push', type: 'push', character: 'tam', prop: 'item-1', start: 6, durationFrames: 28, forceN: 65, direction: 1, hand: 'l' },
    // 2. Sau khi đẩy xong, Tam bước tới gần rồi nhặt chậu từ đúng vị trí vừa đẩy tới và mang sang đặt tại x = 10!
    { id: 'tam-step-up', type: 'moveTo', character: 'tam', toX: -310, speed: 80 },
    { id: 'tam-pick-after-push', type: 'pickUp', character: 'tam', prop: 'item-1', hand: 'l', durationFrames: 124 },
    { id: 'tam-carry-right', type: 'moveTo', character: 'tam', toX: -135, speed: 110 },
    { id: 'tam-place-new', type: 'place', character: 'tam', prop: 'item-1', surface: 'bench', x: 10, hand: 'l', durationFrames: 136 },
  ];

  const res = compilePhysicsIntents(setup, intents);
  assert.equal(res.status, 'SUCCESS', `compile failed at step ${res.failedStepIndex}: ${JSON.stringify(res.steps.at(-1))}`);
  const f = res.film!;
  const lastFrame = f.data.output.durationFrames - 1;
  const endPivot = propPivot(f, 'item-1', lastFrame, (ci, ct) => contactWorld(f, ci, lastFrame, ct));
  assert.ok(Math.abs(endPivot[0] - 10) < 1, `expected final placed x=10, got ${endPivot[0].toFixed(2)}`);
  assert.ok(Math.abs(propAngle(f, 'item-1', lastFrame)) < 1e-3);

  const res2 = compilePhysicsIntents(setup, intents);
  for (const fr of [lastFrame, 200, 95, 25, 0]) {
    assert.deepStrictEqual(sampleFrame(f, fr), sampleFrame(res2.film!, fr), `random seek mismatch at f=${fr}`);
  }
});

test('U1 chain 3 (drop → push → pickUp → place): post-drop resting state & angle flow seamlessly through push and pickup', () => {
  const setup = baseSetup('lantern', 2.4);
  setup.props[0]!.x = -260;
  setup.characters[0]!.x = -435;
  setup.characters[1]!.x = 180;
  const intents: PhysicsIntent[] = [
    // 1. Tam nhặt đèn trên bench rồi thả rơi tự do (drop) xuống bench ở gần giữa
    { id: 'tam-pick-0', type: 'pickUp', character: 'tam', prop: 'item-1', hand: 'l', durationFrames: 124 },
    { id: 'tam-drop', type: 'drop', character: 'tam', prop: 'item-1', onto: 'bench', hand: 'l', point: [-250, 235], durationFrames: 84 },
    // 2. Sau khi đèn rơi và nằm yên hoàn toàn trên bench, Tam đẩy đèn sang phải!
    { id: 'tam-push-after-drop', type: 'push', character: 'tam', prop: 'item-1', durationFrames: 30, forceN: 70, direction: 1, hand: 'l' },
    // 3. Lan đi tới nhặt lại chiếc đèn sau khi bị đẩy rồi đặt về x = -180 trên bench!
    { id: 'lan-walk-in', type: 'moveTo', character: 'lan', start: 330, toX: -65, speed: 120 },
    { id: 'lan-pick-final', type: 'pickUp', character: 'lan', prop: 'item-1', hand: 'l', durationFrames: 124 },
    { id: 'lan-place-final', type: 'place', character: 'lan', prop: 'item-1', surface: 'bench', x: -180, hand: 'l', durationFrames: 136 },
  ];

  const res = compilePhysicsIntents(setup, intents);
  assert.equal(res.status, 'SUCCESS', `compile failed at step ${res.failedStepIndex}: ${JSON.stringify(res.steps.at(-1))}`);
  const f = res.film!;
  const dropStep = res.steps.find((s) => s.id === 'tam-drop')!;
  const pushStep = res.steps.find((s) => s.id === 'tam-push-after-drop')!;
  const pivotAt = (fr: number) => propPivot(f, 'item-1', fr, (ci, ct) => contactWorld(f, ci, fr, ct));

  const restAfterDrop = pivotAt(pushStep.startFrame - 1);
  const afterPush = pivotAt(pushStep.endFrame - 1);
  assert.ok(afterPush[0] > restAfterDrop[0] + 15, `expected push after drop (${dropStep.endFrame}) to move right from ${restAfterDrop[0].toFixed(1)}, got ${afterPush[0].toFixed(1)}`);

  const lastFrame = f.data.output.durationFrames - 1;
  const finalPivot = pivotAt(lastFrame);
  assert.ok(Math.abs(finalPivot[0] - -180) < 1, `expected final placed x=-180, got ${finalPivot[0].toFixed(2)}`);
});

test('U1 fail-closed: INTERACTION_PROP_MOVING, PHYSICS_PICKUP_NOT_AT_REST & INTERACTION_CROSS_PLANE are rejected cleanly', () => {
  // 1. Đẩy vật đang còn đang trượt/bay sau va chạm trước đó → INTERACTION_PROP_MOVING
  {
    const setup = baseSetup('lantern', 2.0);
    setup.props[0]!.x = -260;
    setup.props[0]!.y = 260;
    delete setup.props[0]!.on;
    const res = compilePhysicsIntents(setup, [
      {
        id: 'launch-it',
        type: 'impact',
        prop: 'item-1',
        target: 'lan',
        start: 4,
        velocity: [60, 40],
        onto: 'bench',
        allowMiss: true,
        body: { friction: 0.4, restitution: 0.2, massKg: 2.0 },
      },
      {
        id: 'push-while-flying',
        type: 'push',
        character: 'tam',
        prop: 'item-1',
        start: 8,
        durationFrames: 28,
        forceN: 60,
        direction: 1,
        hand: 'l',
      },
    ]);
    assert.equal(res.status, 'FAILED');
    assert.equal(res.steps[1]!.code, 'INTERACTION_PROP_MOVING', res.steps[1]!.reason);
  }

  // 2. Nhặt vật ngay khi còn đang bay/trượt do tương tác → PHYSICS_PICKUP_NOT_AT_REST
  {
    const setup = baseSetup('lantern', 2.0);
    setup.props[0]!.x = -260;
    setup.props[0]!.y = 320;
    delete setup.props[0]!.on;
    const res = compilePhysicsIntents(setup, [
      {
        id: 'launch-slow',
        type: 'impact',
        prop: 'item-1',
        target: 'tam',
        start: 20,
        velocity: [5, 0],
        onto: 'bench',
        allowMiss: true,
        body: { friction: 0.1, restitution: 0.5, massKg: 2.0 },
      },
      {
        id: 'pick-midair',
        type: 'pickUp',
        character: 'tam',
        prop: 'item-1',
        start: 2,
        hand: 'l',
        durationFrames: 68, // grip tại frame 2 + round(0.4*67) = 29, đúng lúc vật đang rơi tự do từ y=320!
      },
    ]);
    assert.equal(res.status, 'FAILED');
    assert.equal(res.steps[1]!.code, 'PHYSICS_PICKUP_NOT_AT_REST', res.steps[1]!.reason);
  }

  // 3. Nhân vật ở mặt phẳng 'main' không được đẩy đạo cụ nằm trên mặt đỡ lớp nền 'bg' → INTERACTION_CROSS_PLANE
  {
    const setup = baseSetup('plant', 2.0);
    setup.stage.surfaces[1]!.plane = 'bg';
    setup.props[0]!.x = -260;
    const res = compilePhysicsIntents(setup, [
      { id: 'cross-plane-push', type: 'push', character: 'tam', prop: 'item-1', start: 6, durationFrames: 28, forceN: 65, direction: 1, hand: 'l' },
    ]);
    assert.equal(res.status, 'FAILED');
    assert.equal(res.steps[0]!.code, 'INTERACTION_CROSS_PLANE', res.steps[0]!.reason);
  }

  // 4. Test âm tính giữ dữ liệu cũ ở 3996afe (`launch-slow` khai `target: 'lan'` trong khi `tam` đứng ở x=-435 vươn tay vào đường rơi của `item-1` ở x=-260):
  //    phải bị từ chối với IMPACT_PATH_HITS_CHARACTER kèm đúng id nhân vật ("tam"), bộ phận cơ thể và frame.
  {
    const setup = baseSetup('lantern', 2.0);
    setup.props[0]!.x = -260;
    setup.props[0]!.y = 320;
    delete setup.props[0]!.on;
    const res = compilePhysicsIntents(setup, [
      {
        id: 'launch-slow-legacy',
        type: 'impact',
        prop: 'item-1',
        target: 'lan',
        start: 20,
        velocity: [5, 0],
        onto: 'bench',
        allowMiss: true,
        body: { friction: 0.1, restitution: 0.5, massKg: 2.0 },
      },
      {
        id: 'pick-midair',
        type: 'pickUp',
        character: 'tam',
        prop: 'item-1',
        start: 2,
        hand: 'l',
        durationFrames: 68,
      },
    ]);
    assert.equal(res.status, 'FAILED');
    assert.equal(res.steps[1]!.code, 'IMPACT_PATH_HITS_CHARACTER', res.steps[1]!.reason);
    const reason = res.steps[1]!.reason ?? '';
    assert.match(reason, /character "tam" \([a-z.-]+\) at frame \d+/, `expected character "tam", bone and frame in reason: ${reason}`);
  }
});

