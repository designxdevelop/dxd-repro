import Foundation

enum Delivery: String, Codable, CaseIterable, Identifiable {
    case codex, mcp, draft
    var id: String { rawValue }
    var label: String {
        switch self {
        case .codex: "Run Codex"
        case .mcp: "Send to MCP"
        case .draft: "Save draft"
        }
    }
}

struct Repository: Codable, Identifiable, Equatable {
    let id: String
    let project: String
    let repo: String
    let apply: Bool
    let allowDirty: Bool?
    let astra: Bool?

    var folderName: String { URL(fileURLWithPath: repo).lastPathComponent }

    init(id: String, project: String, repo: String, apply: Bool, allowDirty: Bool? = nil, astra: Bool? = nil) {
        self.id = id
        self.project = project
        self.repo = repo
        self.apply = apply
        self.allowDirty = allowDirty
        self.astra = astra
    }
}

struct RepositoryChoice: Encodable, Identifiable {
    let repo: String
    var project: String
    var id: String { repo }

    init(_ folder: URL) {
        repo = folder.path
        project = folder.lastPathComponent
    }
}

struct Workspace: Decodable {
    struct TranscriptionInfo: Decodable { let engine: String }
    struct Preferences: Decodable, Equatable {
        let workspaceId: String
        let project: String?
        let delivery: [String: String]?
    }
    struct Existing: Decodable {
        struct Run: Decodable { let state: String }
        let id: String
        let title: String
        let project: String
        let status: String
        let transcriptState: String?
        let run: Run?
        var running: Bool { ["waiting", "running"].contains(run?.state ?? "") }
        var activeWork: Bool { running || status == "processing" || transcriptState == "pending" }

        var summary: String {
            if status == "failed" { return "Processing failed · Check recording" }
            if status == "processing" { return "Processing recording" }
            if status == "resolved" { return "Resolved" }
            switch run?.state {
            case "running": return "Codex is working"
            case "waiting": return transcriptState == "pending" ? "Transcribing for Codex" : "Waiting for Codex"
            case "review": return "Ready for review"
            case "failed": return "Run failed · Check recording"
            case "cancelled": return "Run cancelled"
            default: break
            }
            switch status {
            case "queued": return "Sent to MCP"
            case "in_progress": return "In progress"
            default: return "Draft saved"
            }
        }
    }
    let workspaceId: String
    let projects: [String]
    let repositories: [Repository]
    let media: Bool
    let transcription: Bool?
    let transcriptionInfo: TranscriptionInfo?
    let astra: Bool
    let localAgent: String
    let preferences: Preferences?
    let recordings: [Existing]

    init(workspaceId: String, projects: [String], repositories: [Repository], media: Bool,
         transcription: Bool? = nil, transcriptionInfo: TranscriptionInfo? = nil, astra: Bool, localAgent: String,
         preferences: Preferences? = nil, recordings: [Existing]) {
        self.workspaceId = workspaceId
        self.projects = projects
        self.repositories = repositories
        self.media = media
        self.transcription = transcription
        self.transcriptionInfo = transcriptionInfo
        self.astra = astra
        self.localAgent = localAgent
        self.preferences = preferences
        self.recordings = recordings
    }

    func validated() throws -> Self {
        guard UUID(uuidString: workspaceId) != nil, !projects.isEmpty,
              ["ready", "unavailable"].contains(localAgent) else {
            throw CaptureError("Open the local Repro workspace on this Mac.")
        }
        return self
    }
}

struct Marker: Codable, Equatable {
    let atMs: Int
    var text: String
    var x: Double?
    var y: Double?
}

struct Take: Codable, Identifiable {
    let id: String
    let workspaceID: String?
    let project: String
    var title: String
    var notes: String
    var markers: [Marker]
    var share: Bool
    var repositoryId: String?
    var isFinal = false

    init(workspaceID: String?, project: String, delivery: Delivery, repo: Repository?,
         title: String, notes: String = "") throws {
        guard delivery != .codex || (repo != nil && repo?.project == project && workspaceID != nil) else {
            throw CaptureError("Connect the repository again before starting Codex.")
        }
        guard delivery != .mcp || workspaceID != nil else { throw CaptureError("Connect Repro before sending to MCP.") }
        id = UUID().uuidString.lowercased()
        self.workspaceID = workspaceID
        self.project = project
        self.title = title
        self.notes = notes
        share = delivery == .mcp
        repositoryId = delivery == .codex ? repo?.id : nil
        markers = []
    }

    var delivery: Delivery { repositoryId != nil ? .codex : share ? .mcp : .draft }
    mutating func mark(at seconds: TimeInterval, text: String = "") {
        guard seconds.isFinite, markers.count < 100 else { return }
        let millis = Int(min(1800, max(0, seconds)) * 1000)
        markers.append(Marker(atMs: millis, text: String(text.prefix(250))))
    }

