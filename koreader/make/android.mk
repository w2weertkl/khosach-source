# Use the git commit count as the (integer) Android version code
ANDROID_VERSION ?= $(shell git rev-list --count HEAD)
ANDROID_NAME ?= $(VERSION)
ANDROID_APK = koreader-android-$(ANDROID_ARCH)$(KODEDUG_SUFFIX)-$(ANDROID_NAME).apk

# Run. {{{

PHONY += run

# Tools
APKANALYZER ?= $(ANDROID_SDK_ROOT)/cmdline-tools/latest/bin/apkanalyzer

run: update
	# get android app id
ifneq (,$(DRY_RUN))
	$(eval ANDROID_APP_ID := $$$$(ANDROID_APP_ID))
	ANDROID_APP_ID="$$($(APKANALYZER) manifest application-id $(ANDROID_APK))"
else
	$(eval ANDROID_APP_ID := $(shell $(APKANALYZER) manifest application-id $(ANDROID_APK)))
	[[ -n '$(ANDROID_APP_ID)' ]]
endif
	# clear logcat to get rid of useless cruft
	adb logcat -c
	# uninstall existing package to make sure *everything* is gone from memory
	-adb uninstall $(ANDROID_APP_ID)
	# wake up target
	-adb shell input keyevent KEYCODE_WAKEUP '&'
	# install
	adb install $(ADB_INSTALL_FLAGS) '$(ANDROID_APK)'
	# speed up testing, auto-grant permission
	-adb shell appops set --uid $(ANDROID_APP_ID) MANAGE_EXTERNAL_STORAGE allow
	# there's no adb run so we do this…
	adb shell monkey -p $(ANDROID_APP_ID) -c android.intent.category.LAUNCHER 1
	# monitor logs
	./tools/logcat.py

# }}}

# Update. {{{

ANDROID_DIR = $(PLATFORM_DIR)/android
ANDROID_LAUNCHER_DIR = $(ANDROID_DIR)/luajit-launcher
ANDROID_LAUNCHER_BUILD = $(INSTALL_DIR)/luajit-launcher
ANDROID_ASSETS = $(ANDROID_LAUNCHER_BUILD)/assets
# Assets compression method:
# - LZMA/LZMA2: `-m0=lzma2 -mx=9`
# - ZSTD (7z >= 17.02, LZMA still used for archive headers): `-m0=zstd -mx=16`
# - ZSTD (7z >= 17.02): `-m0=zstd -mhc=off -mx=16`
ANDROID_ASSETS_COMPRESSION ?= -m0=lzma2 -mx=9
ANDROID_LIBS = $(ANDROID_LAUNCHER_BUILD)/libs/$(ANDROID_ABI)
# TTS V3: .so sherpa-onnx + libttsworker lấy từ deploy/native/<abi>/
# (:= capture LÚC PARSE android.mk — $(lastword $(MAKEFILE_LIST)) sẽ sai nếu
#  evaluate muộn lúc chạy recipe; ANDROID_ABI evaluate muộn bằng =)
TTS_MK_DIR := $(dir $(lastword $(MAKEFILE_LIST)))
TTS_NATIVE_DIR = $(abspath $(TTS_MK_DIR)/../../deploy/native/$(ANDROID_ABI))
ANDROID_FLAVOR ?= Rocks

ifneq (,$(CI))
  GRADLE_FLAGS ?= --console=plain --no-daemon -x lintVital$(ANDROID_ARCH)RocksRelease
endif
GRADLE_FLAGS += $(PARALLEL_JOBS:%=--max-workers=%)

# APK LITE (deploy/stage-apk.sh chạy với LITE=1 sẽ tạo marker .lite trong
# deploy-bundle/) → thêm -Plite=true cho Gradle. app/build.gradle thấy cờ này
# mới loại native VLC (libvlc.so + libvlcjni.so + libc++_shared.so ≈ -20.7MB).
# KHÔNG có marker → KHÔNG có cờ → build FULL chạy y hệt như trước (bản chính
# không đổi một byte nào về mặt cấu hình).
ifneq (,$(wildcard $(ANDROID_DIR)/deploy-bundle/.lite))
  GRADLE_FLAGS += -Plite=true
