package dev.repro.recorder

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.Base64
import java.util.UUID

class ProtocolTest {
    private val code = "pc_" + "A".repeat(43)
    private val base = "repro://pair?v=1&code=$code&origin="
    private val origin = "https%3A%2F%2F192.168.1.23%3A4319"

    @Test fun pinnedLinkRequiresExactLeaf() {
        val hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        val link = PairLink.parse("$base$origin&pin=$hash")
        assertEquals("https://192.168.1.23:4319", link.endpoint.origin)
        assertEquals(code, link.code)
        assertFalse(link.toString().contains(code))
        assertTrue(link.endpoint.matchesLeaf("abc".toByteArray()))
        assertFalse(link.endpoint.matchesLeaf("abc!".toByteArray()))
        assertNull(PairLink.parse(base + origin).endpoint.pin)
        assertEquals("::1", PairLink.parse(base + "https%3A%2F%2F%5B%3A%3A1%5D%3A8443").endpoint.host)
    }

    @Test fun rejectsUnsafeLinksAndMalformedCredentials() {
        val valid = base + origin
        val bad = listOf(
            valid.replace("repro://pair", "https://pair"), valid.replace("pair?", "pair/x?"),
            valid.replace("v=1", "v=2"), valid.replace(code, code.dropLast(1)),
            "$valid&code=$code", "$valid&extra=1", "$valid#fragment", "$valid&pin=",
            "$valid&pin=" + "A".repeat(64), base + "https://example.test/", base + "https://127.0.0.1:0",
            base + "http://localhost", base + "https://user:pass@host", base + "https://host%3Fsecret",
            base + "https://a.test%23hash", base + "https://a.test%2Fpath", base + "https://host:99999",
        )
        bad.forEachIndexed { i, value -> assertTrue("link $i", runCatching { PairLink.parse(value) }.isFailure) }
    }

    @Test fun connectionDefaultsToLocalAndDetectsDestinationChanges() {
        val target = Target.read(JSONObject("""{"project":"Demo","destination":"codex","apply":true,"astra":true}"""))
        val connection = Connection(Endpoint("https://example.test", null), "rc_" + "a".repeat(43), target)
        assertFalse(connection.auto)
        assertTrue(connection.automatic(true).auto)
        assertTrue(connection.automatic(true).matches(connection.binding()))
        assertFalse(connection.matches(null))
        assertFalse(connection.matches(Connection(connection.endpoint, "rc_" + "b".repeat(43), target).binding()))
        assertNotEquals(target, target.copy(apply = false))
        assertNotEquals(target, target.copy(astra = false))
        assertTrue(target.explanation.contains("edit"))
        assertTrue(target.explanation.contains("OpenAI"))
        assertTrue(runCatching { target.copy(destination = "other") }.isFailure)
        assertTrue(runCatching { Connection(connection.endpoint, code, target) }.isFailure)
        assertFalse(connection.toString().contains(connection.token))
    }

    @Test fun sendDisclosuresReflectTheDestinationAndOptionalCloudProcessing() {
        val draft = Target("Demo", "draft", false, false)
        val mcp = draft.copy(destination = "mcp")
        val review = draft.copy(destination = "codex")
        val edits = review.copy(apply = true, astra = true)

        for (target in listOf(draft, mcp, review, edits)) {
            assertTrue(target.explanation.contains("cloud transcription"))
            assertTrue(target.explanation.contains("audio to OpenAI"))
        }
        assertTrue(draft.explanation.contains("private draft"))
        assertFalse(draft.explanation.contains("model provider"))
        assertTrue(mcp.explanation.contains("Connected agents"))
        assertTrue(mcp.explanation.contains("model providers"))
        assertTrue(review.explanation.contains("read-only"))
        assertTrue(review.explanation.contains("model provider"))
        assertFalse(review.explanation.contains("Astra review"))
        assertTrue(edits.explanation.contains("edit files"))
        assertTrue(edits.explanation.contains("Astra review"))
        assertTrue(edits.explanation.contains("selected frames and audio to OpenAI"))
    }

