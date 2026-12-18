package dev.phonebridge.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.view.Surface
import android.util.Log
import dev.phonebridge.protocol.CastProtocol
import dev.phonebridge.protocol.CastVideoConfig
import dev.phonebridge.protocol.ProtocolError
import dev.phonebridge.transport.lan.CastProvider
import dev.phonebridge.transport.lan.CastSession
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

private const val REQUEST_CHANNEL_ID = "cast_request"
private const val REQUEST_NOTIF_ID = 44

/** Public UI facade that does not expose transport-layer types to :feature:link. */
object CastAuthorization {
    const val ACTION_REQUEST = "dev.phonebridge.cast.REQUEST"
    @JvmStatic fun authorizationIntent(context: Context): Intent = AndroidCastProvider.authorizationIntent(context)
    @JvmStatic fun startAuthorized(context: Context, resultCode: Int, data: Intent) = AndroidCastProvider.startAuthorized(context, resultCode, data)
    @JvmStatic fun cancelAuthorizationRequest() = AndroidCastProvider.cancelAuthorizationRequest()
    @JvmStatic fun stopAuthorization(context: Context) = AndroidCastProvider.stopAuthorization(context)
}

/** Owns the user-authorized MediaProjection and creates real H.264 sessions, never screenshots. */
internal object AndroidCastProvider : CastProvider {
    private val lock = Any()
    private var projection: MediaProjection? = null
    private var active: AndroidCastSession? = null
    private var appContext: Context? = null
    private var pending: CountDownLatch? = null
    private var authorizationError: String? = null

    fun initialize(context: Context) {
        appContext = context.applicationContext
    }

    @JvmStatic
    fun authorizationIntent(context: Context): Intent =
        (context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager).createScreenCaptureIntent()

    @JvmStatic
    fun startAuthorized(context: Context, resultCode: Int, data: Intent) {
        val intent = Intent(context, CastService::class.java)
            .setAction(CastService.ACTION_AUTHORIZE)
            .putExtra(CastService.EXTRA_RESULT_CODE, resultCode)
            .putExtra(CastService.EXTRA_RESULT_DATA, data)
        context.startForegroundService(intent)
    }

    @JvmStatic
    fun stopAuthorization(context: Context) {
        cancelAuthorizationRequest()
        context.startService(Intent(context, CastService::class.java).setAction(CastService.ACTION_STOP))
    }

    internal fun attachProjection(context: Context, resultCode: Int, data: Intent) {
        Log.i("PhoneBridgeCast", "attach projection")
        initialize(context)
        val manager = context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        val created = manager.getMediaProjection(resultCode, data)
            ?: throw ProtocolError(403, "cast_disabled", "MediaProjection authorization was not granted")
        synchronized(lock) {
            active?.close()
            projection?.stop()
            projection = created
        }
        created.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                Log.i("PhoneBridgeCast", "projection onStop")
                synchronized(lock) {
                    if (projection === created) projection = null
                    active?.close()
                    active = null
                }
            }
        }, Handler(Looper.getMainLooper()))
        synchronized(lock) {
            authorizationError = null
            pending?.countDown()
        }
    }

    fun cancelAuthorizationRequest() {
        synchronized(lock) {
            authorizationError = "cast_denied"
            pending?.countDown()
        }
    }

    private fun ensureProjection(): MediaProjection {
        val wait = synchronized(lock) {
            projection?.let { return it }
            if (active != null || pending != null) throw ProtocolError(409, "cast_busy", "another cast request is already active")
            authorizationError = null
            CountDownLatch(1).also { pending = it }
        }
        val context = appContext ?: throw ProtocolError(403, "cast_disabled", "cast service is not initialized")
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?.setAction(CastAuthorization.ACTION_REQUEST)
            ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            ?: throw ProtocolError(403, "cast_disabled", "cannot open the PhoneBridge authorization page")
        val nm = context.getSystemService(NotificationManager::class.java)
        nm?.createNotificationChannel(NotificationChannel(REQUEST_CHANNEL_ID, "PhoneBridge 投屏请求", NotificationManager.IMPORTANCE_HIGH))
        val open = PendingIntent.getActivity(context, 44, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification = Notification.Builder(context, REQUEST_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_link)
            .setContentTitle("电脑请求实时投屏")
            .setContentText("点击打开系统屏幕采集授权")
            .setContentIntent(open)
            .setAutoCancel(true)
            .setCategory(Notification.CATEGORY_CALL)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .build()
        runCatching { nm?.notify(REQUEST_NOTIF_ID, notification) }
        runCatching { context.startActivity(launch) }
            .onFailure { Log.w("PhoneBridgeCast", "background authorization launch failed; use notification", it) }
        val granted = wait.await(65, TimeUnit.SECONDS)
        val error = synchronized(lock) {
            if (pending === wait) pending = null
            authorizationError
        }
        runCatching { nm?.cancel(REQUEST_NOTIF_ID) }
        if (!granted) throw ProtocolError(504, "cast_timeout", "screen capture authorization timed out")
        if (error != null) throw ProtocolError(403, error, "screen capture authorization was denied")
        return synchronized(lock) {
            projection ?: throw ProtocolError(403, "cast_denied", "screen capture authorization was not granted")
        }
    }

    override fun open(config: CastVideoConfig): CastSession {
        synchronized(lock) {
            if (active != null) throw ProtocolError(409, "cast_busy", "another cast is already active")
        }
        val authorized = ensureProjection()
        val session = AndroidCastSession(appContext ?: throw ProtocolError(403, "cast_disabled", "cast authorization context unavailable"), authorized, config) {
            // Android 14+ consent tokens are single-use for active capture. Mark the
            // capability consumed as soon as this stream ends instead of failing the
            // next HTTP request with an opaque invalid-projection error.
            val expired = synchronized(lock) {
                if (active === it) active = null
                val current = projection
                if (current === authorized) projection = null
                current?.takeIf { it === authorized }
            }
            expired?.stop()
        }
        synchronized(lock) { active = session }
        return session
    }

    fun closeActive() {
        synchronized(lock) {
            active?.close()
            active = null
        }
    }

    fun detachProjection() {
        cancelAuthorizationRequest()
        synchronized(lock) {
            active?.close()
            active = null
            projection?.stop()
            projection = null
        }
    }
}

