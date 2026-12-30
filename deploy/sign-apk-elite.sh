#!/usr/bin/env bash
# Ký APK bằng keystore ELITE (CN=Kho Sach Elite) — bản riêng cho kênh store
# (APKPure/Uptodown), KHÁC deploy/sign-apk.sh (ký FULL/LITE bằng CN=Kho Sach).
# Dùng cho universal APK sinh từ AAB E6 bằng bundletool (xem
# elite/KEHOACH-STORE-APKPURE-UPTODOWN-20261230.md Pha 1).
#
# Dùng: bash deploy/sign-apk-elite.sh <file.apk> [file_ra.apk]
set -euo pipefail
cd "$(dirname "$0")"

APK_IN="${1:?dùng: sign-apk-elite.sh <apk_vao> [apk_ra]}"
KS="$PWD/keystore/elite.keystore"
PASS_FILE="$PWD/keystore/elite.pass"
ALIAS="elite"
IMG="khosach-android:0.1"

[ -f "$APK_IN" ] || { echo "ERROR: không thấy APK: $APK_IN" >&2; exit 1; }
[ -f "$KS" ] || { echo "ERROR: thiếu keystore: $KS" >&2; exit 1; }
[ -f "$PASS_FILE" ] || { echo "ERROR: thiếu password file: $PASS_FILE" >&2; exit 1; }

APK_IN="$(realpath "$APK_IN")"
APK_OUT="$(realpath -m "${2:-$APK_IN}")"
[ "$APK_IN" = "$APK_OUT" ] || cp -f "$APK_IN" "$APK_OUT"
DIR_OUT="$(dirname "$APK_OUT")"
NAME_OUT="$(basename "$APK_OUT")"

# 1) zipalign (trước khi ký) rồi apksigner bằng elite.keystore
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$DIR_OUT":/o -v "$PWD/keystore":/k \
    "$IMG" bash -c '
        set -e
        export PATH=/opt/android-sdk-linux/build-tools/34.0.0:$PATH
        P=$(cat /k/elite.pass)
        zipalign -f -p 4 /o/'"$NAME_OUT"' /tmp/aligned.apk
        apksigner sign --ks /k/elite.keystore --ks-key-alias '"$ALIAS"' \
            --ks-pass pass:"$P" --key-pass pass:"$P" \
            --out /o/'"$NAME_OUT"' /tmp/aligned.apk
        echo "--- verify ---"
        apksigner verify --print-certs /o/'"$NAME_OUT"'
    ' || { echo "ERROR: ký thất bại" >&2; exit 1; }

# 2) BẮT BUỘC: đúng cert Elite, không phải key FULL/LITE hay Android Debug
CERTS="$(docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$DIR_OUT":/o "$IMG" bash -c \
    'export PATH=/opt/android-sdk-linux/build-tools/34.0.0:$PATH; apksigner verify --print-certs /o/'"$NAME_OUT"' 2>&1')"

echo "$CERTS" | grep -q "CN=Kho Sach Elite" || {
    echo "ERROR: chữ ký KHÔNG phải CN=Kho Sach Elite:" >&2
    echo "$CERTS" | head -3 >&2
    exit 1
}
if echo "$CERTS" | grep -q "CN=Android Debug"; then
    echo "ERROR: APK vẫn còn chữ ký Android Debug!" >&2
    exit 1
fi

echo "SIGNED_ELITE_OK → $APK_OUT"
echo "$CERTS" | grep -E "DN:|SHA-256 digest" | sed 's/^/  /'
