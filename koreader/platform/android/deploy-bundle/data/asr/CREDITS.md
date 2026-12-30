# CREDITS — data/asr (mô hình nhận dạng giọng nói tiếng Việt)

Bắt buộc giữ file này khi phân phối lại (CC BY yêu cầu attribution).

## Model

- **Tên:** `sherpa-onnx-zipformer-vi-30M-int8-2026-02-09`
- **Kiến trúc:** ZipFormer (RNNT loss), ~30M tham số, bản int8 (quantized)
- **Ngôn ngữ:** tiếng Việt · **Dữ liệu huấn luyện:** ~6.000h giọng Việt chất lượng cao
  (VLSP2020/2021/2023, FPT, VIET_BUD500, VietSpeech, FLEURS, VietMed, ViVoice, PhoAudioBook…)
- **Nguồn model gốc:** https://huggingface.co/hynt/Zipformer-30M-RNNT-6000h
  (tác giả: hynt — vô địch VLSP 2025, paper: https://aclanthology.org/2025.vlsp-1.4.pdf)
- **Nguồn tải (bản đóng gói cho sherpa-onnx):**
  https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09.tar.bz2
- **License:** **CC BY-NC-ND 4.0**
  - BY = ghi nguồn (file này) · ND = không sửa đổi mô hình ·
    NC = **không sử dụng thương mại**.
  - ⚠️ **Quyết định chấp nhận rủi ro NC-ND của chủ dự án** (2026-11-19): dự án "Kho Sách"
    phân phối miễn phí, không bán; mô hình dùng nguyên trạng (không tinh chỉnh lại).
    Dự án có ghi nhận nhà tài trợ — nếu sau này thương mại hoá, PHẢI đổi sang mô hình
    license thoáng hơn (ví dụ `sherpa-onnx-zipformer-vi-int8-2025-04-20`, Apache-2.0).
- **Dữ liệu huấn luyện:** https://huggingface.co/hynt/Zipformer-30M-RNNT-6000h

## Thư viện phân phối kèm

- `libsherpa-onnx-c-api.so` (sherpa-onnx v1.13.8) — Apache-2.0 · https://github.com/k2-fsa/sherpa-onnx
- `libonnxruntime.so` — MIT · https://onnxruntime.ai

## File trong thư mục này

| File | Vai trò |
|---|---|
| `encoder.int8.onnx` | 26M — encoder (quantized int8) |
| `decoder.onnx` | 4.9M — decoder |
| `joiner.int8.onnx` | 1.0M — joiner (quantized int8) |
| `tokens.txt` | 23K — bảng token (bpe) |
| `bpe.model` | 262K — mô hình BPE |
