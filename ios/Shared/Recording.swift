import Foundation

struct ReproError: LocalizedError, Equatable {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

enum Limits {
    static let bytes = 1 << 30
    static let seconds = 30 * 60
    static let title = 160
    static let notes = 900
    static let markers = 8
    static let markerText = 120

    static func check(size: Int, seconds: Double) throws {
        guard size > 0, seconds.isFinite, seconds > 0 else { throw ReproError("This video is empty or unreadable.") }
        guard size <= bytes, seconds <= Double(self.seconds) else {
            throw ReproError("Choose a video up to 30 minutes and 1 GiB.")
        }
    }
}

extension String {
    func limited(to units: Int) -> String {
        guard utf16.count > units else { return self }
        var count = 0
        return String(prefix { character in
            count += character.utf16.count
            return count <= units
        })
    }
}

func clockText(_ seconds: Int) -> String {
    String(format: "%02d:%02d", max(seconds, 0) / 60, max(seconds, 0) % 60)
}

struct Marker: Codable, Equatable, Sendable {
    var atMs: Int
    var text: String
    var x: Double?
    var y: Double?

    var validPin: Bool {
        if let x, let y { return (0...1).contains(x) && (0...1).contains(y) }
        return x == nil && y == nil
    }
}

struct ClipInfo: Codable, Equatable, Sendable {
    var title: String
    var notes = ""
    var markers: [Marker] = []

    func header(durationMs: Int) throws -> String {
        var info = self
        info.title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !info.title.isEmpty, info.title.utf16.count <= Limits.title else {
            throw ReproError("Enter a title of up to 160 characters.")
        }
        guard notes.utf16.count <= Limits.notes, markers.count <= Limits.markers,
              markers.allSatisfy({ $0.validPin && (0..<durationMs).contains($0.atMs) && $0.text.utf16.count <= Limits.markerText }) else {
            throw ReproError("Check the notes and marked times before sending.")
        }
        info.markers.sort { $0.atMs < $1.atMs }
        let value = try JSONEncoder().encode(info).base64EncodedString()
        guard value.count <= 8000 else { throw ReproError("Shorten the notes or marker labels before sending.") }
        return value
    }
}

// Every opt-in has a new random generation. No credential or server address
// is available to the broadcast extension.
struct SendConsent: Codable, Equatable, Sendable {
    let generation: UUID
    let connection: UUID
    var countdown: Bool?
}

struct Clip: Identifiable, Codable, Equatable, Sendable {
    let id: UUID
    let created: Date
    var info: ClipInfo
    var durationMs: Int
    var pendingGeneration: UUID?
    var sentTo: String?
    var attemptedConnection: UUID?
    var failed = false
    var needsReview: Bool?

    // Persist this before presenting a countdown or opening a clip for review.
    // An interrupted timer must never authorize a future upload.
    func heldForReview() -> Clip {
        var held = self
        held.pendingGeneration = nil
        held.needsReview = nil
        return held
    }

    func needsRerouteWarning(to connection: UUID) -> Bool {
        failed && attemptedConnection != connection
    }

    // Save this state before starting a transfer. If the app is suspended
    // after the server accepts the video, only a manual retry is safe.
    func preparingUpload(to connection: UUID, confirmedReroute: Bool = false) throws -> Clip {
        guard sentTo == nil, confirmedReroute || !needsRerouteWarning(to: connection) else {
            throw ReproError("Check the previous upload before sending to another workspace.")
        }
        _ = try info.header(durationMs: durationMs)
        var pending = heldForReview()
        pending.attemptedConnection = connection
        pending.failed = true
        return pending
    }

    func shouldSend(using consent: SendConsent?, connection: UUID?) -> Bool {
        guard let consent, let connection else { return false }
        return sentTo == nil && !failed && consent.connection == connection && consent.generation == pendingGeneration
    }
}

struct Take: Codable, Sendable {
    let id: UUID
    let created: Date
    let imported: Bool
    let generation: UUID?
    let folder: URL
    var video: URL { folder.appending(path: "video.mp4") }
}

struct LiveStatus: Codable, Sendable {
    var started: Date
    var updated: Date
    var hasMicrophone: Bool
}

// A take is invisible to readers until its MP4 and manifest are complete.
// Publishing a directory by rename is atomic inside one App Group volume.
struct Library: Sendable {
    let root: URL
    private var clips: URL { root.appending(path: "Recordings", directoryHint: .isDirectory) }
    private var scratch: URL { root.appending(path: "InProgress", directoryHint: .isDirectory) }
    private var policy: URL { root.appending(path: "automatic.json") }
    private var live: URL { root.appending(path: "broadcast.json") }
    private var fm: FileManager { .default }

