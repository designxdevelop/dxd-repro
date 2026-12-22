import Foundation
import Testing
@testable import ReproCore

private let secret = String(repeating: "A", count: 41) + "_-"
private let validLink = "repro://pair?v=1&origin=https%3A%2F%2F192.168.4.21%3A4320&code=pc_" + secret

@Test func acceptsEncodedLinksAndBindsCredentialsToOneOrigin() throws {
    let pin = PairLink.fingerprint(Data("abc".utf8))
    #expect(pin == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    let link = try PairLink(validLink + "&pin=" + pin)
    #expect(link.pin == pin)
    #expect(link.origin.absoluteString == "https://192.168.4.21:4320")
    #expect(try PairLink(validLink).pin == nil)
    let request = CaptureRequest.pair(link)
    #expect(request.url?.absoluteString == "https://192.168.4.21:4320/capture/pair")
    #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer pc_" + secret)
    #expect(request.httpMethod == "POST")
    #expect(request.httpBody == nil)
    #expect(PairLink.validOrigin("https://repro.example") != nil)
    #expect(PairLink.validOrigin("https://[fd00::22]:4320") != nil)
}

@Test func rejectsAmbiguousPairingsAndMalformedSecrets() {
    let invalidLinks = [
        validLink + "&v=1", validLink + "&origin=https%3A%2F%2Fevil.example", validLink + "#fragment",
        validLink + "&extra=1", validLink + "&pin=" + String(repeating: "A", count: 64),
        validLink + "&pin=fff", validLink + "&code=", validLink + "A",
        validLink.replacingOccurrences(of: "repro://pair", with: "repro://user@pair"),
        validLink.replacingOccurrences(of: "repro://pair", with: "repro://pair/"),
        validLink.replacingOccurrences(of: "pc_", with: "rc_"),
        validLink.replacingOccurrences(of: "v=1", with: "v=2"),
        validLink.replacingOccurrences(of: "_-", with: "%0A%20"),
    ]
    for raw in invalidLinks { #expect(throws: ReproError.self) { try PairLink(raw) } }
    #expect(!PairLink.validToken("pc_" + secret, prefix: "rc_"))
}

@Test func rejectsNonOrigins() {
    for raw in [
        "https://host/", "http://host", "https://host?", "https://host#x", "https://host/ü",
        "https://host/../capture", "https://host%2Ffake", "https://name:pw@host", "https://@host",
        "https://host:", "https://host:0", "https://host:65536", "https://host:123?secret",
        "https://host\\evil", "https://host\n", "https://", "file:///tmp/test", "https://host:0423",
    ] { #expect(PairLink.validOrigin(raw) == nil) }
}

@Test func sendsStableUploadIDAndBoundedUTF8Metadata() throws {
    let info = ClipInfo(title: "  Cart issue  ", notes: "Two copies cost $32 🛒", markers: [
        Marker(atMs: 8100, text: "Total unchanged"), Marker(atMs: 4600, text: "Tap +"),
    ])
    let clip = Clip(id: UUID(), created: Date(), info: info, durationMs: 12000)
    let target = Target(project: "Cart", destination: .codex, apply: true, astra: true)
    let link = try PairLink(validLink)
    let connection = Connection(id: UUID(), origin: link.origin, pin: nil, token: "rc_" + secret, target: target)
    let request = try CaptureRequest.upload(clip, to: connection)
    #expect(request.url?.path == "/capture/recordings/" + clip.id.uuidString.lowercased())
    #expect(try CaptureRequest.upload(clip, to: connection).url == request.url)
    #expect(request.value(forHTTPHeaderField: "Content-Type") == "video/mp4")
    #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer rc_" + secret)
    let value = try #require(request.value(forHTTPHeaderField: "X-Repro-Meta"))
    #expect(value.count <= 8000)
    let data = try #require(Data(base64Encoded: value))
    let copy = try JSONDecoder().decode(ClipInfo.self, from: data)
    #expect(copy.title == "Cart issue")
    #expect(copy.notes == info.notes)
    #expect(copy.markers.map(\.atMs) == [4600, 8100])
    #expect(request.httpBody == nil)
    #expect(CaptureRequest.check(connection).httpMethod == "GET")
    #expect(CaptureRequest.check(connection).url?.path == "/capture")
    #expect(target.impact.contains("edit"))
    #expect(target.impact.contains("OpenAI"))
    #expect(throws: ReproError.self) { try Target(project: "X", destination: .draft, apply: true, astra: false).validate() }
}

@Test func explainsCloudProcessingBeforeSendingToEachDestination() {
    let draft = Target(project: "Cart", destination: .draft, apply: false, astra: false)
    let shared = Target(project: "Cart", destination: .mcp, apply: false, astra: false)
    let review = Target(project: "Cart", destination: .codex, apply: false, astra: false)
    let edits = Target(project: "Cart", destination: .codex, apply: true, astra: true)

    for target in [draft, shared, review, edits] {
        #expect(target.impact.contains("cloud transcription"))
        #expect(target.impact.contains("audio to OpenAI"))
        #expect(target.impact.contains("Astra") == target.astra)
    }
    #expect(draft.impact.contains("private draft"))
    #expect(shared.impact.contains("their AI providers"))
    #expect(review.impact.contains("read-only"))
    #expect(edits.impact.contains("paid review"))
    for target in [review, edits] {
        #expect(target.impact.contains("frames, notes, transcripts and code to its AI provider"))
    }
}

@Test func preventsInvalidLengthsTimesAndHeaderOverflow() throws {
    #expect("🎬🎬".limited(to: 3) == "🎬")
    #expect("🎬🎬".limited(to: 4) == "🎬🎬")
    for info in [
        ClipInfo(title: " "),
        ClipInfo(title: String(repeating: "a", count: 161)),
        ClipInfo(title: "T", notes: String(repeating: "🎬", count: 451)),
        ClipInfo(title: "T", markers: [Marker(atMs: 100, text: "")]),
        ClipInfo(title: "T", notes: String(repeating: "\u{01}", count: 900),
                 markers: [Marker](repeating: Marker(atMs: 0, text: String(repeating: "\u{01}", count: 120)), count: 8)),
    ] { #expect(throws: ReproError.self) { try info.header(durationMs: 100) } }
    try Limits.check(size: 1 << 30, seconds: 1800)
    #expect(throws: ReproError.self) { try Limits.check(size: (1 << 30) + 1, seconds: 1) }
    for duration in [0, -1, 1800.1, .infinity, .nan] {
        #expect(throws: ReproError.self) { try Limits.check(size: 1, seconds: duration) }
    }
}

@Test func sharedLibraryPublishesOnlyFinishedClipsAndSurvivesRelaunch() throws {
    let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let library = try Library(root: dir)
    let take = try library.begin()
    try Data([0, 1, 2]).write(to: take.video)
    #expect(try library.list().isEmpty)
    var clip = try library.publish(take, seconds: 12)
    #expect(clip.durationMs == 12000)
    #expect(clip.pendingGeneration == nil)
    clip.info.notes = "Note"
    try library.save(clip)
    let reopened = try Library(root: dir)
    #expect(try reopened.list() == [clip])
    #expect(try Data(contentsOf: reopened.video(clip.id)) == Data([0, 1, 2]))
    try reopened.delete(clip.id)
    #expect(try library.list().isEmpty)
    let aborted = try library.begin()
    library.abandon(aborted)
    #expect(!FileManager.default.fileExists(atPath: aborted.folder.path))
}

@Test func automaticSendingRequiresSameWorkspaceAndSameConsentAtStartAndFinish() throws {
    let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let library = try Library(root: dir)
    let old = try library.begin()
    let policy = SendConsent(generation: UUID(), connection: UUID())
    try library.setConsent(policy)
    #expect(old.generation == nil)
    #expect(try library.begin(imported: true).generation == nil)
    let take = try library.begin()
    try Data([1]).write(to: take.video)
    var clip = try library.publish(take, seconds: 3)
    #expect(clip.shouldSend(using: policy, connection: policy.connection))
    #expect(!clip.shouldSend(using: policy, connection: UUID()))
    try library.setConsent(nil)
    #expect(!clip.shouldSend(using: library.consent, connection: policy.connection))
    try library.setConsent(SendConsent(generation: UUID(), connection: policy.connection))
    #expect(!clip.shouldSend(using: library.consent, connection: policy.connection))
    clip.failed = true
    #expect(!clip.shouldSend(using: policy, connection: policy.connection))
    clip.failed = false
    clip.sentTo = "Cart"
    #expect(!clip.shouldSend(using: policy, connection: policy.connection))
}

@Test func interruptedTakesStayLocalAndStaleBroadcastsDoNotBlockTheRecorder() throws {
    let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let library = try Library(root: dir)
    let policy = SendConsent(generation: UUID(), connection: UUID())
    try library.setConsent(policy)
    let take = try library.begin()
    try Data([1]).write(to: take.video)
    let clip = try library.publish(take, seconds: 5, allowAuto: false)
    #expect(clip.pendingGeneration == nil)
    #expect(!clip.shouldSend(using: policy, connection: policy.connection))
    #expect(try library.list() == [clip])

    let now = Date()
    library.setBroadcast(LiveStatus(started: now, updated: now, hasMicrophone: true))
    #expect(library.broadcast?.hasMicrophone == true)
    let stale = now.addingTimeInterval(-120)
    library.setBroadcast(LiveStatus(started: stale, updated: stale, hasMicrophone: true))
    #expect(library.broadcast == nil)
    library.setBroadcast(nil)
    #expect(library.broadcast == nil)
}
