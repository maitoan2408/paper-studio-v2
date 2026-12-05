/**
 * Pha 2.1 — Kiểm thử độc lập cho `src/audit/overlap-oracle.ts`:
 *  1. Xác minh mã nguồn `overlap-oracle.ts` KHÔNG import bất kỳ hàm nào từ `src/physics/*`, `src/motion/*`, `src/rig/*`,
 *     `src/core/hull.ts`, `src/core/outline.ts` hay `src/core/triangulate.ts`.
 *  2. Kiểm chứng khả năng bắt lỗi thật (độ nhạy dương tính thật) trên:
 *     - Cảnh tái hiện L1 lịch sử (đèn bay xuyên thân Lan ~72 px + xuyên chân bàn `path0` ~26 px) ⇒ bắt đồng thời
 *       `BYSTANDER_CHAR_PROP` và `PROP_PROP`;
 *     - Đối chứng hình có lỗ (`o-crate` rỗng giữa, gầm bàn giữa 2 chân `table`, vật cản `plane: 'deco'`) ⇒ `passed: true`;
 *     - Đột biến cho đủ các loại vi phạm: `PROP_OBSTACLE`, `PROP_SURFACE`, `CHAR_OBSTACLE`, `CHAR_SURFACE`,
 *       `PUSH_BODY_PROP` (ca đẩy thấp ngang gối làm đùi/ống chân lấn bàn), `POST_REST_IMPACT`, `RELEASER_POST_SEPARATION`.
 *  3. Chạy `auditFilmOverlaps` trên TOÀN BỘ 20 phim mẫu `examples/films/*.json` ở HEAD hiện tại ⇒ 20/20 `passed: true`.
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

test('Pha 2.1 (c) — Toàn bộ 20 phim mẫu trong examples/films/*.json vượt qua auditFilmOverlaps (0 vi phạm)', () => {
  const files = readdirSync('examples/films')
    .filter((f) => f.endsWith('.json'))
    .sort();
  assert.equal(files.length, 20, `expected 20 sample films, found ${files.length}`);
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
