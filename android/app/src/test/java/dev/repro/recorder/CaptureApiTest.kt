package dev.repro.recorder

import com.sun.net.httpserver.HttpsConfigurator
import com.sun.net.httpserver.HttpsServer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.InetSocketAddress
import java.net.URLEncoder
import java.security.KeyStore
import java.security.MessageDigest
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException

class CaptureApiTest {
    @get:Rule val temp = TemporaryFolder()

    /** Bind only to loopback, with a disposable certificate absent from the platform trust store. */
    private fun server(): Pair<HttpsServer, String> {
        val password = UUID.randomUUID().toString()
        val storeFile = File(temp.root, "test.p12")
        val tool = File(System.getProperty("java.home"), "bin/keytool")
        val process = ProcessBuilder(
            tool.path, "-genkeypair", "-alias", "test", "-keystore", storeFile.path,
            "-storetype", "PKCS12", "-storepass", password, "-keyalg", "EC",
            "-dname", "CN=Repro local test", "-validity", "1", "-ext", "SAN=IP:127.0.0.1",
        ).start()
        check(process.waitFor(15, TimeUnit.SECONDS) && process.exitValue() == 0)
        val keys = KeyStore.getInstance("PKCS12")
        storeFile.inputStream().use { keys.load(it, password.toCharArray()) }
        val leaf = keys.getCertificate("test").encoded
        val pin = MessageDigest.getInstance("SHA-256").digest(leaf).joinToString("") { "%02x".format(it) }
        val manager = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
        manager.init(keys, password.toCharArray())
        val context = SSLContext.getInstance("TLS").apply { init(manager.keyManagers, null, null) }
        val http = HttpsServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        http.httpsConfigurator = HttpsConfigurator(context)
        return http to pin
    }

    @Test(timeout = 30_000)
    fun pinnedPairAndStreamWithDestinationVerificationAndNoRedirects() {
        val (http, pin) = server()
        val origin = "https://127.0.0.1:" + http.address.port
        val code = "pc_" + "X".repeat(43)
        val token = "rc_" + "Y".repeat(43)
        val raw = "repro://pair?v=1&origin=" + URLEncoder.encode(origin, "UTF-8") + "&code=$code"
        val target = Target("Cart", "codex", false, false)
        val mode = AtomicReference("normal")
        val requests = CopyOnWriteArrayList<String>()
        val errors = AtomicReference<Throwable>()
        val clip = Clip(UUID.randomUUID().toString(), 123, 2000, "Checkout", "Pause at 🛒", listOf(Marker(789, "Step 1")))
        val file = temp.newFile("synthetic.mp4").apply { writeBytes(ByteArray(1_100_003) { (it % 211).toByte() }) }
        val upload = "/capture/recordings/" + clip.id
        http.createContext("/") { exchange ->
            try {
                val path = exchange.requestURI.path
                requests.add(path)
                val headers = exchange.requestHeaders
                val authorization = headers.getFirst("Authorization")
                val response = when (path) {
                    "/capture/pair" -> {
                        check(authorization == "Bearer $code")
                        check(exchange.requestMethod == "POST" && exchange.requestBody.read() == -1)
                        check(!headers.containsKey("Transfer-Encoding"))
                        201 to target.toJson().put("token", token)
                    }
                    "/capture" -> {
                        check(authorization == "Bearer $token" && exchange.requestMethod == "GET")
                        when (mode.get()) {
                            "changed" -> 200 to target.copy(apply = true).toJson()
                            "redirect" -> {
                                exchange.responseHeaders.add("Location", "$origin/other")
                                302 to JSONObject()
                            }
                            "revoked" -> 401 to JSONObject().put("error", token)
                            else -> 200 to target.toJson()
                        }
                    }
                    upload -> {
                        check(authorization == "Bearer $token" && exchange.requestMethod == "POST")
                        check(headers.getFirst("Content-Type") == "video/mp4")
                        check(headers.getFirst("Content-Length") == file.length().toString())
                        check(!headers.containsKey("Transfer-Encoding"))
                        val metadata = JSONObject(String(Base64.getDecoder().decode(headers.getFirst("X-Repro-Meta")), Charsets.UTF_8))
                        check(metadata.getString("notes") == clip.notes)
                        check(metadata.getJSONArray("markers").getJSONObject(0).getInt("atMs") == 789)
                        check(exchange.requestBody.readBytes().contentEquals(file.readBytes()))
                        202 to target.toJson().put("id", UUID.randomUUID().toString())
                    }
                    else -> error("Unexpected request")
                }
                val body = response.second.toString().toByteArray()
                exchange.sendResponseHeaders(response.first, body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            } catch (error: Throwable) {
                errors.set(error)
            } finally {
                exchange.close()
            }
        }
        http.start()
        try {
            val api = CaptureApi()
            assertThrows(SSLException::class.java) { api.pair(PairLink.parse(raw)) }
            assertThrows(SSLException::class.java) { api.pair(PairLink.parse("$raw&pin=" + "0".repeat(64))) }
            assertTrue(requests.isEmpty())
            val connection = api.pair(PairLink.parse("$raw&pin=$pin"))
            assertFalse(connection.auto)
            assertEquals(target, connection.target)
            val stopped = CaptureApi().apply { cancel() }
            val cancellation = assertThrows(CaptureFailure::class.java) { stopped.send(connection, clip, file) {} }
            assertEquals("Sending stopped.", failureMessage(cancellation))
            assertEquals(listOf("/capture/pair"), requests.toList())
            for (state in listOf("changed", "redirect", "revoked")) {
                mode.set(state)
                val failure = assertThrows(CaptureFailure::class.java) { api.send(connection, clip, file) {} }
                assertFalse(failureMessage(failure).contains(token))
            }
            assertEquals(listOf("/capture/pair", "/capture", "/capture", "/capture"), requests.toList())
            mode.set("normal")
            repeat(2) {
                val progress = mutableListOf<Int>()
                api.send(connection, clip, file) { progress.add(it) }
                assertEquals(100, progress.last())
                assertTrue(progress.size > 1)
            }
            assertEquals(listOf("/capture", upload, "/capture", upload), requests.takeLast(4))
        } finally {
            http.stop(0)
            errors.get()?.let { throw it }
        }
    }
}
