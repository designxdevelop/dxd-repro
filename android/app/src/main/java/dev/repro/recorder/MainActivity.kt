package dev.repro.recorder

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.*
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.WindowCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    internal val library by lazy { Library(this) }
    private val vault by lazy { Vault(this) }
    private val settings by lazy { getSharedPreferences("preferences", MODE_PRIVATE) }
    internal var connection: Connection? = null
    internal var selected: String? = null
    internal var video: VideoView? = null
    private lateinit var page: ScrollView
    private var timer: TextView? = null
    private var detailPosition = 0
    private var last = Status()
    private var pendingReview = false
    private var mic = false
    private var requesting = false
    private var pairing = false
    private var exportId: String? = null
    private var dialog: AlertDialog? = null

    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        if (mic && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requesting = false
            ask("Microphone unavailable", "Allow microphone access in Android settings or continue without narration.",
                "Record silently") { setMic(false); startCapture() }
        } else requestProjection()
    }
    private val projection = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        requesting = false
        if (result.resultCode == Activity.RESULT_OK && result.data != null && !Session.state.busy) {
            pendingReview = true
            launchTask(RecorderService.action(this, RecorderService.START)
                .putExtra(RecorderService.GRANT, result.data)
                .putExtra(RecorderService.MIC, mic)
                .putExtra(RecorderService.BINDING, connection?.binding())
                .putExtra(RecorderService.AUTO, connection?.auto == true))
        }
    }
    private val export = registerForActivityResult(ActivityResultContracts.CreateDocument("video/mp4")) { uri ->
        val id = exportId
        exportId = null
        if (uri != null && id != null) lifecycleScope.launch {
            val saved = withContext(Dispatchers.IO) {
                runCatching {
                    val video = library.video(id)
                    requireNotNull(contentResolver.openOutputStream(uri, "w")).use { output ->
                        video.inputStream().use { input -> input.copyTo(output) }
                    }
                }.isSuccess
            }
            message(if (saved) "MP4 exported" else "Couldn’t export. Choose a different location.")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        page = ScrollView(this).apply {
            setBackgroundColor(PAGE)
            isFillViewport = true
            isVerticalScrollBarEnabled = false
            setOnApplyWindowInsetsListener { v, insets ->
                val safe = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                v.setPadding(safe.left, safe.top, safe.right, safe.bottom)
                insets
            }
        }
        setContentView(page)
        mic = settings.getBoolean("mic", false)
        selected = savedInstanceState?.getString("selected")
        exportId = savedInstanceState?.getString("export")
        pendingReview = savedInstanceState?.getBoolean("review") == true
        detailPosition = savedInstanceState?.getInt("position") ?: 0
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (selected != null) openClip(null)
                else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                    isEnabled = true
                }
            }
        })
        receive(intent)
        if (savedInstanceState == null && !Session.state.busy) lifecycleScope.launch {
            val recovered = withContext(Dispatchers.IO) { library.recoverInterrupted() }
            if (recovered && !Session.state.busy && selected == null) render()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receive(intent)
        render()
    }

    private fun receive(intent: Intent) {
        val link = intent.dataString
        intent.data = null
        val clipId = intent.getStringExtra(RecorderService.CLIP)
        intent.removeExtra(RecorderService.CLIP)
        if (clipId != null && validId(clipId)) selected = clipId
        if (link != null && intent.action == Intent.ACTION_VIEW) {
            connection = vault.read()
            offerPair(link)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString("selected", selected)
        outState.putString("export", exportId)
        outState.putBoolean("review", pendingReview)
        outState.putInt("position", video?.currentPosition ?: detailPosition)
        super.onSaveInstanceState(outState)
    }

    override fun onStart() {
        super.onStart()
        connection = vault.read()
        render()
        page.post(tick)
    }

    override fun onStop() {
        page.removeCallbacks(tick)
        video?.let { detailPosition = it.currentPosition; it.stopPlayback() }
        super.onStop()
    }

    override fun onDestroy() {
        dialog?.dismiss()
        super.onDestroy()
    }

    private val tick = object : Runnable {
        override fun run() {
            // Android can create a second activity when the single-app picker selects Repro.
            // Every visible activity reconciles its own controls and timer from the service.
            val now = Session.state
            if (now != last) {
                if (now.phase == Phase.SENDING && last.phase == Phase.SENDING) {
                    timer?.text = "${now.progress}%"
                    last = now
                } else render()
            }
            if (now.phase == Phase.RECORDING) timer?.text = clock(now.elapsed)
            page.postDelayed(this, 250)
        }
    }

    internal fun message(value: String) = Toast.makeText(this, value, Toast.LENGTH_LONG).show()

    internal fun ask(title: String, body: String, yes: String, action: () -> Unit) {
        dialog = AlertDialog.Builder(this).setTitle(title).setMessage(body)
            .setNegativeButton("Cancel", null).setPositiveButton(yes) { _, _ -> action() }.show()
    }

    private fun setMic(enabled: Boolean) {
        mic = enabled
        settings.edit().putBoolean("mic", enabled).apply()
        render()
    }

    private fun startCapture() {
        if (requesting || Session.state.busy) return
        requesting = true
        val needed = mutableListOf<String>()
        if (mic && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.RECORD_AUDIO)
        }
        if (Build.VERSION.SDK_INT >= 33 && !settings.getBoolean("notificationsAsked", false)
            && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
            settings.edit().putBoolean("notificationsAsked", true).apply()
        }
        if (needed.isEmpty()) requestProjection() else permissions.launch(needed.toTypedArray())
    }

    private fun requestProjection() {
        runCatching {
            projection.launch(getSystemService(MediaProjectionManager::class.java)!!.createScreenCaptureIntent())
        }.onFailure {
            requesting = false
            message("Screen sharing isn’t available on this device.")
        }
    }

    private fun launchTask(service: Intent) {
        runCatching { startForegroundService(service) }.onFailure {
            pendingReview = false
            message("Couldn’t start. Keep Repro open and check Android permissions.")
        }
    }

    internal fun openClip(id: String?) {
        detailPosition = 0
        selected = id
        render()
    }

    internal fun saveAs(clip: Clip) {
        exportId = clip.id
        export.launch("Repro-" + clip.id.take(8) + ".mp4")
    }

    internal fun confirmSend(clip: Clip) {
        val paired = connection ?: return pairingDialog()
        val dest = paired.target
        ask(dest.action + "?", "Send the video, any narration, title, notes and markers to ${dest.project} at ${paired.endpoint.origin}?\n\n${dest.explanation}",
            dest.action) {
            launchTask(RecorderService.action(this, RecorderService.SEND)
                .putExtra(RecorderService.BINDING, paired.binding())
                .putExtra(RecorderService.CLIP, clip.id))
        }
    }

    private fun help() {
        dialog = AlertDialog.Builder(this).setTitle("Record a walkthrough")
            .setMessage("Turn on the mic to narrate. Tap Start recording, approve Android’s screen sharing prompt, then switch to the app you want to show.\n\nUse the recording notification to add markers or stop. You can also return to Repro to stop.\n\nClips stay on this device until you export, share or send them. Each recording can last up to 30 minutes or 1 GiB.")
            .setNeutralButton("Privacy policy") { _, _ ->
                val policy = Uri.parse("https://designxdevelop.com/repro/privacy/")
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, policy)) }
                    .onFailure { message("Open $policy in a browser.") }
            }
            .setPositiveButton("Got it", null).show()
    }

    internal fun pairingDialog() {
        if (Session.state.busy || pairing) return
        val paired = connection
        if (paired != null) {
            val dest = paired.target
            ask(dest.project, "${paired.endpoint.origin}\n${dest.action}\n\n${dest.explanation}\n\nDisconnecting stops future sends from this device. Your local recordings stay here.",
                "Disconnect") {
                runCatching { vault.clear() }.onFailure { message("Couldn’t remove the connection.") }
                connection = vault.read()
                render()
            }
            return
        }
        val input = EditText(this).apply {
            hint = "Paste pairing link"
            isSingleLine = true
            isSaveEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            filters = arrayOf(InputFilter.LengthFilter(2048))
        }
        val holder = column().apply { pad(22, 6); put(input) }
        dialog = AlertDialog.Builder(this).setTitle("Pair a workspace")
            .setMessage("On your computer, open Devices in Repro and create a pairing code. Scan it with your phone’s camera or paste the link below.")
            .setView(holder).setNegativeButton("Cancel", null)
            .setPositiveButton("Continue") { _, _ -> offerPair(input.text.toString()); input.text.clear() }
            .create().apply {
                window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                show()
            }
    }

    private fun offerPair(value: String) {
        if (Session.state.busy || pairing) return message("Finish your current task before pairing.")
        if (connection != null) return message("Disconnect your current workspace before pairing another.")
        val link = runCatching { PairLink.parse(value) }.getOrNull() ?: return message("Invalid pairing link. Copy a fresh link from Repro.")
        dialog?.dismiss()
        val trust = if (link.endpoint.pin == null) "" else "\n\nPrivate certificate · " + link.endpoint.pin.take(16) + "…"
        ask("Pair this device?", "${link.endpoint.origin}\n\nOnly pair with your own Repro workspace. Recordings won’t be sent automatically.$trust", "Pair") {
            pairing = true
            render()
            lifecycleScope.launch {
                val result = withContext(Dispatchers.IO) { runCatching { CaptureApi().pair(link).also(vault::save) } }
                pairing = false
                connection = result.getOrNull()
                render()
                result.onFailure { message(failureMessage(it)) }
                result.onSuccess { message("Paired with " + it.target.project + " · " + it.target.action) }
            }
        }
    }

    private fun chooseStop() {
        val paired = connection
        val actions = arrayOf("Save on device", paired?.target?.action ?: "Pair a workspace…")
        dialog = AlertDialog.Builder(this).setTitle("When recording stops")
            .setSingleChoiceItems(actions, if (paired?.auto == true) 1 else 0) { box, index ->
                box.dismiss()
                if (paired == null) {
                    if (index == 1) pairingDialog()
                } else if (index == 0) saveAuto(paired, false)
                else {
                    val target = paired.target
                    ask("Send every new recording?", "When you stop recording, Repro will send each new video, any narration, title, notes and markers to ${target.project} at ${paired.endpoint.origin}. A copy stays on this device.\n\n${target.explanation}",
                        "Enable automatic send") { saveAuto(paired, true) }
                }
            }.setNegativeButton("Cancel", null).show()
    }

    private fun saveAuto(paired: Connection, enabled: Boolean) {
        runCatching { vault.save(paired.automatic(enabled)) }.onFailure { message("Couldn’t save this setting.") }
        connection = vault.read()
        render()
    }

    private fun render() {
        val status = Session.state
        val justFinished = last.busy && !status.busy && last.clipId == status.clipId
        last = status
        if (!status.busy && status.message != null && (pendingReview || (justFinished && selected == null))) {
            selected = status.clipId
            pendingReview = false
        }
        video?.stopPlayback()
        video = null
        timer = null
        val clip = selected?.let(library::get)
        if (clip == null) selected = null
        val content = column()
        if (clip != null && !status.busy) detail(content, clip, detailPosition)
        else home(content, status)
        content.setPadding(0, 0, 0, dp(34))
        page.removeAllViews()
        val width = minOf(resources.configuration.screenWidthDp, 640)
        page.addView(content, FrameLayout.LayoutParams(dp(width), WRAP, Gravity.CENTER_HORIZONTAL))
        page.scrollTo(0, 0)
    }

    private fun home(content: LinearLayout, status: Status) {
        val busy = status.busy || pairing
        val paired = connection
        content.put(row().apply {
            pad(15, 0)
            put(ImageView(this@MainActivity).apply { setImageResource(R.drawable.ic_repro) }, 29, 29)
            put(label("Repro", 21f, bold = true), WRAP, left = 3)
            put(label(" / ", 18f, EDGE), WRAP, left = 5)
            put(label(paired?.target?.project ?: "This device", 13f, MUTED).single(), 0, WRAP, 1f, left = 3)
            put(control(if (paired == null) "Pair workspace" else "Manage pairing", Symbol.LINK, plain = true, iconOnly = true,
                perform = if (busy) null else ::pairingDialog), 44, 48)
            put(control("Recording help", Symbol.HELP, plain = true, iconOnly = true, perform = ::help), 40, 48)
        }, MATCH, 64)
        content.put(View(this).apply { setBackgroundColor(0xff28282a.toInt()) }, MATCH, 1)
        val body = column().apply { pad(18, 0) }
        content.put(body)
        val title = when (status.phase) {
            Phase.RECORDING -> "Recording"
            Phase.SENDING -> "Sending recording"
            Phase.SAVING -> "Saving recording"
            else -> "New recording"
        }
        body.put(label(title, 23f, bold = true), top = 30, bottom = 19)
        val card = column().apply {
            background = surface(PANEL, 16, EDGE)
            clipToOutline = true
            setPadding(dp(1), dp(1), dp(1), dp(1))
        }
        val stage = FrameLayout(this).apply {
            setBackgroundColor(0xff121214.toInt())
            addView(Signal(this@MainActivity), FrameLayout.LayoutParams(MATCH, MATCH))
            val sending = status.phase == Phase.SENDING
            val time = label(if (sending) "${status.progress}%" else clock(status.elapsed), 44f).apply {
                letterSpacing = -.025f
                gravity = Gravity.CENTER
                setFontFeatureSettings("tnum")
            }
            timer = time
            val state = when (status.phase) {
                Phase.RECORDING -> if (status.markers == 0) "Recording" else "${status.markers} marked"
                Phase.SAVING -> "Saving…"
                Phase.STARTING -> "Starting…"
                Phase.SENDING -> "Sending…"
                else -> if (pairing) "Pairing…" else "Ready to record"
            }
            val words = column().apply {
                gravity = Gravity.CENTER
                put(time, WRAP)
                put(label("●  $state", 12.5f, if (status.busy) CORAL else MUTED), WRAP, top = 10)
            }
            addView(words, FrameLayout.LayoutParams(WRAP, WRAP, Gravity.CENTER))
        }
        card.put(stage, MATCH, if (resources.configuration.screenWidthDp < 360) 194 else 218)
        card.put(View(this).apply { setBackgroundColor(EDGE) }, MATCH, 1)
        card.put(column().apply {
            pad(14, 15)
            if (status.phase == Phase.RECORDING) {
                put(control("Add marker", Symbol.MARK, perform = if (status.markers >= MAX_MARKERS) null else {
                    { startService(RecorderService.action(this@MainActivity, RecorderService.MARK)) }
                }), MATCH, 46)
                put(control("Stop recording", Symbol.STOP, primary = true) {
                    startService(RecorderService.action(this@MainActivity, RecorderService.STOP))
                }, MATCH, 49, top = 12)
            } else if (status.phase == Phase.SENDING) {
                put(control("Stop sending", Symbol.STOP) {
                    startService(RecorderService.action(this@MainActivity, RecorderService.CANCEL))
                }, MATCH, 48)
            } else {
                put(row().apply {
                    put(control("Screen", Symbol.SCREEN, selector = true, perform = if (busy) null else ::help), 0, 46, 1f, right = 5)
                    put(control(if (mic) "Mic on" else "Mic off", if (mic) Symbol.MIC else Symbol.NO_MIC,
                        selector = true, perform = if (busy) null else {
                            { AlertDialog.Builder(this@MainActivity).setTitle("Microphone")
                                .setSingleChoiceItems(arrayOf("Mic off", "Mic on"), if (mic) 1 else 0) { box, item ->
                                    box.dismiss()
                                    setMic(item == 1)
                                }.show() }
                        }), 0, 46, 1f, left = 5)
                })
                put(row().apply {
                    put(label("On stop", 13.5f, MUTED), 88, left = 2)
                    val automatic = paired?.auto == true
                    put(control(if (automatic) paired.target.action else "Save on device", if (automatic) Symbol.SEND else Symbol.SAVE,
                        selector = true, perform = if (busy) null else ::chooseStop), 0, 46, 1f)
                }, top = 10)
                put(control("Start recording", Symbol.RECORD, primary = true,
                    perform = if (busy) null else ::startCapture), MATCH, 49, top = 14)
            }
        })
        body.put(card)
        if (status.busy) {
            if (status.phase == Phase.RECORDING) {
                body.put(label("Switch apps to show the issue. Return here or use the recording notification to stop.", 14f, MUTED), top = 20)
            }
            return
        }
        if (status.clipId == null) status.message?.let { body.put(label(it, 14f, MUTED), top = 14) }
        val clips = library.list()
        body.put(label("Recordings", 19f, bold = true), top = 38, bottom = 18)
        body.put(View(this).apply { setBackgroundColor(EDGE) }, MATCH, 1)
        if (clips.isEmpty()) {
            body.put(row().apply {
                put(icon(Symbol.VIDEO, MUTED), 23, 23)
                put(column().apply {
                    put(label("No recordings yet", 15f, bold = true))
                    put(label("Your videos will appear here.", 13.5f, MUTED), top = 5)
                }, 0, WRAP, 1f, left = 15)
            }, top = 24)
        }
        clips.forEach { clip ->
            val item = row().apply {
                press(clip.title, surface(PAGE, 8, null)) { openClip(clip.id) }
                val preview = FrameLayout(this@MainActivity).apply {
                    background = surface(PANEL, 8)
                    clipToOutline = true
                    val image = ImageView(this@MainActivity).apply { scaleType = ImageView.ScaleType.CENTER_CROP }
                    addView(image, FrameLayout.LayoutParams(MATCH, MATCH))
                    lifecycleScope.launch {
                        val thumb = withContext(Dispatchers.IO) { BitmapFactory.decodeFile(library.thumbnail(clip.id).absolutePath) }
                        if (thumb != null) image.setImageBitmap(thumb)
                    }
                    addView(label(clock(clip.duration.toLong()), 11f).apply {
                        background = surface(0xc9000000.toInt(), 4, null)
                        pad(4, 2)
                    }, FrameLayout.LayoutParams(WRAP, WRAP, Gravity.BOTTOM or Gravity.END))
                }
                put(preview, 84, 54)
                put(column().apply {
                    put(label(clip.title, 15f, bold = true).single())
                    put(label(clip.sentTo?.let { "Sent to $it" } ?: "On device", 12.5f, MUTED).single(), top = 7)
                }, 0, WRAP, 1f, left = 12)
                put(icon(Symbol.NEXT, MUTED), 16, 16)
            }
            body.put(item, MATCH, 90)
            body.put(View(this).apply { setBackgroundColor(EDGE) }, MATCH, 1)
        }
    }
}