    struct Completion: Encodable {
        let bytes: Int
        let project: String
        let title: String
        let notes: String
        let markers: [Marker]
        let share: Bool
        let repositoryId: String?
        let source = "screen"
    }

    func payload(bytes: Int) throws -> Data {
        guard isFinal, (1...1_073_741_824).contains(bytes), !share || repositoryId == nil else {
            throw CaptureError("Check the recording file. Repro accepts videos up to 1 GiB.")
        }
        return try JSONEncoder().encode(Completion(bytes: bytes, project: project, title: title, notes: notes,
            markers: markers, share: share, repositoryId: repositoryId))
    }
}

struct Outbox {
    // An interrupted capture can be an unfinished movie or separate USB
    // tracks. Keep Finder recovery distinct from a Take eligible for upload.
    struct Interrupted: Identifiable {
        let id: String
        let label: String
        let files: [URL]
    }

    static let support = URL.applicationSupportDirectory.appending(path: "Repro", directoryHint: .isDirectory)
    let root: URL
    init(root: URL = Outbox.support.appending(path: "Recordings", directoryHint: .isDirectory)) { self.root = root }

    func folder(_ take: Take) -> URL { root.appending(path: take.id, directoryHint: .isDirectory) }
    func movie(_ take: Take) -> URL { folder(take).appending(path: "Recording.mp4") }

