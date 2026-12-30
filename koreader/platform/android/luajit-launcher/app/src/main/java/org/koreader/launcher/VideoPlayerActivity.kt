package org.koreader.launcher

import android.app.Activity
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Gravity
import android.view.SurfaceView
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import org.videolan.libvlc.LibVLC
import org.videolan.libvlc.Media
import org.videolan.libvlc.MediaPlayer
import org.videolan.libvlc.interfaces.IVLCVout
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/* Activity phát media bằng libvlc — mở từ Lua qua android.playMedia(path).
 * Nhận intent extra "media" = đường dẫn file local hoặc URL stream.
 *
 * D3 — spec chuẩn hoá (AUDIT-multimedia-20261109.md):
 * - State model: IDLE → LOADING → PLAYING ⇄ PAUSED → STOPPED | ENDED | ERROR
 * - Controls: Play/Pause, Stop, Seek + giờ (file), LIVE indicator (stream), Mute, Fullscreen
 * - B1: setWindowSize(surface) + queryVideoTrack retry → video scale-to-fit, căn giữa
 * - B2: pre-resolve playlist trung gian (vd /tv → live.m3u8)
 * - B3 (phương án b): khoá portrait → không bao giờ xoay display.
 */
class VideoPlayerActivity : Activity() {
    private val tag = "VideoPlayerActivity"

    private enum class State { IDLE, LOADING, PLAYING, PAUSED, STOPPED, ENDED, ERROR }

    private var libVLC: LibVLC? = null
    private var mediaPlayer: MediaPlayer? = null
    private lateinit var container: FrameLayout
    private lateinit var videoSurface: SurfaceView

    private var videoWidth = 0
    private var videoHeight = 0
    private var sarNum = 0
    private var sarDen = 0

    // State model
    private var state = State.IDLE
    private var lastPath: String? = null
    private var isLive = false
    private var userSeeking = false
    private var durationMs = 0L
    private var trackQueryTries = 0
    private var muted = false

    // Controls UI
    private lateinit var controls: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var liveBadge: TextView
    private lateinit var seekRow: LinearLayout
    private lateinit var timeCurrent: TextView
    private lateinit var seekBar: SeekBar
    private lateinit var timeTotal: TextView
    private lateinit var playPauseBtn: Button
    private lateinit var muteBtn: Button
    private lateinit var stopBtn: Button

    private val handler = Handler(Looper.getMainLooper())
    private val hideControls = Runnable {
        if (state == State.PLAYING) controls.visibility = View.GONE
    }
    private var lastWindowSize = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val mediaPath = intent.getStringExtra(EXTRA_MEDIA)
        if (mediaPath.isNullOrEmpty()) {
            Log.w(tag, "missing extra: $EXTRA_MEDIA")
            finish()
            return
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // Fullscreen (spec C): ẩn thanh trạng thái cho video.
        window.setFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN,
            WindowManager.LayoutParams.FLAG_FULLSCREEN)
        // Phương án (b) — AUDIT B3: KHÔNG để display xoay trong lúc phát.
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT

        buildUi()

