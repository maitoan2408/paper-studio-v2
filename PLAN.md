# Paper Studio v2 — Kế hoạch dự án

> File này là nguồn sự thật duy nhất cho kế hoạch. Agent mới: đọc hết file này trước khi làm bất cứ việc gì, rồi làm đúng mốc đang mở. Không tạo file kế hoạch khác.

## 0. Mô tả ngắn (dùng cho GitHub)

**Paper Studio v2** — studio làm phim hoạt hình 2D/2.5D phong cách cắt giấy (paper-cut, multiplane, shadow-box) chạy bằng code. Kịch bản → storyboard → phim MP4 1080p, tất định, mở rộng hoàn toàn bằng dữ liệu (art pack, rig, hành động, phim là file JSON). Không dùng API tạo hình/video.

## 1. Mục tiêu

Một workflow **tái sử dụng được** để làm phim **thực sự đẹp**:

```

kịch bản → storyboard (có revision) → film.json → lấy mẫu từng frame → render Chromium/Three.js → MP4 → audit → người duyệt

```

- Thêm nhân vật, đạo cụ, hành động, cảnh, phim **bằng dữ liệu**, không viết code riêng cho từng phim.

- **Vật lý là năng lực chung của toàn cảnh.** Mục tiêu dài hạn của chủ dự án là để AI dựng được các hiện tượng vật lý cần cho phim. Nhân vật, vật thể và môi trường cùng tuân theo các quy luật đã mô hình hóa, kể cả khi nhiều hiện tượng diễn ra đồng thời hoặc nối tiếp nhau. Mỗi đợt phải nêu rõ quy luật nào đã kiểm chứng, trong điều kiện nào và phần nào còn mở.

- Cùng input luôn ra cùng video (tất định, tua frame ngẫu nhiên được).

- AI (nếu dùng) chỉ lập kế hoạch và gọi các bộ thực thi đã kiểm tra; không sinh code chạy lúc render.

**Không làm:** 3D đầy đủ, gọi API tạo ảnh/video trả phí, chỉnh tay từng frame, phim dài trước khi workflow ổn.

## 2. Bài học từ repo cũ (đọc kỹ — lý do có repo mới)

Repo cũ: `maitoan2408/ai-animation-studio-research-content`, nhánh `codex/m6-unified-integration-20261118`, commit tham chiếu `006d629`.

| Chuyện đã xảy ra | Nguyên nhân gốc | Quy tắc cho repo mới |

| --- | --- | --- |

| 8 thế hệ kế hoạch chồng nhau (P, Q, U, F, M, G, R…) | Mỗi lần thất bại lại mở tầng kế hoạch mới | Một file kế hoạch (file này). Thất bại thì sửa trong mốc đó |

| Engine chỉ làm được một kiểu cảnh "đứng cầm–đặt đồ vật" | Xây cho một cảnh rồi tổng quát hóa ngược | Ngay mốc hành động đầu tiên phải có **≥2 kiểu hành động, ≥2 nhân vật** |

| Rig có hằng số chỉnh theo 2 nhân vật (hông 258, cổ chân -35/48, độ dài xương) | Rig viết trong code | **Rig là dữ liệu** trong art pack; code không có số đo cơ thể |

| Nhiều vòng sửa code cho lỗi nhìn thấy (khuỷu lộ đường cắt, tay dài, bàn tay xòe) | Lỗi nằm ở **art**, không ở solver | **Art trước, motion sau.** Chủ dự án duyệt art pack trước khi làm chuyển động |

| Lớp vá chồng lớp vá (performance layer, arm projection, arm depth, joint caps) | Sửa triệu chứng | Sửa nguyên nhân; một tính năng = một module có hợp đồng rõ |

| Studio và engine phim là hai nửa rời, Studio không render được | Hai pipeline song song | **Một pipeline**: Studio biên dịch ra `film.json`, engine render nó |

| Test xanh nhưng phim xấu; một lỗi giật tay chỉ bị bắt khi render thật | QA đo khung chữ nhật, test thiếu ràng buộc liên tục | QA đo đúng hình (hình đã xoay/alpha), test liên tục (tốc độ xoay/di chuyển) ngay trong unit test |

| Dàn cảnh phim phải mò bằng script mỗi lần đổi tỷ lệ | Ràng buộc chỉ biết khi chạy | Validator báo **sớm và rõ** (tầm với, chỗ cho tay nghỉ) kèm gợi ý |

| 1,2 GB evidence trong Git | Commit video/log | Không commit media; video lấy từ CI artifact |

## 3. Nguyên tắc bắt buộc

1. **Mọi thứ cụ thể là dữ liệu.** Không `if (character === 'an')`, không điều kiện riêng cho cốc/đèn, không số frame cụ thể trong code. Tìm thấy tên nhân vật/đạo cụ trong `src/` là lỗi.

2. **Tất định.** Hàm lấy mẫu `frame → SceneFrame` thuần; không đồng hồ, không trạng thái tích lũy. Input, art, bake đều có SHA-256.
   Ba mức tất định (chủ dự án chốt sau M0):
   1. **Hash SceneFrame** (dữ liệu frame) phải giống hệt trên **mọi máy** — bắt buộc; kiểm bằng test golden trong `npm test` (CI chạy trên máy khác).
   2. **Pixel giống hệt từng byte** trong cùng môi trường render đã cố định phiên bản (Chromium, ffmpeg, three). **CI là môi trường chuẩn** cho video chính thức.
   3. **Khác máy:** chỉ yêu cầu PSNR ≥ ngưỡng trong `config/audit.json`.

3. **Dừng khi sai (fail closed).** Dữ liệu sai, không với tới, hash sai, bake cũ → lỗi có mã (`CODE: chi tiết`). Không fallback âm thầm.

4. **Không che lỗi.** Không nới ngưỡng, không xóa/skip test để có màu xanh.

5. **Tính năng phải chạy trên ≥2 nhân vật và ≥2 biến thể** (tay trái/phải, đạo cụ khác, thời lượng khác) trước khi gọi là xong.

6. **Trạng thái trung thực:** `PASS_TECHNICAL`, `ART_REWORK_REQUIRED`, `READY_FOR_USER_REVIEW`, `ACCEPTED` (chỉ chủ dự án đặt), `BLOCKED`, `NOT_RUN`. Test xanh mà phim xấu hơn = FAIL.

7. **Bảo mật.** Không chạy HTML/JS do người dùng/model tạo. Validate ở biên vào và trước render. Không key trong repo/log.

8. **Git.** Nhánh feature + PR nháp; commit nhỏ có giải thích; không force-push, không tự merge, không commit media lớn.

9. **Cách làm việc với chủ dự án:** yêu cầu mơ hồ → hỏi lại và đưa thiết kế ngắn để duyệt **trước** khi code; chia task nhỏ, nêu file sửa và cách kiểm tra; code ít nhất có thể; chỉ nói "xong" sau khi chạy kiểm tra thật; báo cáo sau mỗi bước kèm ảnh/video thật trong chat.

