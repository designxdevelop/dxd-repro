package dev.repro.recorder

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale
import java.util.UUID

internal const val MAX_BYTES = 1_073_741_824L
internal const val MAX_TIME = 30 * 60 * 1_000
internal const val MAX_MARKERS = 20
internal const val MAX_NOTES = 900
internal const val MAX_TITLE = 160

internal fun clock(ms: Long): String {
    val seconds = ms.coerceAtLeast(0) / 1000
    return String.format(Locale.US, "%02d:%02d", seconds / 60, seconds % 60)
}

internal fun videoSize(width: Int, height: Int): Pair<Int, Int> {
    val scale = minOf(1.0, 1600.0 / maxOf(width, height), 900.0 / minOf(width, height))
    fun align(px: Int) = maxOf(16, (px * scale).toInt() / 16 * 16)
    return align(width) to align(height)
}

internal fun validId(id: String): Boolean = runCatching {
    val uuid = UUID.fromString(id)
    uuid.toString() == id && uuid.version() == 4 && uuid.variant() == 2
}.getOrDefault(false)

internal class Endpoint(val origin: String, val pin: String?) {
    val host: String
    init {
        val uri = URI(origin)
        require(uri.scheme == "https" && uri.host != null && uri.rawUserInfo == null)
        require(uri.rawPath.isEmpty() && uri.rawFragment == null && uri.rawQuery == null)
        require(uri.port == -1 || uri.port in 1..65535)
        require(uri.rawAuthority == uri.host + if (uri.port == -1) "" else ":" + uri.port)
        require('%' !in uri.host && (pin == null || pin.matches(Regex("[0-9a-f]{64}"))))
        host = uri.host.trim('[', ']')
    }

    fun matchesLeaf(der: ByteArray): Boolean {
        val digest = MessageDigest.getInstance("SHA-256").digest(der)
        val expected = pin?.chunked(2)?.map { it.toInt(16).toByte() }?.toByteArray() ?: return false
        return MessageDigest.isEqual(digest, expected)
    }
}

// Deliberately avoid data-class toString() on secret-bearing types.
internal class PairLink private constructor(val endpoint: Endpoint, val code: String) {
    companion object {
        fun parse(value: String): PairLink {
            require(value.length in 1..2048)
            val uri = URI(value.trim())
            require(uri.scheme == "repro" && uri.rawAuthority == "pair")
            require(uri.rawPath.isEmpty() && uri.rawFragment == null)
            val fields = mutableMapOf<String, String>()
            for (entry in requireNotNull(uri.rawQuery).split('&')) {
                val key = entry.substringBefore('=')
                require(key in setOf("v", "origin", "code", "pin") && key !in fields && '=' in entry)
                fields[key] = URLDecoder.decode(entry.substringAfter('='), "UTF-8")
            }
            require(fields["v"] == "1")
            val code = fields.getValue("code")
            require(code.matches(Regex("pc_[a-zA-Z0-9_-]{43}")))
            return PairLink(Endpoint(fields.getValue("origin"), fields["pin"]), code)
        }
    }
}

internal data class Target(val project: String, val destination: String, val apply: Boolean, val astra: Boolean) {
    init {
        require(project.isNotBlank() && project.length <= 100 && project.none { it.isISOControl() })
        require(destination in setOf("draft", "mcp", "codex"))
    }

    val action get() = when (destination) {
        "codex" -> if (apply) "Run Codex with edits" else "Run Codex review"
        "mcp" -> "Send to MCP"
        else -> "Send as draft"
    }

    val explanation get() = when (destination) {
        "codex" -> "This starts the Codex CLI in the paired repository. " +
            (if (apply) "Codex can edit files there." else "Codex runs in read-only mode.") +
            " Its model provider may receive frames, notes, transcripts and repository context." +
            (if (astra) " Astra review also sends selected frames and audio to OpenAI." else "")
        "mcp" -> "Connected agents can read the recording and notes and may send them to their model providers."
        else -> "This creates a private draft in the paired workspace."
    } + "\n\nIf cloud transcription is enabled, the workspace may send audio to OpenAI."