    @Test fun mp4RetryIdentityAndMetadataSurviveLibraryRoundtrip() {
        val id = UUID.randomUUID().toString()
        val clip = Clip(id, 1345, 4200, "Forgotten cart", "請看 🛒\n\"reset\"", listOf(Marker(3200, "Marker 1")))
        assertEquals(clip, Clip.read(clip.json()))
        val json = JSONObject(String(Base64.getDecoder().decode(clip.header()), Charsets.UTF_8))
        assertEquals(clip.notes, json.getString("notes"))
        assertEquals(clip.title, json.getString("title"))
        assertEquals(3200, json.getJSONArray("markers").getJSONObject(0).getInt("atMs"))
        assertEquals(3, json.length())
        assertFalse(validId("../../other"))
        assertFalse(validId("00000000-0000-0000-0000-000000000000"))
        assertTrue(runCatching { clip.copy(notes = "x".repeat(901)).header() }.isFailure)
        assertTrue(runCatching { clip.copy(markers = List(21) { Marker(100, "a") }).header() }.isFailure)
        assertTrue(runCatching { clip.copy(markers = listOf(Marker(4200, "a"))).header() }.isFailure)
        assertTrue(runCatching { clip.copy(title = "z".repeat(161)).header() }.isFailure)
        assertTrue(runCatching {
            clip.copy(notes = "\u0000".repeat(900), markers = List(20) { Marker(100, "x".repeat(40)) }).header()
        }.isFailure)
    }

    @Test fun pinsStayAttachedToTheTimestampAndLegacyMarkersRemainUnpositioned() {
        val clip = Clip(UUID.randomUUID().toString(), 1L, 2000, "Cart", markers = listOf(
            Marker(0, "Start"), Marker(566, "", 0.0, 1.0), Marker(1000, "Total", .125, .875)
        ))
        assertEquals(clip, Clip.read(clip.json()))
        val wire = JSONObject(String(Base64.getDecoder().decode(clip.header()), Charsets.UTF_8)).getJSONArray("markers")
        assertFalse(wire.getJSONObject(0).has("x"))
        assertFalse(wire.getJSONObject(0).has("y"))
        assertEquals(566, wire.getJSONObject(1).getInt("atMs"))
        assertEquals(.125, wire.getJSONObject(2).getDouble("x"), 0.0)
        assertEquals(.875, wire.getJSONObject(2).getDouble("y"), 0.0)
        assertThrows(IllegalArgumentException::class.java) { Marker(0, "", .1, null) }
        assertThrows(IllegalArgumentException::class.java) { Marker(0, "", -.1, .5) }
        assertThrows(IllegalArgumentException::class.java) { Marker(0, "", .2, Double.NaN) }
    }

    @Test fun countdownIsClaimedOnlyOnceAndCannotConsumeANewerTake() {
        val first = Status(clipId = UUID.randomUUID().toString(), countdownConsent = UUID.randomUUID().toString())
        val second = first.copy(clipId = UUID.randomUUID().toString())
        try {
            Session.publish(first)
            assertTrue(Session.claimCountdown(first))
            assertNull(Session.state.countdownConsent)
            assertFalse(Session.claimCountdown(first))
            Session.publish(second)
            assertFalse(Session.claimCountdown(first))
            assertTrue(Session.claimCountdown(second))
        } finally {
            Session.publish(Status())
        }
    }

    @Test fun captureSizeIsAlignedAndPreservesOrientation() {
        assertEquals(720 to 1600, videoSize(1080, 2400))
        assertEquals(1600 to 720, videoSize(2400, 1080))
        assertEquals(640 to 480, videoSize(640, 480))
        assertEquals("00:01", clock(1999))
        assertEquals("30:00", clock(MAX_TIME.toLong()))
    }
}
