/**
 * Mức tất định 1 (PLAN.md §3): hash SceneFrame phải GIỐNG HỆT trên mọi máy.
 * Giá trị golden tính tại chỗ và commit; CI chạy lại trên máy khác. Đổi dữ liệu phim/art/rig/clip
 * hoặc code lấy mẫu → golden đổi; phải cập nhật CÓ CHỦ Ý kèm lý do trong commit, không cập nhật để lấy màu xanh.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFilm } from '../schema/film.ts';
import { sampleAll, sceneFramesSha256 } from '../render/render.ts';

const GOLDEN: Record<string, string> = {
  'm1-view-transition': '4da9a17a9d1f0e4891e4903e145ef0e8588e2b9718bbebd5ae512d5d390af4f4',
  'm1-view-carry': 'ec8ed04a103664e0ca753dd50f9c7fa4c440d60fd50916ad524ed22a91acc08a',
  'm1-plant-reskin': '405c249bbe5476bcbf9835fc6f97923f5008c7116d36bc344544807b7efc17c4',
  'm1-low-place': '2b8b806292403e5223fcc9b2e56d6fdc757d508bf2e167a9edd6142610624aaa',
  'm1-handover-reskin': '1551f7e6d648708f4a4ca10c0b0a25260af4cf222355cf3ea440a4d9a8c0c26e',
  'm1-cast': '08cabf83f6c8ca8da8c2519ed405f6212b599ece64675b83656948e4554a6d66',
  'demo-greeting': 'f271276faff5bf91562cc930f93f1fa47054d1b884a23e2615b8ed2cd997ab9b',
  'm0-static': '3b7409d39b98b66755065448cadb7c929378b97b003beaff0da12fdc5c8edeb9',
  'm2-handover': '8fcb912a95b0e74b51c5f78a900a53caa594d242e518d2f314a83ae4441d4c1e',
  'm2-plant': '791a18777d51cf915723609d38072d170ae41d5a5940a6a6869ad1bf76e98c70',
  // M3 đợt 1: quỹ đạo rơi do Rapier 2D tất định @0.21.0 (đổi phiên bản/bước mô phỏng → đổi golden có chủ ý).
  'm3-drop': 'e773000116dc5df4616dab74307ef64e59f3828e357f189de96cbb96e8016bfe',
  // M3 việc 2: Lan tay trái thả đèn lồng (collider hull) lên mặt bàn — phim mới, không đổi golden cũ.
  'm3-drop-table': 'afb62ed98f49fe8c6465425f2db0f55389f83cfdb273e31820a12d2dc0da8fe2',
  // M3 việc 3: thế giới chung hai đạo cụ — B va A đang nằm yên / đối chứng B rơi lệch.
  'm3-collide': 'f0727be6945ceac212d6fcce3708f138069cffc85049b209215f33a4804b0046',
  'm3-collide-miss': '5d7cc28b2db7144047aac73f4f5c9813ff407aa7b5e4a44a517e5243ba168050',
  // M3 việc 6: nhặt lại sau khi rơi tự do và nằm yên — phim mới, không đổi golden cũ.
  'm3-pickup-pot': '10b6fac6728adebfe97f9cbe645acd7ff219a0b4f3f625fcc999a485a3a1d5ff',
  'm3-pickup-lantern': 'f0d83ceddfd60935b00768b334b046cb7e07f6549f665992803f0fd50d261d48',
  // Hậu kiểm @a401f62: đặt lại chậu đang nằm −90° lên bàn — đáy khung đã xoay chạm mặt bàn (phim mới).
  'm3-pickup-place': '35d7d65a0e3fcad6e1926f005472bc4bd8f1072f7faec41d5fba899db0746e02',
  // M3 mở rộng đợt 1: Tam và Lan đi qua cầu cong cứng (rise 30 / 55, hai chiều) — phim mới, không đổi golden cũ.
  // Sửa sau hậu kiểm cbc4032 (đổi CÓ CHỦ Ý): bàn chân theo footprint nét giày, chỗ trụ cộng theo cung cả khi đứng, dốc
  // chịu tải = đoạn thật dưới sole. high: cùng dữ liệu, chỉ chân/hông đổi (giày đứng trên đoạn phẳng 9–10° → 0°, f225
  // −21,4° → −15,1°); low: thêm walk 290 → 320 frame (phim 360) vì pose mới làm bản cũ vượt 12°/frame.
  'm3-bridge-low': '51ea8a4a87c79974f6e6d486f80a285fe4885a03effbfa9bb686c695b9134229',
  'm3-bridge-high': '3dd2a1d5e00fb343e019daa7972308e22eedae410f3219350bc723825ddddbc4',
  // M3 mở rộng đợt 2: Đi → Chạy → Phanh (pha bay, nghiêng thân theo v/a, tay vung đối bên + trễ pha, quãng hãm ma sát) — phim mới, không đổi golden cũ.
  'm3-run-stop': '9c68b9187c7fbfd62c7ecc534062b635df91f344d77719c3d448d684cbc01fe6',
  'm3-walk-vs-run': '25b55deb66af93b9ceffbc0737250740f531fb8178bc00bd4ab1357f1824aed8',
  // M3 mở rộng đợt 3: Nhảy đạn đạo qua khe lên bậc + trượt mép mất trụ rơi xuống sàn dưới + bóng tiếp xúc động — phim mới, không đổi golden cũ.
  // Tinh chỉnh thị giác: tăng thickness hình mặt sàn hố (140→340) & hai bờ để kín mép dưới khung hình 1080p;
  // kéo mép NGOÀI hai bờ và sàn hố ±900 → ±1400 (camera thấy tới x≈−1101…+1070: hai góc dưới khung từng đen). Pose nhân vật 0 frame khác.
  // PARALLAX_FOOT_SLIP: Lan depth 1,25 → 1 (mặt đỡ vẽ ở depth 1), đáy hố vẽ ở depth 1 và xếp đầu danh sách (vẫn nằm sau hai
  // bờ) — chân không còn trượt trên màn hình khi camera dịch (trước: 10,6 px trên bờ, 9,5 px dưới đáy hố). Pose thế giới 0 frame khác.
  // U3: kẹp bóng tiếp xúc gọn theo mép mặt đỡ [x0, x1] (không thò ra khoảng không miệng hố) + bóng tiếp xúc động dưới đạo cụ (plant-1, lantern-1).
  'm3-jump-gap': 'beb567acab756d4e4453bd075493990b3315027ad23dc7f5a9145c1bae9c42fa',
  // M3 mở rộng đợt 4: Cầm/bê có khối lượng (nghiêng đối trọng + nhún gối, trao tay Lan↔Tam) + đường bao thực SVG lật lệch mép trong Rapier.
  // U2–U3: đường cong tải nhân quả Hann (0 nghiêng/nhún trước frame grip) + tuân thủ prop.massKg trong drop.ts + bóng tiếp xúc động dưới đạo cụ.
  'm3-heavy-carry': '2e7a35268aca2abe411f98513094f26e3244004ad45837002c91d9f012679861',
  // M3 mở rộng đợt 5: Đẩy thùng chạm tường dừng cả người lẫn thùng + lướt qua mặt phẳng khác + va chạm mạnh ngã đa đoạn Rapier chống xuyên sàn.
  // Sửa ngã: rapier2d 0.21 bỏ qua JointData.limits → đặt setLimits trên khớp; collider = bao lồi nét SVG thật; ma sát khớp +
  // gối gập một chiều từ rig.balance.fall. Trước: lộn ~280°, root nâng bù tới 82 px/frame; sau: ngã ngửa ngồi tựa cọc, nâng bù ≤ 1 px.
  // A0 (phiếu 02-12): tay phải bám điểm THẬT trước khi có lực; chậu cây thấp hơn tầm tay thấp nhất của rig khi đứng ⇒
  // INTERACTION_UNREACHABLE. Biến thể trong tầm: Tam (x −470 → −735) đẩy bàn (x −385) tới đúng cọc cũ; khác từ f0 (crate-1, tam).
  // Phần va/ngã của Lan: 0 frame khác.
  // A1: bước khép chân về thế đứng nghỉ trong pha nhả (không có di chuyển sau ⇒ giữ nguyên vị trí tới hết phim).
  // Khác bản A0 từ f98 (tam, bóng tam).
  // Lượt 1: lọc tầm với tính cả độ chùng 0,035·chân mà pose vẫn áp ⇒ điểm tì giữa thân bàn (y cục bộ 199,05 thay 207,05).
  // Khác bản A1 ở f10–f108, chỉ tam/upper-arm.l, forearm.l, hand.l; vật, gốc, chân, bóng không đổi.
  // P1: bật outlineCollider (ColliderDesc.convexHull từ nét SVG thật) cho crate-1 ⇒ mặt bàn chạm sát cọc stop-wall (xóa khe 10 px lề art).
  // P4: hợp nhất thế giới Rapier giữa đạo cụ va (`lantern-hit`) và ragdoll 15 đốt của Lan (bảo toàn động lượng ngang
  // lúc bàn giao + contact_natural_frequency theo lịch bước) ⇒ xóa xuyên lồng 35,8 px qua đùi/bắp chân Lan khi nằm nghỉ.
  // U2–U3: chặn tường theo hướng pháp tuyến sau attachFrame + bóng ragdoll trải dưới toàn thân nằm + bóng tiếp xúc động dưới đạo cụ.
  'm3-push-impact': '788825dc51dd248499764ac75393217ec82198d1d9481721c8c13e2092762587',
  // M3 mở rộng đợt 6: Phim biên dịch trực tiếp từ chuỗi ý định vật lý (chạy cầu cong → nhảy khe → đẩy thùng chạm tường + Lan bê/đặt đèn nặng).
  // Khung hình: mép ngoài cầu/bậc/sàn hố ±1500 (từng lộ khoảng đen/cát dưới góc trái) và key camera đầu x −240 → −120
  // (dải đen 17 px mép trái + Lan bị cắt nửa người). Pose nhân vật chỉ khác ở mức làm tròn ≤ 1e-13 px (tham số hóa từ x0).
  // PARALLAX_FOOT_SLIP: Lan depth 1,25 → 1 (trước: chân trượt 24 px so với bậc trên màn hình). Pose thế giới không đổi.
  // Bóng tiếp xúc: chọn mặt đỡ theo đường nối hai đế tại footX (trước: so với đế thấp nhất ⇒ f35 bóng rơi xuống đáy hố).
  // A0: Tam đẩy chậu ở đây là đẩy giả (tay lơ lửng) và không có cấu hình trong tầm vừa bậc phải ⇒ bỏ bước đẩy (chậu + cọc
  // giữ làm cảnh). Khác từ f222 (tam, crate-1).
  // U2–U3: đường cong tải nhân quả Hann cho Lan + bóng tiếp xúc nghiêng tiếp tuyến theo mặt cầu cong & kẹp mép + bóng động đạo cụ;
  // thay `** 1.5` bằng `s * Math.sqrt(s)` chuẩn IEEE-754 trên mọi bản Node/CPU.
  'm3-workflow-demo': '1f5665582f4e78ec53842b339f35e9b8c2626150a64f392dcaa5087c67b8ce56',
  // Kịch bản đuổi bắt (2 thợ săn Tam & Lan) biên dịch thuần dữ liệu từ examples/intents/m3-chase qua compile-intents:
  // chạy qua cầu cong → nhảy khe → Lan đẩy chậu kẹt gốc cây (WALL_BLOCKED) → đèn rơi trúng Tam, không kịp bước bù ⇒ ngã.
  // A0: biến thể trong tầm — Lan đẩy bàn (x 800, thay chậu) vào gốc cây dời tới x 1150; ca gốc giữ ở
  // examples/intents/m3-chase/setup-out-of-reach.json (đối chứng âm). Khác từ f0 (crate-1, stump, lan); Tam không đổi.
  // A1: đẩy trả quyền điều khiển ở f336 (handover x 700,00095, phải) ⇒ lan-look-back quay TRÁI thật; chân khép về thế
  // đứng trong pha nhả. Khác bản A0 từ f324 (lan, bóng lan).
  // Lượt 1: điểm tì giữa thân bàn (y cục bộ 199,05 thay 207,05). Dữ liệu cảnh: Lan chạy tới x=530 (thay 560) — ở 560
  // hông/thân chồng mặt bàn f268–335 và đùi/cẳng chân/bàn chân chồng chân bàn f281–302 (bodyPropOverlaps); ở 530 sạch.
  // Đẩy bắt đầu f263 (thay f268), handover x 670,00095. Khác bản trước ở f187–459 (lan), f263–322 (bàn).
  // P1: bật outlineCollider cho crate-1 ⇒ bàn trượt 150 px chạm khít gốc cây x=1150 (xóa khe 10 px), handover x 680.
  // P4: hợp nhất thế giới Rapier cho lantern-fall (outlineCollider) & ragdoll 15 đốt của Tam ⇒ xóa xuyên lồng 73,4 px qua thân/cẳng chân Tam.
  // U3–U4: thay `** 1.5` bằng `s * Math.sqrt(s)` chuẩn IEEE-754, nghiêng tiếp tuyến bóng cầu cong, bóng ragdoll toàn thân & đạo cụ
  // (chọn mặt đỡ theo độ cao trung bình khớp xương để mũ/tay chìa qua mép bậc không kéo bóng xuống đáy hố),
  // vận tốc động năng sqrt(2K/M) chuẩn thứ nguyên px/s ⇒ Tam đạt nghỉ vật lý tại f478 (phim 502 frame).
  // L1 (khép lỗ hổng impact xuyên nhân vật phụ & đạo cụ cùng mặt phẳng): quỹ đạo cũ [560, 620], v=[-260, -120] nảy văng qua Lan (f354–369)
  // và chân bàn crate-1 (f369–378) ⇒ bị chặn bởi IMPACT_PATH_HITS_CHARACTER. Cập nhật dữ liệu lantern-fall sang [390, 650],
  // v=[160, -300], angularVel=-45: đèn va trúng Tam (IMPACT_FALL f346, nghỉ f413 trên ledge) rồi nảy qua mép bậc đáp yên dưới hố pit-floor
  // (x=-20,1, y=-80,8 tại f384), 0 px chồng lấn với Lan và crate-1; phim về đúng 480 frame.
  // Đồng bộ toàn bộ mặt đỡ cùng plane vào Stage 1 + cắt lát nhân quả firstTouchFrame cho đạo cụ thứ cấp:
  // SHA cũ 014ebea87b286d6aef00e4971ed27ad26c4d1a68aacc85c486d321d5890ebe03 → 4375e0b5e22d34021002e6f016ebe8e93d2fd420e8aa191b20378f329b20a0bc.
  // Chủ dự án chọn PA A (dàn cảnh, không đổi rig/engine): dời cả cụm va +130 px (crate-1 800→930, stump 1150..1190→1280..1320,
  // lantern-fall x 390→520, lan-run-ledge 530→660, tam-run-ledge 420→550) để Tam ngã nằm trọn trên bậc, đầu không thòng qua mép
  // (f479: đầu chìa 117,49 px → nằm trong mép 44,15 px thế giới); va f372, nghỉ f444.
  // SHA 4375e0b5… → 5254ca4fb5dc42d15db7a4e4382d9520cfb1e38e5043c640197ae23b736beabd.
  'm3-chase': '5254ca4fb5dc42d15db7a4e4382d9520cfb1e38e5043c640197ae23b736beabd',
  // Đợt tối ưu vật lý P1–P4 (dữ liệu GỐC khôi phục nguyên bản byte-for-byte từ scratch/physics-opt-demo/{setup,intents}.json,
  // setup sha256=806ff19a…, intents sha256=bc364f6e… → biên dịch lại bằng compile-intents trên HEAD):
  // P1/P2 đẩy bàn table-1 (outlineCollider + bodyPaths [0..3]) chìa mặt bàn qua bệ thấp wall-plinth (y1=24) tới sát cọc stop-wall (WALL_BLOCKED f40);
  // P3 đèn 10,5 kg va Lan (88,01 N·s, recover -121,5 px) → bàn giao mượt sang turnTo('left') → moveTo(140);
  // P4 đèn 26 kg va Tam (155,35 N·s, IMPACT_FALL f112) trong thế giới Rapier hợp nhất đạo cụ + ragdoll 15 đốt.
  // SHA đổi so với @1859c03 (SceneFrame 118bd562… → 93cec6a8…, bake 0b8b000e… → 8c5caf20…) do T4 (WALK_BLOCKED) tự hãm
  // lan-walk-forward dừng an toàn ở x=142,39 (f97) trước vùng cản obstacle:stop-wall thay vì đi tiếp tới x=140 (+ L1/U3/việc A).
  'physics-opt-demo': 'e8f58054988e6511555ebdd5940a284914d96d6bb3f29bb6494a8b08ffdfbb90',
  // Workflow vật lý thống nhất U1–U4 (khôi phục từ dữ liệu GỐC scratch/unified-workflow/{setup,intents}.json,
  // setup gốc sha256=a0bb33aa…, intents gốc sha256=effc1287… + 3 chỉnh sửa tọa độ dữ liệu tối thiểu để qua L1 overlap-oracle 0 vi phạm:
  // gap-hurdle.y1 68→60 tránh CHAR_OBSTACLE tam/foot.l 2,985 px tại f150; crate-a.x 465→480 & tam-approach-crate.toX 255→235
  // tăng khoảng cách tì tay đẩy bàn thấp scale 0,68 tránh PUSH_BODY_PROP f228–270 và BYSTANDER_CHAR_PROP f280–281):
  // Tam chạy cầu cong bridge → nhảy vượt gap-hurdle qua plaza (lướt trước bg-pillar) → đẩy dây chuyền crate-a húc pot-b lật rơi xuống
  // lower-floor nghỉ tại [740,69; -91,66] → bàn giao quay mặt nhìn Lan; song song Lan nhặt đèn 4,2 kg → quay trái → đặt tiếp tuyến lên arch-pedestal.
  // SHA đổi so với @cc5f6e0 (SceneFrame 16afbd18… → 132403f6…, bake 360b6646… → 25419e62…, 320 → 316 frame).
  'unified-workflow-demo': '8e09da9b9793ba8d62a83519b0e35a721a7073f1945136e2219a54a5e82e4854',
  // Cảnh nghiệm thu tổng hợp T1–T6 (DỰNG LẠI — file tạm /tmp/ps-t1t6-verify2/t1-t6-demo.json @a8e54c6 không còn trên đĩa;
  // dựng lại trung thực 132 frame theo đúng 4 bước ghi trong log task-2221, mô tả STATE @a8e54c6 và t1_t6_acceptance_contact_sheet.png):
  // Lan chạy gặp bàn crate-1 trên đường → tự hãm dừng an toàn (INTERRUPTED/WALK_BLOCKED f29 tại x=-438,6, 0 px chồng hình) → quay trái;
  // Tam đi gặp cột stop-post → tự hãm dừng an toàn (INTERRUPTED/WALK_BLOCKED f36 tại x=247,6) → đèn orb-1 6,5 kg va Tam (41,77 N·s,
  // recover bước bù +52,4 px) rồi đáp nghỉ yên trên sàn floor trước cuối phim (0 vi phạm auditFilmOverlaps).
  // SHA khác @a8e54c6 (SceneFrame cũ ffe8674c…, bake cũ c13f01fb… → mới a7fe23e0…, bake 5a421237…) do dữ liệu DỰNG LẠI + engine L1/F1–F5/việc A.
  't1-t6-acceptance-demo': 'eda48e2d9cc2ac544897c3858c1d502268c9eeaa7f9159f1976676e4e3fbb8f3',
};

for (const [id, want] of Object.entries(GOLDEN)) {
  test(`golden SceneFrame hash: ${id}`, () => {
    assert.equal(sceneFramesSha256(sampleAll(loadFilm(`examples/films/${id}.json`, 'assets'))), want);
  });
}
