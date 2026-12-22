package dev.repro.recorder

import org.json.JSONArray
import org.json.JSONObject

/** A grant, not the origin or project name, identifies a workspace on this phone. */
internal class SavedConnections private constructor(val entries: List<Connection>, val selectedId: String?) {
    constructor() : this(emptyList(), null)

    val selected = entries.singleOrNull { it.id == selectedId }

    init {
        require(if (entries.isEmpty()) selectedId == null else selected != null)
        require(entries.distinctBy { it.id }.size == entries.size)
        require(entries.distinctBy { it.token }.size == entries.size)
        require(entries.none { it.auto && it.id != selectedId })
    }

    private fun withoutConsent() = entries.map { if (it.auto) it.automatic(false) else it }

    fun add(entry: Connection): SavedConnections {
        val used = entries.filter {
            it.endpoint.origin == entry.endpoint.origin && it.target.project == entry.target.project &&
                it.target.action == entry.target.action
        }.map { it.pairingNumber }.toSet()
        var number = if (used.isEmpty()) 1 else 2
        while (number in used) number++
        val added = Connection(entry.endpoint, entry.token, entry.target, entry.id, pairingNumber = number)
        return SavedConnections(withoutConsent() + added, added.id)
    }

    fun select(id: String) = if (selectedId == id) this else SavedConnections(withoutConsent(), id)

    fun remove(id: String): SavedConnections {
        val remaining = entries.filterNot { it.id == id }
        return SavedConnections(remaining, if (selectedId == id) remaining.lastOrNull()?.id else selectedId)
    }

    fun automatic(id: String, enabled: Boolean, countdown: Boolean = false): SavedConnections {
        require(id == selectedId)
        return SavedConnections(entries.map { if (it.id == id) it.automatic(enabled, countdown) else it }, selectedId)
    }

    fun automaticDestination(binding: ByteArray?, consent: String?): Connection? =
        selected?.takeIf { consent != null && it.consent == consent && it.matches(binding) }

    fun destination(clip: Clip, choice: String?): Connection? {
        if (clip.sentTo != null) return null
        val id = choice ?: clip.attemptedConnection ?: selectedId
        return entries.firstOrNull { it.id == id }
    }

    // This payload is only persisted inside the Keystore-backed envelope.
    fun payload(): JSONObject = JSONObject().put("entries", JSONArray(entries.map {
        it.target.toJson().put("id", it.id).put("origin", it.endpoint.origin).put("pin", it.endpoint.pin)
            .put("token", it.token).put("consent", it.consent).put("pairingNumber", it.pairingNumber).put("countdown", it.countdown)
    })).put("selectedId", selectedId)

    companion object {
        fun read(json: JSONObject): SavedConnections {
            fun endpoint(item: JSONObject) = Endpoint(item.get("origin") as String, item.opt("pin") as String?)
            if (!json.has("entries")) {
                // Original Android installs had one encrypted grant and an opt-in boolean.
                val original = Connection(endpoint(json), json.get("token") as String, Target.read(json))
                    .automatic(json.get("auto") as Boolean)
                return SavedConnections(listOf(original), original.id)
            }
            val items = json.getJSONArray("entries")
            return SavedConnections(List(items.length()) { index ->
                val item = items.getJSONObject(index)
                Connection(endpoint(item), item.get("token") as String, Target.read(item), item.get("id") as String,
                    item.opt("consent") as String?, item.get("pairingNumber") as Int, item.opt("countdown") as Boolean? ?: false)
            }, json.opt("selectedId") as String?)
        }
    }
}
