// TtsHelper — helper cho plugin TTS KOReader (V3, spike GĐ1-B).
//
// Lý do tồn tại: trên Android 16, new TextToSpeech(context, NULL) CRASH
// (IncompatibleClassChangeError trong dispatchOnInit — listener null gọi
// interface method). Lua/JNI không thể tự tạo object implement Java interface,
// nên listener được tạo tại đây (lambda SAM) và Lua chỉ poll initStatus().
//
// Gap-fix 2026-11-19: thêm UtteranceProgressListener per-utterance
// (onDone/onError theo utteranceId) → Lua poll isDone/isError → pre-queue
// nhiều câu vào queue (engine synth nối tiếp, không còn delay mỗi dấu ".").
// isSpeaking() (whole-queue) KHÔNG đủ cho pre-queue nên phải có listener.
//
// JNI (từ Lua):
//   FindClass "org/koreader/launcher/TtsHelper"
//   CallStaticObjectMethodA create  "(Landroid/content/Context;)Landroid/speech/tts/TextToSpeech;"
//   CallStaticIntMethodA    initStatus "()I"  → 0=SUCCESS, -1=ERROR, MIN_VALUE=chưa xong
//   CallStaticBooleanMethodA isDone  "(Ljava/lang/String;)Z"
//   CallStaticBooleanMethodA isError "(Ljava/lang/String;)Z"
//   CallStaticVoidMethodA    markAllError "()V" — stop() không bắn onDone cho
//     utterance bị hủy → đánh dấu để status không treo "running" vĩnh viễn.
package org.koreader.launcher

import android.content.Context
import android.content.Intent
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import java.util.concurrent.ConcurrentHashMap

object TtsHelper {
    private const val TAG = "TtsHelper"

    @Volatile
    private var initStatus: Int = Int.MIN_VALUE

    // utteranceId -> "done" | "error" (thread-safe: callback chạy trên
    // binder thread, Lua poll từ main thread).
    private val progress: ConcurrentHashMap<String, String> = ConcurrentHashMap()

    @JvmStatic
    fun create(context: Context): TextToSpeech {
        initStatus = Int.MIN_VALUE
        progress.clear()
        val tts = TextToSpeech(context, TextToSpeech.OnInitListener { status ->
            initStatus = status
            Log.i(TAG, "onInit status=$status")
        })
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String) {
                // utterance bắt đầu được engine xử lý — không cần ghi
            }

            override fun onDone(id: String) {
                progress[id] = "done"
            }

            @Deprecated("Deprecated in Java")
            override fun onError(id: String) {
                progress[id] = "error"
                Log.w(TAG, "utterance error id=$id")
            }

            override fun onError(id: String, errorCode: Int) {
                progress[id] = "error"
                Log.w(TAG, "utterance error id=$id code=$errorCode")
            }
        })
        return tts
    }

    @JvmStatic
    fun initStatus(): Int = initStatus

    @JvmStatic
    fun isDone(id: String): Boolean = progress[id] == "done"

    @JvmStatic
    fun isError(id: String): Boolean = progress[id] == "error"

    // Đánh dấu mọi utterance theo dõi là error — gọi khi stop()/cancel_all:
    // engine KHÔNG bắn onDone cho utterance bị hủy → tránh status treo.
    @JvmStatic
    fun markAllError() {
        for (key in progress.keys) {
            progress[key] = "error"
        }
    }

    // Việc #3 (07/12/2026): cầu JNI cho tts_fgs.lua — start/stop TtsService
    // (foreground mediaPlayback + wake lock, giữ TTS đọc nền khi tắt màn
    // hình). Bọc try/catch: APK cũ thiếu service / API lạ → log, không crash.
    @JvmStatic
    fun startTtsService(context: Context) {
        try {
            val intent = Intent(context, TtsService::class.java)
                .setAction(TtsService.ACTION_START)
            if (android.os.Build.VERSION.SDK_INT >=
                android.os.Build.VERSION_CODES.O
            ) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        } catch (e: Exception) {
            Log.w(TAG, "startTtsService failed: ${e.message}")
        }
    }

    @JvmStatic
    fun stopTtsService(context: Context) {
        try {
            context.stopService(Intent(context, TtsService::class.java))
        } catch (e: Exception) {
            Log.w(TAG, "stopTtsService failed: ${e.message}")
        }
    }
}
