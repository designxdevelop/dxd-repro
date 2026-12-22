package dev.repro.recorder

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.Base64
import java.util.UUID
import javax.crypto.AEADBadTagException

class SavedConnectionsTest {
    private val endpoint = Endpoint("https://example.test:4321", "f".repeat(64))
    private val cart = Target("Cart", "draft", false, false)
    private val first = entry("a")
    private val second = entry("b", cart.copy(project = "API"))
    private val clip = Clip(UUID.randomUUID().toString(), 123, 4200, "Checkout")

    private fun entry(key: String, target: Target = cart) = Connection(endpoint, "rc_" + key.repeat(43), target)
    private fun restore(saved: SavedConnections) = SavedConnections.read(JSONObject(saved.payload().toString()))

    @Test fun countdownRequiresFreshConsentAndResetsOnWorkspaceChange() {
        val initial = SavedConnections().add(first)
        val countdown = restore(initial.automatic(first.id, true, countdown = true))
        val active = countdown.selected!!
        assertTrue(active.countdown)
        assertTrue(active.auto)
        val immediate = countdown.automatic(first.id, true)
        assertFalse(immediate.selected!!.countdown)
        assertNull(immediate.automaticDestination(first.binding(), active.consent))
        val switched = restore(countdown.add(second).select(first.id))
        assertFalse(switched.selected!!.countdown)
        assertFalse(switched.selected!!.auto)
        assertThrows(IllegalArgumentException::class.java) { first.automatic(false, countdown = true) }
    }

    @Test fun resetRequiresTheSameDamagedStoreAndAnUnlockedDevice() {
        val damaged = AEADBadTagException()
        assertTrue(canResetPairings(true, "sealed", "sealed", damaged))
        assertFalse(canResetPairings(false, "sealed", "sealed", damaged))
        assertFalse(canResetPairings(true, "sealed", "re-paired", damaged))
        assertFalse(canResetPairings(true, "sealed", null, damaged))
        assertFalse(canResetPairings(true, "sealed", "sealed", null))
        assertFalse(canResetPairings(true, "sealed", "sealed", java.security.KeyStoreException()))
        assertFalse(canResetPairings(true, "sealed", "sealed", java.io.IOException()))
    }

    @Test fun migratesTheSingleEncryptedPayloadIncludingItsOptInAndPin() {
        for (enabled in listOf(true, false)) {
            val legacy = cart.toJson().put("origin", endpoint.origin).put("pin", endpoint.pin)
                .put("token", first.token).put("auto", enabled)
            val migrated = SavedConnections.read(legacy)
            val entry = migrated.selected!!
            assertEquals(enabled, entry.auto)
            assertEquals(cart, entry.target)
            assertEquals(endpoint.origin, entry.endpoint.origin)
            assertEquals(endpoint.pin, entry.endpoint.pin)
            assertEquals(first.token, entry.token)
            val restored = restore(migrated)
            assertEquals(entry.id, restored.selectedId)
            assertEquals(entry.consent, restored.selected!!.consent)
            assertTrue(restored.selected.matches(entry.binding()))
            if (enabled) assertNotNull(restored.automaticDestination(entry.binding(), entry.consent))
            assertFalse(migrated.add(second).entries.any { it.auto })
        }
    }

    @Test fun sameServerCanHoldSeveralProjectsActionsAndRepeatedPairings() {
        val rerun = entry("c")
        val agent = entry("d", cart.copy(destination = "mcp"))
        val review = entry("e", cart.copy(destination = "codex"))
        val edit = entry("f", review.target.copy(apply = true, astra = true))
        val saved = restore(SavedConnections().add(first).add(second).add(rerun).add(agent).add(review).add(edit))
        assertEquals(listOf("Cart", "API", "Cart (2)", "Cart", "Cart", "Cart"), saved.entries.map { it.displayName })
        assertEquals(edit.id, saved.selectedId)
        for (connection in listOf(first, second, rerun, agent, review, edit)) {
            val selected = saved.destination(clip, connection.id)!!
            assertEquals(connection.token, selected.token)
            assertEquals(connection.target, selected.target)
            assertTrue(selected.matches(connection.binding()))
            assertEquals(edit.id, saved.selectedId)
        }
        val removed = restore(saved.remove(first.id).select(rerun.id))
        assertEquals("Cart (2)", removed.selected!!.displayName)
        assertEquals(cart, removed.selected.target)
        assertNull(removed.destination(clip, first.id))
        assertEquals(5, removed.entries.size)
    }

