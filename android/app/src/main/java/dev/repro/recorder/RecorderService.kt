package dev.repro.recorder

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.view.WindowManager
import java.util.UUID

internal enum class Phase { IDLE, STARTING, RECORDING, SAVING, SENDING }
internal data class Status(
    val phase: Phase = Phase.IDLE,
    val clipId: String? = null,
    val started: Long = 0,
    val markers: Int = 0,
    val progress: Int = 0,
    val message: String? = null,
    val countdownConsent: String? = null,
) {
    val busy get() = phase != Phase.IDLE
    val elapsed get() = if (started > 0) SystemClock.elapsedRealtime() - started else 0L
}

/** The activity and foreground service run in one process. No recording permission is persisted. */
internal object Session {
    @Volatile var state = Status()
        private set
    // Only one foreground activity can claim an automatic countdown for this take.
    @Synchronized fun claimCountdown(status: Status): Boolean {
        if (state !== status || status.countdownConsent == null) return false
        state = status.copy(countdownConsent = null)
        return true
    }

    @Synchronized fun publish(status: Status) {
        state = status
    }
}

class RecorderService : Service() {
    companion object {
        const val START = "record"
        const val MARK = "mark"
        const val STOP = "stop"
        const val SEND = "send"
        const val CANCEL = "cancel"
        const val CLIP = "clip"
        const val GRANT = "grant"
        const val MIC = "mic"
        const val AUTO = "auto"
        const val BINDING = "binding"
        const val CONFIRMED_PREVIOUS = "confirmedPrevious"
        private const val CHANNEL = "repro.capture"
        private const val FOREGROUND_ID = 15
        private const val RESULT_ID = 16
        fun action(context: Context, action: String) = Intent(context, RecorderService::class.java).setAction(action)
    }

    private val notifications by lazy { getSystemService(NotificationManager::class.java)!! }
    private val library by lazy { Library(this) }
    private val vault by lazy { Vault(this) }
    private val workerThread = HandlerThread("ReproCapture")
    private lateinit var worker: Handler
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var recorder: MediaRecorder? = null
    private var recording = false
    private var automatic: Connection? = null
    private lateinit var id: String
    private var created = 0L
    private val marks = mutableListOf<Marker>()
    private val api = CaptureApi()
    @Volatile private var closed = false
    private val callback = object : MediaProjection.Callback() {
        override fun onStop() = finishRecording()
    }