endif

ifeq ($(ANDROID_ARCH), arm64)
  ANDROID_ABI ?= arm64-v8a
else ifeq ($(ANDROID_ARCH), x86)
  ANDROID_ABI ?= $(ANDROID_ARCH)
else ifeq ($(ANDROID_ARCH), x86_64)
  ANDROID_ABI ?= $(ANDROID_ARCH)
else
  ANDROID_ARCH ?= arm
  ANDROID_ABI ?= armeabi-v7a
endif

define UPDATE_PATH_EXCLUDES +=
plugins/SSH.koplugin
plugins/autofrontlight.koplugin
plugins/hello.koplugin
plugins/timesync.koplugin
tools
endef

define UPDATE_GLOBAL_EXCLUDES +=
README.md
COPYING
LICENSE*
*license.txt
NOTICE
endef

update-apk: all
	# Note: do not remove the module directory so there's no need
	# for `mk7z.sh` to always recreate `koreader.7z` from scratch.
	rm -rf $(ANDROID_LIBS)
	# Remove old in-tree build artifacts that could conflict.
	rm -rf $(ANDROID_LAUNCHER_DIR)/assets/{libs,module}
	# APK version.
	mkdir -p $(ANDROID_ASSETS)/module $(ANDROID_LIBS)
	# Kho Sách: printf KHÔNG có \n ở đây — suffix (deploy-version, đã có \n)
	# cat vào vẫn nằm CÙNG dòng → Assets.kt readLine() đọc đủ 2 phần.
	# Ghép hậu tố deploy-version vào version.txt VÀ git-rev (trong install
	# tree → bị nén vào koreader.7z ở bước mk7z bên dưới). Assets.kt
	# isNewBundle so sánh 2 file này: chỉ đổi 1 bên → MỖI boot đều
	# re-bootstrap (xoá filesDir + extract lại 19MB). Ghép CẢ 2 → APK mới
	# (kể cả `adb install -r`) cũng extract lại core → fix trong mosaicmenu
	# không bị kẹt trong filesDir cũ (bẫy QSL9e 05/12: install -r giữ core
	# cũ, "Skip installation for revision").
	printf '%s_%s' '$(VERSION)' '$(DIST)' >$(ANDROID_ASSETS)/module/version.txt
ifneq (,$(wildcard $(ANDROID_DIR)/deploy-bundle/deploy-version.txt))
	cat $(ANDROID_DIR)/deploy-bundle/deploy-version.txt >>$(ANDROID_ASSETS)/module/version.txt
	cp -v $(ANDROID_ASSETS)/module/version.txt $(INSTALL_DIR)/koreader/git-rev