private class AndroidCastSession(
    private val context: Context,
    private val projection: MediaProjection,
    private val config: CastVideoConfig,
    private val onClosed: (AndroidCastSession) -> Unit,
) : CastSession {
    private val running = AtomicBoolean(true)
    private var codec: MediaCodec? = null
    private var display: VirtualDisplay? = null
    private var inputSurface: Surface? = null
    override var physicalWidth: Int = 0
        private set
    override var physicalHeight: Int = 0
        private set
    private val metrics = android.util.DisplayMetrics()
    private val width: Int
    private val height: Int

    init {
        val manager = context.getSystemService(DisplayManager::class.java)
            ?: throw ProtocolError(500, "internal", "DisplayManager unavailable")
        manager.getDisplay(android.view.Display.DEFAULT_DISPLAY).getRealMetrics(metrics)
        physicalWidth = metrics.widthPixels
        physicalHeight = metrics.heightPixels
        val scale = minOf(1f, config.maxWidth.toFloat() / physicalWidth.toFloat())
        width = (physicalWidth * scale).toInt().coerceAtLeast(2).and(-2)
        height = (physicalHeight * scale).toInt().coerceAtLeast(2).and(-2)
    }

    override fun stream(output: OutputStream) {
        Log.i("PhoneBridgeCast", "stream start ${width}x${height} running=${running.get()}")
        val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, config.bitrate)
            setInteger(MediaFormat.KEY_FRAME_RATE, config.fps)
            setFloat(MediaFormat.KEY_I_FRAME_INTERVAL, 1f)
        }
        try {
            codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC).also {
                it.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                inputSurface = it.createInputSurface()
                it.start()
            }
            display = projection.createVirtualDisplay(
                "PhoneBridgeCast",
                width,
                height,
                metrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                inputSurface,
                null,
                null,
            ) ?: throw IOException("createVirtualDisplay failed")
            Log.i("PhoneBridgeCast", "virtual display created")
            val info = MediaCodec.BufferInfo()
            var sequence = 0L
            while (running.get()) {
                when (val index = codec!!.dequeueOutputBuffer(info, 20_000L)) {
                    MediaCodec.INFO_TRY_AGAIN_LATER -> Unit
                    MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        val changed = codec!!.outputFormat
                        val parts = ArrayList<ByteArray>()
                        for (key in arrayOf("csd-0", "csd-1")) {
                            val buf = changed.getByteBuffer(key) ?: continue
                            val bytes = ByteArray(buf.remaining())
                            buf.get(bytes)
                            if (bytes.isNotEmpty()) parts.add(bytes)
                        }
                        if (parts.isNotEmpty()) {
                            val size = parts.sumOf { it.size }
                            val payload = ByteArray(size)
                            var offset = 0
                            for (part in parts) {
                                part.copyInto(payload, offset)
                                offset += part.size
                            }
                            output.write(CastProtocol.frame(
                                payload,
                                CastProtocol.FLAG_CODEC_CONFIG or CastProtocol.FLAG_KEY_FRAME,
                                width,
                                height,
                                0L,
                                sequence++,
                            ))
                            output.flush()
                        }
                    }
                    else -> {
                        if (index < 0) continue
                        try {
                            if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                                Log.i("PhoneBridgeCast", "encoder EOS")
                                break
                            }
                            val source = codec!!.getOutputBuffer(index)
                            if (source != null && info.size > 0) {
                                source.position(info.offset)
                                source.limit(info.offset + info.size)
                                val payload = ByteArray(info.size)
                                source.get(payload)
                                var flags = 0
                                if ((info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                                    flags = flags or CastProtocol.FLAG_CODEC_CONFIG or CastProtocol.FLAG_KEY_FRAME
                                }
                                if ((info.flags and MediaCodec.BUFFER_FLAG_SYNC_FRAME) != 0) {
                                    flags = flags or CastProtocol.FLAG_KEY_FRAME
                                }
                                output.write(CastProtocol.frame(payload, flags, width, height, info.presentationTimeUs, sequence++))
                                output.flush()
                            }
                        } finally {
                            codec!!.releaseOutputBuffer(index, false)
                        }
                    }
                }
            }
        } finally {
            Log.i("PhoneBridgeCast", "stream finally running=${running.get()}")
            close()
        }
    }

    override fun close() {
        if (!running.compareAndSet(true, false)) return
        Log.i("PhoneBridgeCast", "session close")
        runCatching { display?.release() }
        runCatching { codec?.stop() }
        runCatching { codec?.release() }
        runCatching { inputSurface?.release() }
        display = null
        codec = null
        inputSurface = null
        onClosed(this)
    }
}