10. **Nghiệm thu hai lớp.** Validator và test chặn lỗi kỹ thuật (ngưỡng an toàn là dữ liệu trong rig, vd. `maxDegPerFrame` theo xương). Chất lượng chuyển động và hình ảnh do chủ dự án duyệt trên video thật (1× và 0.5×). Mỗi lần xin chủ dự án duyệt, gửi kèm ảnh hoặc video của đúng bản cần duyệt ngay trong báo cáo, ghi rõ cảnh và điểm cần xem. Không dùng một ngưỡng số thay cho đánh giá hình ảnh; không nới ngưỡng an toàn để qua kiểm tra. Chạy được trên dữ liệu mới **không** đồng nghĩa với đạt nếu hình ảnh còn lỗi.

## 4. Kiến trúc

```
src/
  schema/   Hợp đồng dữ liệu + validator (zod): art pack, rig, action, film, storyboard
  rig/      Ráp con rối từ rig data + pose → sprites (thuần)
  motion/   Lấy mẫu action clip theo frame → pose; ghép nhiều clip; IK 2 xương; đi bộ / quay tại chỗ;
            đạo cụ cầm/đặt/trao; bộ giải điểm tương tác (M2)
  physics/  Bake Rapier tất định cho đạo cụ rơi/đặt; xác minh SHA. Là một TRẠNG THÁI của đạo cụ trong
            pipeline tương tác (nằm yên → cầm → thả → mô phỏng → nằm yên), không phải hệ thống song song (M3)
  scene/    film + frame → SceneFrame (sprites, camera, markers)
  qa/       Kiểm từng frame: tiếp xúc, chân chạm sàn, liên tục, chồng lấn theo hình đã xoay
  render/   Renderer Three.js trong Chromium, server tin cậy, encoder MP4 (+ track audio có SHA từ M4),
            tự kiểm renderer
  audit/    Audit độc lập sau render (decode toàn bộ, hash, nguồn, QA lại; audio từ M4)
  studio/   Kịch bản → storyboard → revision → compile ra film.json; job queue; HTTP/UI.
            Gồm capability catalog + compiler dàn cảnh + audio (M4); Script Interpreter + Director Core (M5).
            Ranh giới: Script Interpreter (luật hôm nay; có thể AI sau này) chỉ xuất StoryIntent — dữ liệu có
            schema, validate, SHA, lưu thành revision → Director Core tất định → storyboard → compiler → film.json.
            Không phần nào sinh code chạy lúc render; phần không tất định (nếu có AI) dừng trước revision.

assets/<pack>/   Art pack có version: SVG + manifest.json + rig.json (+ actions/*.json)
examples/films/  Phim mẫu (JSON)
config/          Ngưỡng audit (dữ liệu)
docs/            ARCHITECTURE.md, STATE.json (trạng thái)
PLAN.md          Kế hoạch duy nhất (ở thư mục gốc)
```

### Hợp đồng dữ liệu (phác thảo — chốt chi tiết ở M0)

- **Art pack** `assets/<pack>/manifest.json`: mỗi asset có `id, file, width, height, pivot, anchors, category, sha256`.

- **Rig** `assets/<pack>/rig.json`: danh sách xương (`id, parent, asset, joint anchor`), độ dài lấy từ anchor art, giới hạn góc khớp, tư thế nghỉ (góc khớp, không phải tọa độ tuyệt đối), các anchor tiếp xúc (`grip`, `sole`). Nhiều nhân vật dùng chung một kiểu rig khác số đo.

- **Action clip** `assets/<pack>/actions/*.json` hoặc trong phim: kênh khớp theo keyframe (góc/vị trí, easing có tên), sự kiện (`grip`, `release`, `contact`), tiền điều kiện (cần đạo cụ có anchor `grip`, cần tay…). Ví dụ: `idle-breath`, `turn-head`, `wave`, `pick-up`, `place`, `walk-cycle`.

- **Film** `examples/films/<id>.json`: art pack, nhân vật (vị trí, hướng), đạo cụ, nền (lớp parallax), camera keys, timeline các clip theo nhân vật, công thức vật lý cho mỗi lần thả.

- **Storyboard** (Studio): cảnh, lời thoại, hành động mức cao → compiler sinh `film.json`.

## 5. Mang sang từ repo cũ (chỉ phần đã chứng minh, kèm test)

Tham chiếu tại commit `006d629` của repo cũ (`production/` = engine, `src/` = Studio).

| Mang sang | Nguồn | Ghi chú |

| --- | --- | --- |

| Renderer Three.js + readiness/seek protocol | `production/src/render/browser.ts`, `server.ts` | Giữ kiểm hash/decode texture, cảnh báo lỗi trước khi sẵn sàng |

| Encoder + so state trình duyệt với state tính trước | `production/src/render/render-native.ts` | Giữ ffprobe, decode toàn bộ, tua ngẫu nhiên khớp pixel |

| Tự kiểm renderer | `production/src/render/check-renderer.ts` | 6 lỗi texture + tua theo mọi thứ tự |

| Texture cache có hash | `production/src/art/textures.ts`, `pack.ts` | |

| Bake Rapier tất định + xác minh | `production/src/physics/general-drop.ts`, `engines.ts`, `contract.json` | Giữ re-simulate để chống bake giả |

| Audit độc lập | `production/src/qa/audit-films.ts` | Viết lại theo schema mới, giữ các kiểm tra |

| Đo chồng lấn theo hình đã xoay | `orientedCoverage` trong `production/src/scene/geometry.ts` | |

| Quy tắc bàn tay khi thả (nắm → thả lỏng, xoay ≤ 22,5°/frame) | `production/src/motion/hand-release.ts` | Dạng dữ liệu trong action `release` |

| Studio: store revision bất biến, job queue, export/import, HTTP an toàn | `src/store.ts`, `src/application.ts`, `src/domain.ts`, `src/server.ts` | Renderer nối qua `RenderFunction` |

| Art `lantern-v2` (khớp tròn, tay 85%, `hand-half`) | `production/assets/lantern-v2/` | Chỉ làm điểm xuất phát cho art pack mới |

**Ghi chú (chủ dự án duyệt D1, 2026-11-21):** chưa có quyền đọc repo cũ. Renderer, check-renderer và audit **đã viết mới** ở M0. Vật lý (M3) và store/queue của Studio (M4) cũng **viết mới** theo hợp đồng của repo này. Nếu sau này có quyền, đối chiếu để bổ sung kiểm tra còn thiếu — không mang sang nguyên trạng.

**Không mang sang:** `performance-layer`, `arm-projection`, `arm-depth`, `joint-caps`, thuật toán tìm tư thế nghỉ, `cutoutStance`, mọi script/tài liệu theo giai đoạn cũ.

## 6. Các mốc

Mỗi mốc: code + test + **render thật** + ảnh/video trong chat + chủ dự án duyệt. Không sang mốc sau khi chưa `ACCEPTED`.

**Lượt chạy nghiệm thu (bắt buộc trước khi xin nghiệm thu mỗi mốc):** verify, check:renderer, render + audit **toàn bộ phim mẫu** trên CI, tại đúng commit bàn giao (code + dữ liệu). Ghi commit và link CI vào `docs/STATE.json`. Nghiệm thu kỹ thuật (lượt chạy này) và nghiệm thu thị giác (chủ dự án xem video) là hai bước riêng (nguyên tắc 10).