endif
	# Libraries.
	cp -v $(INSTALL_DIR)/koreader/libs/*$(LIB_EXT) $(ANDROID_LIBS)/
	# Binaries are stored as shared libraries to prevent W^X exception on Android 10+
	# https://developer.android.com/about/versions/10/behavior-changes-10#execute-permission
	cp -v $(INSTALL_DIR)/koreader/sdcv $(ANDROID_LIBS)/libsdcv$(LIB_EXT)
	# TTS V3: sherpa-onnx (c-api + onnxruntime) + libttsworker shim — nguồn cố
	# định trong deploy/native/ (ANDROID_LIBS bị rm -rf ở trên → copy SAU bước đó).
	$(if $(wildcard $(TTS_NATIVE_DIR)/*.so),cp -v $(TTS_NATIVE_DIR)/*.so $(ANDROID_LIBS)/,)
	# Assets are compressed manually and stored inside the APK.
	cd $(INSTALL_DIR)/koreader && \
	  ./tools/mkrelease.sh \
	  $(if $(PARALLEL_JOBS),--jobs $(PARALLEL_JOBS)) \
	  --epoch="$$(git show -s --format='%ci')" \
	  --options='$(ANDROID_ASSETS_COMPRESSION)' \
	  $(abspath $(ANDROID_ASSETS)/module/koreader.7z) \
	  . '-x!libs' '-x!sdcv' $(release_excludes)
	# Deploy bundle (patches/plugins/fonts/dict/logo/settings) — staged bởi
	# deploy/stage-apk.sh → platform/android/deploy-bundle/. Assets.kt extract
	# ra /sdcard/koreader/ khi deploy-version đổi (xem Assets.kt: extractDeploy).
ifneq (,$(wildcard $(ANDROID_DIR)/deploy-bundle/deploy-version.txt))
	cp -v $(ANDROID_DIR)/deploy-bundle/deploy-version.txt $(ANDROID_ASSETS)/module/
	cd $(ANDROID_DIR)/deploy-bundle && \
	  rm -f $(abspath $(ANDROID_ASSETS)/module/koreader-deploy.7z) && \
	  7z a -t7z -m0=lzma2 -mx=9 $(abspath $(ANDROID_ASSETS)/module/koreader-deploy.7z) . >/dev/null
endif
	$(ANDROID_LAUNCHER_DIR)/gradlew \
		--project-dir='$(abspath $(ANDROID_LAUNCHER_DIR))' \
		--project-cache-dir='$(abspath $(ANDROID_LAUNCHER_BUILD)/gradle)' \
		-PassetsPath='$(abspath $(ANDROID_ASSETS))' \
		-PbuildDir='$(abspath $(ANDROID_LAUNCHER_BUILD))' \
		-PlibsPath='$(abspath $(dir $(ANDROID_LIBS)))' \
		-PsevenZipLib='$(if $(MONOLIBTIC),koreader-monolibtic,7z)' \
		-PprojectName='KOReader' \
		-PversCode='$(ANDROID_VERSION)' \
		-PversName='$(ANDROID_NAME)' \
		$(GRADLE_FLAGS) \
		'app:assemble$(ANDROID_ARCH)$(ANDROID_FLAVOR)$(if $(KODEBUG),Debug,Release)'
	cp $(ANDROID_LAUNCHER_BUILD)/outputs/apk/$(ANDROID_ARCH)$(ANDROID_FLAVOR)/$(if $(KODEBUG),debug,release)/NativeActivity.apk $(ANDROID_APK)
	type -P uber-apk-signer >/dev/null && uber-apk-signer --overwrite --apks $(ANDROID_APK) || echo 'WARNING: uber-apk-signer not found, APK is unsigned!'

# E3.2 (2026-12-02): AAB cho Google Play — giả định assets + libs 2 ABI đã sẵn
# PHẢI khai PHONY: base/Makefile (include SAU file này) forward mọi target lạ sang
# cmake/ninja → nếu không, `bundle-aab` bị override thành target ninja (đã vấp).
PHONY += bundle-aab
# (deploy/build-aab.sh chạy 2 lượt `update` rồi gộp libs vào $(ANDROID_LIBS)/
#  rồi mới gọi target này). KHÔNG rm/copy libs/assets ở đây.
# Task variant: universal<Flavor>Release (flavor `universal` = arm64-v8a + armeabi-v7a).
bundle-aab:
	$(ANDROID_LAUNCHER_DIR)/gradlew \
		--project-dir='$(abspath $(ANDROID_LAUNCHER_DIR))' \
		--project-cache-dir='$(abspath $(ANDROID_LAUNCHER_BUILD)/gradle)' \
		-PassetsPath='$(abspath $(ANDROID_ASSETS))' \
		-PbuildDir='$(abspath $(ANDROID_LAUNCHER_BUILD))' \
		-PlibsPath='$(abspath $(dir $(ANDROID_LIBS)))' \
		-PsevenZipLib='$(if $(MONOLIBTIC),koreader-monolibtic,7z)' \
		-PprojectName='KOReader' \
		-PversCode='$(ANDROID_VERSION)' \
		-PversName='$(ANDROID_NAME)' \
		$(GRADLE_FLAGS) \
		'app:bundleUniversal$(ANDROID_FLAVOR)Release'

update: update-apk

# }}}

# vim: foldmethod=marker foldlevel=0