        try {
            libVLC = LibVLC(this, arrayListOf("--network-caching=1500"))
            mediaPlayer = MediaPlayer(libVLC!!)

            mediaPlayer!!.setEventListener(object : MediaPlayer.EventListener {
                override fun onEvent(event: MediaPlayer.Event) {
                    when (event.type) {
                        MediaPlayer.Event.TimeChanged,
                        MediaPlayer.Event.PositionChanged -> {
                            runOnUiThread { onProgress() }
                            return
                        }
                    }
                    val name = when (event.type) {
                        MediaPlayer.Event.Opening -> "Opening"
                        MediaPlayer.Event.Buffering -> "Buffering"
                        MediaPlayer.Event.Playing -> "Playing"
                        MediaPlayer.Event.Paused -> "Paused"
                        MediaPlayer.Event.Stopped -> "Stopped"
                        MediaPlayer.Event.EndReached -> "EndReached"
                        MediaPlayer.Event.EncounteredError -> "EncounteredError"
                        MediaPlayer.Event.Vout -> "Vout"
                        MediaPlayer.Event.LengthChanged -> "LengthChanged"
                        else -> "type=${event.type}"
                    }
                    Log.i(tag, "mp event: $name")

                    // State model (spec D)
                    when (event.type) {
                        MediaPlayer.Event.Opening -> setState(State.LOADING)
                        MediaPlayer.Event.Playing -> {
                            detectLive()
                            setState(State.PLAYING)
                            runOnUiThread { restartHideTimer() }
                        }
                        MediaPlayer.Event.Paused -> setState(State.PAUSED)
                        MediaPlayer.Event.Stopped -> setState(State.STOPPED)
                        MediaPlayer.Event.EndReached -> setState(State.ENDED)
                        MediaPlayer.Event.EncounteredError -> {
                            setState(State.ERROR)
                            runOnUiThread {
                                Toast.makeText(this@VideoPlayerActivity,
                                    "VLC: không phát được nguồn này (chi tiết trong log)",
                                    Toast.LENGTH_LONG).show()
                            }
                        }
                    }
                    // B1: lấy dims video thật (callback chỉ báo reset 0×0)
                    if (event.type == MediaPlayer.Event.Vout ||
                        event.type == MediaPlayer.Event.Playing) {
                        queryVideoTrack()
                    }
                    if (event.type != MediaPlayer.Event.Playing) {
                        runOnUiThread { updateControls() }
                    }
                }
            })

            val vout = mediaPlayer!!.getVLCVout()
            vout.setVideoView(videoSurface)
            vout.attachViews(object : IVLCVout.OnNewVideoLayoutListener {
                override fun onNewVideoLayout(vout: IVLCVout, width: Int, height: Int,
                                              visibleWidth: Int, visibleHeight: Int,
                                              sarNum: Int, sarDen: Int) {
                    Log.d(tag, "onNewVideoLayout: video=${width}x$height" +
                        " vis=${visibleWidth}x$visibleHeight sar=$sarNum/$sarDen" +
                        " container=${container.width}x${container.height}")
                    // dims 0×0 = lệnh reset theo docs → bỏ qua (queryVideoTrack lo phần này)
                    if (width > 0 && height > 0) {
                        container.post { setVideoSize(width, height, sarNum, sarDen) }
                    }
                }
            })
            // B1: recompute + setWindowSize bất cứ khi nào container đổi size
            container.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
                updateVideoLayout()
            }
        } catch (e: Exception) {
            Log.e(tag, "failed to init player", e)
            releasePlayer()
            finish()
            return
        }

        // B2: URL http có thể là playlist trung gian (vd /tv) — tự resolve trước.
        if (mediaPath.startsWith("http://") || mediaPath.startsWith("https://")) {
            setState(State.LOADING)
            Log.i(tag, "resolving playlist: $mediaPath")
            Thread {
                val resolved = resolvePlaylist(mediaPath, 0)
                runOnUiThread { startPlayback(resolved) }
            }.start()
        } else {
            startPlayback(mediaPath)
        }
    }

    // ---------------------------------------------------------------- UI

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun buildUi() {
        container = FrameLayout(this)
        videoSurface = SurfaceView(this)
        container.addView(videoSurface, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT,
            Gravity.CENTER))

        controls = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0x99000000.toInt())
            isClickable = true // nuốt tap trong panel, không lọt xuống container
            setPadding(dp(10), dp(8), dp(10), dp(8))
        }

        // Row 1: trạng thái + LIVE
        val statusRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        statusText = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 14f
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        liveBadge = TextView(this).apply {
            setTextColor(Color.rgb(255, 70, 70))
            text = "● LIVE"
            textSize = 14f
            visibility = View.GONE
        }
        statusRow.addView(statusText)
        statusRow.addView(liveBadge)
        controls.addView(statusRow)

        // Row 2: seek + giờ (ẩn khi LIVE)
        seekRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            visibility = View.GONE
        }
        timeCurrent = TextView(this).apply { setTextColor(Color.LTGRAY); textSize = 13f }
        timeTotal = TextView(this).apply { setTextColor(Color.LTGRAY); textSize = 13f }
        seekBar = SeekBar(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            max = 1000
        }
        seekBar.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar, progress: Int, fromUser: Boolean) {
                if (fromUser && durationMs > 0) {
                    timeCurrent.text = fmt(progress * durationMs / 1000)
                }
            }
            override fun onStartTrackingTouch(sb: SeekBar) { userSeeking = true }
            override fun onStopTrackingTouch(sb: SeekBar) {
                userSeeking = false
                if (durationMs > 0) {
                    try {
                        mediaPlayer?.setTime(sb.progress * durationMs / 1000)
                    } catch (e: Exception) {
                        Log.w(tag, "seek failed", e)
                    }
                }
            }
        })
        val seekInner = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        seekInner.addView(timeCurrent)
        seekInner.addView(seekBar, LinearLayout.LayoutParams(
            0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        seekInner.addView(timeTotal)
        seekRow.addView(seekInner)
        controls.addView(seekRow)

        // Row 3: Play/Pause · Mute · Stop
        val buttonRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
        }
        playPauseBtn = Button(this).apply { text = "Phát" }
        muteBtn = Button(this).apply { text = "Tắt tiếng" }
        stopBtn = Button(this).apply { text = "Dừng" }
        buttonRow.addView(playPauseBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        buttonRow.addView(muteBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        buttonRow.addView(stopBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        controls.addView(buttonRow)

        container.addView(controls, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.BOTTOM))
        setContentView(container)

        // Tap ngoài panel → bật/tắt controls
        container.setOnClickListener {
            if (controls.visibility == View.VISIBLE) {
                controls.visibility = View.GONE
                handler.removeCallbacks(hideControls)
            } else {
                controls.visibility = View.VISIBLE
                if (state == State.PLAYING) restartHideTimer()
            }
        }

        playPauseBtn.setOnClickListener {
            val mp = mediaPlayer ?: return@setOnClickListener
            when (state) {
                State.PLAYING -> {
                    try { mp.pause() } catch (e: Exception) { Log.w(tag, "pause failed", e) }
                    setState(State.PAUSED)
                }
                State.PAUSED -> {
                    try { mp.play() } catch (e: Exception) { Log.w(tag, "play failed", e) }
                }
                State.ENDED -> {
                    try {
                        mp.setTime(0)
                        mp.play()
                    } catch (e: Exception) { Log.w(tag, "replay failed", e) }
                }
                State.STOPPED, State.ERROR, State.IDLE -> lastPath?.let { startPlayback(it) }
                State.LOADING -> {}
            }
        }
        muteBtn.setOnClickListener {
            muted = !muted
            try {
                mediaPlayer?.setVolume(if (muted) 0 else 100)
            } catch (e: Exception) { Log.w(tag, "setVolume failed", e) }
            muteBtn.text = if (muted) "Bật tiếng" else "Tắt tiếng"
        }
        stopBtn.setOnClickListener { finish() } // Stop → đóng (onDestroy giải phóng)
    }

    private fun restartHideTimer() {
        handler.removeCallbacks(hideControls)
        handler.postDelayed(hideControls, 4000)
    }

    private fun setState(s: State) {
        state = s
        runOnUiThread { updateControls() }
    }

    // UI phản ánh state THẬT từ backend (spec D)
    private fun updateControls() {
        statusText.text = when (state) {
            State.IDLE -> "Sẵn sàng"
            State.LOADING -> "Đang tải…"
            State.PLAYING -> "Đang phát"
            State.PAUSED -> "Tạm dừng"
            State.STOPPED -> "Đã dừng"
            State.ENDED -> "Đã phát xong"
            State.ERROR -> "Lỗi phát"
        }
        liveBadge.visibility =
            if (isLive && (state == State.PLAYING || state == State.LOADING)) View.VISIBLE else View.GONE
        playPauseBtn.text = when (state) {
            State.PLAYING -> "Tạm dừng"
            State.ENDED -> "Phát lại"
            else -> "Phát"
        }
        playPauseBtn.isEnabled = state != State.LOADING
        seekRow.visibility =
            if (!isLive && (state == State.PLAYING || state == State.PAUSED || state == State.ENDED))
                View.VISIBLE else View.GONE
        if (state == State.PLAYING) {
            restartHideTimer()
        } else {
            handler.removeCallbacks(hideControls)
            controls.visibility = View.VISIBLE
        }
    }

    private fun fmt(ms: Long): String {
        val totalSec = ms / 1000
        val h = totalSec / 3600
        val m = (totalSec % 3600) / 60
        val s = totalSec % 60
        return if (h > 0) String.format("%d:%02d:%02d", h, m, s)
               else String.format("%02d:%02d", m, s)
    }

    private fun onProgress() {
        if (userSeeking) return
        val mp = mediaPlayer ?: return
        try {
            val len = mp.length
            if (len > 0) {
                durationMs = len
                val pos = mp.time
                timeCurrent.text = fmt(pos)
                timeTotal.text = fmt(len)
                seekBar.progress = ((pos * 1000L) / len).toInt()
            }
        } catch (e: Exception) {
            // ignore
        }
    }

    private fun detectLive() {
        val path = lastPath ?: return
        val looksLive = path.endsWith(".m3u8", ignoreCase = true) ||
            path.endsWith(".m3u", ignoreCase = true)
        val len = try { mediaPlayer?.length ?: 0L } catch (e: Exception) { 0L }
        isLive = looksLive || len <= 0
        if (isLive) durationMs = 0L
        Log.i(tag, "detectLive=$isLive (length=$len)")
    }

    // ------------------------------------------------------- layout (B1)

    // Căn video theo aspect ratio, căn giữa trên container + báo window cho VLC.
    private fun setVideoSize(width: Int, height: Int, sarNum: Int, sarDen: Int) {
        videoWidth = width
        videoHeight = height
        this.sarNum = sarNum
        this.sarDen = sarDen
        updateVideoLayout()
    }

    private fun updateVideoLayout() {
        val displayW = container.width
        val displayH = container.height
        if (displayW == 0 || displayH == 0) {
            Log.d(tag, "updateVideoLayout: skip (container chưa layout)")
            return
        }
        val lp = videoSurface.layoutParams as FrameLayout.LayoutParams
        val targetW: Int
        val targetH: Int
        if (videoWidth == 0 || videoHeight == 0) {
            targetW = FrameLayout.LayoutParams.MATCH_PARENT
            targetH = FrameLayout.LayoutParams.MATCH_PARENT
        } else {
            val sar = if (sarNum > 0 && sarDen > 0) sarNum.toDouble() / sarDen else 1.0
            val aspect = videoWidth.toDouble() * sar / videoHeight
            var w = displayW
            var h = (displayW / aspect).toInt()
            if (h > displayH) {
                h = displayH
                w = (displayH * aspect).toInt()
            }
            targetW = w
            targetH = h
        }
        if (lp.width != targetW || lp.height != targetH) {
            Log.d(tag, "updateVideoLayout: surface ${lp.width}x${lp.height} → ${targetW}x${targetH}")
            lp.width = targetW
            lp.height = targetH
            videoSurface.layoutParams = lp
        }
        // B1: báo kích thước CỬA SỔ (canvas SurfaceView) cho VLC — thiếu nó thì
        // vis=0×0 và VLC render video native-size ở góc (đã chẩn đoán).
        videoSurface.post {
            val sw = videoSurface.width
            val sh = videoSurface.height
            if (sw > 0 && sh > 0) {
                val key = "${sw}x$sh"
                if (key != lastWindowSize) {
                    lastWindowSize = key
                    Log.i(tag, "setWindowSize $key")
                    try {
                        mediaPlayer?.getVLCVout()?.setWindowSize(sw, sh)
                    } catch (e: Exception) {
                        Log.w(tag, "setWindowSize failed", e)
                    }
                }
            }
        }
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        container.post { updateVideoLayout() }
    }

    // B1: query dims từ video track (MediaPlayer không có getVideoWidth;
    // getCurrentVideoTrack().width/height có) — retry vì có thể populate trễ.
    private fun queryVideoTrack() {
        val track = try { mediaPlayer?.currentVideoTrack } catch (e: Exception) { null }
        if (track != null && track.width > 0 && track.height > 0) {
            Log.i(tag, "video track dims: ${track.width}x${track.height}")
            trackQueryTries = 0
            container.post { setVideoSize(track.width, track.height, 0, 0) }
        } else if (trackQueryTries < 10) {
            trackQueryTries++
            Log.i(tag, "video track dims: chưa rõ (track=${track != null}), retry #$trackQueryTries")
            container.postDelayed({ queryVideoTrack() }, 500)
        } else {
            Log.w(tag, "video track dims: vẫn 0 sau ${trackQueryTries} lần thử")
        }
    }

    // ------------------------------------------------- playback (B2)

    // Đệ quy resolve playlist trung gian (master/variant) → URL media cuối.
    // Playlist media (chỉ segment relative, không dòng http) → giữ nguyên URL.
    private fun resolvePlaylist(url: String, depth: Int): String {
        if (depth >= 3) return url
        return try {
            val conn = URL(url).openConnection() as HttpURLConnection
            conn.connectTimeout = 5000
            conn.readTimeout = 5000
            conn.instanceFollowRedirects = true
            conn.connect()
            val len = conn.contentLength
            val text = if (conn.responseCode in 200..299 && len in -1..200_000) {
                conn.inputStream.bufferedReader().use { it.readText() }
            } else {
                conn.disconnect()
                Log.w(tag, "resolve: HTTP ${conn.responseCode} len=$len → play original")
                return url
            }
            conn.disconnect()
            if (text.contains("#EXTM3U")) {
                val next = text.lineSequence()
                    .map { it.trim() }
                    .firstOrNull { it.startsWith("http://") || it.startsWith("https://") }
                if (next != null && next != url) {
                    Log.i(tag, "playlist #$depth resolved → $next")
                    return resolvePlaylist(next, depth + 1)
                }
            }
            url
        } catch (e: Exception) {
            Log.w(tag, "playlist resolve failed: ${e.message} → play original")
            url
        }
    }

    private fun startPlayback(path: String) {
        try {
            lastPath = path
            trackQueryTries = 0
            durationMs = 0L
            isLive = false
            val uri: Uri = if (path.contains("://", ignoreCase = true)) {
                Uri.parse(path)
            } else {
                Uri.fromFile(File(path))
            }
            val media = Media(libVLC!!, uri)
            media.setHWDecoderEnabled(true, false)
            mediaPlayer!!.media = media
            media.release()
            setState(State.LOADING)
            mediaPlayer!!.play()
            Log.i(tag, "playing: $path")
        } catch (e: Exception) {
            Log.e(tag, "failed to start playback", e)
            setState(State.ERROR)
            releasePlayer()
            finish()
        }
    }

    // ------------------------------------------------- teardown

    private fun releasePlayer() {
        handler.removeCallbacks(hideControls)
        mediaPlayer?.let {
            try {
                it.getVLCVout().detachViews()
                it.stop()
                it.release()
            } catch (e: Exception) {
                Log.w(tag, "mediaPlayer release error", e)
            }
        }
        mediaPlayer = null
        libVLC?.release()
        libVLC = null
    }

    override fun onDestroy() {
        releasePlayer()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_MEDIA = "media"
    }
}