**Thứ tự thực hiện** (chủ dự án quyết định sau Demo slice, 2026-11-20): M0 → Demo slice → **M2** → M1 → M3 → M4 → M5 → M6. Art mới (M1) làm sau M2; trong M2 tiếp tục dùng art tạm của demo.

### M0 — Khung repo

- Cấu trúc thư mục, TypeScript strict, zod, CI (`verify` + `render`), lệnh `npm run render/audit/check:renderer`.

- Mang sang renderer, texture, check-renderer kèm test; render một cảnh tĩnh từ art pack mẫu.

- Chốt schema art pack, rig, action, film (tài liệu + validator + test âm tính).

- **Đạt khi:** CI xanh; render ra MP4 1080p24 một cảnh tĩnh; check-renderer PASS.

### Demo slice — workflow xuyên suốt (ngay sau M0, trước M1)

Mục đích: cho chủ dự án thấy sớm nhất toàn bộ đường đi **dữ liệu → MP4**. Chất lượng hình và phong cách **chưa** là mục tiêu; sẽ tinh chỉnh ở các mốc sau.

- 2 nhân vật đơn giản (art thô, khớp tròn), cùng một kiểu rig nhưng khác số đo; rig là dữ liệu (`rig.json`).
- 3 action clip dữ liệu (schema action v0): `idle-breath`, `wave` (một nhân vật vẫy tay trái, nhân vật kia tay phải), `turn-head` (đổi variant đầu + xoay).
- Ráp con rối thuần (`src/rig`: góc khớp → sprite, FK) và lấy mẫu clip theo frame (`src/motion`). Chưa làm: IK, đi bộ, cầm/thả, vật lý, Studio.
- 1 phim mẫu 8–10 giây, 2 nhân vật, nền nhiều lớp, camera di chuyển nhẹ.
- Render MP4 thật + audit; gửi chủ dự án bản 1× và 0.5×.
- Giữ nguyên §3 (dữ liệu, tất định, fail closed, có test). **Ngoại lệ ghi rõ:** art của demo là art tạm, không qua bước "art trước motion"; không dùng nó làm art pack của M1.
- **Đạt khi:** CI xanh; MP4 1080p24 dài 8–10 giây; audit PASS; chủ dự án đã xem video. Sau đó chủ dự án chọn phần làm kỹ tiếp theo (art, hành động, vật lý, Studio…); thứ tự M1–M6 có thể đổi theo quyết định đó và được cập nhật ngay trong file này.

### M1 — Art pack + rig dữ liệu (art trước motion; ưu tiên chất lượng hình ảnh)

- **Tạo hình Cây khế** dùng pack riêng `cay-khe` cho người em, vợ người em, người anh, vợ người anh và hình chim thần. Bảng mẫu sáng tác đặt tại `sheets/`. Giữ dàn nhân vật trước đây cho các phim kiểm thử hồi quy, tách bảng mẫu cũ vào `examples/regression/sheets/`.

Làm sau khi M2 `ACCEPTED`.

- Mỗi asset có nguồn gốc gắn với id và SHA-256 trong `provenance.json`. Credits chỉ ghi asset đã vẽ, chặn phát hành nếu quyền sử dụng chưa xác minh.
- Clip cần ít nhất một nhân vật và một bên đáp ứng toàn bộ yêu cầu. Kiểm lại đúng nhân vật và tay được gán trong phim.
- `views` định nghĩa biến thể và thứ tự lớp. `nearSide` theo dấu hướng nhìn, kênh `layer` ghi đè theo xương. Giữ góc nhìn cuối sau clip, dùng `gait.view` khi di chuyển và khóa góc khi ngã. Kiểm trượt chân, nhảy đạo cụ và tốc độ khớp khi chuyển góc.
- `reachPosture` chọn mức chùng gối và nghiêng thân khả thi theo thứ tự dữ liệu. Kiểm hai người, hai khoảng cách và hai đạo cụ, bàn chân trụ và khoảng hở giày.
- Kiểm chứng trên hai phim M2 đổi skin, ba phim chuyển góc, cầm đồ và với thấp, bóng tiếp xúc, cầu nối Rig Craft theo từng rig và nhân vật thứ ba chỉ dùng dữ liệu. Giữ nguyên phim M2 gốc.
- Rig Craft xuất một pack cho mỗi nhóm rig tương thích và pack chung cho nền, đạo cụ. Preview Three r172 của skill chỉ để dựng mẫu. Nghiệm thu bằng render và audit của engine Three 0.187.
- **M1a — Art (chủ dự án duyệt TRƯỚC khi hoàn thiện motion trên art mới):** 2 nhân vật khác tỷ lệ (vd. thấp đậm, cao gầy); khớp tròn chồng mép, không lộ đường cắt ở mọi góc trong giới hạn khớp; đầu và thân 3 hướng (thẳng, 3/4, nghiêng); bàn tay 4 dạng (nắm, thả lỏng, mở, chỉ); anchor bê đồ/tương tác do art quyết định; bóng đổ gộp cho cả nhân vật (renderer). Model sheet + sheet tư thế cực hạn render tự động.
- **M1b — Rig:** `rig.json` (xương, giới hạn khớp, tư thế nghỉ theo góc, không số đo trong code); xương cúi người (eo/hông) và chuỗi IK cho phép cúi khi với thấp nếu E0 (M2) chứng minh cần; đổi hướng/variant thân theo hướng nhìn và hành động bằng dữ liệu.
- **M1c — Regression:** chạy lại TOÀN BỘ hành động M2 (đi bộ, quay tại chỗ, cầm, đặt, trao, vẫy, thở, quay đầu) trên art mới với ≥2 nhân vật khác tỷ lệ + nhân vật thứ 3 chỉ bằng dữ liệu. Không sửa engine riêng cho nhân vật nào.
- **Đạt khi:**
  - Kỹ thuật: lượt chạy nghiệm thu PASS; test: nhân vật thứ 3 chỉ bằng dữ liệu đứng đúng sàn, không lỗi IK.
  - Thị giác (chủ dự án duyệt model sheet và video thật 1×/0.5×): khớp nối không lộ, tỷ lệ cơ thể, che khuất đúng, tư thế cầm/bê đồ tự nhiên (không vắt tay qua thân), đặt đồ ở khoảng cách tự nhiên, chuyển động tự nhiên.
  - Các lỗi chuyển từ M2 (tay vắt qua thân, đặt đồ sát chân, chưa có bóng nhân vật, thân nhìn thẳng khi đi ngang) được giải quyết hoặc chủ dự án chấp nhận rõ ràng.
  - Chạy được trên nhân vật mới KHÔNG đủ nếu hình ảnh còn lỗi.

### M2 — Hành động là dữ liệu

Phạm vi chủ dự án duyệt (2026-11-20, lựa chọn B — vẫn dùng art tạm của demo, chưa làm art mới):

