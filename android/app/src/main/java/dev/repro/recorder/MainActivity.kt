package dev.repro.recorder

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.SharedPreferences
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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    internal val library by lazy { Library(this) }
    private val vault by lazy { Vault(this) }
    private val settings by lazy { getSharedPreferences("preferences", MODE_PRIVATE) }
    internal var saved = SavedConnections()
        private set
    private val connection get() = saved.selected
    internal var choice: String? = null
        private set
    internal var selected: String? = null
        set(value) {
            if (field != value) choice = null
            field = value
        }
    internal var video: VideoView? = null
    internal var refreshDestination: (() -> Unit)? = null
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
    private var chooser: AlertDialog? = null
    private var countdown: AlertDialog? = null
    // A pairing request can finish after a configuration change or in another visible activity.
    private val reloadWorkspaces = Runnable {
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) && !pairing) {
            showWorkspaces(vault.read() ?: SavedConnections())
        }
    }
    private val workspaceListener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ ->
        page.removeCallbacks(reloadWorkspaces)
        page.post(reloadWorkspaces)
    }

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
                .putExtra(RecorderService.AUTO, connection?.consent))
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
        choice = savedInstanceState?.getString("choice")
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
            offerPair(link)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString("selected", selected)
        outState.putString("choice", choice)
        outState.putString("export", exportId)
        outState.putBoolean("review", pendingReview)
        outState.putInt("position", video?.currentPosition ?: detailPosition)
        super.onSaveInstanceState(outState)
    }

    override fun onStart() {
        super.onStart()
        vault.observe(workspaceListener)
        val current = vault.read()
        if (current == null) message("Couldn’t read saved workspaces. Unlock your phone and tap Pair workspace to retry.")
        showWorkspaces(current ?: SavedConnections(), forceRender = true)
        page.post(tick)
    }

    override fun onPause() {
        countdown?.dismiss()
        super.onPause()
    }

    override fun onStop() {
        vault.stopObserving(workspaceListener)
        page.removeCallbacks(reloadWorkspaces)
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
            if (now.countdownConsent != null && hasWindowFocus() && lifecycle.currentState == Lifecycle.State.RESUMED &&
                Session.claimCountdown(now)) {
                last = Session.state
                val paired = connection
                val clip = now.clipId?.let(library::get)
                if (paired != null && paired.countdown && paired.consent == now.countdownConsent && clip != null &&
                    clip.sentTo == null && clip.attemptedConnection == null && !pairing && (selected == null || selected == clip.id)) {
                    if (selected == null) openClip(clip.id)
                    showCountdown(clip, paired)
                }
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

    internal fun confirmSend(clip: Clip, paired: Connection) {
        if (Session.state.busy || pairing) return
        val dest = paired.target
        val rerouting = clip.reroutingTo(paired.id)
        val warning = if (rerouting) "$REROUTE_WARNING\n\n" else ""
        ask(if (rerouting) "Change upload destination?" else dest.action + "?",
            "$warning${dest.action} · ${paired.displayName}\n${paired.endpoint.origin}\n\nSend the video, any narration, title, notes and markers?\n\n${dest.explanation}",
            if (rerouting) "Send anyway" else dest.action) {
            choice = null
            launchTask(RecorderService.action(this, RecorderService.SEND)
                .putExtra(RecorderService.BINDING, paired.binding())
                .putExtra(RecorderService.CONFIRMED_PREVIOUS, clip.attemptedConnection.takeIf { rerouting })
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

    internal fun pairingDialog(clip: Clip? = null) {
        if (Session.state.busy || pairing) return
        if (!checkWorkspaces()) return
        if (saved.entries.isEmpty()) return addWorkspace()
        val active = if (clip == null) connection else saved.destination(clip, choice)
        val list = column().apply { pad(12, 8) }
        val hint = when {
            clip != null -> "Choose a workspace for this recording only."
            connection?.auto == true -> "Switching or pairing a workspace turns off automatic sending."
            else -> "Choose a default. You can change it for individual recordings."
        }
        list.put(label(hint, 14f, MUTED), left = 12, right = 12, bottom = 8)
        for (entry in saved.entries) {
            val item = row()
            item.put(workspaceRow(entry, entry.id == active?.id) {
                dialog?.dismiss()
                if (clip == null) {
                    if (entry.id != connection?.id) updateWorkspaces { it.select(entry.id) }
                } else {
                    choice = entry.id
                    refreshDestination?.invoke()
                }
            }, 0, WRAP, 1f)
            if (clip == null) item.put(control("Disconnect ${entry.description}", Symbol.TRASH, plain = true, iconOnly = true) {
                dialog?.dismiss()
                ask("Disconnect this workspace?",
                    "Remove ${entry.displayName} (${entry.target.action}) at ${entry.endpoint.origin} from this phone? Your other workspaces and recordings stay here.",
                    "Disconnect") { updateWorkspaces { it.remove(entry.id) } }
            }, 48, 48)
            list.put(item)
            list.put(View(this).apply { setBackgroundColor(EDGE) }, MATCH, 1, left = 12, right = 12)
        }
        list.put(control(if (clip == null) "Pair another workspace" else "Manage workspaces", Symbol.LINK, plain = true) {
            dialog?.dismiss()
            if (clip == null) addWorkspace() else pairingDialog()
        }, MATCH, 48, top = 6)
        dialog = AlertDialog.Builder(this).setTitle(if (clip == null) "Workspaces" else "Send to")
            .setView(ScrollView(this).apply { addView(list) })
            .setNegativeButton(if (clip == null) "Done" else "Cancel", null).show()
        chooser = dialog
        chooser?.setOnDismissListener { if (it === chooser) chooser = null }
    }

    private fun showWorkspaces(next: SavedConnections, forceRender: Boolean = false) {
        val changed = saved.selectedId != next.selectedId || saved.selected?.consent != next.selected?.consent ||
            saved.entries.map { it.id } != next.entries.map { it.id }
        saved = next
        if (changed) {
            chooser?.dismiss()
            countdown?.dismiss()
        }
        // A removed one-off choice stays unresolved so a different pairing is never substituted.
        if (forceRender) render() else if (changed) refreshDestination?.invoke() ?: render()
    }

    private fun checkWorkspaces(): Boolean {
        val current = vault.read()
        if (current != null) {
            showWorkspaces(current)
            return true
        }
        val reset = vault.recovery()
        if (reset == null) {
            message("Couldn’t read saved workspaces. Unlock your phone and try again.")
        } else {
            ask("Reset saved workspaces?",
                "Repro can’t read your saved pairings. Reset removes every pairing on this phone and turns off automatic sending. Your recordings and notes stay here. You’ll need to pair again.",
                "Reset pairings") {
                runCatching { reset() }.onSuccess {
                    showWorkspaces(it)
                    message(if (it.entries.isEmpty()) "Pairings reset. Pair using a fresh link." else "Saved workspaces recovered.")
                }.onFailure { message("Couldn’t reset pairings. Unlock your phone and try again.") }
            }
        }
        return false
    }

    private fun updateWorkspaces(change: (SavedConnections) -> SavedConnections) {
        if (Session.state.busy || pairing) return
        val current = runCatching { vault.update(change) }.getOrElse {
            message("Couldn’t update saved workspaces.")
            vault.read() ?: SavedConnections()
        }
        showWorkspaces(current)
    }

    private fun addWorkspace() {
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
        val link = runCatching { PairLink.parse(value) }.getOrNull() ?: return message("Invalid pairing link. Copy a fresh link from Repro.")
        if (!checkWorkspaces()) return
        dialog?.dismiss()
        val trust = if (link.endpoint.pin == null) "" else "\n\nPrivate certificate · " + link.endpoint.pin.take(16) + "…"
        val info = if (connection == null) "Recordings won’t be sent automatically."
            else "This becomes your default. Other workspaces stay saved and automatic sending turns off."
        ask("Pair this device?", "${link.endpoint.origin}\n\nOnly pair with your own Repro workspace. $info$trust", "Pair") {
            pairing = true
            render()
            lifecycleScope.launch {
                val result = withContext(Dispatchers.IO) {
                    runCatching {
                        val entry = CaptureApi().pair(link)
                        vault.update { it.add(entry) }
                    }
                }
                pairing = false
                showWorkspaces(vault.read() ?: SavedConnections(), forceRender = true)
                result.onFailure { message(failureMessage(it)) }
                result.getOrNull()?.selected?.let { message("Paired with " + it.displayName + " · " + it.target.action) }
            }
        }
    }

    private fun showCountdown(clip: Clip, paired: Connection) {
        fun sendNow() {
            if (lifecycle.currentState != Lifecycle.State.RESUMED || Session.state.busy ||
                connection?.consent != paired.consent || selected != clip.id || library.get(clip.id) != clip) return
            launchTask(RecorderService.action(this, RecorderService.SEND)
                .putExtra(RecorderService.BINDING, paired.binding())
                .putExtra(RecorderService.AUTO, paired.consent)
                .putExtra(RecorderService.CLIP, clip.id))
        }
        val prompt = AlertDialog.Builder(this).setTitle("Sending in 5s")
            .setMessage(paired.description)
            .setPositiveButton("Send now") { _, _ -> sendNow() }
            .setNeutralButton("Review", null)
            .setNegativeButton("Cancel") { _, _ -> openClip(null) }
            .create()
        countdown = prompt
        val timer = object : Runnable {
            var seconds = 5
            override fun run() {
                if (!prompt.isShowing || countdown !== prompt) return
                if (prompt.window?.decorView?.hasWindowFocus() != true) {
                    prompt.dismiss()
                    return
                }
                if (--seconds == 0) {
                    prompt.dismiss()
                    sendNow()
                } else {
                    prompt.setTitle("Sending in ${seconds}s")
                    page.postDelayed(this, 1000)
                }
            }
        }
        prompt.setOnDismissListener {
            page.removeCallbacks(timer)
            if (countdown === prompt) countdown = null
        }
        prompt.show()
        page.postDelayed(timer, 1000)
    }

    private fun chooseStop() {
        val paired = connection
        val actions = if (paired == null) arrayOf("Always review", "Pair a workspace…")
            else arrayOf("Always review", "5-second countdown", "Send immediately")
        val selectedMode = when {
            paired?.countdown == true -> 1
            paired?.auto == true -> 2
            else -> 0
        }
        dialog = AlertDialog.Builder(this).setTitle("When recording stops")
            .setSingleChoiceItems(actions, selectedMode) { box, index ->
                box.dismiss()
                if (paired == null) {
                    if (index == 1) pairingDialog()
                } else if (index == 0) updateWorkspaces { it.automatic(paired.id, false) }
                else {
                    val timing = if (index == 1) "after a 5-second countdown when you return to Repro" else "immediately after you stop"
                    ask("Send every new recording?", "Repro will send each video, narration, title, notes and markers to ${paired.displayName} at ${paired.endpoint.origin} $timing. A copy stays on this device.\n\n${paired.target.explanation}",
                        "Enable automatic send") { updateWorkspaces { it.automatic(paired.id, true, countdown = index == 1) } }
                }
            }.setNegativeButton("Cancel", null).show()
    }

    private fun render() {
        countdown?.dismiss()
        val status = Session.state
        val justFinished = last.busy && !status.busy && last.clipId == status.clipId
        last = status
        if (!status.busy && status.message != null && (pendingReview || (justFinished && selected == null))) {
            selected = status.clipId
            pendingReview = false
        }
        video?.stopPlayback()
        video = null
        refreshDestination = null
        timer = null
        val clip = selected?.let(library::get)
        if (clip == null) selected = null
        val content = column()
        if (clip != null && !status.busy && !pairing) detail(content, clip, detailPosition)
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
            put(control(paired?.displayName ?: "Pair workspace", Symbol.LINK, plain = true, selector = true,
                perform = if (busy) null else { { pairingDialog() } }).apply {
                if (paired != null) contentDescription = "Manage workspaces. Default is ${paired.description}"
            }, 0, 48, 1f, left = 3)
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
                    val mode = when {
                        paired?.countdown == true -> "5-second countdown"
                        automatic -> "Send immediately"
                        else -> "Always review"
                    }
                    put(control(mode, if (automatic) Symbol.SEND else Symbol.SAVE,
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
