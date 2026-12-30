package org.koreader.launcher

import android.app.Activity
import android.app.Dialog
import android.content.Context
import android.content.res.AssetManager
import android.util.Log
import android.view.Gravity
import android.view.ViewGroup
import android.widget.ProgressBar
import androidx.core.content.ContextCompat
import org.koreader.launcher.extensions.pruneCacheDir
import java.io.*

class Assets {

    private val tag = this::class.java.simpleName

    init {
        Log.i(tag, "loading ${BuildConfig.SEVENZIP_LIB}")
        System.loadLibrary(BuildConfig.SEVENZIP_LIB)
    }

    fun extract(activity: Activity): Boolean {
        val result = if (isNewBundle(activity)) {
            val startTime = System.nanoTime()
            val r = bootstrap(activity)
            val elapsedTime = System.nanoTime() - startTime
            Log.i(tag, "update installed in ${elapsedTime / 1000000} milliseconds")
            activity.pruneCacheDir()
            r
        } else {
            true
        }
        // Deploy bundle (patches/plugins/fonts/dict/logo/settings) — kiểm MỖI lần boot.
        extractDeploy(activity)
        return result
    }

    /* Deploy bundle: extract assets/module/koreader-deploy.7z → datadir (MainApp.datadir)
     * khi deploy-version đổi (marker ".deploy-version" trong datadir).
     * Quy tắc (chính sách V1):
     * - settings.reader.lua: SKIP nếu đã tồn tại → default cho máy mới, không đụng data user.
     * - file bundle khác: GHI ĐÈ → upgrade = xoá v1 rồi cài v2 (user đã chọn).
     * - marker chỉ ghi SAU khi copy thành công → lỗi thì boot sau thử lại.
     * KHÔNG đụng bootstrap internal (filesDir) — cơ chế riêng, không deleteRecursively external.
     * E2b.3a: datadir theo flavor — elite = app sandbox getExternalFilesDir()/koreader,
     * FULL/LITE = /sdcard/koreader như cũ (cùng đường với Lua $KO_HOME).
     */
    private fun extractDeploy(activity: Activity) {
        val datadir = MainApp.datadir(activity) ?: run {
            Log.e(tag, "deploy: datadir unavailable (getExternalFilesDir null)")
            return
        }
        val marker = File(datadir, ".deploy-version")
        try {
            val version = activity.assets.open("module/deploy-version.txt")
                .bufferedReader().use { it.readLine()?.trim() }
            if (version.isNullOrEmpty()) return
            val installed = if (marker.exists()) marker.readText().trim() else ""
            if (installed == version) return
            Log.i(tag, "deploy bundle: '$installed' -> '$version'")
            if (!datadir.exists() && !datadir.mkdirs()) {
                Log.e(tag, "deploy: cannot create $datadir")
                return
            }
            val tmp = File(activity.filesDir, "deploy-tmp")
            tmp.deleteRecursively()
            tmp.mkdirs()
            val rc = extract(activity.assets, "module/koreader-deploy.7z", tmp.absolutePath)
            if (rc != 0) {
                Log.e(tag, "deploy: 7z extract failed rc=$rc")
                tmp.deleteRecursively()
                return
            }
            var copied = 0
            var skipped = 0
            tmp.walkTopDown().forEach { src ->
                if (!src.isFile) return@forEach
                val rel = src.relativeTo(tmp)
                val dst = File(datadir, rel.path)
                if (rel.path == "settings.reader.lua" && dst.exists()) {
                    skipped++
                    return@forEach
                }
                dst.parentFile?.mkdirs()
                src.copyTo(dst, overwrite = true)
                copied++
            }
            tmp.deleteRecursively()
            // V1: user-patch LUÔN bật — xóa marker ".patches_disabled" của máy cũ
            // (nếu marker còn thì patch V1 của mình không chạy được).
            val patchMarker = File(datadir, "patches/.patches_disabled")
            if (patchMarker.exists()) {
                patchMarker.delete()
                Log.i(tag, "deploy: removed patches/.patches_disabled (V1: patches enabled)")
            }
            marker.writeText(version)
            Log.i(tag, "deploy bundle installed: $version (copied=$copied skipped=$skipped)")
            // Dọn bản deploy CŨ trong filesDir (từ APK trước): trùng tên plugin →
            // PluginLoader quét cả "plugins" (CWD=filesDir) lẫn datadir, bản CWD
            // sort SAU nên đè bản mới trong datadir (bug V3.3.1: sửa /sdcard
            // không có tác dụng vì code chạy là bản filesDir).
            for (name in arrayOf("my_ai", "vlcplayer", "ambientsound", "tts")) {
                val stale = File(activity.filesDir, "plugins/$name.koplugin")
                val fresh = File(datadir, "plugins/$name.koplugin/main.lua")
                if (stale.exists() && fresh.exists()) {
                    stale.deleteRecursively()
                    Log.i(tag, "deploy: removed stale filesDir plugin $name")
                }
            }
        } catch (e: Exception) {
            Log.e(tag, "deploy bundle error", e)
        }
    }

