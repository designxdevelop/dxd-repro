package dev.repro.recorder

import android.content.ClipData
import android.content.Intent
import android.graphics.Color
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.*
import androidx.core.content.FileProvider
import androidx.core.widget.doAfterTextChanged

internal const val REROUTE_WARNING = "Your previous upload may have arrived. Sending with a different pairing can create a second recording or start another run."

internal fun MainActivity.detail(content: LinearLayout, original: Clip, position: Int) {
    var clip = original
    content.put(row().apply {
        pad(10, 0)
        put(control("Recordings", Symbol.BACK, plain = true) { openClip(null) }, WRAP)
        put(View(this@detail), 0, 1, 1f)
        put(control("Export MP4", Symbol.DOWNLOAD, plain = true, iconOnly = true) { saveAs(clip) }, 46, 48)
        put(control("Share video", Symbol.SHARE, plain = true, iconOnly = true) { share(clip) }, 46, 48)
    }, MATCH, 64)
    content.put(View(this).apply { setBackgroundColor(EDGE) }, MATCH, 1)
    val body = column().apply { pad(18, 0) }
    content.put(body)
    val title = EditText(this).apply {
        setText(clip.title)
        setTextColor(INK)
        setHintTextColor(MUTED)
        hint = "Recording title"
        contentDescription = "Recording title"
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
        isSingleLine = true
        textSize = 22f
        letterSpacing = -.03f
        filters = arrayOf(InputFilter.LengthFilter(MAX_TITLE))
        doAfterTextChanged {
            clip = clip.copy(title = it.toString().trim().ifBlank { original.title })
            library.edit(clip)
        }
    }
    body.put(title, top = 13)
    val player = VideoView(this)
    video = player
    val stage = FrameLayout(this).apply {
        background = surface(Color.BLACK, 14, EDGE)
        clipToOutline = true
        addView(player, FrameLayout.LayoutParams(MATCH, MATCH, Gravity.CENTER))
    }
    val controller = MediaController(this)
    lateinit var play: LinearLayout
    play = control("Play recording", Symbol.PLAY, iconOnly = true) {
        play.visibility = View.GONE
        player.start()
        controller.show()
    }
    stage.addView(play, FrameLayout.LayoutParams(dp(54), dp(54), Gravity.CENTER))
    stage.addView(label(clock(clip.duration.toLong()), 12f).apply {
        pad(6, 3)
        background = surface(0xa0000000.toInt(), 5, null)
    }, FrameLayout.LayoutParams(WRAP, WRAP, Gravity.BOTTOM or Gravity.END).apply { setMargins(0, 0, dp(12), dp(10)) })
    body.put(stage, MATCH, if (resources.configuration.screenHeightDp > 670) 274 else 202, top = 15)
    player.setMediaController(controller)
    player.setVideoPath(library.video(clip.id).absolutePath)
    player.setOnPreparedListener { player.seekTo(position.coerceAtLeast(1)) }
    player.setOnInfoListener { _, what, _ ->
        if (what == android.media.MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START) play.visibility = View.GONE
        false
    }
    player.setOnCompletionListener { play.visibility = View.VISIBLE }
    player.setOnErrorListener { _, _, _ ->
        message("Couldn’t play this video. Try exporting it.")
        true
    }
    if (clip.sentTo == null) {
        val delivery = column()
        body.put(delivery)
        refreshDestination = {
            delivery.removeAllViews()
            deliveryControls(delivery, clip, player)
        }
        refreshDestination?.invoke()
    }
    val result = Session.state.takeIf { it.clipId == clip.id }?.message
    val caption = result ?: clip.sentTo?.let { "Sent to $it · Local edits stay on this device." }
        ?: "Saved on this device."
    body.put(label(caption, 13.5f, MUTED), top = 11)
    body.put(label("Notes", 17f, bold = true), top = 23)
    val notes = EditText(this).apply {
        setText(clip.notes)
        setTextColor(INK)
        setHintTextColor(MUTED)
        setTextSize(15f)
        gravity = Gravity.TOP or Gravity.START
        hint = "What should change?"
        contentDescription = "Notes"
        minLines = 3
        maxLines = 8
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
        filters = arrayOf(InputFilter.LengthFilter(MAX_NOTES))
        background = surface(PANEL, 11, EDGE)
        pad(13, 13)
        doAfterTextChanged {
            clip = clip.copy(notes = it.toString())
            library.edit(clip)
        }
    }
    body.put(notes, top = 12)
    if (clip.markers.isNotEmpty()) {
        body.put(label("Markers", 17f, bold = true), top = 24)
        clip.markers.forEach { marker ->
            val time = clock(marker.atMs.toLong())
            body.put(row().apply {
                press("${marker.text} at $time", surface(PAGE, 8, null)) {
                    play.visibility = View.GONE
                    player.seekTo(marker.atMs)
                    player.start()
                    controller.show()
                    content.parent.let { (it as? ScrollView)?.smoothScrollTo(0, 0) }
                }
                put(label(time, 14f, CORAL), WRAP)
                put(label(marker.text, 14f), 0, WRAP, 1f, left = 16)
                put(icon(Symbol.PLAY, MUTED), 15, 15)
            }, MATCH, 48)
        }
    }
    body.put(control("Delete recording", Symbol.TRASH, plain = true) {
        player.pause()
        ask("Delete recording?", "Remove this video, its notes and markers from this device? Copies already sent or exported will stay available.", "Delete") {
            player.stopPlayback()
            if (library.delete(clip)) openClip(null) else message("Couldn’t delete this recording.")
        }
    }, WRAP, 48, top = 22)
}

private fun MainActivity.deliveryControls(body: LinearLayout, clip: Clip, player: VideoView) {
    val paired = saved.destination(clip, choice)
    val choose = {
        player.pause()
        pairingDialog(clip)
    }
    if (paired != null) {
        body.put(label("Send to", 13.5f, MUTED), top = 20)
        body.put(workspaceRow(paired, choose = choose), top = 8)
        val rerouting = clip.reroutingTo(paired.id)
        if (rerouting) body.put(label(REROUTE_WARNING, 13.5f, CORAL), top = 11)
        val action = if (clip.attemptedConnection != null && !rerouting) "Retry upload" else paired.target.action
        body.put(control(action, Symbol.SEND, primary = true) {
            player.pause()
            confirmSend(clip, paired)
        }, MATCH, 49, top = 12)
    } else {
        val text = if (saved.entries.isEmpty()) "Pair to send" else "Choose workspace"
        body.put(control(text, Symbol.LINK, primary = true, perform = choose), MATCH, 49, top = 20)
        if (clip.attemptedConnection != null) {
            body.put(label("The previous pairing is unavailable. Check whether the upload arrived before sending again.", 13.5f, CORAL), top = 11)
        }
    }
}

private fun MainActivity.share(clip: Clip) {
    val file = library.video(clip.id)
    val uri = FileProvider.getUriForFile(this, "$packageName.clips", file)
    val send = Intent(Intent.ACTION_SEND).apply {
        type = "video/mp4"
        putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newUri(contentResolver, clip.title, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    runCatching { startActivity(Intent.createChooser(send, "Share recording")) }
        .onFailure { message("No apps can share this video. Try Export MP4.") }
}