/** Foreground lifetime required by Android 14+ MediaProjection. */
class CastService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Log.i("PhoneBridgeCast", "service action=${intent?.action} startId=$startId")
        when (intent?.action) {
            ACTION_AUTHORIZE -> {
                startCastForeground()
                val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0)
                val data = intent.getParcelableExtra<Intent>(EXTRA_RESULT_DATA)
                if (data == null) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                try {
                    AndroidCastProvider.attachProjection(this, resultCode, data)
                } catch (_: Exception) {
                    AndroidCastProvider.detachProjection()
                    stopSelf()
                    return START_NOT_STICKY
                }
                // A consent intent is single-use. Never ask Android to recreate/re-deliver it.
                return START_NOT_STICKY
            }
            ACTION_STOP -> {
                AndroidCastProvider.detachProjection()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            else -> return START_NOT_STICKY
        }
    }

    override fun onDestroy() {
        AndroidCastProvider.detachProjection()
        super.onDestroy()
    }

    private fun startCastForeground() {
        val nm = getSystemService(NotificationManager::class.java)
        nm?.createNotificationChannel(NotificationChannel(CHANNEL_ID, "PhoneBridge 实时投屏", NotificationManager.IMPORTANCE_LOW))
        val launch = packageManager.getLaunchIntentForPackage(packageName)
        val open = PendingIntent.getActivity(
            this,
            0,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this,
            0,
            Intent(this, CastService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_link)
            .setContentTitle("PhoneBridge 实时投屏")
            .setContentText("正在进行连续 H.264 屏幕采集")
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .addAction(Notification.Action.Builder(null, "停止当前投屏", stop).build())
            .build()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIF_ID, notification)
        }
    }

    companion object {
        const val ACTION_AUTHORIZE = "dev.phonebridge.cast.AUTHORIZE"
        const val ACTION_STOP = "dev.phonebridge.cast.STOP"
        const val EXTRA_RESULT_CODE = "resultCode"
        const val EXTRA_RESULT_DATA = "resultData"
        private const val NOTIF_ID = 2
        private const val CHANNEL_ID = "cast"
    }
}