    private fun isNewBundle(context: Context): Boolean {
        val path = "${context.filesDir.absolutePath}/git-rev"
        return try {
            if (!File(path).exists()) {
                Log.i(tag, "New install")
                return true
            }
            context.assets.open("module/version.txt").bufferedReader().use {
                val version = it.readLine()
                val fileReader = FileReader(File(path).absolutePath)
                val bufferedReader = BufferedReader(fileReader)
                val installedVersion = bufferedReader.readLine()
                bufferedReader.close()
                return if (version == installedVersion) {
                    // Bootstrap bị NGẮT giữa chừng (ANR/kill): git-rev là file #22
                    // trong koreader.7z nhưng llapp_main.lua là #551 → git-rev đã ghi
                    // (khớp version.txt) mà core dở dang → skip vĩnh viễn + crash
                    // "cannot open llapp_main.lua" (Tab8C 2026-11-17). PHẢI bootstrap
                    // lại khi thiếu file entry-point thay vì skip.
                    if (!File(context.filesDir, "llapp_main.lua").exists()) {
                        Log.i(tag, "Incomplete bootstrap: missing llapp_main.lua → re-run")
                        true
                    } else {
                        Log.i(tag, "Skip installation for revision $version")
                        false
                    }
                } else {
                    Log.i(tag, "Found new package revision $version")
                    true
                }
            }
        } catch (e: Exception) {
            Log.i(tag, "New install")
            true
        }
    }

    private fun bootstrap(activity: Activity): Boolean {
        val filesDir = activity.filesDir.absolutePath
        activity.runOnUiThread { dialog = FramelessProgressDialog.show(activity, "") }

        // remove old files
        try {
            File(filesDir).deleteRecursively()
            File(filesDir).mkdir()
        } catch (e: IOException) {
            Log.e(tag, "Error prunning old files: $e")
        }

        /* copy regular files and extract 7z files from assets store */
        activity.assets.list("module")?.let { bundle ->
            for (asset in bundle) {
                val assetName = "module/$asset"
                // koreader-deploy.7z KHÔNG phải core: extractDeploy() copy riêng
                // sang datadir (/sdcard/koreader). Giải nén nó vào filesDir sẽ
                // sinh bản plugin CŨ song song → PluginLoader load đè bản mới.
                if (assetName != "module/version.txt" && assetName != "module/koreader-deploy.7z") {
                    when {
                        (asset.endsWith("7z")) -> {
                            /* Extract all 7z files in assets store */
                            Log.v(tag, "Uncompressing $assetName")
                            try {
                                val ok = (extract(activity.assets, assetName, filesDir) == 0)
                                if (!ok)
                                    return false
                            } catch (e: Exception) {
                                Log.e(tag, "Error extracting 7z file: $e")
                                return false
                            }
                        }
                        else -> {
                            /* Copy all regular files in assets store */
                            Log.v(tag, "Extracting $assetName")
                            try {
                                val file = File(filesDir, asset)
                                val inputStream = activity.assets.open(assetName)
                                val outputStream = FileOutputStream(file)
                                inputStream.use { source ->
                                    outputStream.use { target ->
                                        source.copyTo(target)
                                    }
                                }
                                inputStream.close()
                                outputStream.flush()
                                outputStream.close()
                            } catch (e: IOException) {
                                e.printStackTrace()
                            }
                        }
                    }
                }
            }
        }

        activity.runOnUiThread { dialog?.dismiss() }
        return true
    }

    /* dialog used while extracting assets from APK */
    private var dialog: FramelessProgressDialog? = null
    private class FramelessProgressDialog private constructor(context: Context):
        Dialog(context, R.style.FramelessDialog) {
        companion object {
            fun show(context: Context, title: CharSequence): FramelessProgressDialog {
                val dialog = FramelessProgressDialog(context)
                dialog.setTitle(title)
                dialog.setCancelable(false)
                dialog.setOnCancelListener(null)
                dialog.window?.setGravity(Gravity.BOTTOM)
                val progressBar = ProgressBar(context)
                try {
                    ContextCompat.getDrawable(context, R.drawable.discrete_spinner)
                        ?.let { spinDrawable -> progressBar.indeterminateDrawable = spinDrawable }
                } catch (e: Exception) {
                    e.printStackTrace()
                }
                /* The next line will add the ProgressBar to the dialog. */
                dialog.addContentView(progressBar, ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT)
                )
                dialog.show()
                return dialog
            }
        }
    }

    private external fun extract(assetManager: AssetManager, payload: String, output: String): Int
}