- Đi bộ: bàn chân khóa sàn, không trượt; hướng nhìn theo hướng đi, kể cả khi đổi hướng (lật như tờ giấy).
- Cầm và đặt đồ vật lên bàn/sàn (chưa có vật lý rơi); 2 nhân vật trao đồ cho nhau. Khi cả hai cùng nắm, đồ đi theo tay nắm gần nhất (người nhận) — quy tắc rõ ràng, tất định.
- Chỉnh từ buổi duyệt demo: camera gần hơn; `wave` gập khuỷu/cổ tay; `turn-head` bớt nhảy hình (bóp ngang `squashX`); `idle-breath` rõ hơn.
- Chân art tạm cắt thành đùi/ống chân/bàn chân; IK 2 xương; ngưỡng xoay thống nhất: mỗi xương có `maxDegPerFrame` trong `rig.json`.
- Giới hạn chấp nhận cho vòng này: thân nhìn thẳng khi đi ngang.

- **Đạt khi:** phim chính 15–20 giây đủ các hành động trên + 1 phim ngắn 8–10 giây dàn cảnh khác hẳn (đổi vai, tay kia, đạo cụ kia, đi chiều ngược lại) + test biến thể (≥2 nhân vật, cả 2 tay, 2 đạo cụ, 2 quãng/chiều đi); cả 2 phim render + audit PASS trên CI; chủ dự án duyệt video 1× và 0.5×. Mục tiêu "nhiều phim mẫu khác nhau" chuyển sang M6.

**Vòng đóng M2** (chủ dự án duyệt 2026-11-21; dùng art tạm; thứ tự E0 → E1 → E4 → E2 → E3 → E5):

- **E0 — Kiểm chứng nguyên nhân trước khi chuyển lỗi sang M1:** (Q1) tay vắt qua thân khi bê đồ — quét có hệ thống điểm bê trong khung art thân × hai chiều gập khuỷu, đo có nghiệm nào không vắt qua thân, giữ đồ trên sàn, trong giới hạn khớp không; (Q2) đặt đồ sát chân — đo tầm với xuống thấp nhất của rig hiện tại so với độ cao cần cho khoảng cách đặt tự nhiên. Có nghiệm → sửa trong M2; không có → ghi nguyên nhân bằng số liệu và chuyển sang M1.
- **E1 — Bộ giải điểm tương tác tổng quát** (không công thức riêng cho cảnh nào): điểm tương tác khai báo bằng neo (anchor thân/contact nhân vật, anchor đạo cụ, có trọng số) + ràng buộc. Bộ giải phải kiểm: mọi chuỗi tay tham gia với tới được; **tính khả thi IK đầy đủ** (nghiệm tồn tại, trong **giới hạn khớp**, đúng **hướng gập** của rig); khoảng hở của đồ cầm tay với mặt đỡ. Điểm được xác định **tại frame tiếp xúc** (frame sự kiện grip/release/contact), dựa trên tư thế nhân vật ở chính frame đó (đã tính đi bộ/quay), không mặc định lấy đầu clip; sau đó giữ cố định trong thế giới. Không khả thi → `IK_UNREACHABLE`/`ACTION_LIMIT_EXCEEDED` kèm frame, khoảng thiếu và gợi ý dời nhân vật.
- **E2 — Timing nâng/đặt đồ tự nhiên:** chỉnh dữ liệu clip (thời lượng, ease); nghiệm thu bằng ảnh từng giai đoạn + video 1×/0.5×, không thay bằng ngưỡng tốc độ.
- **E3 — Thông báo thiếu thời lượng:** `WALK_TOO_SHORT` và lỗi vượt tốc độ do quá ngắn phải nêu số frame tối thiểu (tính từ `gait` và ngưỡng xương).
- **E4 — Quay người tại chỗ** là hành động tổng quát: mục locomotion `turn` (`face: left|right` hoặc tương đối `face: {character}|{prop}`, tính tại frame bắt đầu), dùng chung cơ chế lật với `walk`, bàn chân giữ khóa sàn, không chồng `walk` cùng nhân vật.
- **E5 — Render lại** 2 phim (quay tại chỗ thay cho bước đi chỉ để quay; điểm gặp qua bộ giải E1), lượt chạy nghiệm thu, gửi video.
- **Đạt khi (bổ sung cho tiêu chí trên):** bài kiểm tổng quát hoá E1 — **dời vị trí, đổi scale nhân vật, đổi đạo cụ** mà phim vẫn hợp lệ không sửa tọa độ; điểm tương tác đúng tại frame tiếp xúc khi nhân vật đang di chuyển; quay tại chỗ có test trên 2 nhân vật, cả hai cách chỉ hướng; kết luận E0 có số liệu; lượt chạy nghiệm thu PASS; chủ dự án duyệt video.

### M3 — Vật lý đạo cụ

- Một pipeline tương tác thống nhất: vật lý là một trạng thái mới của đạo cụ trong `src/motion/props.ts` (nằm yên → cầm → thả → mô phỏng → nằm yên). Không hệ thống song song.
- Tại frame thả: vị trí, vận tốc và góc liên tục với tay. Va chạm với mặt đỡ và đạo cụ khác. Bake Rapier tất định có SHA; audit mô phỏng lại để phát hiện bake giả/cũ.
- Validator báo sớm khi không có chỗ rơi, rơi trúng nhân vật, hoặc dàn cảnh không với tới/không chừa chỗ cho tay.
- **Đạt khi:** ≥2 đạo cụ khác hình, 2 tay, 2 thời điểm thả, 2 kiểu tiếp đất (bàn, sàn); kiểm liên tục tại frame thả; bake giả bị phát hiện; hash bake trùng giữa CI và máy tại chỗ; lượt chạy nghiệm thu PASS; chủ dự án duyệt video.

**Tiến độ ngày 2026-11-24.** Chủ dự án ưu tiên vật lý đạo cụ trong khi mốc mở chính thức là M1. Việc 1 đạt kiểm tra kỹ thuật tại `77d522f` cho hộp trên mặt ngang ở 24 fps, 8 bước con/frame. Điểm chịu xung lực và vận tốc tại chính điểm đó xác định trạng thái đỡ cuối bước. Hai ca nảy vi mô ở f187 được ghi bay trong một frame. Tại `181a08a`, hai cảnh việc 2 đạt các kiểm tra bàn/sàn và có clip để chủ dự án xem. Tại `2e26726`, Codex xác nhận cả hai điều kiện kỹ thuật của việc 2 đạt. Việc 3 cần xét khả năng va chạm tiếp theo trước khi kết luận một vật chắc chắn hụt; clip bàn/sàn chờ chủ dự án duyệt riêng. Bằng chứng kiểm tra và giới hạn nằm trong `docs/STATE.json`.

