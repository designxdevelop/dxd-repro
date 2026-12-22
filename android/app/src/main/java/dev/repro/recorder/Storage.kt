package dev.repro.recorder

import android.app.KeyguardManager
import android.content.Context
import android.content.SharedPreferences
import android.media.MediaMetadataRetriever
import android.os.UserManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.Base64
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// Only a persistent data or key failure in the exact store the user reviewed is eligible for reset.
internal fun canResetPairings(unlocked: Boolean, original: Any, current: Any?, error: Throwable?) =
    unlocked && current == original && (error is AEADBadTagException || error is KeyPermanentlyInvalidatedException ||
        error is JSONException || error is ClassCastException || error is IllegalArgumentException)

/** A credential never enters a notification, activity state, or an unencrypted preference. */
internal class Vault(private val context: Context) {
    private val prefs = context.getSharedPreferences("pairing", Context.MODE_PRIVATE)
    private val alias = "dev.repro.capture.v1"

    private fun keys() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun key(create: Boolean): SecretKey {
        val existing = keys().getKey(alias, null) as? SecretKey
        if (existing != null) return existing
        require(create) // Never replace a missing key while trying to read existing credentials.
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
            generateKey()
        }
    }

    private fun save(saved: SavedConnections) {
        if (saved.entries.isEmpty()) {
            check(prefs.edit().remove("sealed").commit())
            keys().deleteEntry(alias)
            return
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(create = true))
        require(cipher.iv.size == 12)
        val sealed = cipher.iv + cipher.doFinal(saved.payload().toString().toByteArray(Charsets.UTF_8))
        check(prefs.edit().putString("sealed", Base64.getEncoder().encodeToString(sealed)).commit())
    }

    private fun load(): SavedConnections {
        val sealed = Base64.getDecoder().decode(prefs.getString("sealed", null) ?: return SavedConnections())
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(128, sealed, 0, 12))
        val json = JSONObject(String(cipher.doFinal(sealed, 12, sealed.size - 12), Charsets.UTF_8))
        val saved = SavedConnections.read(json)
        if (!json.has("entries")) save(saved) // Persist generated IDs before any service can depend on them.
        return saved
    }

    // All activities and the service use the same SharedPreferences instance in this process.
    fun read(): SavedConnections? = synchronized(prefs) { runCatching { load() }.getOrNull() }

    fun update(change: (SavedConnections) -> SavedConnections): SavedConnections = synchronized(prefs) {
        // Don't replace an unreadable vault or overwrite a simultaneous pairing with a stale snapshot.
        change(load()).also(::save)
    }

    fun observe(listener: SharedPreferences.OnSharedPreferenceChangeListener) =
        prefs.registerOnSharedPreferenceChangeListener(listener)

    fun stopObserving(listener: SharedPreferences.OnSharedPreferenceChangeListener) =
        prefs.unregisterOnSharedPreferenceChangeListener(listener)

    private fun unlocked() = context.getSystemService(UserManager::class.java)?.isUserUnlocked == true &&
        context.getSystemService(KeyguardManager::class.java)?.isDeviceLocked == false

    /** Only the user can invoke this action after confirming the loss of the unreadable pairings. */
    fun recovery(): (() -> SavedConnections)? = synchronized(prefs) {
        val original = prefs.all["sealed"] ?: return null
        fun eligible(error: Throwable?) = canResetPairings(unlocked(), original, prefs.all["sealed"], error)
        if (!unlocked() || !eligible(runCatching { load() }.exceptionOrNull())) return null
        val confirm = {
            synchronized(prefs) {
                check(unlocked() && prefs.all["sealed"] == original)
                runCatching { load() }.getOrElse {
                    check(eligible(it))
                    SavedConnections().also(::save)
                }
            }
        }
        confirm
    }
}

internal class IndexFailure : java.io.IOException()

internal class Library(context: Context) {
    private val prefs = context.getSharedPreferences("clips", Context.MODE_PRIVATE)
    private val dir = File(context.filesDir, "recordings").apply { mkdirs() }
    private val cache = context.cacheDir

