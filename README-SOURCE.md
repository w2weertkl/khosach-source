# Kho Sách — source code (corresponding source cho bản ELITE phát hành trên store)

Ứng dụng đọc sách Android "Kho Sách", xây dựng trên nền tảng mã nguồn mở
**KOReader** (upstream: https://github.com/koreader/koreader), phát hành theo
**GNU AGPLv3** — xem `koreader/COPYING`.

## Cấu trúc gói này

- `koreader/` — cây nguồn KOReader đã áp các patch của Kho Sách (trừ thư mục build,
  `install/`, artifact APK/AAB và file mô hình `.onnx` ở `platform/android/deploy-bundle/data/`
  — các mô hình Piper/VOSK là dữ liệu có sẵn của bản phát hành, không phải mã nguồn).
- `deploy/patches/` — 18 patch áp lên upstream khi đóng gói (`deploy/stage-apk.sh`).
- `deploy/plugins/` — plugin riêng của Kho Sách: `my_ai`, `tts`, `writenote`,
  `ambientsound`, `voiceinput`, `syncbox` (và `vlcplayer` chỉ ở bản FULL).
  File cấu hình cá nhân của máy (`settings.lua`, `prompts_user.lua`) **không** nằm trong gói này.
- `deploy/*.sh` — script đóng gói: `build-aab.sh` (AAB Elite), `build-apk.sh` (APK),
  `stage-apk.sh` (ghép bundle). Build chạy trong container `khosach-android:0.1`
  (Android SDK + NDK r23c + JDK 17) — container này không đóng gói kèm.

## Bản phát hành tương ứng

- Package `vn.khosach.reader` · ELITE novlc · bundle `V3.0.78-elite-fix20261219b`
- Giấy phép từng thành phần upstream giữ nguyên theo `COPYING` của KOReader và các thư mục con.