| Thứ tự | Công việc và file dự kiến | Phép kiểm trước khi giao bước kế tiếp |
| --- | --- | --- |
| 1 | Đã kiểm khóa nghỉ khi trượt và phân loại đỡ theo đúng điểm manifold chịu xung lực. `src/physics/drop.ts`, `drop.test.ts`, `drop-fixtures.ts` cùng thư mục. | Trên mặt ngang không ma sát, vật đang trượt tới mép phải rơi tiếp. Trên mặt đủ dài vật tiếp tục trượt tới hết phim. Cú nảy ở bước 8/8 phải ghi được va chạm và vận tốc tách khỏi mặt. Biến thể `bounce-late` có friction 1.5 và mặt y = −20 phải ghi f182 có va chạm rồi bật lên, f183 bay tự do. Giữ 5 golden, ngưỡng QA và các quỹ đạo đối chứng. |
| 2 | Hai cảnh thả với hai nhân vật, hai tay, hai thời điểm và hai đạo cụ khác hình collider, một đáp lên bàn, một xuống sàn. Dữ liệu trong `examples/films/`, hình va chạm trong `src/schema/film.ts` và `src/physics/drop.ts`. | Kiểm liên tục tại R−1/R, mặt thực sự đỡ, lần chạm và tư thế nghỉ. Đã render/audit cả hai. Đã tái hiện tam giác art 1,125 px² trả mã PHYSICS_COLLIDER và kiểm cận đạn đạo quanh khối tâm của hull lệch tâm (báo hụt f173). Chủ dự án duyệt động tác buông và thu tay qua clip 1×/0,5×. |
| 3 | Cho các đạo cụ và mặt đỡ liên quan vào cùng thế giới Rapier theo thời gian phim. `src/physics/drop.ts`, `src/motion/props.ts`, `src/schema/film.ts`. | Cảnh hai vật va nhau làm đổi vận tốc của cả hai, đối chứng thả lệch nhau. Vật đã nghỉ có thể chuyển động lại khi bị tác động. Tua ngẫu nhiên và thứ tự khai báo tương đương cho cùng kết quả.  Hậu kiểm `a438f61`: cặp va/né, tua và đảo khai báo đạt. Hai lỗi phụ thuộc pose và mặt đỡ cuối đạt tại `0cad0a0`; có đối chứng ba vật mất tựa f377 và cận hụt sau va mặt tĩnh. Tại `806b85e`, hậu kiểm thu hồi world dở dang và truy vấn sau lỗi đạt. Việc 3 đạt kỹ thuật trong phạm vi đã kiểm; bắt đầu việc 4. Duyệt thị giác vẫn chờ chủ dự án. |
| 4 | Ghi bake có SHA-256 và kiểm nguồn đầu vào, phiên bản engine, cấu hình, quỹ đạo. `src/physics/`, `src/render/{render,types}.ts`, `src/audit/audit.ts`. | Audit mô phỏng lại từ đầu. Bắt bake cũ và bake sửa pose rồi tính lại SHA. Đối chiếu SHA của bake CI với máy cục bộ, kèm hash SceneFrame riêng. Hậu kiểm `3ce544e`: bắt pose sửa rồi băm lại, bốn SHA bake khớp CI. Hậu kiểm `c656f25` đạt cả hai phép kiểm bổ sung. Bake v2 định danh rig và toàn bộ action đã nạp, audit báo đúng lỗi khi gốc JSON sai kiểu. Bốn SHA bake v2 khớp CI. Chuyển sang việc 5. |
| 5 | Kiểm vật rơi trúng nhân vật trước render theo hình va chạm, tư thế và thời điểm. `src/schema/film.ts`, `src/motion/character.ts`, `src/physics/`. | **PASS_TECHNICAL** tại `d14d491`. Kiểm theo bước con qua `loadFilm`: giữ va trước khi đáp, bỏ khoảng đã được đỡ liên tục và kiểm lại ngay khi vật mất đỡ, kể cả một bước con hở giữa hai frame có đỡ. Đối chứng chậu lật ở f206 đạt tại 24 fps và 8 bước con/frame. Hồi quy hull, góc qua vòng, đèn quay lại trúng người buông đều đạt. `npm run validate` báo đúng hai vùng chân Tam ở f164 trên mỗi phim có cú thả chậu, mã thoát 0. Bằng chứng hậu kiểm trong STATE. Chủ dự án duyệt hình ảnh riêng. |
| 6 | Nhặt lại sau khi vật đã nghỉ, bê và đặt xuống. **PASS_TECHNICAL** tại `62a869b`. | Tam nhặt chậu, Lan nhặt đèn. Trên kệ ngắn, đáy khung chậu tiếp xúc đúng mép ở f675, khi buông f676 và ở f743. Ca kệ rộng giữ đúng tiếp xúc. Độ phủ ≤ 0,5 px bị chặn tại lần đặt. Chủ dự án duyệt video, gồm khoảng hở nhìn thấy do lề SVG và tư thế chậu chìa khỏi kệ. |

#### Đề xuất mở rộng M3 — Nhân vật tương tác với thế giới vật lý

**Cảnh kiểm chứng đầu tiên cho chuỗi hành động.** Ví dụ, người dựng ra lệnh “Lan chạy qua cầu, nhảy qua khe, nhặt thùng rồi đặt lên kệ”. Engine chọn bước, điểm tựa và thời điểm chuyển động từ hình học cảnh, khả năng của rig và trạng thái vật. Khi đổi độ cong cầu, chiều rộng khe hoặc khối lượng thùng, cùng ý định phải tạo ra hành vi thích ứng hoặc báo cụ thể vì sao không thực hiện được. Đây là phạm vi đề xuất trên nền M3, chờ chủ dự án giao từng đợt. M1 vẫn là mốc mở chính thức.

**Tiêu chí tổng quát hóa.** Sáu đợt dưới đây là bước đầu của mục tiêu vật lý toàn cảnh ở §1. Mỗi prompt triển khai cần gọi tên cơ chế dùng chung, thay đổi điều kiện đầu vào và kiểm cơ chế đó trong một tình huống khác. Chẳng hạn, cùng phép xác định điểm tựa phải giải thích được cả bàn chân trên cầu và chiếc thùng trên mặt nghiêng. Khi lập kế hoạch cho hiện tượng mới, ghi rõ cơ chế nào dùng lại được và mô hình nào cần bổ sung.

**Phạm vi đầu tiên.** Phim cắt giấy 2,5D, vật rắn và tiếp xúc trong một mặt phẳng vật lý. Phân định các mặt phẳng tương tác bằng dữ liệu khi cảnh cần chiều sâu. Hai hình chồng nhau trên màn ảnh có thể thuộc hai mặt phẳng khác nhau. Mô phỏng chuyển động theo chiều sâu tự do, cầu biến dạng, bàn tay có từng đốt ngón và vật mềm là những bài toán riêng. Đợt cầu đầu tiên dùng cầu cong cứng.

**Căn cứ thiết kế**