    func persist(_ take: Take) throws {
        try FileManager.default.createDirectory(at: folder(take), withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try JSONEncoder().encode(take).write(to: folder(take).appending(path: "info.json"), options: .atomic)
    }

    func contents() -> (pending: [Take], interrupted: [Interrupted]) {
        var pending: [Take] = []
        var interrupted: [Interrupted] = []
        let directories = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        for directory in directories {
            let id = directory.lastPathComponent
            guard UUID(uuidString: id) != nil,
                  let values = try? directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
                  values.isDirectory == true, values.isSymbolicLink == false else { continue }
            let take = metadata(in: directory)
            if let take, take.isFinal, isNonemptyFile(movie(take)) {
                pending.append(take)
                continue
            }
            let files = ["Recording.mp4", "Screen.mov", "Screen.mp4", "Narration.m4a"]
                .map { directory.appending(path: $0) }.filter(isNonemptyFile)
            guard !files.isEmpty else { continue }
            let label = take.map { $0.project + " · " + $0.title } ?? "Recording · " + id.prefix(8)
            interrupted.append(Interrupted(id: id, label: label, files: files))
        }
        pending.sort { $0.title.localizedStandardCompare($1.title) == .orderedDescending }
        interrupted.sort { $0.label.localizedStandardCompare($1.label) == .orderedDescending }
        return (pending, interrupted)
    }

    private func metadata(in directory: URL) -> Take? {
        let info = directory.appending(path: "info.json")
        guard isNonemptyFile(info), let data = try? Data(contentsOf: info),
              let take = try? JSONDecoder().decode(Take.self, from: data),
              take.id == directory.lastPathComponent else { return nil }
        return take
    }

    private func isNonemptyFile(_ url: URL) -> Bool {
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        else { return false }
        return values.isRegularFile == true && values.isSymbolicLink == false && (values.fileSize ?? 0) > 0
    }

    func discard(_ take: Take) throws { try FileManager.default.removeItem(at: folder(take)) }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum WorkspaceError: Error { case signedOut }

actor WorkspaceClient {
    nonisolated let origin: URL
    private let session: URLSession

    init(port: UInt16 = 4319) {
        origin = URL(string: "http://127.0.0.1:\(port)")!
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 60
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.urlCache = nil
        session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }

    nonisolated func browserURL(_ path: String, project: String? = nil, query: [URLQueryItem] = []) -> URL {
        let url = origin.appending(path: path)
        var items: [URLQueryItem] = []
        if let project { items.append(URLQueryItem(name: "project", value: project)) }
        items.append(contentsOf: query)
        guard !items.isEmpty, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        parts.queryItems = items
        // URLSearchParams treats a literal plus as a space.
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return parts.url ?? url
    }

    // URLSession and WebKit use separate cookie stores. Only the local owner's
    // HttpOnly session is shared, never the password or arbitrary browser cookies.
    var ownerCookie: HTTPCookie? {
        session.configuration.httpCookieStorage?.cookies(for: origin)?.first { $0.name == "repro" }
    }

    func setOwnerCookie(_ cookie: HTTPCookie?) {
        let store = session.configuration.httpCookieStorage
        if let cookie {
            guard cookie.name == "repro", cookie.domain == origin.host, cookie.path == "/", cookie.isHTTPOnly else { return }
            store?.setCookie(cookie)
        } else if let old = ownerCookie {
            store?.deleteCookie(old)
        }
    }

    private func call(_ route: String, method: String = "GET", body: Data? = nil,
                      workspaceID: String? = nil, offset: Int? = nil) async throws -> Data {
        var url = origin.appending(path: "api/" + route)
        if let offset { url.append(queryItems: [URLQueryItem(name: "offset", value: String(offset))]) }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("1", forHTTPHeaderField: "X-Repro")
        req.setValue(workspaceID, forHTTPHeaderField: "X-Repro-Workspace")
        if let body {
            req.httpBody = body
            req.setValue(offset == nil ? "application/json" : "application/octet-stream", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            struct Failure: Decodable { let error: String }
            if (response as? HTTPURLResponse)?.statusCode == 401 && route != "login" { throw WorkspaceError.signedOut }
            let error = try? JSONDecoder().decode(Failure.self, from: data)
            throw CaptureError(error?.error ?? "The local Repro workspace is unavailable.")
        }
        return data
    }

    func fetch() async throws -> Workspace {
        struct Access: Decodable { let authenticated: Bool }
        let data = try await call("workspace")
        if try !JSONDecoder().decode(Access.self, from: data).authenticated { throw WorkspaceError.signedOut }
        return try JSONDecoder().decode(Workspace.self, from: data).validated()
    }

    func login(_ password: String) async throws {
        _ = try await call("login", method: "POST", body: JSONEncoder().encode(["password": password]))
    }

    func connect(_ choice: RepositoryChoice, apply: Bool, allowDirty: Bool, astra: Bool, workspaceID: String) async throws -> Repository {
        struct Input: Encodable { let project: String; let repo: String; let apply: Bool; let allowDirty: Bool; let astra: Bool }
        let body = Input(project: choice.project, repo: choice.repo, apply: apply, allowDirty: allowDirty, astra: astra)
        let response = try await call("repositories", method: "POST", body: JSONEncoder().encode(body), workspaceID: workspaceID)
        return try JSONDecoder().decode(Repository.self, from: response)
    }

    func connect(_ choices: [RepositoryChoice], workspaceID: String) async throws -> [Repository] {
        let response = try await call("repositories/batch", method: "POST", body: JSONEncoder().encode(choices), workspaceID: workspaceID)
        return try JSONDecoder().decode([Repository].self, from: response)
    }

    func savePreferences(project: String?, delivery: [String: String]?, workspaceID: String) async throws {
        struct Input: Encodable { let project: String?; let delivery: [String: String]? }
        let body = Input(project: project, delivery: delivery)
        _ = try await call("preferences", method: "PATCH", body: JSONEncoder().encode(body), workspaceID: workspaceID)
    }

    // Keep the same take identifier over every retry, including a lost completion response.
    func upload(_ take: Take, movie: URL, progress: @Sendable (Double) async -> Void) async throws {
        struct Offset: Decodable { let offset: Int; let completed: Bool? }
        struct Receipt: Decodable { let id: String }
        guard let workspace = take.workspaceID, UUID(uuidString: take.id) != nil else {
            throw CaptureError("This clip was recorded offline. Import it from the local folder.")
        }
        let values = try movie.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true, let bytes = values.fileSize else {
            throw CaptureError("The recording file is unavailable.")
        }
        let payload = try take.payload(bytes: bytes)
        let decoder = JSONDecoder()
        let path = "uploads/" + take.id
        let state = try decoder.decode(Offset.self, from: await call(path, workspaceID: workspace))
        if state.completed == true { return }
        guard (0...bytes).contains(state.offset) else { throw CaptureError("The saved upload has a different size.") }
        let file = try FileHandle(forReadingFrom: movie)
        defer { try? file.close() }
        var offset = state.offset
        try file.seek(toOffset: UInt64(offset))
        while offset < bytes {
            try Task.checkCancellation()
            guard let data = try file.read(upToCount: min(bytes - offset, 4 * 1024 * 1024)), !data.isEmpty else {
                throw CaptureError("Couldn’t read the next part of this recording.")
            }
            let result = try await call(path, method: "PUT", body: data, workspaceID: workspace, offset: offset)
            let received = try decoder.decode(Offset.self, from: result).offset
            guard received == offset + data.count else { throw CaptureError("Upload interrupted. Try again.") }
            offset = received
            await progress(Double(offset) / Double(bytes))
        }
        let result = try await call(path + "/complete", method: "POST", body: payload, workspaceID: workspace)
        guard try decoder.decode(Receipt.self, from: result).id == take.id else {
            throw CaptureError("Couldn’t confirm the saved recording.")
        }
    }
}