    fun toJson(): JSONObject = JSONObject().put("project", project).put("destination", destination)
        .put("apply", apply).put("astra", astra)

    companion object {
        fun read(json: JSONObject) = Target(
            json.get("project") as String, json.get("destination") as String,
            json.get("apply") as Boolean, json.get("astra") as Boolean,
        )
    }
}

internal class Connection(
    val endpoint: Endpoint,
    val token: String,
    val target: Target,
    val id: String = UUID.randomUUID().toString(),
    val consent: String? = null,
    val pairingNumber: Int = 1,
    val countdown: Boolean = false,
) {
    init {
        require(!countdown || consent != null)
        require(token.matches(Regex("rc_[a-zA-Z0-9_-]{43}")))
        require(validId(id) && (consent == null || validId(consent)) && pairingNumber > 0)
    }

    val auto get() = consent != null
    val displayName get() = if (pairingNumber == 1) target.project else "${target.project} ($pairingNumber)"

    fun automatic(enabled: Boolean, countdown: Boolean = false) = Connection(endpoint, token, target, id,
        if (enabled) UUID.randomUUID().toString() else null, pairingNumber, countdown)

    // The foreground service can verify which pairing the user saw, without passing a bearer token in an Intent.
    fun binding(): ByteArray = MessageDigest.getInstance("SHA-256").digest("$id:$token".toByteArray(Charsets.UTF_8))
    fun matches(binding: ByteArray?) = binding != null && MessageDigest.isEqual(binding, this.binding())
}

internal data class Marker(val atMs: Int, val text: String, val x: Double? = null, val y: Double? = null) {
    init {
        require((x == null && y == null) || (x != null && y != null && x in 0.0..1.0 && y in 0.0..1.0))
    }

    fun json(): JSONObject = JSONObject().put("atMs", atMs).put("text", text).put("x", x).put("y", y)
}

internal data class Clip(
    val id: String,
    val created: Long,
    val duration: Int,
    val title: String,
    val notes: String = "",
    val markers: List<Marker> = emptyList(),
    val sentTo: String? = null,
    val attemptedConnection: String? = null,
) {
    init {
        require(validId(id) && duration > 0)
        require(attemptedConnection == null || validId(attemptedConnection))
    }

    fun reroutingTo(connection: String) = attemptedConnection != null && attemptedConnection != connection

    // A timeout can follow acceptance. A different grant can create a second recording or run.
    fun preparingUpload(connection: String, confirmedPrevious: String? = null): Clip {
        require(sentTo == null && (!reroutingTo(connection) || confirmedPrevious == attemptedConnection))
        header()
        return copy(attemptedConnection = connection)
    }

    fun metadata(): JSONObject = JSONObject().put("title", title)
        .put("notes", notes).put("markers", JSONArray(markers.map(Marker::json)))

    fun header(): String {
        require(title.isNotBlank() && title.length <= MAX_TITLE && notes.length <= MAX_NOTES)
        require(markers.size <= MAX_MARKERS && markers.all { it.atMs in 0 until duration && it.text.length <= 40 })
        val value = Base64.getEncoder().encodeToString(metadata().toString().toByteArray(Charsets.UTF_8))
        require(value.length <= 8000)
        return value
    }

    fun json(): String = metadata().put("id", id).put("created", created).put("duration", duration)
        .put("sentTo", sentTo).put("attemptedConnection", attemptedConnection).toString()

    companion object {
        fun read(encoded: String): Clip {
            val data = JSONObject(encoded)
            val marks = data.getJSONArray("markers")
            return Clip(data.getString("id"), data.getLong("created"), data.getInt("duration"), data.getString("title"),
                data.getString("notes"), List(marks.length()) {
                    val mark = marks.getJSONObject(it)
                    Marker(mark.getInt("atMs"), mark.getString("text"),
                        if (mark.has("x")) mark.getDouble("x") else null,
                        if (mark.has("y")) mark.getDouble("y") else null)
                }, data.opt("sentTo") as? String, data.opt("attemptedConnection") as String?)
        }
    }
}