    init(root: URL) throws {
        self.root = root
        try fm.createDirectory(at: clips, withIntermediateDirectories: true)
        try fm.createDirectory(at: scratch, withIntermediateDirectories: true)
        #if os(iOS)
        var url = root
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        #endif
    }

    #if os(iOS)
    static func shared() throws -> Library {
        let fm = FileManager.default
        let base: URL
        if let group = Bundle.main.object(forInfoDictionaryKey: "ReproAppGroup") as? String,
           let url = fm.containerURL(forSecurityApplicationGroupIdentifier: group) {
            base = url
        } else {
            #if targetEnvironment(simulator)
            base = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            #else
            throw ReproError("Repro needs a shared App Group. Check the signing settings for both targets.")
            #endif
        }
        return try Library(root: base.appending(path: "Repro", directoryHint: .isDirectory))
    }
    #endif

    private func encode<T: Encodable>(_ value: T, to url: URL) throws {
        #if os(iOS)
        try JSONEncoder().encode(value).write(to: url, options: [.atomic, .completeFileProtectionUnlessOpen])
        #else
        try JSONEncoder().encode(value).write(to: url, options: .atomic)
        #endif
    }

    private func decode<T: Decodable>(_ type: T.Type, at url: URL) -> T? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    var consent: SendConsent? { decode(SendConsent.self, at: policy) }

    func setConsent(_ value: SendConsent?) throws {
        if let value { try encode(value, to: policy) }
        else if fm.fileExists(atPath: policy.path) { try fm.removeItem(at: policy) }
    }

    var broadcast: LiveStatus? {
        guard let value = decode(LiveStatus.self, at: live), abs(value.updated.timeIntervalSinceNow) < 12 else { return nil }
        return value
    }

    func setBroadcast(_ value: LiveStatus?) {
        if let value { try? encode(value, to: live) }
        else { try? fm.removeItem(at: live) }
    }

    func begin(imported: Bool = false) throws -> Take {
        let id = UUID()
        let folder = scratch.appending(path: id.uuidString, directoryHint: .isDirectory)
        let take = Take(id: id, created: Date(), imported: imported,
                        generation: imported ? nil : consent?.generation, folder: folder)
        try fm.createDirectory(at: folder, withIntermediateDirectories: false)
        try encode(take.created, to: folder.appending(path: "started.json"))
        return take
    }

    func abandon(_ take: Take) { try? fm.removeItem(at: take.folder) }

    func cleanInterrupted() {
        let folders = (try? fm.contentsOfDirectory(at: scratch, includingPropertiesForKeys: nil)) ?? []
        for folder in folders where UUID(uuidString: folder.lastPathComponent) != nil {
            if let date = decode(Date.self, at: folder.appending(path: "started.json")),
               date.timeIntervalSinceNow < -7200 { try? fm.removeItem(at: folder) }
        }
    }

    private func folder(_ id: UUID) -> URL { clips.appending(path: id.uuidString, directoryHint: .isDirectory) }
    func video(_ id: UUID) -> URL { folder(id).appending(path: "video.mp4") }

    @discardableResult
    func publish(_ take: Take, seconds: Double, allowAuto: Bool = true) throws -> Clip {
        let size = try take.video.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        try Limits.check(size: size, seconds: seconds)
        #if os(iOS)
        try fm.setAttributes([.protectionKey: FileProtectionType.completeUnlessOpen], ofItemAtPath: take.video.path)
        #endif
        let kind = take.imported ? "Imported video" : "Screen recording"
        let title = kind + " · " + take.created.formatted(date: .abbreviated, time: .shortened)
        let clip = Clip(id: take.id, created: take.created, info: ClipInfo(title: title),
                        durationMs: max(1, Int((seconds * 1000).rounded())),
                        pendingGeneration: allowAuto ? take.generation : nil,
                        needsReview: !take.imported && (!allowAuto || take.generation == nil))
        try encode(clip, to: take.folder.appending(path: "clip.json"))
        try fm.removeItem(at: take.folder.appending(path: "started.json"))
        try fm.moveItem(at: take.folder, to: folder(take.id))
        return clip
    }

    func list() throws -> [Clip] {
        let folders = try fm.contentsOfDirectory(at: clips, includingPropertiesForKeys: nil)
        return folders.compactMap { url -> Clip? in
            guard let id = UUID(uuidString: url.lastPathComponent),
                  let clip = decode(Clip.self, at: url.appending(path: "clip.json")), clip.id == id,
                  fm.fileExists(atPath: video(id).path) else { return nil }
            return clip
        }.sorted { $0.created > $1.created }
    }

    func save(_ clip: Clip) throws { try encode(clip, to: folder(clip.id).appending(path: "clip.json")) }
    func delete(_ id: UUID) throws { try fm.removeItem(at: folder(id)) }
}
