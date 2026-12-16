import Foundation
import Security
import Synchronization

@MainActor
enum CredentialStore {
    #if targetEnvironment(simulator)
    // Unsigned Simulator builds have no Keychain access group. Keep a test
    // connection in process memory only, never in preferences or the library.
    private(set) static var sessionOnly = false
    private static var temporary: Connection?
    #endif
    private static var item: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: Bundle.main.bundleIdentifier! + ".capture",
         kSecAttrAccount: "connection", kSecAttrSynchronizable: false]
    }

    static func read() throws -> Connection? {
        var query = item
        query[kSecReturnData] = true
        var data: CFTypeRef?
        let result = SecItemCopyMatching(query as CFDictionary, &data)
        if result == errSecItemNotFound { return nil }
        #if targetEnvironment(simulator)
        if result != errSecSuccess {
            sessionOnly = true
            return temporary
        }
        #endif
        guard result == errSecSuccess, let data = data as? Data,
              let connection = try? JSONDecoder().decode(Connection.self, from: data),
              PairLink.validOrigin(connection.origin.absoluteString) != nil,
              PairLink.validToken(connection.token, prefix: "rc_") else {
            throw ReproError("Unlock your iPhone to use the paired workspace.")
        }
        try connection.target.validate()
        return connection
    }

    static func save(_ value: Connection) throws {
        #if targetEnvironment(simulator)
        if sessionOnly {
            temporary = value
            return
        }
        #endif
        let changes: [CFString: Any] = [
            kSecValueData: try JSONEncoder().encode(value),
            kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        var result = SecItemUpdate(item as CFDictionary, changes as CFDictionary)
        if result == errSecItemNotFound {
            result = SecItemAdd(item.merging(changes) { _, rhs in rhs } as CFDictionary, nil)
        }
        #if targetEnvironment(simulator)
        if result != errSecSuccess {
            temporary = value
            sessionOnly = true
            return
        }
        #endif
        guard result == errSecSuccess else { throw ReproError("Couldn’t save the workspace key on this iPhone.") }
    }

    static func clear() throws {
        #if targetEnvironment(simulator)
        if sessionOnly {
            temporary = nil
            return
        }
        #endif
        let result = SecItemDelete(item as CFDictionary)
        guard result == errSecSuccess || result == errSecItemNotFound else {
            throw ReproError("Couldn’t remove the workspace key. Unlock your iPhone and try again.")
        }
    }
}

// Each request has one ephemeral session and only one trusted destination.
// Delegate callbacks run in order on URLSession's private serial queue.
private final class TrustPolicy: NSObject, URLSessionDataDelegate {
    let pin: String?
    let origin: URL
    let progress: (@Sendable (Double) -> Void)?
    private static let maxReply = 64 * 1024
    private let body = Mutex(Data())
    private let result = AsyncThrowingStream<Data, Error>.makeStream()

    init(origin: URL, pin: String?, progress: (@Sendable (Double) -> Void)?) {
        self.origin = origin
        self.pin = pin
        self.progress = progress
    }

    func run(_ task: URLSessionDataTask) async throws -> (Data, URLResponse) {
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            task.resume()
            var iterator = result.stream.makeAsyncIterator()
            guard let data = try await iterator.next(), let response = task.response else {
                throw URLError(.badServerResponse)
            }
            try Task.checkCancellation()
            return (data, response)
        } onCancel: {
            task.cancel()
        }
    }

    // A workspace is untrusted even when its certificate matches. Enforce
    // the limit as bytes arrive, including for compressed or chunked replies.
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let fits = body.withLock { buffer in
            guard data.count <= Self.maxReply - buffer.count else { return false }
            buffer.append(data)
            return true
        }
        if !fits {
            result.continuation.finish(throwing: URLError(.dataLengthExceedsMaximum))
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        if let error { result.continuation.finish(throwing: error) }
        else {
            result.continuation.yield(body.withLock { $0 })
            result.continuation.finish()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]")) ==
                origin.host?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]")),
              space.port == (origin.port ?? 443) else {
            return completionHandler(.cancelAuthenticationChallenge, nil)
        }
        guard let pin else { return completionHandler(.performDefaultHandling, nil) }
        guard let trust = space.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
              PairLink.fingerprint(SecCertificateCopyData(leaf) as Data) == pin else {
            return completionHandler(.cancelAuthenticationChallenge, nil)
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        if totalBytesExpectedToSend > 0 { progress?(Double(totalBytesSent) / Double(totalBytesExpectedToSend)) }
    }
}

enum CaptureAPI {
    private static func send(_ request: URLRequest, origin: URL, pin: String?, status: Int,
                             file: URL? = nil, progress: (@Sendable (Double) -> Void)? = nil) async throws -> Data {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.timeoutIntervalForRequest = 45
        config.timeoutIntervalForResource = file == nil ? 50 : 3600
        let policy = TrustPolicy(origin: origin, pin: pin, progress: progress)
        let session = URLSession(configuration: config, delegate: policy, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let data: Data
        let response: URLResponse
        do {
            try Task.checkCancellation()
            let task = file.map { session.uploadTask(with: request, fromFile: $0) } ?? session.dataTask(with: request)
            (data, response) = try await policy.run(task)
        } catch {
            try Task.checkCancellation()
            throw ReproError("Couldn’t reach or verify the workspace. Check your connection and pairing link.")
        }
        guard let http = response as? HTTPURLResponse, http.url == request.url, http.statusCode == status else {
            let code = (response as? HTTPURLResponse)?.statusCode
            if code == 401 || code == 403 {
                throw ReproError("This link or workspace key has expired or was revoked. Pair again with a new link.")
            }
            if code == 413 { throw ReproError("The workspace rejected the size of this recording.") }
            if code == 409 { throw ReproError("The destination changed or is busy. Check the workspace before trying again.") }
            throw ReproError("The workspace could not accept the request. Your recordings are still on this iPhone.")
        }
        return data
    }

    static func pair(_ link: PairLink) async throws -> Connection {
        struct Reply: Decodable { var token: String }
        let data = try await send(CaptureRequest.pair(link), origin: link.origin, pin: link.pin, status: 201)
        let decoder = JSONDecoder()
        let target = try decoder.decode(Target.self, from: data)
        try target.validate()
        let token = try decoder.decode(Reply.self, from: data).token
        guard PairLink.validToken(token, prefix: "rc_") else { throw ReproError("Invalid workspace key.") }
        return Connection(id: UUID(), origin: link.origin, pin: link.pin, token: token, target: target)
    }

    static func upload(_ clip: Clip, video: URL, to connection: Connection,
                       progress: @escaping @Sendable (Double) -> Void) async throws {
        let size = try video.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        try Limits.check(size: size, seconds: Double(clip.durationMs) / 1000)
        let request = try CaptureRequest.upload(clip, to: connection)
        let check = try await send(CaptureRequest.check(connection), origin: connection.origin,
                                   pin: connection.pin, status: 200)
        guard try JSONDecoder().decode(Target.self, from: check) == connection.target else {
            throw ReproError("The destination has changed. Pair again to confirm where recordings will go.")
        }
        try Task.checkCancellation()
        let data = try await send(request, origin: connection.origin, pin: connection.pin, status: 202,
                                  file: video, progress: progress)
        let receipt = try JSONDecoder().decode(Accepted.self, from: data)
        guard !receipt.id.isEmpty, receipt.project == connection.target.project,
              receipt.destination == connection.target.destination else {
            throw ReproError("Couldn’t verify the upload receipt. Check the workspace before retrying.")
        }
    }
}
