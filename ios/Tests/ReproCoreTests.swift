import Foundation
import Testing
@testable import ReproCore

private let secret = String(repeating: "A", count: 41) + "_-"
private let validLink = "repro://pair?v=1&origin=https%3A%2F%2F192.168.4.21%3A4320&code=pc_" + secret

private func pairing(_ project: String, _ token: String, _ action: Destination = .draft) throws -> Connection {
    Connection(id: UUID(), origin: try PairLink(validLink).origin, pin: String(repeating: "a", count: 64),
               token: "rc_" + String(repeating: token, count: 43),
               target: Target(project: project, destination: action, apply: false, astra: false))
}

@Test func migratesOneKeyAndRetainsIndependentProjectsAndActionsAfterRelaunch() throws {
    let old = try pairing("Cart", "A")
    let api = try pairing("API", "B")
    let mcp = try pairing("Cart", "C", .mcp)
    let consent = SendConsent(generation: UUID(), connection: old.id)
    let clip = Clip(id: UUID(), created: Date(), info: ClipInfo(title: "Checkout"), durationMs: 500,
                    pendingGeneration: consent.generation)
    var saved = try SavedConnections(keychainData: JSONEncoder().encode(old))
    #expect(saved.selectedID == old.id)
    #expect(clip.shouldSend(using: consent, connection: saved.selectedID))
    saved.add(api)
    saved.add(mcp)
    #expect(!clip.shouldSend(using: consent, connection: saved.selectedID))
    saved.select(api.id)
    saved = try SavedConnections(keychainData: JSONEncoder().encode(saved))
    #expect(saved.entries.map(\.id) == [old.id, api.id, mcp.id])
    #expect(saved.selected?.token == api.token)
    #expect(saved.connection(old.id)?.pin == old.pin)
    #expect(saved.destination(for: clip, choice: mcp.id)?.target.destination == .mcp)
    #expect(saved.destination(for: clip, choice: nil)?.id == api.id)
    saved.remove(old.id)
    #expect(saved.selectedID == api.id)
    #expect(saved.destination(for: clip, choice: old.id) == nil)
    saved.remove(api.id)
    #expect(saved.selectedID == mcp.id)
    saved.remove(mcp.id)
    #expect(saved.entries.isEmpty && saved.selected == nil)
}

@Test func rejectsCorruptOrAmbiguousSavedConnections() throws {
    let entry = try pairing("Cart", "A")
    let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(entry))
    for data in [
        try JSONSerialization.data(withJSONObject: ["entries": [object, object], "selectedID": entry.id.uuidString]),
        try JSONSerialization.data(withJSONObject: ["entries": [object], "selectedID": UUID().uuidString]),
        try JSONEncoder().encode(pairing("Cart", "?")),
        try JSONEncoder().encode(pairing("", "A")),
    ] {
        #expect(throws: ReproError.self) { try SavedConnections(keychainData: data) }
    }
}

@Test func repeatedPairingsKeepIndependentKeysAndStableLabels() throws {
    var saved = SavedConnections()
    let first = try pairing("Cart", "A")
    let second = try pairing("Cart", "B")
    let otherAction = try pairing("Cart", "C", .mcp)
    saved.add(first)
    saved.add(second)
    saved.add(otherAction)
    #expect(saved.entries.map(\.displayName) == ["Cart", "Cart (2)", "Cart"])
    saved.remove(first.id)
    saved.select(second.id)
    let restored = try SavedConnections(keychainData: JSONEncoder().encode(saved))
    #expect(restored.selected?.displayName == "Cart (2)")
    #expect(restored.selected?.target.project == "Cart")
    #expect(restored.selected?.token == second.token)
}

@Test func turningOffAutomaticSendingWhileUploadingStopsTheNextTake() throws {
    let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let library = try Library(root: dir)
    let policy = SendConsent(generation: UUID(), connection: UUID())
    try library.setConsent(policy)
    for _ in 0..<2 {
        let take = try library.begin()
        try Data([1]).write(to: take.video)
        try library.publish(take, seconds: 3)
    }
    let clips = try library.list()
    let first = try #require(clips.last)
    let next = try #require(clips.first)
    try library.save(first.preparingUpload(to: policy.connection))
    #expect(next.shouldSend(using: library.consent, connection: policy.connection))
    try library.setConsent(nil)
    #expect(try library.list().allSatisfy { !$0.shouldSend(using: library.consent, connection: policy.connection) })
    #expect(try library.list().first { $0.id == first.id }?.attemptedConnection == policy.connection)
}

