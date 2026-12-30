package org.koreader.launcher

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log

// TtsService — foreground service GIỮ TTS ĐỌC NỀN (việc #3 ELITE, 07/12/2026).
//
// Vấn đề: TTS (system engine + Piper sherpa worker + JNIPlayer/AudioTrack)
// chạy trong process MainActivity. Tắt màn hình / app vào background trên
// Android 14+ (elite targetSdk 36) → process vào cached → CPU ngủ/kill →
// đọc ngưng giữa chừng, resume phải mở lại engine.
// Giải pháp: khi bắt đầu đọc (tts main.lua → tts_fgs.lua → TtsHelper),
// start service này → startForeground + PARTIAL_WAKE_LOCK → process giữ
// mức foreground + CPU thức → TTS/Piper đọc tiếp khi tắt màn hình.
// Dừng đọc → stopService + release lock.
//
// Loại FGS = mediaPlayback (phát audio; KHÔNG phải microphone — service này
// không ghi âm; voiceinput dùng đường khác). API 34 bắt buộc quyền con
// FOREGROUND_SERVICE_MEDIA_PLAYBACK (khai trong src/elite manifest) + type
// truyền vào startForeground(…, TYPE_MEDIA_PLAYBACK), thiếu → crash
// ForegroundServiceTypeNotAllowedException trên target 34+.
//
// Phạm vi: service nằm ở main sourceSet (build cả 3 flavor) nhưng CHỈ elite
// khai manifest + Lua chỉ start khi flavor=="elite" (tts_fgs.lua guard) →
// FULL/LITE hành vi cũ nguyên.
class TtsService : Service() {

    companion object {
        const val ACTION_START = "org.koreader.launcher.tts.START"
        const val ACTION_STOP = "org.koreader.launcher.tts.STOP"
        private const val TAG = "TtsService"
        private const val NOTIF_ID = 1001
        private const val CHANNEL_ID = "tts_reading"
    }

    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "KhoSach:Tts")
            wakeLock?.setReferenceCounted(false)
        } catch (e: Exception) {
            Log.w(TAG, "wake lock create failed: ${e.message}")
            wakeLock = null
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                Log.i(TAG, "stop requested")
                stopSelf()
                return START_NOT_STICKY
            }
            else -> {
                startForegroundNow()
                try {
                    if (wakeLock?.isHeld != true) {
                        wakeLock?.acquire()
                        Log.i(TAG, "wake lock acquired")
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "wake lock acquire failed: ${e.message}")
                }
                // NOT_STICKY: process bị kill thì Lua/SM cũng mất — không tự
                // đọc tiếp; lần ▶ sau mở lại sạch. Tránh service ma.
                return START_NOT_STICKY
            }
        }
    }

    private fun startForegroundNow() {
        val notif = buildNotification()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIF_ID, notif,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                )
            } else {
                @Suppress("DEPRECATION")
                startForeground(NOTIF_ID, notif)
            }
            Log.i(TAG, "foreground started (mediaPlayback)")
        } catch (e: Exception) {
            // API 34+: thiếu type/quyền con → crash nếu không bắt. Log + thả
            // service để app không chết (TTS vẫn thử đọc foreground như cũ).
            Log.w(TAG, "startForeground failed: ${e.message}")
            stopSelf()
        }
    }

    private fun buildNotification(): Notification {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL_ID, "Đang đọc sách",
                NotificationManager.IMPORTANCE_LOW
            )
            ch.description = "Giữ đọc sách khi tắt màn hình"
            nm.createNotificationChannel(ch)
        }
        val stopIntent = Intent(this, TtsService::class.java).setAction(ACTION_STOP)
        val stopPi = PendingIntent.getService(
            this, 0, stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return builder
            .setContentTitle("Kho Sách đang đọc")
            .setContentText("Chạm Dừng để ngừng đọc")
            .setSmallIcon(applicationInfo.icon)
            .addAction(android.R.drawable.ic_media_pause, "Dừng", stopPi)
            .setOngoing(true)
            .build()
    }

    override fun onDestroy() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
                Log.i(TAG, "wake lock released")
            }
        } catch (e: Exception) {
            Log.w(TAG, "wake lock release failed: ${e.message}")
        }
        wakeLock = null
        super.onDestroy()
    }
}