    @Test fun changingTheDefaultResetsConsentAndOneOffChoicesNeverChangeIt() {
        val saved = SavedConnections().add(first).add(second).automatic(second.id, true)
        val automatic = saved.selected!!
        assertEquals(first.id, saved.destination(clip, first.id)?.id)
        assertEquals(second.id, saved.destination(clip, null)?.id)
        assertSame(automatic, saved.automaticDestination(automatic.binding(), automatic.consent))
        assertNull(saved.automaticDestination(first.binding(), automatic.consent))
        assertNull(saved.automaticDestination(automatic.binding(), null))
        val toggled = saved.automatic(second.id, false).automatic(second.id, true)
        assertNull(toggled.automaticDestination(automatic.binding(), automatic.consent))
        assertThrows(IllegalArgumentException::class.java) { saved.automatic(first.id, true) }
        assertFalse(saved.select(first.id).select(second.id).selected!!.auto)
        assertFalse(saved.add(entry("c").automatic(true)).entries.any { it.auto })
        assertEquals(automatic.consent, saved.select(second.id).selected!!.consent)
        assertEquals(automatic.consent, saved.remove(first.id).selected!!.consent)
        val remaining = saved.remove(second.id)
        assertEquals(first.id, remaining.selectedId)
        assertFalse(remaining.selected!!.auto)
        assertNull(restore(remaining.remove(first.id)).selected)
    }

    @Test fun retriesUseTheOriginalGrantAfterRestartDefaultChangeOrRemoval() {
        val saved = restore(SavedConnections().add(first).add(second))
        val pending = Clip.read(clip.preparingUpload(first.id).json())
        assertEquals(first.id, saved.destination(pending, null)!!.id)
        assertEquals(clip.id, pending.preparingUpload(first.id).id)
        assertFalse(pending.reroutingTo(first.id))
        val removed = saved.remove(first.id)
        assertNull(removed.destination(pending, null))
        assertEquals(second.id, removed.destination(pending, second.id)?.id)
        assertTrue(pending.reroutingTo(second.id))
        assertThrows(IllegalArgumentException::class.java) { pending.preparingUpload(second.id) }
        assertThrows(IllegalArgumentException::class.java) { pending.preparingUpload(second.id, second.id) }
        val confirmed = pending.preparingUpload(second.id, first.id)
        assertEquals(second.id, confirmed.attemptedConnection)
        assertEquals(clip.id, confirmed.id)
        assertEquals(second.id, saved.select(first.id).destination(confirmed, null)?.id)
        val sent = confirmed.copy(sentTo = "API")
        assertNull(saved.destination(sent, first.id))
        assertThrows(IllegalArgumentException::class.java) { sent.preparingUpload(first.id, second.id) }
    }

    @Test fun malformedSelectionsGrantsOrConsentFailClosed() {
        val saved = SavedConnections().add(first).add(second)
        assertThrows(IllegalArgumentException::class.java) { saved.add(first) }
        assertThrows(IllegalArgumentException::class.java) { saved.select(UUID.randomUUID().toString()) }
        assertThrows(IllegalArgumentException::class.java) {
            SavedConnections.read(saved.payload().put("selectedId", UUID.randomUUID().toString()))
        }
        for ((field, invalid) in listOf("id" to second.id, "token" to second.token, "pin" to "bad",
                "origin" to "http://example.test", "consent" to UUID.randomUUID().toString())) {
            val data = saved.payload()
            data.getJSONArray("entries").getJSONObject(0).put(field, invalid)
            assertThrows(IllegalArgumentException::class.java) { SavedConnections.read(data) }
        }
    }

    @Test fun localPairingIdentifiersAndCredentialsStayOutOfUploadMetadata() {
        val saved = SavedConnections().add(first).automatic(first.id, true)
        val pending = clip.preparingUpload(first.id)
        val header = String(Base64.getDecoder().decode(pending.header()), Charsets.UTF_8)
        assertEquals(clip.header(), pending.header())
        assertEquals(3, JSONObject(header).length())
        for (value in listOf(pending.json(), saved.toString(), first.toString(), first.description, header)) {
            assertFalse(value.contains(first.token))
            assertFalse(value.contains(saved.selected!!.consent!!))
            assertFalse(value.contains(endpoint.pin!!))
        }
        assertFalse(header.contains(first.id))
    }
}