@Test func retriesStayWithTheOriginalGrantEvenAfterSwitchingOrDisconnecting() throws {
    let a = try pairing("Cart", "A")
    let b = try pairing("API", "B")
    let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let library = try Library(root: dir)
    let policy = SendConsent(generation: UUID(), connection: a.id)
    try library.setConsent(policy)
    let take = try library.begin()
    try Data([1]).write(to: take.video)
    let original = try library.publish(take, seconds: 2)
    try library.save(original.preparingUpload(to: a.id))
    let clip = try #require(Library(root: dir).list().first)
    var saved = SavedConnections()
    saved.add(a)
    saved.add(b)
    #expect(clip.pendingGeneration == nil && clip.failed)
    #expect(!clip.shouldSend(using: policy, connection: a.id))
    #expect(saved.destination(for: clip, choice: nil)?.id == a.id)
    #expect(try clip.preparingUpload(to: a.id).id == original.id)
    #expect(throws: ReproError.self) { try clip.preparingUpload(to: b.id) }
    saved.remove(a.id)
    #expect(saved.destination(for: clip, choice: nil) == nil)
    #expect(saved.destination(for: clip, choice: b.id)?.id == b.id)
    var rerouted = try clip.preparingUpload(to: b.id, confirmedReroute: true)
    #expect(rerouted.attemptedConnection == b.id && rerouted.id == clip.id)
    rerouted.sentTo = "API"
    #expect(throws: ReproError.self) { try rerouted.preparingUpload(to: b.id) }
    var legacy = original
    legacy.failed = true
    let restored = try JSONDecoder().decode(Clip.self, from: JSONEncoder().encode(legacy))
    #expect(saved.destination(for: restored, choice: nil) == nil)
    #expect(restored.needsRerouteWarning(to: b.id))
}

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
    #expect(clip.needsReview == true)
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

@Test func pinMetadataPreservesCoordinatesAndRejectsInvalidPairs() throws {
    let old = try JSONDecoder().decode(Marker.self, from: Data(#"{"atMs":5,"text":"Tap"}"#.utf8))
    #expect(old.validPin && old.x == nil && old.y == nil)
    let pin = Marker(atMs: 400, text: "", x: 0.25, y: 1)
    let info = ClipInfo(title: "Tap here", markers: [old, pin])
    let encoded = try info.header(durationMs: 500)
    let data = try #require(Data(base64Encoded: encoded))
    #expect(try JSONDecoder().decode(ClipInfo.self, from: data) == info)
    for bad in [Marker(atMs: 10, text: "", x: 0), Marker(atMs: 10, text: "", x: -0.1, y: 0),
                Marker(atMs: 10, text: "", x: 0, y: 1.01)] {
        #expect(throws: ReproError.self) { try ClipInfo(title: "Invalid", markers: [bad]).header(durationMs: 500) }
    }
}

@Test func countdownOptInIsDurableAndLocalReviewCannotRequeue() throws {
    let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let library = try Library(root: dir)
    let consent = SendConsent(generation: UUID(), connection: UUID(), countdown: true)
    try library.setConsent(consent)
    #expect(try Library(root: dir).consent == consent)
    let take = try library.begin()
    try Data([1]).write(to: take.video)
    var clip = try library.publish(take, seconds: 3)
    #expect(clip.shouldSend(using: consent, connection: consent.connection))
    #expect(clip.needsReview != true)
    clip = clip.heldForReview()
    try library.save(clip)
    let restored = try #require(library.list().first)
    #expect(!restored.shouldSend(using: consent, connection: consent.connection))
    let imported = try library.begin(imported: true)
    try Data([1]).write(to: imported.video)
    let manual = try library.publish(imported, seconds: 3)
    #expect(manual.needsReview != true && manual.pendingGeneration == nil)
}