    override fun onCreate() {
        super.onCreate()
        workerThread.start()
        worker = Handler(workerThread.looper)
        notifications.createNotificationChannel(
            NotificationChannel(CHANNEL, "Recording and sending", NotificationManager.IMPORTANCE_LOW)
        )
    }

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            STOP -> worker.post { finishRecording() }
            MARK -> worker.post { addMarker() }
            CANCEL -> Thread { api.cancel() }.start()
            START, SEND -> if (!Session.state.busy) {
                val capture = intent.action == START
                val mic = intent.getBooleanExtra(MIC, false)
                val consent = intent.getStringExtra(AUTO)
                val binding = intent.getByteArrayExtra(BINDING)
                id = if (capture) UUID.randomUUID().toString() else intent.getStringExtra(CLIP).orEmpty()
                if (!validId(id)) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                Session.publish(Status(if (capture) Phase.STARTING else Phase.SENDING, id))
                var type = if (capture) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0
                if (capture && mic) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                if (!capture || consent != null) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                try {
                    startForeground(FOREGROUND_ID, notice(!capture), type)
                    worker.post {
                        if (capture) {
                            automatic = if (consent != null) vault.read()?.automaticDestination(binding, consent) else null
                            beginRecording(intent, mic)
                        } else {
                            val paired = vault.read()?.entries?.singleOrNull {
                                it.matches(binding) && (consent == null || (it.countdown && it.consent == consent))
                            }
                            send(library.get(id), paired, intent.getStringExtra(CONFIRMED_PREVIOUS))
                        }
                    }
                } catch (_: Exception) {
                    finishTask("Couldn’t start. Check Android permissions and try again.")
                }
            }
            else -> stopSelf()
        }
        if (!Session.state.busy) stopSelf()
        return START_NOT_STICKY
    }

    @Suppress("DEPRECATION")
    private fun beginRecording(intent: Intent, mic: Boolean) {
        try {
            val grant = requireNotNull(intent.getParcelableExtra<Intent>(GRANT))
            val manager = getSystemService(MediaProjectionManager::class.java)!!
            val screen = requireNotNull(manager.getMediaProjection(Activity.RESULT_OK, grant))
            projection = screen
            screen.registerCallback(callback, worker)

            val bounds = getSystemService(WindowManager::class.java)!!.maximumWindowMetrics.bounds
            val (width, height) = videoSize(bounds.width(), bounds.height())
            val capture = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(this) else MediaRecorder()
            recorder = capture
            capture.apply {
                if (mic) setAudioSource(MediaRecorder.AudioSource.MIC)
                setVideoSource(MediaRecorder.VideoSource.SURFACE)
                setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                setVideoEncoder(MediaRecorder.VideoEncoder.H264)
                setVideoSize(width, height)
                setVideoFrameRate(30)
                setVideoEncodingBitRate(3_800_000)
                if (mic) {
                    setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                    setAudioSamplingRate(44_100)
                    setAudioEncodingBitRate(96_000)
                }
                setMaxDuration(MAX_TIME)
                setMaxFileSize(MAX_BYTES - 4 * 1024 * 1024)
                setOutputFile(library.video(id))
                setOnInfoListener { _, what, _ ->
                    if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED ||
                        what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) {
                        worker.post { finishRecording() }
                    }
                }
                setOnErrorListener { _, _, _ -> worker.post { finishRecording(interrupted = true) } }
                prepare()
            }
            display = requireNotNull(screen.createVirtualDisplay(
                "Repro", width, height, resources.configuration.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, capture.surface, null, worker,
            ))
            capture.start()
            recording = true
            created = System.currentTimeMillis()
            Session.publish(Status(Phase.RECORDING, id, SystemClock.elapsedRealtime()))
            updateNotice(notice(false))
            worker.postDelayed({ finishRecording() }, MAX_TIME - 1000L)
        } catch (_: Exception) {
            release()
            library.video(id).delete()
            finishTask("Couldn’t start recording. Check permissions and free space, then try again.")
        }
    }

    private fun addMarker() {
        if (!recording || marks.size >= MAX_MARKERS) return
        val current = Session.state
        marks.add(Marker(current.elapsed.toInt(), "Marker " + (marks.size + 1)))
        Session.publish(current.copy(markers = marks.size))
        updateNotice(notice(false))
    }

    private fun release() {
        if (recording) {
            recording = false
            // System-enforced duration and size limits may already have finalized the MP4.
            runCatching { recorder?.stop() }
        }
        runCatching { display?.release() }
        runCatching { recorder?.release() }
        runCatching { projection?.unregisterCallback(callback) }
        runCatching { projection?.stop() }
        recorder = null
        display = null
        projection = null
    }

    private fun finishRecording(interrupted: Boolean = false) {
        if (!recording) return
        Session.publish(Session.state.copy(phase = Phase.SAVING))
        release()
        val clip = try {
            library.finish(id, created, marks)
        } catch (_: IndexFailure) {
            finishTask("The video is on this device. Free some space and reopen Repro to restore it to the library.")
            return
        } catch (_: Exception) {
            library.video(id).delete()
            finishTask("No playable video was saved. Try a longer recording and check free space.")
            return
        }
        val target = automatic
        val latest = target?.let { vault.read()?.automaticDestination(it.binding(), it.consent) }
        if (target != null && !interrupted && !closed && latest?.target == target.target) {
            if (target.countdown) finishTask("Saved on this device.", clip, target.consent)
            else send(clip, target)
        } else {
            finishTask(if (interrupted) "Recording interrupted. Saved on this device." else "Saved on this device.", clip)
        }
    }

    private fun send(clip: Clip?, connection: Connection?, confirmedPrevious: String? = null) {
        if (clip == null || connection == null || clip.sentTo != null) {
            finishTask("Couldn’t send. Check the recording and your pairing.", clip)
            return
        }
        try {
            Session.publish(Status(Phase.SENDING, clip.id))
            startForeground(FOREGROUND_ID, notice(true), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            val pending = library.prepareUpload(clip, connection.id, confirmedPrevious)
            api.send(connection, pending, library.video(clip.id)) { percent ->
                Session.publish(Status(Phase.SENDING, clip.id, progress = percent))
                if (percent % 5 == 0) updateNotice(notice(true))
            }
            val sent = library.markSent(pending, connection.displayName)
            finishTask("Sent to " + connection.displayName, sent)
        } catch (error: Exception) {
            finishTask(failureMessage(error) + " Your copy is on this device.", clip)
        }
    }

    private fun open(clip: Clip? = null): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (clip != null) intent.putExtra(CLIP, clip.id)
        return PendingIntent.getActivity(this, if (clip == null) 0 else 1, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun actionButton(name: String, label: String): Notification.Action {
        val pending = PendingIntent.getService(this, name.hashCode(), action(this, name), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Action.Builder(null, label, pending).build()
    }

    private fun notice(sending: Boolean): Notification {
        val state = Session.state
        return Notification.Builder(this, CHANNEL).apply {
            setSmallIcon(R.drawable.ic_repro)
            setContentIntent(open())
            setOnlyAlertOnce(true)
            setOngoing(true)
            setVisibility(Notification.VISIBILITY_PRIVATE)
            if (Build.VERSION.SDK_INT >= 31) setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            if (sending) {
                setContentTitle("Sending recording")
                setProgress(100, state.progress, state.progress == 0 || state.progress == 100)
                addAction(actionButton(CANCEL, "Stop sending"))
            } else {
                setContentTitle("Repro is recording")
                setContentText(if (state.markers == 0) "Screen recording in progress" else "Markers · " + state.markers)
                if (created > 0) {
                    setWhen(created)
                    setUsesChronometer(true)
                }
                addAction(actionButton(STOP, "Stop"))
                if (state.markers < MAX_MARKERS) addAction(actionButton(MARK, "Add marker"))
            }
        }.build()
    }

    private fun updateNotice(notification: Notification, number: Int = FOREGROUND_ID) {
        if (Build.VERSION.SDK_INT < 33 || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            runCatching { notifications.notify(number, notification) }
        }
    }

    private fun finishTask(message: String, clip: Clip? = null, countdownConsent: String? = null) {
        Handler(mainLooper).post {
            Session.publish(Status(clipId = clip?.id, message = message, countdownConsent = countdownConsent))
            if (!closed) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                if (clip != null) {
                    val result = Notification.Builder(this, CHANNEL)
                        .setSmallIcon(R.drawable.ic_repro).setContentTitle("Recording saved")
                        .setContentText(message).setContentIntent(open(clip))
                        .setVisibility(Notification.VISIBILITY_PRIVATE).setAutoCancel(true).build()
                    updateNotice(result, RESULT_ID)
                }
                stopSelf()
            }
        }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        Thread { api.cancel() }.start()
        stopSelf()
    }

    override fun onDestroy() {
        closed = true
        worker.post {
            if (recording) finishRecording(interrupted = true)
            else release()
            workerThread.quitSafely()
        }
        super.onDestroy()
    }
}
