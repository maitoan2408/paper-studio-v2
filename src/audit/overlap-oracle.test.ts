/**
 * Pha 2.1 — Kiểm thử cho `src/audit/overlap-oracle.ts`:
 *  1. Xác minh phạm vi kiến trúc: oracle chỉ dùng `sampleFrame` (đầu ra cần chấm), không dùng collider, bake hay solver của engine
 *     (`src/physics/*`, `src/motion/*`, `src/rig/*`, `src/core/hull.ts`, `src/core/outline.ts`, `src/core/triangulate.ts`).
 *  2. Kiểm chứng khả năng bắt lỗi thật (độ nhạy dương tính thật) trên:
 *     - Cảnh tái hiện L1 lịch sử (đèn bay xuyên thân Lan ~72 px + xuyên chân bàn `path0` ~26 px) ⇒ bắt đồng thời
 *       `BYSTANDER_CHAR_PROP` và `PROP_PROP`;
 *     - Đối chứng hình có lỗ (`o-crate` rỗng giữa, gầm bàn giữa 2 chân `table`, vật cản `plane: 'deco'`) ⇒ `passed: true`;
 *     - Đột biến cho đủ các loại vi phạm: `PROP_OBSTACLE`, `PROP_SURFACE`, `CHAR_OBSTACLE`, `CHAR_SURFACE`,
 *       `PUSH_BODY_PROP` (ca đẩy thấp ngang gối làm đùi/ống chân lấn bàn), `POST_REST_IMPACT`, `RELEASER_POST_SEPARATION`.
 *  3. Chạy `auditFilmOverlaps` trên TOÀN BỘ 23 phim mẫu `examples/films/*.json` ở HEAD hiện tại ⇒ 23/23 `passed: true`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { auditFilmOverlaps, loadOverlapOracleConfig } from './overlap-oracle.ts';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, loadPackMotion, validateFilm, type Film, type FilmData } from '../schema/film.ts';
import { compilePhysicsIntents } from '../motion/intent.ts';
import { makeAnchorFixture } from '../physics/push-test-helpers.ts';
import { sampleFrame } from '../scene/sample.ts';
import { svgFilledElements } from '../core/outline.ts';

test('Pha 2.1 (a) — Độc lập kiến trúc: overlap-oracle.ts hoàn toàn không import physics/motion/rig/hull/outline/triangulate', () => {
  const src = readFileSync('src/audit/overlap-oracle.ts', 'utf8');
  const forbidden = [
    /from\s+['"][^'"]*\/physics\//,
    /from\s+['"][^'"]*\/motion\//,
    /from\s+['"][^'"]*\/rig\//,
    /from\s+['"][^'"]*\/core\/hull/,
    /from\s+['"][^'"]*\/core\/outline/,
    /from\s+['"][^'"]*\/core\/triangulate/,
  ];
  for (const re of forbidden) {
    assert.equal(re.test(src), false, `overlap-oracle.ts must not match forbidden import ${re}`);
  }
  const cfg = loadOverlapOracleConfig();
  assert.equal(cfg.schemaVersion, 1);
  assert.ok(cfg.maxUndeclaredCharPropPenetrationPx <= 1.0);
  assert.ok(cfg.maxPropPropPenetrationPx <= 3.5);
});

test('Pha 2.1 (b) — Bắt chính xác L1 lịch sử (xuyên người đứng giữa + xuyên chân bàn) & các đột biến chồng lấn, đồng thời tôn trọng lỗ thủng rỗng', () => {
  const fx = makeAnchorFixture();
  const samplePack = loadArtPack(`${fx.assetsRoot}/sample-m0`);
  const xuongPack = loadArtPack(`${fx.assetsRoot}/xuong-giay`);
  const xuongMotion = loadPackMotion(xuongPack);
  const packs = new Map([
    ['sample-m0', samplePack],
    ['xuong-giay', xuongPack],
  ]);
  const rigs = new Map([['xuong-giay', xuongMotion.rig!]]);
  const clips = new Map([
    ['sample-m0', new Map()],
    ['xuong-giay', xuongMotion.clips],
  ]);

  // 1. Tái tạo quỹ đạo xuyên hình kiểu L1 trực tiếp trên SceneFrame (mô phỏng một engine bị lỗi cho vật bay thẳng
  //    qua deco-post (-95, hợp lệ) → xuyên thân Lan (x=0, y=150) → xuyên chân trái bàn desk (x=82, y=100)
  //    → xuyên solid-post (x=445, y=110) → lún mặt sàn floor (x=540, y=-20)):
  //    Oracle 2.1 chỉ đọc SceneFrame nên bắt buộc phải bắt được cả `BYSTANDER_CHAR_PROP`, `PROP_PROP`, `PROP_OBSTACLE`, `PROP_SURFACE`!
  {
    const d: FilmData = {
      schemaVersion: 1,
      id: 'oracle-l1-tamper',
      output: { width: 1920, height: 1080, fps: 24, durationFrames: 12 },
      packs: [
        { id: 'sample-m0', version: '0.1.0', manifestSha256: fx.manifestSha256 },
        { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
      ],
      world: { gravity: 9.81, pxPerMeter: 140 },
      stage: {
        layers: [],
        surfaces: [{ id: 'floor', y: 0, x0: -1500, x1: 1500, friction: 0.8, plane: 'main' }],
        obstacles: [
          { id: 'solid-post', x0: 420, x1: 470, y0: 0, y1: 220, plane: 'main' },
          { id: 'deco-post', x0: -120, x1: -70, y0: 0, y1: 260, plane: 'deco' },
        ],
      },
      props: [
        { id: 'orb', asset: 'lantern', x: -360, y: 150, scale: 0.55, rotation: 0, depth: 1, massKg: 4, outlineCollider: true },
        { id: 'desk', asset: 'table', x: 180, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', outlineCollider: true },
      ],
      characters: [
        { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 0, scale: 1.08, depth: 1, facing: 'left', on: 'floor' },
        { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: 680, scale: 1.3, depth: 1, facing: 'left', on: 'floor' },
      ],
      camera: {
        keys: [
          { frame: 0, x: 0, y: 180, zoom: 1, ease: 'linear' },
          { frame: 11, x: 0, y: 180, zoom: 1 },
        ],
      },
      timeline: [],
      walks: [],
      physics: [],
      interactions: [
        {
          type: 'impact',
          id: 'ghost-shot',
          prop: 'orb',
          target: 'tam',
          launchFrame: 1,
          velocity: [10, 0],
          onto: 'floor',
          allowMiss: true,
          body: { massKg: 4, friction: 0.5, restitution: 0.2 },
        },
      ],
    };
    const film: Film = validateFilm(d, packs, rigs, clips);
    const waypoints: [number, number][] = [
      [-360, 150], // f0
      [-220, 150], // f1
      [-95, 150],  // f2: đi qua deco-post (hợp lệ!)
      [0, 150],    // f3: xuyên thân Lan -> BYSTANDER_CHAR_PROP
      [82, 100],   // f4: xuyên chân trái bàn desk (180 - 98 = 82) -> PROP_PROP
      [180, 90],   // f5: gầm bàn rỗng
      [320, 120],  // f6
      [445, 110],  // f7: xuyên solid-post -> PROP_OBSTACLE
      [540, -22],  // f8: lún xuống sàn -> PROP_SURFACE
      [680, 30],   // f9..11: đè vào chân mục tiêu Tam lúc nghỉ cuối phim -> POST_REST_IMPACT
      [680, 30],
      [680, 30],
    ];
    const cfg = loadOverlapOracleConfig();
    const rep = auditFilmOverlaps(film, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      const [wx, wy] = waypoints[fr]!;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id === 'orb'
            ? { ...sp, x: 960 + wx, y: 540 - (wy - 180), rot: 0 }
            : sp,
        ),
      };
    });
    assert.equal(rep.passed, false, 'oracle must reject L1 ghosting trajectory');
    const kinds = new Set(rep.violations.map((v) => v.kind));
    assert.ok(kinds.has('BYSTANDER_CHAR_PROP'), `must detect BYSTANDER_CHAR_PROP on lan, got ${[...kinds]}`);
    assert.ok(kinds.has('PROP_PROP'), `must detect PROP_PROP on desk, got ${[...kinds]}`);
    assert.ok(kinds.has('PROP_OBSTACLE'), `must detect PROP_OBSTACLE on solid-post, got ${[...kinds]}`);
    assert.ok(kinds.has('PROP_SURFACE'), `must detect PROP_SURFACE floor sink, got ${[...kinds]}`);
    assert.ok(kinds.has('POST_REST_IMPACT'), `must detect POST_REST_IMPACT at rest, got ${[...kinds]}`);
    assert.equal(rep.violations.some((v) => v.b === 'obstacle:deco-post'), false, 'deco obstacle must be ignored');
    assert.equal(rep.violations.some((v) => v.frame === 5 && v.kind === 'PROP_PROP'), false, 'under-table cavity f5 must not trigger PROP_PROP');

    // Kiểm thêm CHAR_OBSTACLE & CHAR_SURFACE khi dời các sprite xương của Lan đè vào solid-post và lún xuống sàn 20 px
    const repChar = auditFilmOverlaps(film, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 2) return sf;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id.startsWith('lan/') ? { ...sp, x: sp.x + 445, y: sp.y + 20 } : sp,
        ),
      };
    });
    const charKinds = new Set(repChar.violations.map((v) => v.kind));
    assert.ok(charKinds.has('CHAR_OBSTACLE'), `must detect CHAR_OBSTACLE, got ${[...charKinds]}`);
    assert.ok(charKinds.has('CHAR_SURFACE'), `must detect CHAR_SURFACE, got ${[...charKinds]}`);
  }

  // 2. Đối chứng lỗ thủng rỗng thật: vật nhỏ bay lọt qua khoảng trống gầm bàn (giữa 2 chân `table` ở x=0, y=85)
  //    và vật nhỏ rơi trong lòng lỗ thủng `o-crate` ⇒ Oracle 2.1 dùng cắt tai có lỗ độc lập nên phải báo `passed: true`!
  {
    const dHollow: FilmData = {
      schemaVersion: 1,
      id: 'oracle-hollow-pass',
      output: { width: 1920, height: 1080, fps: 24, durationFrames: 36 },
      packs: [
        { id: 'sample-m0', version: '0.1.0', manifestSha256: fx.manifestSha256 },
        { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
      ],
      world: { gravity: 9.81, pxPerMeter: 140 },
      stage: {
        layers: [],
        surfaces: [{ id: 'floor', y: 0, x0: -1500, x1: 1500, friction: 0.8, plane: 'main' }],
      },
      props: [
        { id: 'tiny', asset: 'lantern', x: 0, y: 120, scale: 0.18, rotation: 0, depth: 1, massKg: 1.5, outlineCollider: true },
        { id: 'hollow', asset: 'o-crate', x: 0, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', outlineCollider: true },
      ],
      characters: [
        { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: 450, scale: 1.3, depth: 1, facing: 'left', on: 'floor' },
      ],
      camera: {
        keys: [
          { frame: 0, x: 0, y: 160, zoom: 1, ease: 'linear' },
          { frame: 35, x: 0, y: 160, zoom: 1 },
        ],
      },
      timeline: [],
      walks: [],
      physics: [],
    };
    const res = compilePhysicsIntents(
      dHollow,
      [
        {
          id: 'drop-in-hole',
          type: 'impact',
          prop: 'tiny',
          target: 'tam',
          velocity: [0, 0],
          onto: 'floor',
          allowMiss: true,
          body: { massKg: 1.5, friction: 0.4, restitution: 0.2 },
          start: 2,
        },
      ],
      { assetsRoot: fx.assetsRoot },
    );
    assert.ok(res.film);
    const rep = auditFilmOverlaps(res.film!);
    assert.equal(rep.passed, true, `hollow o-crate inner cavity must not false-positive: ${JSON.stringify(rep.violations)}`);
  }

  // 3. Ca đẩy bàn thấp ngang gối (đã biết trong push-posture.test.ts: đùi/ống chân chồng lên bàn vì chưa có khớp eo):
  //    Oracle 2.1 phải phát hiện trung thực `PUSH_BODY_PROP`!
  {
    const setup = JSON.parse(readFileSync('examples/intents/push-handover/push-turn-setup-in-reach.json', 'utf8')) as FilmData;
    for (const ch of setup.characters) ch.x = ch.id === 'lan' ? 500 : 150;
    for (const o of setup.stage.obstacles ?? []) {
      o.x0 += 700;
      o.x1 += 700;
    }
    const crate = setup.props.find((p) => p.id === 'crate-1')!;
    crate.scale = 0.62; // ngang gối Lan trên gờ y=45 (đỉnh thân chịu lực y≈175 ≥ 165.7, gap=60)
    crate.x = Math.round(500 + 60 + 98 * crate.scale);
    const res = compilePhysicsIntents(
      setup,
      [{ id: 'p-knee', type: 'push', character: 'lan', prop: 'crate-1', forceN: 150, durationFrames: 56, direction: 1, hand: 'l' }],
      { assetsRoot: 'assets' },
    );
    assert.equal(res.status, 'SUCCESS', res.steps[0]?.reason);
    const rep = auditFilmOverlaps(res.film!);
    assert.equal(rep.passed, false, 'knee-height push where thigh/shin overlaps prop must be flagged by PUSH_BODY_PROP');
    assert.ok(rep.violations.some((v) => v.kind === 'PUSH_BODY_PROP'));
  }

  // 4. Đột biến vật rơi tách khỏi người buông rồi nảy ngược lại đâm vào người buông khi đang bay (`RELEASER_POST_SEPARATION`)
  {
    const fDrop = loadFilm('examples/films/m3-drop.json', 'assets');
    const cfg = loadOverlapOracleConfig();
    const rep = auditFilmOverlaps(fDrop, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      // Ở f162 vật đã tách sạch khỏi Tam (x=1120 ở khoảng trống giữa Tam và Lan), sang f163 giả lập vật bay ngược vào thân Tam!
      if (fr === 162) {
        return {
          ...sf,
          sprites: sf.sprites.map((sp) => (sp.id === 'plant-1' ? { ...sp, x: 1120, y: 750 } : sp)),
        };
      }
      if (fr === 163) {
        const tamTorso = sf.sprites.find((sp) => sp.id === 'tam/torso')!;
        return {
          ...sf,
          sprites: sf.sprites.map((sp) => (sp.id === 'plant-1' ? { ...sp, x: tamTorso.x, y: tamTorso.y + 40 } : sp)),
        };
      }
      return sf;
    });
    assert.equal(rep.passed, false);
    assert.ok(rep.violations.some((v) => v.kind === 'RELEASER_POST_SEPARATION'));
  }
});

test('Pha 2.1 (c) — Toàn bộ 23 phim mẫu trong examples/films/*.json vượt qua auditFilmOverlaps (0 vi phạm)', () => {
  const files = readdirSync('examples/films')
    .filter((f) => f.endsWith('.json'))
    .sort();
  assert.equal(files.length, 23, `expected 23 sample films, found ${files.length}`);
  for (const file of files) {
    const film = loadFilm(`examples/films/${file}`, 'assets');
    const rep = auditFilmOverlaps(film);
    assert.equal(
      rep.passed,
      true,
      `${file} failed overlap oracle (${rep.violations.length} violations): ${JSON.stringify(rep.violations.slice(0, 5))}`,
    );
  }
});

test('F3.1 — UNSUPPORTED_HANGING_SEGMENT: bắt đoạn cơ thể thò qua mép mặt đỡ đứng yên khi khớp gốc chưa chạm giới hạn rig.json (kiểm cả 2 phía ngưỡng trên Tam & Lan × 2 hướng)', () => {
  const xuongPack = loadArtPack('assets/xuong-giay');
  const samplePack = loadArtPack('assets/sample-m0');
  const xuongMotion = loadPackMotion(xuongPack);
  const packs = new Map([
    ['sample-m0', samplePack],
    ['xuong-giay', xuongPack],
  ]);
  const rigs = new Map([['xuong-giay', xuongMotion.rig!]]);
  const clips = new Map([
    ['sample-m0', new Map()],
    ['xuong-giay', xuongMotion.clips],
  ]);
  const cfg = loadOverlapOracleConfig();

  for (const [who, scale] of [
    ['tam', 1.3],
    ['lan', 1.08],
  ] as const) {
    for (const edgeSide of ['left', 'right'] as const) {
      // edgeSide='left': mặt bậc [0..900], nhân vật bị húc ngã sang trái khiến đầu thò qua mép x=0;
      // edgeSide='right': mặt bậc [-900..0], nhân vật bị húc ngã sang phải khiến đầu thò qua mép x=0.
      const sgn = edgeSide === 'left' ? 1 : -1;
      const ledgeSurf =
        edgeSide === 'left'
          ? { id: 'ledge', y: 45, x0: 0, x1: 900, friction: 0.85, plane: 'main' }
          : { id: 'ledge', y: 45, x0: -900, x1: 0, friction: 0.85, plane: 'main' };
      const charX = Math.round(sgn * (who === 'tam' ? 210 : 225) * scale);
      const bagMass = who === 'tam' ? 26 : 18;
      const bagY = who === 'tam' ? 310 : 270;
      const bagVx = -sgn * (who === 'tam' ? 950 : 880);
      const bagVy = who === 'tam' ? -80 : -60;
      const d: FilmData = {
        schemaVersion: 1,
        id: `f3-hang-${who}-${edgeSide}`,
        output: { width: 1920, height: 1080, fps: 24, durationFrames: 120 },
        packs: [
          { id: 'sample-m0', version: '0.1.0', manifestSha256: samplePack.manifestSha256 },
          { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
        ],
        world: { gravity: 9.81, pxPerMeter: 140 },
        stage: {
          layers: [],
          surfaces: [
            ledgeSurf,
            { id: 'pit-floor', y: -140, x0: -1400, x1: 1400, friction: 0.85, plane: 'main' },
          ],
        },
        props: [
          {
            id: 'ko-bag',
            asset: 'lantern',
            x: charX + sgn * 180,
            y: bagY,
            scale: 0.92,
            rotation: 0,
            depth: 1,
            massKg: bagMass,
            outlineCollider: true,
          },
        ],
        characters: [
          {
            id: who,
            pack: 'xuong-giay',
            rig: 'biped-demo',
            character: who,
            x: charX,
            scale,
            depth: 1,
            facing: edgeSide === 'left' ? 'right' : 'left',
            on: 'ledge',
          },
        ],
        camera: {
          keys: [
            { frame: 0, x: 0, y: 120, zoom: 1, ease: 'linear' },
            { frame: 119, x: 0, y: 120, zoom: 1 },
          ],
        },
        timeline: [],
        walks: [],
        physics: [],
      };
      const res = compilePhysicsIntents(
        d,
        [
          {
            id: 'ko-fall',
            type: 'impact',
            prop: 'ko-bag',
            target: who,
            velocity: [bagVx, bagVy],
            onto: 'ledge',
            body: { massKg: bagMass, friction: 0.65, restitution: 0.2 },
            start: 4,
          },
        ],
        { packs, rigs, clips },
      );
      assert.ok(res.film, `${who} ${edgeSide}: ${res.steps[0]?.reason}`);
      const film = res.film!;

      // Phía 1 của ngưỡng (ĐẠT — S1): tư thế ragdoll thật chạm kịch trần giới hạn cổ rig.json (+25°, slack = 0° ≤ 2°) ⇒ passed=true!
      const repRealPinned = auditFilmOverlaps(film, cfg);
      assert.equal(
        repRealPinned.passed,
        true,
        `real ragdoll pinned at neck limit must pass completely for ${who} (${edgeSide}): ${JSON.stringify(repRealPinned.violations.slice(0, 3))}`,
      );

      // Phía 2 của ngưỡng (VI PHẠM): ở đoạn nằm yên cuối phim (f95..f119), kẹp giả góc cổ lùi 17° khỏi giới hạn (còn 17° > maxJointLimitSlackDeg=2° dư địa xoay xuống dưới trọng lực)!
      const freezeHeadWithSlack = (f: Film, fr: number) => {
        const sf = sampleFrame(f, fr);
        if (fr < 95) return sf;
        return {
          ...sf,
          sprites: sf.sprites.map((sp) =>
            sp.id === `${who}/head` ? { ...sp, rot: sp.rot + sgn * 17 } : sp,
          ),
        };
      };
      const repSlack = auditFilmOverlaps(film, cfg, freezeHeadWithSlack);
      assert.equal(
        repSlack.passed,
        false,
        `expected UNSUPPORTED_HANGING_SEGMENT for ${who} (${edgeSide}) when neck stops 17° short of limit`,
      );
      assert.ok(
        repSlack.violations.some((v) => v.kind === 'UNSUPPORTED_HANGING_SEGMENT' && v.a === `${who}/head`),
        `expected UNSUPPORTED_HANGING_SEGMENT on ${who}/head, got ${JSON.stringify(repSlack.violations.slice(0, 3))}`,
      );

      // Phía 3 của ngưỡng (ĐẠT — có điểm đỡ ngay sát dưới đầu): trên cùng cửa sổ nghỉ tĩnh (f100..f107) với cổ dư 17°,
      // đặt bệ đỡ tĩnh cách đáy mực SVG thật của đầu đúng 1.5 px (≤ minUnsupportedClearancePx=4 px) ⇒ passed=true!
      const sfRest = freezeHeadWithSlack(film, 105);
      const headSp = sfRest.sprites.find((sp) => sp.id === `${who}/head`)!;
      const headAsset = film.assets.get(headSp.asset)!;
      const rad = (headSp.rot * Math.PI) / 180;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);
      let maxInkScreenY = -Infinity;
      let minInkWorldX = Infinity;
      let maxInkWorldX = -Infinity;
      for (const rings of svgFilledElements(headAsset.absPath)) {
        for (const ring of rings) {
          for (const [ax, ay] of ring) {
            const vx = (ax - headAsset.pivot[0]) * headSp.scaleX;
            const vy = (ay - headAsset.pivot[1]) * headSp.scale;
            const sx = headSp.x + vx * cosR - vy * sinR;
            const sy = headSp.y + vx * sinR + vy * cosR;
            if (sy > maxInkScreenY) maxInkScreenY = sy;
            const wx = sx - 960;
            if (wx < minInkWorldX) minInkWorldX = wx;
            if (wx > maxInkWorldX) maxInkWorldX = wx;
          }
        }
      }
      const inkBottomWorldY = 540 - maxInkScreenY + 120;
      const dSupported = structuredClone(film.data);
      dSupported.output.durationFrames = 8;
      dSupported.camera.keys = [
        { frame: 0, x: 0, y: 120, zoom: 1, ease: 'linear' },
        { frame: 7, x: 0, y: 120, zoom: 1 },
      ];
      dSupported.stage.obstacles = [
        edgeSide === 'left'
          ? { id: 'head-rest', x0: Math.floor(minInkWorldX - 20), x1: -2, y0: -140, y1: Number((inkBottomWorldY - 1.5).toFixed(2)), plane: 'main' }
          : { id: 'head-rest', x0: 2, x1: Math.ceil(maxInkWorldX + 20), y0: -140, y1: Number((inkBottomWorldY - 1.5).toFixed(2)), plane: 'main' },
      ];
      const filmSupported: Film = { ...film, data: dSupported };
      const repSupported = auditFilmOverlaps(filmSupported, cfg, (_f, fr) => ({
        ...freezeHeadWithSlack(film, 100 + fr),
        frame: fr,
      }));
      assert.equal(
        repSupported.passed,
        true,
        `supported head within 1.5 px of obstacle must pass completely for ${who} (${edgeSide}): ${JSON.stringify(repSupported.violations.slice(0, 3))}`,
      );
    }
  }
});

test('F5.1 — Chính xác hóa mô tả phạm vi import của hai oracle SceneFrame (chỉ dùng sampleFrame, không dùng collider/bake/solver)', () => {
  const auditFiles = [
    'src/audit/overlap-oracle.ts',
    'src/audit/overlap-oracle.test.ts',
    'src/audit/ballistic-oracle.ts',
    'src/audit/ballistic-oracle.test.ts',
  ];
  // Biểu thức được ghép động để chính dòng kiểm tra này không tự chứa cụm từ gây hiểu nhầm.
  const misleadingZeroImportRe = new RegExp('0' + '\\s+' + 'import', 'i');
  for (const p of auditFiles) {
    const txt = readFileSync(p, 'utf8');
    assert.equal(
      misleadingZeroImportRe.test(txt),
      false,
      `${p} must accurately state it uses sampleFrame rather than claiming zero imports`,
    );
  }

  for (const implPath of ['src/audit/overlap-oracle.ts', 'src/audit/ballistic-oracle.ts']) {
    const src = readFileSync(implPath, 'utf8');
    const imports = [...src.matchAll(/^\s*import\s+(?:type\s+)?.*?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]!);
    const allowed = new Set(['node:fs', 'node:path', 'zod', '../scene/sample.ts', '../schema/film.ts']);
    for (const spec of imports) {
      assert.equal(
        allowed.has(spec),
        true,
        `${implPath} imports unexpected module "${spec}"; oracle may only read SceneFrame (sampleFrame) + film data`,
      );
    }
    assert.equal(imports.includes('../scene/sample.ts'), true, `${implPath} must read SceneFrame via sampleFrame`);
  }
});

test('F5.3 — Mọi quy tắc miễn trừ (E1–E9) trong overlap-oracle đều KHÔNG che giấu xuyên hình thật', () => {
  const fx = makeAnchorFixture();
  const samplePack = loadArtPack(`${fx.assetsRoot}/sample-m0`);
  const xuongPack = loadArtPack(`${fx.assetsRoot}/xuong-giay`);
  const xuongMotion = loadPackMotion(xuongPack);
  const packs = new Map([
    ['sample-m0', samplePack],
    ['xuong-giay', xuongPack],
  ]);
  const rigs = new Map([['xuong-giay', xuongMotion.rig!]]);
  const clips = new Map([
    ['sample-m0', new Map()],
    ['xuong-giay', xuongMotion.clips],
  ]);
  const cfg = loadOverlapOracleConfig();

  // E1: Cô lập khác mặt phẳng (`plane: 'deco'`, `bg` vs `main`) — miễn vật khác plane nhưng bắt ngay xuyên hình cùng plane trong chính frame đó.
  {
    const d: FilmData = {
      schemaVersion: 1,
      id: 'f5-e1-planes',
      output: { width: 1920, height: 1080, fps: 24, durationFrames: 4 },
      packs: [
        { id: 'sample-m0', version: '0.1.0', manifestSha256: fx.manifestSha256 },
        { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
      ],
      world: { gravity: 9.81, pxPerMeter: 140 },
      stage: {
        layers: [],
        surfaces: [
          { id: 'floor', y: 0, x0: -1000, x1: 1000, friction: 0.8, plane: 'main' },
          { id: 'bg-floor', y: 0, x0: -1000, x1: 1000, friction: 0.8, plane: 'bg' },
        ],
        obstacles: [
          { id: 'deco-wall', x0: -40, x1: 40, y0: 0, y1: 240, plane: 'deco' },
          { id: 'main-wall', x0: 260, x1: 320, y0: 0, y1: 240, plane: 'main' },
        ],
      },
      props: [
        { id: 'bg-orb', asset: 'lantern', x: 0, y: 120, scale: 0.6, rotation: 0, depth: 1, massKg: 4, outlineCollider: true },
        { id: 'main-orb', asset: 'lantern', x: -320, y: 120, scale: 0.6, rotation: 0, depth: 1, massKg: 4, outlineCollider: true },
      ],
      characters: [
        { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 0, scale: 1.08, depth: 1, facing: 'right', on: 'floor' },
        { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: 520, scale: 1.3, depth: 1, facing: 'left', on: 'floor' },
      ],
      camera: {
        keys: [
          { frame: 0, x: 0, y: 150, zoom: 1, ease: 'linear' },
          { frame: 3, x: 0, y: 150, zoom: 1 },
        ],
      },
      timeline: [],
      walks: [],
      physics: [],
      interactions: [
        {
          type: 'impact',
          id: 'bg-fly',
          prop: 'bg-orb',
          target: 'tam',
          plane: 'bg',
          launchFrame: 0,
          velocity: [30, 0],
          onto: 'bg-floor',
          allowMiss: true,
          body: { massKg: 4, friction: 0.5, restitution: 0.2 },
        },
        {
          type: 'impact',
          id: 'main-fly',
          prop: 'main-orb',
          target: 'tam',
          plane: 'main',
          launchFrame: 0,
          velocity: [30, 0],
          onto: 'floor',
          allowMiss: true,
          body: { massKg: 4, friction: 0.5, restitution: 0.2 },
        },
      ],
    };
    const film = validateFilm(d, packs, rigs, clips);
    const repClean = auditFilmOverlaps(film, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      // bg-orb đi thẳng qua vị trí x=0 của Lan, Lan đứng đè lên deco-wall x=[-40,40] ⇒ cả hai phải được miễn theo E1
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id === 'bg-orb' ? { ...sp, x: 960 + fr * 8, y: 540 - (120 - 150) } : sp,
        ),
      };
    });
    assert.equal(repClean.passed, true, `E1 clean cross-plane/deco case must pass: ${JSON.stringify(repClean.violations)}`);

    const repReal = auditFilmOverlaps(film, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      return {
        ...sf,
        sprites: sf.sprites.map((sp) => {
          if (sp.id === 'bg-orb') return { ...sp, x: 960 + fr * 8, y: 540 - (120 - 150) };
          if (sp.id === 'main-orb') return { ...sp, x: 960 + (fr === 1 ? 0 : -320 + fr * 15), y: 540 - (120 - 150) };
          if (fr === 2 && sp.id.startsWith('lan/')) return { ...sp, x: sp.x + 285 };
          return sp;
        }),
      };
    });
    assert.equal(repReal.passed, false);
    assert.ok(repReal.violations.some((v) => v.kind === 'BYSTANDER_CHAR_PROP' && v.a === 'main-orb'));
    assert.ok(repReal.violations.some((v) => v.kind === 'CHAR_OBSTACLE' && v.b === 'obstacle:main-wall'));
  }

  // E2: Miễn đạo cụ đang được cầm trên tay (`holders.length > 0`) — KHÔNG che giấu nhân vật đang cầm đồ đi xuyên vật cản hoặc bị vật tự do thứ hai đâm xuyên.
  {
    const fPickup = loadFilm('examples/films/m3-pickup-lantern.json', 'assets');
    // Ở f410 Lan đang cầm lantern-1 trên tay trái (`holders = ['lan']`). Rút gọn cửa sổ 4 frame quanh f410 và thêm 1 vật cản + 1 vật động tự do.
    const d2 = structuredClone(fPickup.data);
    d2.stage.obstacles = [{ id: 'test-pillar', x0: 900, x1: 960, y0: 0, y1: 320, plane: 'main' }];
    d2.props.push({ id: 'free-probe', asset: 'lantern', x: -750, y: 140, scale: 1.0, rotation: 0, depth: 1, massKg: 3 });
    d2.interactions = [
      {
        type: 'impact',
        id: 'probe-shot',
        prop: 'free-probe',
        target: 'tam',
        launchFrame: 409,
        velocity: [30, 0],
        onto: 'floor',
        allowMiss: true,
        body: { massKg: 3, friction: 0.5, restitution: 0.2 },
      },
    ];
    const fWithHeld: Film = { ...fPickup, data: d2 };
    const repHeldTampered = auditFilmOverlaps(fWithHeld, cfg, (f, fr) => {
      const sf = sampleFrame(fPickup, fr);
      const heldLampSp = sf.sprites.find((s) => s.id === 'lantern-1')!;
      const probeSp = {
        ...heldLampSp,
        id: 'free-probe',
        pivot: [45, 85] as [number, number],
        x: fr === 410 ? sf.sprites.find((s) => s.id === 'lan/torso')!.x : 180 + (fr % 5) * 6,
        y: fr === 410 ? sf.sprites.find((s) => s.id === 'lan/torso')!.y - 60 : 380,
        scale: 1.0,
        scaleX: 1.0,
        rot: 0,
      };
      if (fr !== 411) return { ...sf, sprites: [...sf.sprites, probeSp] };
      const lanTorsoX = sf.sprites.find((s) => s.id === 'lan/torso')!.x;
      // Dịch các sprite của Lan đè vào vị trí màn hình của test-pillar ở f411 trong khi Lan vẫn đang cầm lantern-1!
      const p0 = sf.camera;
      const cam0 = f.data.camera.keys[0]!;
      const zoomL = p0.zoom;
      const pillarSx = 960 + (930 - (cam0.x + (p0.x - cam0.x))) * zoomL;
      const dx = pillarSx - lanTorsoX;
      return {
        ...sf,
        sprites: [
          ...sf.sprites.map((sp) => (sp.id.startsWith('lan/') ? { ...sp, x: sp.x + dx } : sp)),
          probeSp,
        ],
      };
    });
    assert.equal(repHeldTampered.passed, false);
    assert.equal(
      repHeldTampered.violations.some((v) => v.a === 'lantern-1' || v.b === 'lantern-1'),
      false,
      'held lantern-1 itself remains exempt under E2',
    );
    assert.ok(
      repHeldTampered.violations.some((v) => v.kind === 'BYSTANDER_CHAR_PROP' && v.a === 'free-probe' && v.b.startsWith('lan/')),
      'E2 must NOT mask a free dynamic prop hitting a character who is holding another prop',
    );
    assert.ok(
      repHeldTampered.violations.some((v) => v.kind === 'CHAR_OBSTACLE' && v.a.startsWith('lan/') && v.b === 'obstacle:test-pillar'),
      'E2 must NOT mask a prop-holding character penetrating a solid obstacle',
    );
  }

  // E3: Đạo cụ trang trí tĩnh chưa bước vào mô phỏng vật lý (`!enteredPhysics`) — vẫn bắt `PROP_OBSTACLE` trên vật tĩnh, và bắt ngay `PROP_PROP`/`PROP_SURFACE` khi vật bước vào `interactions`/`physics`.
  {
    const makeStaticScene = (enterPhys: boolean, hitObstacle: boolean): Film => {
      const d: FilmData = {
        schemaVersion: 1,
        id: 'f5-e3-static',
        output: { width: 1920, height: 1080, fps: 24, durationFrames: 4 },
        packs: [
          { id: 'sample-m0', version: '0.1.0', manifestSha256: fx.manifestSha256 },
          { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
        ],
        world: { gravity: 9.81, pxPerMeter: 140 },
        stage: {
          layers: [],
          surfaces: [{ id: 'floor', y: 0, x0: -800, x1: 800, friction: 0.8, plane: 'main' }],
          obstacles: [{ id: 'post', x0: 180, x1: 240, y0: 0, y1: 200, plane: 'main' }],
        },
        props: [
          {
            id: 'prop-a',
            asset: 'lantern',
            x: hitObstacle ? 210 : 0,
            y: hitObstacle ? 80 : -20,
            scale: 0.7,
            rotation: 0,
            depth: 1,
            ...(enterPhys ? { massKg: 3 } : {}),
          },
          { id: 'prop-b', asset: 'lantern', x: 0, y: 10, scale: 0.7, rotation: 0, depth: 1 },
        ],
        characters: [
          { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: 520, scale: 1.3, depth: 1, facing: 'left', on: 'floor' },
        ],
        camera: {
          keys: [
            { frame: 0, x: 0, y: 100, zoom: 1, ease: 'linear' },
            { frame: 3, x: 0, y: 100, zoom: 1 },
          ],
        },
        timeline: [],
        walks: [],
        physics: [],
        ...(enterPhys
          ? {
              interactions: [
                {
                  type: 'impact' as const,
                  id: 'enter-phys',
                  prop: 'prop-a',
                  target: 'tam',
                  launchFrame: 0,
                  velocity: [10, 0] as [number, number],
                  onto: 'floor',
                  allowMiss: true,
                  body: { massKg: 3, friction: 0.5, restitution: 0.2 },
                },
              ],
            }
          : {}),
      };
      return validateFilm(d, packs, rigs, clips);
    };
    assert.equal(auditFilmOverlaps(makeStaticScene(false, false), cfg).passed, true, 'pure static stage props without physics pass');
    const repStaticObs = auditFilmOverlaps(makeStaticScene(false, true), cfg);
    assert.equal(repStaticObs.passed, false);
    assert.ok(repStaticObs.violations.some((v) => v.kind === 'PROP_OBSTACLE' && v.a === 'prop-a'), 'E3 still catches PROP_OBSTACLE on static prop');

    const fEntered = makeStaticScene(true, false);
    const repEntered = auditFilmOverlaps(fEntered, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      return {
        ...sf,
        sprites: sf.sprites.map((sp) => (sp.id === 'prop-a' ? { ...sp, x: 960, y: 540 - (-20 - 100) } : sp)),
      };
    });
    assert.equal(repEntered.passed, false);
    assert.ok(repEntered.violations.some((v) => v.kind === 'PROP_PROP'), 'entering physics catches PROP_PROP');
    assert.ok(repEntered.violations.some((v) => v.kind === 'PROP_SURFACE'), 'entering physics catches PROP_SURFACE');
  }

  // E4: Mặt đỡ trung gian không phải đích `drop.onto` trong `drop` thuần — bắt ngay khi lún vào chính mặt đích `onto`, hoặc khi vật có `interactions` lún vào bất kỳ mặt đỡ cùng plane nào.
  {
    const fTable = loadFilm('examples/films/m3-drop-table.json', 'assets');
    const repTargetSink = auditFilmOverlaps(fTable, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 265) return sf;
      // dìm lantern-1 sâu thêm 18 px màn hình xuống dưới mặt đích table-top!
      return {
        ...sf,
        sprites: sf.sprites.map((sp) => (sp.id === 'lantern-1' ? { ...sp, y: sp.y + 18 } : sp)),
      };
    });
    assert.equal(repTargetSink.passed, false);
    assert.ok(
      repTargetSink.violations.some((v) => v.kind === 'PROP_SURFACE' && v.a === 'lantern-1' && v.b === 'surface:table-top'),
      'E4 must catch penetration into declared drop.onto surface',
    );
  }

  // E5: Chồng hình tiền cảnh 2.5D sẵn có lúc vừa buông (`releaseOverlapPrev`) — chỉ cho giảm đơn điệu, tăng thêm độ lún sau frame buông bị bắt ngay `PROP_PROP`.
  {
    const fCollide = loadFilm('examples/films/m3-collide.json', 'assets');
    // Ở f302 Lan đang cầm lantern-1 chồng hình tiền cảnh nhẹ với plant-1, f303 buông tay. Ở f304 nếu lantern-1 lao sâu thêm vào plant-1 thay vì tách ra ⇒ bắt PROP_PROP!
    const repGrowOverlap = auditFilmOverlaps(fCollide, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 304) return sf;
      const plantSp = sf.sprites.find((sp) => sp.id === 'plant-1')!;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id === 'lantern-1' ? { ...sp, x: plantSp.x, y: plantSp.y - 25 } : sp,
        ),
      };
    });
    assert.equal(repGrowOverlap.passed, false);
    assert.ok(
      repGrowOverlap.violations.some((v) => v.kind === 'PROP_PROP' && v.frame === 304),
      `E5 must reject increasing prop-prop overlap after release, got ${JSON.stringify(repGrowOverlap.violations.slice(0, 3))}`,
    );
  }

  // E6: Vật rơi trước khi tách khỏi `releaser` (`RELEASER_PRE_SEPARATION`) — ở chính frame f164 đang miễn cảnh báo cho Tam, đụng người khác (Lan) vẫn bắt ngay `BYSTANDER_CHAR_PROP`.
  {
    const fDrop = loadFilm('examples/films/m3-drop.json', 'assets');
    const repBystanderAtF164 = auditFilmOverlaps(fDrop, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 164) return sf;
      const plantSp = sf.sprites.find((sp) => sp.id === 'plant-1')!;
      const lanTorso = sf.sprites.find((sp) => sp.id === 'lan/torso')!;
      const dx = plantSp.x - lanTorso.x;
      const dy = plantSp.y - lanTorso.y;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) => (sp.id.startsWith('lan/') ? { ...sp, x: sp.x + dx, y: sp.y + dy } : sp)),
      };
    });
    assert.equal(repBystanderAtF164.passed, false);
    assert.ok(
      repBystanderAtF164.violations.some((v) => v.kind === 'BYSTANDER_CHAR_PROP' && v.frame === 164 && v.b.startsWith('lan/')),
      'E6 must NOT exempt a non-releaser character on the pre-separation frame',
    );
  }

  // E7: Tay đẩy khai báo (`activePush.hand`) — chỉ miễn đúng chuỗi cánh tay đang đẩy (`hand: 'l'`), còn thân mình (`tam/torso`) VÀ cánh tay bên kia (`tam/hand.r`) đè vào vật đẩy đều bị bắt `PUSH_BODY_PROP`.
  {
    const fPush = loadFilm('examples/films/m3-push-impact.json', 'assets');
    assert.equal(auditFilmOverlaps(fPush, cfg).passed, true, 'clean one-hand push passes');

    // Ở f30 Tam đang đẩy crate-1 bằng tay trái (`hand: 'l'`); dời bàn tay phải KHÔNG đẩy (`tam/hand.r`) và `tam/torso` đâm vào mặt bàn `crate-1` ⇒ E7 phải bắt ngay `PUSH_BODY_PROP` trên cả hai!
    const repOtherHand = auditFilmOverlaps(fPush, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 30) return sf;
      const crateSp = sf.sprites.find((sp) => sp.id === 'crate-1')!;
      const tabletopY = crateSp.y - (crateSp.height - 12) * crateSp.scale;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) => {
          if (sp.id === 'tam/hand.r') return { ...sp, x: crateSp.x, y: tabletopY, rot: 0 };
          if (sp.id === 'tam/torso') return { ...sp, x: crateSp.x, y: tabletopY + 40 };
          return sp;
        }),
      };
    });
    assert.equal(repOtherHand.passed, false);
    assert.ok(
      repOtherHand.violations.some((v) => v.kind === 'PUSH_BODY_PROP' && v.b === 'tam/hand.r'),
      `E7 must catch non-pushing arm penetration (tam/hand.r), got ${JSON.stringify(repOtherHand.violations.slice(0, 4))}`,
    );
    assert.ok(
      repOtherHand.violations.some((v) => v.kind === 'PUSH_BODY_PROP' && v.b === 'tam/torso'),
      `E7 must catch torso penetration (tam/torso), got ${JSON.stringify(repOtherHand.violations.slice(0, 4))}`,
    );
  }

  // E8: Cửa sổ va chạm động `activeImpact.target` — miễn chồng hình thoáng qua với `target` lúc va/nảy nhưng bắt ngay người đứng cạnh (`BYSTANDER_CHAR_PROP`) và bắt ngay nếu đè lên `target` lúc đã nghỉ cuối phim (`POST_REST_IMPACT`).
  {
    const fImpact = loadFilm('examples/films/m3-push-impact.json', 'assets');
    assert.equal(auditFilmOverlaps(fImpact, cfg).passed, true);
    const lastFr = fImpact.data.output.durationFrames - 1;
    const repPostRest = auditFilmOverlaps(fImpact, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr === 90) {
        // Ở f90 lantern-hit đang bay nhắm Lan (target), dịch Tam vào phần đế chịu lực của đèn ⇒ bắt BYSTANDER_CHAR_PROP!
        const lamp = sf.sprites.find((sp) => sp.id === 'lantern-hit')!;
        const tamTorso = sf.sprites.find((sp) => sp.id === 'tam/torso')!;
        const dx = lamp.x - tamTorso.x;
        const dy = lamp.y + 40 - tamTorso.y;
        return {
          ...sf,
          sprites: sf.sprites.map((sp) => (sp.id.startsWith('tam/') ? { ...sp, x: sp.x + dx, y: sp.y + dy } : sp)),
        };
      }
      if (fr >= lastFr - 3) {
        // Ở cuối phim lantern-hit đã nghỉ tĩnh (`!movingWorld`), đặt cố định đè lên thân Lan (target) ⇒ bắt POST_REST_IMPACT!
        const lanTorso = sf.sprites.find((sp) => sp.id === 'lan/torso')!;
        return {
          ...sf,
          sprites: sf.sprites.map((sp) =>
            sp.id === 'lantern-hit' ? { ...sp, x: lanTorso.x, y: lanTorso.y, rot: 0 } : sp,
          ),
        };
      }
      return sf;
    });
    assert.equal(repPostRest.passed, false);
    assert.ok(repPostRest.violations.some((v) => v.kind === 'BYSTANDER_CHAR_PROP' && v.b.startsWith('tam/')));
    assert.ok(repPostRest.violations.some((v) => v.kind === 'POST_REST_IMPACT' && v.b.startsWith('lan/')));
  }

  // E9: Chọn lọc phần tử chịu lực `bodyPaths` & lỗ chẵn–lẻ — miễn khoảng rỗng giữa hai chân bàn / trong lỗ thủng `o-crate`, nhưng bắt ngay khi chạm thành đặc `bodyPaths`!
  {
    const d9: FilmData = {
      schemaVersion: 1,
      id: 'f5-e9-bodypaths',
      output: { width: 1920, height: 1080, fps: 24, durationFrames: 3 },
      packs: [
        { id: 'sample-m0', version: '0.1.0', manifestSha256: fx.manifestSha256 },
        { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
      ],
      world: { gravity: 9.81, pxPerMeter: 140 },
      stage: {
        layers: [],
        surfaces: [{ id: 'floor', y: 0, x0: -1000, x1: 1000, friction: 0.8, plane: 'main' }],
      },
      props: [
        { id: 'hollow', asset: 'o-crate', x: 0, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', outlineCollider: true },
        { id: 'probe', asset: 'lantern', x: 0, y: 80, scale: 0.18, rotation: 0, depth: 1, massKg: 2, outlineCollider: true },
      ],
      characters: [
        { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: 520, scale: 1.3, depth: 1, facing: 'left', on: 'floor' },
      ],
      camera: {
        keys: [
          { frame: 0, x: 0, y: 120, zoom: 1, ease: 'linear' },
          { frame: 2, x: 0, y: 120, zoom: 1 },
        ],
      },
      timeline: [],
      walks: [],
      physics: [],
      interactions: [
        {
          type: 'impact',
          id: 'probe-in-hole',
          prop: 'probe',
          target: 'tam',
          launchFrame: 0,
          velocity: [0, 0],
          onto: 'floor',
          allowMiss: true,
          body: { massKg: 2, friction: 0.5, restitution: 0.2 },
        },
      ],
    };
    const fHole = validateFilm(d9, packs, rigs, clips);
    assert.equal(auditFilmOverlaps(fHole, cfg).passed, true, 'probe inside o-crate cavity passes');
    // Dời probe qua vùng nét trang trí hở fill="none" (ax ∈ [2..20] ⇒ wx ∈ [-78..-60], wy = 125) ⇒ cũng được miễn theo E9!
    const repOpenStroke = auditFilmOverlaps(fHole, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      return {
        ...sf,
        sprites: sf.sprites.map((sp) => (sp.id === 'probe' ? { ...sp, x: 960 - 72, y: 540 - (125 - 120) } : sp)),
      };
    });
    assert.equal(repOpenStroke.passed, true, 'probe touching fill="none" decorative wire passes');

    // Dời probe sang đè trực tiếp lên thành đặc bên trái của o-crate (ax ∈ [20..40] ⇒ wx = -50, wy = 100) ⇒ bắt ngay PROP_PROP!
    const repWall = auditFilmOverlaps(fHole, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      return {
        ...sf,
        sprites: sf.sprites.map((sp) => (sp.id === 'probe' ? { ...sp, x: 960 - 50, y: 540 - (100 - 120) } : sp)),
      };
    });
    assert.equal(repWall.passed, false);
    assert.ok(repWall.violations.some((v) => v.kind === 'PROP_PROP' && v.a === 'hollow' && v.b === 'probe'));
  }
});

function makeHeldPropTestHarness() {
  const samplePack = loadArtPack('assets/sample-m0');
  const demoPack = loadArtPack('assets/demo-cast');
  const xuongPack = loadArtPack('assets/xuong-giay');
  const demoMotion = loadPackMotion(demoPack);
  const xuongMotion = loadPackMotion(xuongPack);
  const packs = new Map([
    ['sample-m0', samplePack],
    ['demo-cast', demoPack],
    ['xuong-giay', xuongPack],
  ]);
  const rigs = new Map([
    ['demo-cast', demoMotion.rig!],
    ['xuong-giay', xuongMotion.rig!],
  ]);
  const clips = new Map([
    ['sample-m0', new Map()],
    ['demo-cast', demoMotion.clips],
    ['xuong-giay', xuongMotion.clips],
  ]);
  const cfg = loadOverlapOracleConfig();
  const variants = [
    { pack: 'demo-cast', charId: 'tam', charScale: 1.4, hand: 'r' as const, propAsset: 'plant', propScale: 0.85, shelfX: -180, shelfY: 200, dir: -1 },
    { pack: 'demo-cast', charId: 'lan', charScale: 1.1, hand: 'l' as const, propAsset: 'lantern', propScale: 0.75, shelfX: 175, shelfY: 246, dir: 1 },
    { pack: 'xuong-giay', charId: 'tam', charScale: 1.4, hand: 'r' as const, propAsset: 'plant', propScale: 0.95, shelfX: -180, shelfY: 200, dir: -1 },
    { pack: 'xuong-giay', charId: 'lan', charScale: 1.1, hand: 'l' as const, propAsset: 'lantern', propScale: 0.85, shelfX: 180, shelfY: 246, dir: 1 },
  ];
  const buildHeldData = (
    v: (typeof variants)[number],
    obsPlane: 'main' | 'bg',
    withBackSurface = false,
  ): { data: FilmData; obsCenterWx: number } => {
    const packObj = v.pack === 'demo-cast' ? demoPack : xuongPack;
    const obsX0 = v.dir > 0 ? 270 : -330;
    const obsX1 = v.dir > 0 ? 330 : -270;
    return {
      obsCenterWx: (obsX0 + obsX1) * 0.5,
      data: {
        schemaVersion: 1,
        id: `held-${v.pack}-${v.charId}-${v.hand}`,
        output: { width: 1920, height: 1080, fps: 24, durationFrames: 170 },
        packs: [
          { id: 'sample-m0', version: '0.1.0', manifestSha256: samplePack.manifestSha256 },
          { id: v.pack, version: '0.1.0', manifestSha256: packObj.manifestSha256 },
        ],
        world: { gravity: 9.81, pxPerMeter: 140 },
        stage: {
          layers: [],
          surfaces: [
            { id: 'floor', y: 0, x0: -1000, x1: 1000, friction: 0.85, plane: 'main' },
            { id: 'pickup-shelf', y: v.shelfY, x0: v.shelfX - 60, x1: v.shelfX + 60, friction: 0.85, plane: 'main' },
            ...(withBackSurface
              ? [{ id: 'back-pedestal', y: 120, x0: -260, x1: 260, friction: 0.85, plane: 'main' as const, look: { fill: '#865a38', thickness: 48, depth: 1.2 } }]
              : []),
          ],
          obstacles: [{ id: 'side-wall', x0: obsX0, x1: obsX1, y0: 0, y1: 260, plane: obsPlane }],
        },
        props: [
          { id: 'held-item', asset: v.propAsset, x: v.shelfX, y: v.shelfY, scale: v.propScale, rotation: 0, depth: 1, on: 'pickup-shelf' },
        ],
        characters: [
          { id: v.charId, pack: v.pack, rig: 'biped-demo', character: v.charId, x: 0, scale: v.charScale, depth: 1, facing: 'right', on: 'floor' },
        ],
        camera: {
          keys: [
            { frame: 0, x: 0, y: 180, zoom: 1, ease: 'linear' },
            { frame: 169, x: 0, y: 180, zoom: 1 },
          ],
        },
        timeline: [
          { character: v.charId, clip: 'pick-up', start: 2, durationFrames: 144, bind: { active: v.hand, roles: { item: 'held-item' } }, layer: 1 },
          { character: v.charId, clip: 'carry', start: 146, durationFrames: 24, bind: { active: v.hand }, layer: 1 },
        ],
        walks: [],
        physics: [],
      },
    };
  };
  return { packs, rigs, clips, cfg, variants, buildHeldData };
}

test('Held-prop oracle T1 (dương tính R1): đạo cụ đang cầm xuyên vật cản tĩnh cùng plane (thân không chạm) ⇒ HELD_PROP_OBSTACLE trên 2 pack × 2 nhân vật × 2 tay/đạo cụ', () => {
  const { packs, rigs, clips, cfg, variants, buildHeldData } = makeHeldPropTestHarness();
  for (const v of variants) {
    const label = `${v.pack}/${v.charId}/hand=${v.hand}/${v.propAsset}@${v.propScale}`;
    const { data, obsCenterWx } = buildHeldData(v, 'main');
    const filmMain = validateFilm(data, packs, rigs, clips);
    assert.equal(auditFilmOverlaps(filmMain, cfg).passed, true, `${label} baseline carry must pass`);

    const repT1 = auditFilmOverlaps(filmMain, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 155) return sf;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id === 'held-item' ? { ...sp, x: 960 + obsCenterWx, y: 540 - (110 - 180), rot: 0 } : sp,
        ),
      };
    });
    assert.equal(
      repT1.violations.some((x) => x.kind === 'CHAR_OBSTACLE'),
      false,
      `T1 (${label}): character body must not touch side-wall`,
    );
    assert.equal(repT1.passed, false, `T1 (${label}): held prop piercing same-plane obstacle must fail (got 0 violations)`);
    const hitT1 = repT1.violations.find((x) => (x.kind as string) === 'HELD_PROP_OBSTACLE');
    assert.ok(hitT1, `T1 (${label}): expected HELD_PROP_OBSTACLE violation, got ${JSON.stringify(repT1.violations)}`);
    assert.equal(hitT1!.a, 'held-item');
    assert.equal(hitT1!.b, 'obstacle:side-wall');
    assert.equal(hitT1!.limitPx, cfg.maxCharObstaclePenetrationPx);
    assert.ok(hitT1!.penetrationPx > cfg.maxCharObstaclePenetrationPx);
    assert.ok((repT1.maxPenetrationByKind.HELD_PROP_OBSTACLE ?? 0) > cfg.maxCharObstaclePenetrationPx);
  }
});

test('Held-prop oracle T2 (dương tính R2): người cầm hạ đạo cụ lún ≥ 10 px xuống mặt đỡ activeSurf đang đứng (1 & 2 người cầm) ⇒ HELD_PROP_SURFACE', () => {
  const { packs, rigs, clips, cfg, variants, buildHeldData } = makeHeldPropTestHarness();
  for (const v of variants) {
    const label = `${v.pack}/${v.charId}/hand=${v.hand}/${v.propAsset}@${v.propScale}`;
    const { data } = buildHeldData(v, 'main');
    const filmMain = validateFilm(data, packs, rigs, clips);

    const repT2 = auditFilmOverlaps(filmMain, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 158) return sf;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id === 'held-item' ? { ...sp, x: 960 + v.dir * 65, y: 540 - (-22 - 180), rot: 0 } : sp,
        ),
      };
    });
    assert.equal(
      repT2.violations.some((x) => x.kind === 'CHAR_SURFACE'),
      false,
      `T2 (${label}): holder bones stay cleanly on floor`,
    );
    assert.equal(repT2.passed, false, `T2 (${label}): held prop sunken >= 10 px into holder activeSurf must fail (got 0 violations)`);
    const hitT2 = repT2.violations.find((x) => (x.kind as string) === 'HELD_PROP_SURFACE');
    assert.ok(hitT2, `T2 (${label}): expected HELD_PROP_SURFACE violation, got ${JSON.stringify(repT2.violations)}`);
    assert.equal(hitT2!.a, 'held-item');
    assert.equal(hitT2!.b, 'surface:floor');
    assert.equal(hitT2!.limitPx, cfg.maxCharSurfacePenetrationPx);
    assert.ok(hitT2!.penetrationPx >= 10, `T2 (${label}): expected >= 10 px penetration, got ${hitT2!.penetrationPx}`);
    assert.ok((repT2.maxPenetrationByKind.HELD_PROP_SURFACE ?? 0) >= 10);
  }

  // Nhiều người cùng cầm lúc trao tay (holders.length === 2 trên hai mặt đỡ khác nhau): kiểm hợp các activeSurfId!
  const handoverFilm = loadFilm('examples/films/m2-handover.json', 'assets');
  const dDual = structuredClone(handoverFilm.data);
  dDual.id = 'held-dual-holder-union';
  dDual.stage.surfaces = [
    { id: 'tam-step', y: 0, x0: -1000, x1: -10, friction: 0.85, plane: 'main' },
    { id: 'lan-step', y: 0, x0: 10, x1: 1000, friction: 0.85, plane: 'main' },
    ...dDual.stage.surfaces.filter((s) => s.id !== 'floor'),
  ];
  dDual.characters[0]!.on = 'tam-step';
  dDual.characters[1]!.on = 'lan-step';
  for (const p of dDual.props) {
    if (p.on === 'floor') p.on = p.x < 0 ? 'tam-step' : 'lan-step';
  }
  for (const t of dDual.timeline) {
    if (t.bind.place?.surface === 'floor') {
      t.bind.place.surface = t.bind.place.x < 0 ? 'tam-step' : 'lan-step';
    }
  }
  dDual.camera = {
    keys: [
      { frame: 0, x: 0, y: 180, zoom: 1, ease: 'linear' },
      { frame: dDual.output.durationFrames - 1, x: 0, y: 180, zoom: 1 },
    ],
  };
  const fDual = validateFilm(dDual, packs, rigs, clips);
  const giveIt = dDual.timeline.find((t) => t.clip === 'give')!;
  const recvIt = dDual.timeline.find((t) => t.clip === 'receive')!;
  const dualFr = Math.round(
    (Math.max(giveIt.start, recvIt.start) + Math.min(giveIt.start + giveIt.durationFrames, recvIt.start + recvIt.durationFrames)) * 0.5,
  );
  for (const [targetSurf, probeWx] of [
    ['surface:tam-step', -120],
    ['surface:lan-step', 120],
  ] as const) {
    const repDual = auditFilmOverlaps(fDual, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== dualFr) return sf;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id === 'lantern-1' ? { ...sp, x: 960 + probeWx, y: 540 - (-22 - 180), rot: 0 } : sp,
        ),
      };
    });
    assert.equal(repDual.passed, false, `dual-holder must check ${targetSurf}`);
    assert.ok(
      repDual.violations.some((x) => (x.kind as string) === 'HELD_PROP_SURFACE' && x.b === targetSurf),
      `expected HELD_PROP_SURFACE against ${targetSurf} during dual-holder frame ${dualFr}, got ${JSON.stringify(repDual.violations)}`,
    );
  }
});

test('Held-prop oracle T3–T5 (âm tính R3 mặt đỡ khác, âm tính khác plane, chống che giấu PROP_OBSTACLE khi bỏ cầm)', () => {
  const { packs, rigs, clips, cfg, variants, buildHeldData } = makeHeldPropTestHarness();
  for (const v of variants) {
    const label = `${v.pack}/${v.charId}/hand=${v.hand}/${v.propAsset}@${v.propScale}`;
    const { data: baseMain, obsCenterWx } = buildHeldData(v, 'main');

    // T3 (âm tính R3): đạo cụ đang cầm đi ngang qua mặt đỡ back-pedestal (KHÔNG phải activeSurf 'floor') ⇒ 0 vi phạm!
    const filmBackSurf = validateFilm(buildHeldData(v, 'main', true).data, packs, rigs, clips);
    const repT3 = auditFilmOverlaps(filmBackSurf, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 158) return sf;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id === 'held-item' ? { ...sp, x: 960 + v.dir * 65, y: 540 - (75 - 180), rot: 0 } : sp,
        ),
      };
    });
    assert.equal(repT3.passed, true, `T3 (${label}): non-active surface behind held prop must have 0 violations, got ${JSON.stringify(repT3.violations)}`);

    // T4 (âm tính plane): obstacle ở plane 'bg' khác plane 'main' của đạo cụ đang cầm ⇒ 0 vi phạm!
    const filmBgObs = validateFilm(buildHeldData(v, 'bg').data, packs, rigs, clips);
    const repT4 = auditFilmOverlaps(filmBgObs, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 155) return sf;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id === 'held-item' ? { ...sp, x: 960 + obsCenterWx, y: 540 - (110 - 180), rot: 0 } : sp,
        ),
      };
    });
    assert.equal(repT4.passed, true, `T4 (${label}): cross-plane obstacle must have 0 violations, got ${JSON.stringify(repT4.violations)}`);

    // T5 (chống che giấu): đổi đạo cụ ở T1 thành không cầm (sau khi buông vào physics drop: holders rỗng, enteredPhysics=true)
    // ⇒ vẫn bị PROP_OBSTACLE bắt như cũ trên cả demo-cast lẫn xuong-giay!
    const freeData: FilmData = {
      ...baseMain,
      id: `free-${v.pack}-${v.charId}-${v.hand}`,
      output: { width: 1920, height: 1080, fps: 24, durationFrames: 260 },
      stage: {
        ...baseMain.stage,
        surfaces: [
          { id: 'floor', y: 0, x0: -1000, x1: 1000, friction: 0.85, plane: 'main' },
          { id: 'pickup-shelf', y: v.shelfY, x0: v.shelfX - 95, x1: v.shelfX + 95, friction: 0.85, plane: 'main' },
        ],
      },
      camera: {
        keys: [
          { frame: 0, x: 0, y: 180, zoom: 1, ease: 'linear' },
          { frame: 259, x: 0, y: 180, zoom: 1 },
        ],
      },
      timeline: [
        { character: v.charId, clip: 'pick-up', start: 2, durationFrames: 144, bind: { active: v.hand, roles: { item: 'held-item' } }, layer: 1 },
        {
          character: v.charId,
          clip: 'give',
          start: 146,
          durationFrames: 68,
          bind: { active: v.hand, points: { meet: { x: v.shelfX, y: v.shelfY + 150 } } },
          layer: 1,
        },
      ],
      physics: [
        {
          id: 'free-drop',
          prop: 'held-item',
          release: 1,
          onto: 'pickup-shelf',
          world: { gravity: 9.81, pxPerMeter: 140 },
          body: { density: 1.5, friction: 0.8, restitution: 0.05 },
        },
      ],
    };
    const filmFree = validateFilm(freeData, packs, rigs, clips);
    const repT5 = auditFilmOverlaps(filmFree, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 240) return sf;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id === 'held-item' ? { ...sp, x: 960 + obsCenterWx, y: 540 - (110 - 180), rot: 0 } : sp,
        ),
      };
    });
    assert.equal(repT5.passed, false, `T5 (${label}): unheld physics prop in obstacle must still fail`);
    assert.ok(
      repT5.violations.some((x) => x.kind === 'PROP_OBSTACLE' && x.a === 'held-item' && x.b === 'obstacle:side-wall'),
      `T5 (${label}): expected PROP_OBSTACLE on unheld prop, got ${JSON.stringify(repT5.violations)}`,
    );
  }
});

test('Held-prop oracle T6 (D1 âm tính khác plane mặt đỡ): người cầm đứng trên mặt đỡ plane A, đạo cụ gán plane B ⇒ không báo HELD_PROP_SURFACE', () => {
  const { packs, rigs, clips, cfg, variants, buildHeldData } = makeHeldPropTestHarness();
  for (const v of variants) {
    const label = `${v.pack}/${v.charId}/hand=${v.hand}/${v.propAsset}@${v.propScale}`;
    const { data } = buildHeldData(v, 'bg');
    data.stage.surfaces[0]!.plane = 'plane-a'; // floor (activeSurfId của người cầm) thuộc plane-a
    data.stage.surfaces[1]!.plane = 'plane-b'; // pickup-shelf (nơi đạo cụ xuất phát -> pm.plane) thuộc plane-b
    const filmCrossSurf = validateFilm(data, packs, rigs, clips);

    const repT6 = auditFilmOverlaps(filmCrossSurf, cfg, (f, fr) => {
      const sf = sampleFrame(f, fr);
      if (fr !== 158) return sf;
      return {
        ...sf,
        sprites: sf.sprites.map((sp) =>
          sp.id === 'held-item' ? { ...sp, x: 960 + v.dir * 65, y: 540 - (-22 - 180), rot: 0 } : sp,
        ),
      };
    });
    assert.equal(
      repT6.violations.some((x) => x.kind === 'CHAR_SURFACE'),
      false,
      `T6 (${label}): holder bones stay cleanly on floor`,
    );
    assert.equal(
      repT6.passed,
      true,
      `T6 (${label}): held prop on plane-b must NOT check holder activeSurf on plane-a, got ${JSON.stringify(repT6.violations)}`,
    );
    assert.equal(repT6.violations.length, 0);
    assert.equal(repT6.maxPenetrationByKind.HELD_PROP_SURFACE ?? 0, 0);
  }

  // Ca 2 người cùng cầm khác plane mặt đỡ: plane-a ≠ plane-b phải bỏ qua, plane-b === plane-b vẫn bắt HELD_PROP_SURFACE.
  const handoverFilm = loadFilm('examples/films/m2-handover.json', 'assets');
  const dDual = structuredClone(handoverFilm.data);
  dDual.id = 'held-dual-holder-cross-plane';
  dDual.stage.surfaces = [
    { id: 'tam-step', y: 0, x0: -1000, x1: -10, friction: 0.85, plane: 'plane-a' },
    { id: 'lan-step', y: 0, x0: 10, x1: 1000, friction: 0.85, plane: 'plane-b' },
    ...dDual.stage.surfaces
      .filter((s) => s.id !== 'floor')
      .map((s) => ({ ...s, plane: 'plane-b' })),
  ];
  dDual.characters[0]!.on = 'tam-step';
  dDual.characters[1]!.on = 'lan-step';
  for (const p of dDual.props) {
    if (p.on === 'floor') p.on = p.x < 0 ? 'tam-step' : 'lan-step';
  }
  for (const t of dDual.timeline) {
    if (t.bind.place?.surface === 'floor') {
      t.bind.place.surface = t.bind.place.x < 0 ? 'tam-step' : 'lan-step';
    }
  }
  dDual.camera = {
    keys: [
      { frame: 0, x: 0, y: 180, zoom: 1, ease: 'linear' },
      { frame: dDual.output.durationFrames - 1, x: 0, y: 180, zoom: 1 },
    ],
  };
  const fDual = validateFilm(dDual, packs, rigs, clips);
  const giveIt = dDual.timeline.find((t) => t.clip === 'give')!;
  const recvIt = dDual.timeline.find((t) => t.clip === 'receive')!;
  const dualFr = Math.round(
    (Math.max(giveIt.start, recvIt.start) + Math.min(giveIt.start + giveIt.durationFrames, recvIt.start + recvIt.durationFrames)) * 0.5,
  );

  // Khác plane (tam-step = plane-a vs lantern-1 = plane-b) ⇒ 0 vi phạm
  const repCross = auditFilmOverlaps(fDual, cfg, (f, fr) => {
    const sf = sampleFrame(f, fr);
    if (fr !== dualFr) return sf;
    return {
      ...sf,
      sprites: sf.sprites.map((sp) =>
        sp.id === 'lantern-1' ? { ...sp, x: 960 - 120, y: 540 - (-22 - 180), rot: 0 } : sp,
      ),
    };
  });
  assert.equal(
    repCross.passed,
    true,
    `dual-holder cross-plane surface:tam-step (plane-a != plane-b) must pass, got ${JSON.stringify(repCross.violations)}`,
  );
  assert.equal(repCross.violations.length, 0);

  // Cùng plane (lan-step = plane-b === lantern-1 = plane-b) ⇒ vẫn bắt HELD_PROP_SURFACE
  const repSame = auditFilmOverlaps(fDual, cfg, (f, fr) => {
    const sf = sampleFrame(f, fr);
    if (fr !== dualFr) return sf;
    return {
      ...sf,
      sprites: sf.sprites.map((sp) =>
        sp.id === 'lantern-1' ? { ...sp, x: 960 + 120, y: 540 - (-22 - 180), rot: 0 } : sp,
      ),
    };
  });
  assert.equal(repSame.passed, false, 'dual-holder same-plane surface:lan-step must still fail');
  assert.ok(
    repSame.violations.some((x) => (x.kind as string) === 'HELD_PROP_SURFACE' && x.b === 'surface:lan-step'),
    `expected HELD_PROP_SURFACE against surface:lan-step during dual-holder frame ${dualFr}, got ${JSON.stringify(repSame.violations)}`,
  );
});

