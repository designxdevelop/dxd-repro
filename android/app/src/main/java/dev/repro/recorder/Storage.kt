package dev.repro.recorder

import android.content.Context
import android.media.MediaMetadataRetriever
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** A credential never enters a notification, activity state, or an unencrypted preference. */
internal class Vault(context: Context) {
    private val prefs = context.getSharedPreferences("pairing", Context.MODE_PRIVATE)
    private val alias = "dev.repro.capture.v1"

    private fun keys() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun key(): SecretKey {
        val existing = keys().getKey(alias, null) as? SecretKey
        if (existing != null) return existing
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
            generateKey()
        }
    }

    fun save(connection: Connection) {
        val payload = connection.target.toJson().put("origin", connection.endpoint.origin)
            .put("pin", connection.endpoint.pin).put("token", connection.token).put("auto", connection.auto)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        require(cipher.iv.size == 12)
        val sealed = cipher.iv + cipher.doFinal(payload.toString().toByteArray(Charsets.UTF_8))
        check(prefs.edit().putString("sealed", Base64.getEncoder().encodeToString(sealed)).commit())
    }

    fun read(): Connection? = runCatching {
        val sealed = Base64.getDecoder().decode(prefs.getString("sealed", null) ?: return null)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed, 0, 12))
        val json = JSONObject(String(cipher.doFinal(sealed, 12, sealed.size - 12), Charsets.UTF_8))
        Connection(Endpoint(json.getString("origin"), json.opt("pin") as? String), json.getString("token"),
            Target.read(json), json.getBoolean("auto"))
    }.getOrNull()

    fun clear() {
        check(prefs.edit().clear().commit())
        keys().deleteEntry(alias)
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

    fun save(clip: Clip) {
        prefs.edit().putString(clip.id, clip.json()).apply()
    }

    fun delete(clip: Clip): Boolean {
        if (!video(clip.id).delete()) return false
        prefs.edit().remove(clip.id).apply()
        thumbnail(clip.id).delete()
        return true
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
