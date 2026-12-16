package dev.repro.recorder

import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.URL
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.X509TrustManager

internal class CaptureFailure(val userMessage: String) : IOException(userMessage)

internal fun failureMessage(error: Throwable): String = when (error) {
    is CaptureFailure -> error.userMessage
    is SSLException -> "Couldn’t verify this device’s certificate. Pair again using a fresh link."
    is IOException -> "Couldn’t reach Repro. Check the network and try again."
    else -> "Couldn’t verify the connection. Pair again from Repro."
}

internal class CaptureApi {
    @Volatile private var request: HttpsURLConnection? = null
    @Volatile private var cancelled = false

    fun cancel() {
        cancelled = true
        runCatching { request?.disconnect() }
    }

    fun pair(link: PairLink): Connection {
        val json = call(link.endpoint, "/capture/pair", link.code, "POST", 201)
        return Connection(link.endpoint, json.get("token") as String, Target.read(json))
    }

    fun send(connection: Connection, clip: Clip, file: File, progress: (Int) -> Unit) {
        val length = file.length()
        if (length !in 1..MAX_BYTES || clip.duration > MAX_TIME) {
            throw CaptureFailure("Send clips up to 30 minutes and 1 GiB. You can still export this recording.")
        }
        val header = runCatching { clip.header() }.getOrElse {
            throw CaptureFailure("Shorten the title or notes before sending.")
        }
        val current = call(connection.endpoint, "/capture", connection.token, "GET", 200)
        if (Target.read(current) != connection.target) {
            throw CaptureFailure("The destination changed. Pair again before sending.")
        }
        val reply = call(connection.endpoint, "/capture/recordings/" + clip.id, connection.token, "POST", 202) { http ->
            http.setRequestProperty("Content-Type", "video/mp4")
            http.setRequestProperty("X-Repro-Meta", header)
            http.setFixedLengthStreamingMode(length)
            http.outputStream.use { output ->
                file.inputStream().use { input ->
                    val buffer = ByteArray(128 * 1024)
                    var sent = 0L
                    var previous = -1
                    while (true) {
                        if (cancelled) throw CaptureFailure("Sending stopped.")
                        val count = input.read(buffer)
                        if (count < 0) break
                        output.write(buffer, 0, count)
                        sent += count
                        val percent = (100L * sent / length).toInt()
                        if (previous != percent) {
                            previous = percent
                            progress(percent)
                        }
                    }
                }
            }
        }
        require(validId(reply.getString("id")) && reply.get("project") == connection.target.project &&
            reply.get("destination") == connection.target.destination)
    }

    private fun call(
        endpoint: Endpoint, path: String, token: String, method: String, expected: Int,
        write: ((HttpsURLConnection) -> Unit)? = null,
    ): JSONObject {
        if (cancelled) throw CaptureFailure("Sending stopped.")
        val http = URL(endpoint.origin + path).openConnection() as HttpsURLConnection
        request = http
        try {
            http.requestMethod = method
            http.instanceFollowRedirects = false
            http.useCaches = false
            http.connectTimeout = 12_000
            http.readTimeout = 45_000
            if (endpoint.pin != null) pin(http, endpoint)
            http.setRequestProperty("Authorization", "Bearer $token")
            http.setRequestProperty("Accept", "application/json")
            if (method == "POST") {
                http.doOutput = true
                if (write != null) write(http)
                else {
                    http.setFixedLengthStreamingMode(0)
                    http.outputStream.close()
                }
            }
            when (http.responseCode) {
                expected -> Unit
                401, 403, 410 -> throw CaptureFailure("This connection expired or was revoked. Pair again with a new link.")
                409 -> throw CaptureFailure("The workspace couldn’t accept this recording. Check its destination and try again.")
                413 -> throw CaptureFailure("This recording exceeds the workspace upload limit.")
                else -> throw CaptureFailure("Repro didn’t accept this request. Check the workspace and try again.")
            }
            val body = http.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                val chunk = CharArray(1024)
                buildString {
                    while (true) {
                        val count = reader.read(chunk)
                        if (count < 0) break
                        require(length + count <= 8192)
                        append(chunk, 0, count)
                    }
                }
            }
            return JSONObject(body)
        } catch (error: Exception) {
            if (cancelled) throw CaptureFailure("Sending stopped.")
            throw error
        } finally {
            request = null
            runCatching { http.disconnect() }
        }
    }

    // Only this exact origin gets this socket factory. Never change platform TLS defaults.
    private fun pin(http: HttpsURLConnection, endpoint: Endpoint) {
        val trust = object : X509TrustManager {
            override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
                throw CertificateException("Client certificates are unsupported")
            }
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull() ?: throw CertificateException("Missing leaf")
                if (!endpoint.matchesLeaf(leaf.encoded)) throw CertificateException("Certificate mismatch")
            }
        }
        http.sslSocketFactory = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }.socketFactory
        http.setHostnameVerifier { host, session ->
            host.trim('[', ']').equals(endpoint.host, ignoreCase = true) &&
                runCatching { endpoint.matchesLeaf(session.peerCertificates.first().encoded) }.getOrDefault(false)
        }
    }
}
