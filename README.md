# paper-studio-v2
Code-driven 2D/2.5D paper-cut animation studio. Deterministic, data-driven pipeline from storyboard to 1080p MP4, with reusable rigs, motion, physics, and visual QA. No generative image/video APIs.

## Cây khế

Bộ nhân vật đang dùng cho truyện là [Cây khế](stories/cay-khe/cay-khe.json). Bốn người có rig riêng theo tỷ lệ cơ thể, dùng chung cấu trúc 15 xương. Chim thần là hình tĩnh có điểm nối cho cánh và đuôi. Xem [bộ SVG](assets/cay-khe) và [các bảng tạo hình](sheets).

Dựng lại bảng mẫu bằng Node 24, Chromium và ffmpeg sau khi đặt biến môi trường `CHROMIUM_PATH`.

```sh
npm ci
npm run sheet -- sheets/cay-khe.json
npm run sheet -- sheets/cay-khe-poses.json
npm run render -- stories/cay-khe/cay-khe.json
npm run audit -- out/cay-khe/render-manifest.json
```

Cảnh trên là một khung hình giới thiệu nhân vật. Các đạo cụ được sắp vị trí để so sánh kích thước. Bốn action chỉ định tư thế tĩnh. Tranh ý tưởng bên ngoài không tham gia vào quá trình dựng.

Các bảng mẫu cũ đã chuyển vào [dữ liệu kiểm thử](examples/regression/sheets). Các phim trong `examples/films` tiếp tục dùng các pack ban đầu để có thể kiểm tra hồi quy độc lập với truyện.
