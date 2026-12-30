# Nguồn & Licence — TTS V3 (backend Piper nhúng)

Các thành phần được đóng gói/phân phối kèm ứng dụng (APK + `data/tts/`):

## Engine & thư viện

| Thành phần | Licence | Nguồn (cung cấp source theo điều khoản) |
|---|---|---|
| sherpa-onnx v1.13.8 (`libsherpa-onnx-c-api.so`) | Apache License 2.0 | https://github.com/k2-fsa/sherpa-onnx/tree/v1.13.8 |
| espeak-ng (fork `csukuangfj/espeak-ng@ed530aa`, nhúng static trong sherpa) | GPL-3.0 | https://github.com/csukuangfj/espeak-ng |
| piper-phonemize (fork `csukuangfj/piper-phonemize@f3ff95a`, nhúng static) | GPL-3.0 | https://github.com/csukuangfj/piper-phonemize |
| espeak-ng-data (dữ liệu phiên âm, `data/tts/espeak-ng-data/`) | GPL-3.0 (dữ liệu của espeak-ng) | https://github.com/espeak-ng/espeak-ng |
| onnxruntime (`libonnxruntime.so`) | MIT | https://github.com/microsoft/onnxruntime |
| libttsworker.so (worker thread của dự án này) | GPL-3.0 (đồng nhất KOReader) | nguồn trong dự án — build từ `ttsworker.c` |

APK dự án KOReader là **GPL-3.0** → toàn bộ thành phần trên tương thích licence.

> Nghĩa vụ GPL: đây là liên kết source ở trên. Bạn có quyền yêu cầu bản source
> đầy đủ của các file `.so` (sherpa-onnx v1.13.8, espeak-ng fork, piper-phonemize fork)
> theo repo GitHub tương ứng ở bảng.

## Model giọng (tải qua `tools/fetch-tts.py` → `data/tts/`)

| Model | Ngôn ngữ | Licence | Điều kiện |
|---|---|---|---|
| `vi_VN-csa-voice-piper-v3-medium.onnx` (5 giọng — sid 2 = nam) | Tiếng Việt | **MIT** | Ghi attribution (bảng này) — xem dòng bên dưới |
| `vi_VN-vais1000-medium.onnx` (fallback) | Tiếng Việt | CC BY 4.0 | Ghi attribution (bảng này) |
| `en_US-libritts_r-medium.onnx` | English | CC BY 4.0 | Ghi attribution |
| `zh_CN-chaowen-medium.onnx` | 中文 | **CC0** | Không ràng buộc |

- vi **csa-v3** (Cake by VPBank): `CakeByVPBank/piper-pgl-v4-vi_VN-version39_epoch39` trên Hugging Face (https://huggingface.co/CakeByVPBank/piper-pgl-v4-vi_VN-version39_epoch39) — MIT, kế thừa lineage `rhasspy/piper-voices` + `OHF-Voice/piper1-gpl`. Khi phân phối kèm model này phải ghi credit: **Piper TTS (Michael Hansen) · rhasspy/piper-voices · OHF-Voice/piper1-gpl · Cake by VPBank**.
- vi vais1000: corpus VAIS-1000 (https://ieee-dataport.org/documents/vais-1000-vietnamese-speech-synthesis-corpus), finetuned từ lessac.
- en libritts_r: LibriTTS-R (https://huggingface.co/datasets/parler-tts/libritts_r), CC BY 4.0.
- zh chaowen: OHF voice-datasets (https://github.com/OHF-Voice/voice-datasets), CC0.

**Đã LOẠI** (không dùng, không tải): `zh_CN-huayan` (licence Unknown) ·
`zh_CN-xiao_ya` (non-commercial) · `vi_VN-vivos` (CC BY-NC-SA) · `vi_VN-25hours_single` (Unknown).

Bạn có thể thay model bằng file `.onnx` cùng tên trong `data/tts/<lang>/`
(lưu ý model phải là Piper/VITS dạng sherpa-onnx — xem docs sherpa "Piper").