    fun video(id: String) = File(dir, "$id.mp4").also { require(validId(id)) }
    fun thumbnail(id: String) = File(cache, "$id.jpg").also { require(validId(id)) }

    fun list(): List<Clip> = prefs.all.keys.mapNotNull(::get).sortedByDescending(Clip::created)

    fun get(id: String): Clip? = runCatching {
        Clip.read(prefs.getString(id, null) ?: return null).takeIf { it.id == id && video(id).isFile }
    }.getOrNull()

    fun edit(clip: Clip) = synchronized(prefs) {
        val current = get(clip.id) ?: return@synchronized
        // A stale detail view must never clear a receipt or an in-flight attempt.
        val edited = current.copy(title = clip.title, notes = clip.notes, markers = clip.markers)
        prefs.edit().putString(clip.id, edited.json()).apply()
    }

    fun prepareUpload(clip: Clip, connection: String, confirmedPrevious: String?): Clip = synchronized(prefs) {
        val current = get(clip.id)
        if (current != clip) throw CaptureFailure("This recording changed. Check it before sending.")
        val pending = runCatching { current.preparingUpload(connection, confirmedPrevious) }.getOrElse {
            if (current.reroutingTo(connection) && current.attemptedConnection != confirmedPrevious) {
                throw CaptureFailure("Check the previous upload before sending to another workspace.")
            }
            throw CaptureFailure("Shorten the title, notes or markers before sending.")
        }
        // Commit before any network request, including when auto-send started the transfer.
        if (!prefs.edit().putString(pending.id, pending.json()).commit()) {
            throw CaptureFailure("Couldn’t save the upload details. Free up some space and try again.")
        }
        pending
    }

    fun markSent(clip: Clip, project: String): Clip = synchronized(prefs) {
        val current = get(clip.id) ?: throw CaptureFailure("The recording was removed during upload.")
        val sent = current.copy(sentTo = project)
        if (!prefs.edit().putString(sent.id, sent.json()).commit()) {
            throw CaptureFailure("The workspace accepted this recording. Couldn’t save the receipt.")
        }
        sent
    }

    fun delete(clip: Clip): Boolean = synchronized(prefs) {
        if (!video(clip.id).delete()) return false
        prefs.edit().remove(clip.id).apply()
        thumbnail(clip.id).delete()
        true
    }

    /** A process can exit after MediaRecorder finalizes the file but before its index entry is committed. */
    fun recoverInterrupted(): Boolean {
        var restored = false
        for (file in dir.listFiles().orEmpty()) {
            if (Session.state.busy) break
            val id = file.nameWithoutExtension
            if (file.extension != "mp4" || !validId(id) || prefs.contains(id)) continue
            // Recovery never starts a transfer or changes the paired destination.
            if (runCatching { finish(id, file.lastModified(), emptyList()) }.isSuccess) restored = true
        }
        return restored
    }

    // Only display MP4s the platform can actually open, including files finalized by a system stop.
    fun finish(id: String, created: Long, marks: List<Marker>): Clip {
        val media = MediaMetadataRetriever()
        try {
            media.setDataSource(video(id).absolutePath)
            val ms = media.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toIntOrNull() ?: 0
            require(ms > 0 && media.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_VIDEO) == "yes")
            val label = java.text.SimpleDateFormat("MMM d, HH:mm", java.util.Locale.getDefault())
                .format(java.util.Date(created))
            val clip = Clip(id, created, ms, "Recording · $label", markers = marks.map { it.copy(atMs = it.atMs.coerceIn(0, ms - 1)) })
            if (!prefs.edit().putString(id, clip.json()).commit()) throw IndexFailure()
            runCatching {
                val frame = media.getScaledFrameAtTime(300_000, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 360, 240)
                if (frame != null) {
                    thumbnail(id).outputStream().use { frame.compress(android.graphics.Bitmap.CompressFormat.JPEG, 82, it) }
                    frame.recycle()
                }
            }
            return clip
        } finally {
            runCatching { media.release() }
        }
    }
}