- Trong code ở `ac08a76`, `src/motion/walk.ts` sinh bước và pha chân từ lịch đi. `src/schema/film.ts` khai báo mặt đỡ ngang bằng x0, x1 và y. `src/physics/drop.ts` đã dùng Rapier 2D 0.21.0, 8 bước con/frame và lưu dấu tiếp xúc. Giữ lại chân trụ, IK, hệ mét/px, bộ render và đối chứng đã có. Chậu ở mép kệ cho thấy hình học đúng mà lề trong suốt của SVG vẫn làm hình ảnh hở. Cần điểm đế giày, vùng cầm và đường bao chịu lực khớp hình nhìn thấy.
- Rapier có truy vấn quét hình và pháp tuyến để tìm mặt dưới chân, cùng cơ chế xử lý dốc. Bộ điều khiển hình va chạm giải quyết việc di chuyển qua môi trường. Việc chọn chân trụ, bước tiếp theo và dáng người là trách nhiệm của bộ điều khiển nhân vật. [Rapier controllers](https://rapier.rs/docs/user_guides/javascript/character_controller/) · [Scene queries](https://rapier.rs/docs/user_guides/javascript/scene_queries/)
- Coros và cộng sự kết hợp điều khiển tư thế, chọn điểm đặt chân và điều chỉnh theo vận tốc để nhân vật giữ thăng bằng. Với phim giấy, đề xuất bắt đầu từ tiếp xúc chân đáng tin cậy, sau đó bổ sung giới hạn lực và bước lấy thăng bằng. [Generalized Biped Walking Control](https://www.cs.ubc.ca/~van/papers/2010-TOG-gbwc/index.html)
- Nghiên cứu về cầm vật cho thấy cần phối hợp tư thế tay với tương tác cơ học. Đề xuất dùng anchor để chọn tư thế và ràng buộc có giới hạn lực để vật chịu tải, va và tuột. Rapier có khớp cố định và khớp quay 2D; cần đo lực hoặc sai số trên bản đang ghim để quyết định điều kiện nhả. [Physically Based Grasping Control from Example](https://graphics.cs.cmu.edu/nsp/papers/SCA05.pdf) · [Rapier joints](https://rapier.rs/docs/user_guides/javascript/joints/)

**Luồng xử lý đề xuất.** AI hoặc công cụ dựng tạo ý định có kiểu dữ liệu, gồm người, hành động, đích, tốc độ mong muốn và điều kiện thành công. Bộ lập chuyển động kiểm đường đi, tầm với và khả năng trước khi chọn điểm đặt chân/tay. Bộ điều khiển ở bước thời gian cố định đọc tiếp xúc, gửi mục tiêu hoặc lực có giới hạn vào Rapier. Rig lấy tư thế đã giải để vẽ. Mỗi thân chỉ có một nơi quyết định vị trí và vận tốc trong một bước. Khi đổi giữa điều khiển chủ động và vật lý tự do, chuyển cả vận tốc dài lẫn vận tốc góc. Trình tự trong một bước là đọc trạng thái trước bước → đặt lệnh điều khiển → bước mô phỏng → ghi kết quả tiếp xúc và pose; tránh vòng phụ thuộc tay ↔ vật. Phim dùng hành vi mới phải khai báo rõ. Phim cũ tiếp tục qua hợp đồng cũ, kể cả lỗi chặn đạo cụ bay trúng người.

| Đợt | Sản phẩm có thể xem | Phép thử quyết định |
| --- | --- | --- |
| 1. Địa hình và đi qua cầu | Một đường gấp khúc trong hệ thế giới mô tả mặt cầu; cùng dữ liệu tạo hình mặt sàn tham chiếu, truy vấn điểm/pháp tuyến và collider. Trên địa hình mới, lập bước theo chiều dài mặt, khóa chân trụ tại điểm đã đặt, giải hông và đầu gối trong tầm với. | Tam và Lan đi hai chiều trên hai độ cong. Đổi độ cong hoặc tỉ lệ nhân vật mà không sửa tay chân theo frame. Kiểm đỉnh, mối nối, mép, khe hở và đoạn quá dốc. Đạo cụ thả thử chạm cùng mặt. |
| 2. Đi → chạy → dừng | Tốc độ mong muốn điều khiển nhịp và độ dài sải, pha chống, pha bay, độ nghiêng thân và tay vung đối bên. Giới hạn tăng tốc và lực bám lấy từ dữ liệu. | Cùng quãng đường ở hai tốc độ; vệt chân trụ đứng tại chỗ trên nền bám tốt, chạy có pha hai chân rời đất, giảm tốc có quãng hãm. Đổi hướng, đổi ma sát và thử tốc độ vượt khả năng. |
| 3. Nhảy và đáp | Chọn chỗ giậm và vùng đáp từ hình nhân vật, vận tốc, trọng lực và giới hạn giậm. Từ lúc rời chân tới lần chạm đầu, thân đi theo quỹ đạo bay. Quét thể tích để phát hiện trần, mép và vật chắn. | Hai độ rộng khe, hai cao độ đáp. Khe vừa sức đáp được, khe quá rộng báo trước khi giậm nếu đích bắt buộc. Có clip chạm mép, mất trụ và rơi dù chân kia còn gần mặt sàn. Đối chiếu thời gian bay/đỉnh với bài toán ném xiên đơn giản bằng đơn vị mét. |
| 4. Cầm, bê, trao, thả và đặt | Kế thừa anchor và kiểm tầm với. Cho đối tượng mang khối lượng, quán tính và đường bao chịu lực. Tay cầm tác động lên vật; khi vướng vật cản hoặc quá tải, người dừng, dùng hai tay nếu được phép, hoặc nhả theo hợp đồng hành động. | Cùng thao tác với hộp nhẹ/nặng, hai tay khác nhau, lần trao giữa Tam và Lan, đặt lệch mép. Đo sai số tay–anchor, pose/vận tốc khi đổi chủ. So video chậu trước/sau khi dùng đường bao thực. Khi buông ở chế độ động, chậu mất tựa có thể lật. |
| 5. Đẩy, kéo, va và giữ thăng bằng | Mở rộng tương tác hai chiều. Đẩy vật nhẹ đi xa hơn vật nặng trong đối chứng cùng lực/thời gian. Phản ứng nhân vật xét điểm va, hướng, xung lực, vận tốc và khả năng đặt chân để hồi phục. Bắt đầu với thân đại diện và bước lấy thăng bằng; khi ngã chuyển sang các đoạn thân có khớp và giới hạn xoay. | Thùng bị chặn bởi tường; người cũng phải dừng. Dùng bao đệm va nhẹ/mạnh từ hai phía và ca lướt qua ở lớp khác. Quan sát đứng vững, bước bù hoặc ngã theo tình huống. Kiểm liên tục lúc chuyển điều khiển, chống xuyên sàn và tư thế nghỉ. |
| 6. Ghép ý định thành cảnh | Cho AI gọi các hành động đã có hợp đồng: đi/chạy đến, nhảy đến, cầm, mang, đặt, đẩy. Gọi cùng bộ lập chuyển động và validator như khi dựng tay. Mỗi lệnh trả trạng thái thành công, thất bại hoặc bị gián đoạn cùng nguyên nhân. | Một cảnh chạy qua cầu rồi nhảy qua khe, một cảnh nhặt thùng và mang lên kệ. Hoán đổi Tam/Lan, kích thước vật, độ cong và vị trí đích. Một biến thể bất khả thi phải dừng ở đúng hành động. So cả video với kết quả mà câu lệnh yêu cầu. |

**Hợp đồng nghiệm thu vật lý T1–T6 (chủ dự án chốt 2026-12-04):**
- **Đi/chạy gặp vật cản hoặc đạo cụ đặt trên đường (`T4`):** Khi biên dịch `moveTo`, nếu đường đi cắt `stage.obstacles` cùng mặt phẳng hoặc đạo cụ vật lý đang nghỉ trên cùng mặt đỡ và cùng lớp sâu, nhân vật tự hãm dừng an toàn trước vật (`0 px` chồng lấn đa giác `bodyParts` ở mọi frame) và trả `status: 'INTERRUPTED'`, `code: 'WALK_BLOCKED'` kèm `blockedFrame` và `blockedBy` để các bước sau nối tiếp hợp lệ. Dữ liệu `walks` thô viết tay cố đi xuyên vật cản vẫn fail closed với `WALK_OBSTRUCTED`.
- **Vật bay nhanh & phản ứng va chạm (`T2`, `T5`):** Quét va chạm `impact` chia mịn bước con theo điều kiện CFL của bề rộng collider và đối chiếu bao lồi quét liên tục với toàn bộ 15 đốt `bodyParts` của nhân vật (`0` bỏ sót hình học); vận tốc giật lùi đầu pha hồi phục $v_0 = J / (\text{bodyMassKg} \cdot \text{scale})$ liên tục tại frame chuyển trạng thái; tốc độ vượt trần phân giải mô phỏng rời rạc (`50 m/s` ở `24 fps × 8 bước con`) phải fail closed với `IMPACT_OVERSPEED`.
- **Thả rơi từ độ cao lớn (`T1`):** Khoảng dự báo tiếp xúc (`normalizedPredictionDistance`) tự mở rộng theo quãng dịch bước con $|\vec{v}|\cdot\Delta t$ để vật rơi tốc độ cao không lún quá `0,5 px` vào mặt đỡ.
- **Oracle chồng lấn đạo cụ đang cầm:** Đạo cụ đang cầm nay được kiểm như phần nối dài cơ thể (R1 vật cản cùng plane, R2 mặt đỡ đang đứng cùng plane); mặt đỡ khác vẫn theo quy ước 2.5D, chờ chủ dự án quyết nếu muốn mở rộng.

**Đề xuất đợt 7 — Nhân vật bốn chân và cảnh đuổi bắt (chờ chủ dự án duyệt, chưa triển khai).** Chủ dự án yêu cầu (2026-11-30) cảnh hai thợ săn đuổi thỏ và hươu để thử chất lượng vật lý. Engine hiện chỉ hỗ trợ nhân vật hai chân. `legsOf` (`src/motion/character.ts`) yêu cầu đúng 2 chuỗi IK chạm đất, `rig.sides` chỉ có `l`/`r`, và lịch bước Đợt 1–2 là hai chân luân phiên. Thú không thể dựng chỉ bằng dữ liệu, và không được giả lập thú bằng đạo cụ trượt. Trong lúc chờ, cảnh `m3-chase` dùng Tam và Lan làm thợ săn để thử phần vật lý đã có.

| Bước | Sản phẩm | Phép thử quyết định |
| --- | --- | --- |
| 7a. Art (duyệt trước) | Hai thợ săn trên rig hai chân hiện có, với số đo và art mới. Hươu và thỏ có art đủ 3 hướng và khớp tròn chồng mép. Model sheet và sheet tư thế cực hạn dùng `npm run sheet`. | Chủ dự án duyệt art trước khi làm chuyển động. Thợ săn chạy toàn bộ cảnh `m3-chase` mà không sửa `src/`, tức là bộ số đo thứ ba thật sự, không phải bản sao Tam. |
| 7b. Rig N chân | Schema khai báo danh sách chân `{ chain, phase }` và các bên tùy ý. `legsOf`, khóa chân trụ và đo `footing` tổng quát từ 2 lên N chân. Cột sống gập theo pha nhờ dữ liệu `gait.spine`. Chiều gập khuỷu chân sau của thú khai báo bằng `bend` và `oneWayChains` như gối người. | Hươu và thỏ đứng, đi và quay tại chỗ với mọi chân trụ trượt ≤ 1 px. Toàn bộ golden hai chân giữ nguyên. |
| 7c. Dáng chạy theo dữ liệu | `gait.pattern` gồm pha từng chân, hệ số chống và pha bay: đi bốn nhịp, chạy nước kiệu chéo, phi (hươu), bật hai chân sau (thỏ, dùng lại quỹ đạo bay của Đợt 3). Chuyển dáng theo số Froude bằng dữ liệu. | Cùng quãng đường ở hai tốc độ ra hai dáng khác nhau. Pha bay khớp ném xiên. Đổi khối lượng hoặc ma sát làm đổi quãng hãm. Tốc độ vượt khả năng báo `LOCOMOTION_OVERSPEED`. |
| 7d. Cảnh `m3-hunt` | Cảnh gồm `setup.json` và `intents.json`, biên dịch qua `compile-intents`. Hai thợ săn đuổi; hươu phi qua khe; thỏ bật qua bụi; có một va chạm. | Không sửa `src/` cho riêng phim. Có biến thể hoán vai và địa hình, và một biến thể bất khả thi dừng đúng bước. Chủ dự án duyệt video 1×/0,5×. |

**Hậu kiểm lượt sửa tại `3ef8885`.** Ba check dừng trên dốc, dốc thực trên đoạn ngang và giữ đỉnh vòm đã đạt kỹ thuật. Ở các cảnh đã bàn giao, gót Tam qua chân vòm đạt ngưỡng ở f225 và f289. Khi gờ hẹp nằm giữa hai đỉnh nét giày, cạnh nối vẫn có thể xuyên mặt. Tại f0 của đối chứng trong STATE, phép đo đỉnh báo hở 1,40 px nhưng cạnh giày lún 2,51 px (ngưỡng lún 0,5 px). Claude đã sửa tại 0e4bf57, chờ Codex hậu kiểm. Chủ dự án duyệt hình và giao đợt tiếp theo.

**Tách biệt lỗi tồn M2→M1 và chi tiết dàn cảnh/asset M3 khi duyệt video.** Bốn điểm tồn từ M2→M1 chưa xử lý ở phạm vi vật lý M3 (tay vắt qua trước thân khi cầm đồ; đặt đạo cụ sát mũi chân; chưa có bóng nhân vật dưới chân; thân nhìn thẳng 3/4 khi bước ngang) không thuộc hồi quy M3. Các chi tiết dàn cảnh/asset riêng ở phim M3 cần chủ dự án ghi nhận độc lập với vật lý gồm: lề trong suốt quanh chậu SVG (`m3-pickup-place` f676 trên mặt bàn), thanh `arch-beam` treo không cột đỡ (`m3-jump-gap`), cành tiền cảnh không thân cây (`m3-chase`), `lantern-1` đặt tại `place.x=837` trên `arch-pedestal` (`x0=820, x1=930`) ở `unified-workflow-demo` f252–f315 có bụng đèn nhô khỏi mép trái `x0=820` (toàn bộ mực `propInkWorld` `x∈[802,60; 871,40]` nhô `17,40 px`; riêng đế đáy `#3b2a24` `x∈[818,94; 855,06]` nhô `1,06 px`; hộp bao SVG `x∈[798,30; 875,70]` nhô `21,70 px`; để toàn bộ mực nằm trong `[820, 930]` cần `place.x ≥ 854,4 px`), và thứ tự vẽ cùng `depth=1` giữa đạo cụ bay/rơi với nhân vật (`m3-drop` f164 `PHYSICS_RELEASER_NEW_CONTACT`, `t1-t6-acceptance-demo` f56).

**Cách nghiệm thu từng đợt.** Đặt ngưỡng trên fixture trước khi chỉnh thuật toán và công bố số đo tệ nhất cùng frame/bước con. Cho đợt 1, mục tiêu đề xuất trên mặt cứng đứng yên ở tỉ lệ hiện tại là sai số pháp tuyến tại điểm đế đang chịu tải ≤ 0,5 px thế giới và trượt tiếp tuyến tích lũy ≤ 1 px cho cả pha chân trụ. Đo trên các mốc gót/mũi thực sự chịu tải để bước lăn bàn chân hợp lệ. Đo riêng độ lệch đường bao so với đế thấy trong ảnh 1080p. Các ngưỡng này là tiêu chí dự án để thử, không phải hằng số sinh cơ học. Báo cả hai đơn vị px và tỉ lệ theo chiều dài chân khi đổi scale. Nếu không đạt, bàn giao ca lỗi tối thiểu.

Mỗi đợt bàn giao ít nhất một cặp clip 1×/0,5× và ảnh cận mốc tiếp xúc. Clip thường để duyệt chuyển động; bản chú thích vẽ collider, điểm tiếp xúc, vệt chân/tay và số frame để giải thích sai lệch. Giao dữ liệu cảnh, SHA code, kết quả test, chi phí mô phỏng theo giây phim so với baseline cùng máy, cùng một ca đạt và một ca bị từ chối. Với thay đổi kết quả vật lý, kiểm tua thẳng/phát tuần tự, hoán vị khai báo tương đương, băm cả đầu vào hình học–rig–điều khiển và audit mô phỏng lại. Thứ tự tạo body/joint và bước thời gian có ảnh hưởng tới tính tất định. [Rapier determinism](https://rapier.rs/docs/user_guides/javascript/determinism/)

**Phân công.** Claude triển khai từng đợt đã giao. Antigravity nhận yêu cầu art/rig riêng nếu thiếu mốc đế, lòng bàn tay hoặc đường bao. Codex hậu kiểm số đo, phim cũ và bằng chứng CI rồi cập nhật STATE. Chủ dự án chọn phạm vi, duyệt video và quyết định nghiệm thu/merge. Điểm bàn giao đầu tiên là video hai nhân vật đi qua cầu cong cùng đối chứng mặt phẳng.

### M4 — Studio nối engine

- **Capability catalog** (dữ liệu): mỗi hành động mô tả nó cần gì — tay, đạo cụ + anchor, tầm với, thời lượng tối thiểu/mặc định, có cần đối diện người khác.
- **Compiler dàn cảnh:** storyboard → `film.json`; tự xác định vị trí nhân vật, điểm tương tác (bộ giải E1), thời lượng (từ catalog), camera và bố cục cơ bản sao cho thỏa validator. Người dùng chỉ ghi đè khi muốn, không phải nhập mọi tọa độ.
- **Audio (bắt buộc):** nhập file âm thanh có SHA, đồng bộ theo beat; MP4 có track audio; audit kiểm thời lượng, đồng bộ, hash. **TTS cục bộ (tùy chọn):** chạy ở bước chuẩn bị, không gọi dịch vụ ngoài, sinh WAV có hash; không chạy lúc render.
- Revision bất biến, job queue, export/import, UI tối thiểu; render bằng đúng engine hiện có.
- **Đạt khi:** từ kịch bản mới trong UI ra video 20–30 giây, ≥3 cảnh, không nhập tọa độ thủ công; audio đồng bộ; sửa một cảnh → revision mới → video mới; test UI thật; lượt chạy nghiệm thu PASS; chủ dự án duyệt video.

### M5 — Director (không phụ thuộc API ngoài)

- **Ranh giới bắt buộc:** `Script Interpreter` → **StoryIntent** (schema có version: nhân vật, cảnh, beat, ý định hành động/tương tác, lời thoại, ràng buộc; validate, SHA, lưu thành revision) → `Director Core` (tất định, dựa trên luật + capability catalog) → storyboard → compiler M4 → pipeline đã kiểm thử.
- M5 triển khai Script Interpreter **dựa trên luật** cho kịch bản tiếng Việt có cú pháp có cấu trúc. Kiến trúc **giữ chỗ** cho một Interpreter khác (vd. AI chuyển ngôn ngữ tự nhiên → StoryIntent) chỉ bằng cách thay nguồn StoryIntent: đầu ra của nó vẫn phải qua cùng schema/validator, và mọi phần không tất định dừng trước revision. M5 không bắt buộc LLM hay API; không phụ thuộc API tạo ảnh/video hoặc API LLM bên ngoài.
- Chỉ dùng hành động có trong catalog; không sinh code chạy lúc render. Hành động không hỗ trợ bị từ chối với mã lỗi rõ và gợi ý hành động thay thế có trong catalog.
- **Đạt khi:** 2 kịch bản mới ra video; ca từ chối rõ ràng; cùng kịch bản → cùng StoryIntent → cùng storyboard (tất định); test hợp đồng StoryIntent (Interpreter thay thế được mà không đổi Director Core); lượt chạy nghiệm thu PASS; chủ dự án duyệt video.

### M6 — Nhiều phim + chất lượng

- ≥6 phim khác nhau thực sự về tình huống, hành động, tương tác và bố cục; chỉ khác dữ liệu, không sửa engine riêng cho từng phim; regression đầy đủ.
- CI: PR thường chỉ render phim bị ảnh hưởng; render toàn bộ theo lịch; **lượt chạy nghiệm thu** đầy đủ trên commit bàn giao.
- **Đạt khi:** chủ dự án duyệt cả 6 phim theo checklist thị giác cố định (bóng, khớp, tiếp xúc, che khuất, nhịp, bố cục, tự nhiên của chuyển động) + lượt chạy nghiệm thu PASS.

## 7. Vòng làm việc của agent

1. `git status -sb && git rev-parse HEAD`; đọc `docs/STATE.json` và mốc đang mở trong file này.

2. Xác định việc nhỏ tiếp theo; yêu cầu mơ hồ thì hỏi và đưa thiết kế ngắn trước.

3. Viết test thất bại trước, rồi sửa; chạy test liên quan.

4. Render thật, audit, **xem ảnh/video thật** cho mọi nhân vật trước khi nói đã cải thiện.

5. Chạy toàn bộ kiểm tra trên cùng HEAD; commit; push; cập nhật `docs/STATE.json`.

6. Báo cáo: HEAD, thay đổi, kết quả test thật, ảnh/video trong chat, lỗi còn lại, trạng thái.

## 8. Câu lệnh mở đầu cho chat mới

> Đọc toàn bộ `PLAN.md` (kế hoạch duy nhất) và `docs/STATE.json`. Kiểm tra `git status -sb` và `git rev-parse HEAD` trên nhánh làm việc. **Tiếp tục từ mốc đang mở** (`openMilestone` trong `docs/STATE.json`) và các task còn `NOT_RUN`/`BLOCKED` trong `checks`/`notes` của mốc đó — **không bắt đầu lại M0** và không làm lại mốc đã `ACCEPTED`. Nếu task kế tiếp đã được chủ dự án duyệt (ghi trong PLAN/STATE) thì triển khai; nếu còn mơ hồ thì gửi thiết kế ngắn để duyệt trước khi viết code. Repo cũ `maitoan2408/ai-animation-studio-research-content` (nhánh `codex/m6-unified-integration-20261118`, commit `006d629`) chỉ dùng để tham khảo nếu có quyền (xem §5).
