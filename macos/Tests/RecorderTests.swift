import AppKit
import Combine
import ScreenCaptureKit
import SwiftUI
import Testing
import WebKit
@testable import Repro

@MainActor
private final class SampleCapture: Capturing {
    var onStarted: (() -> Void)?
    var onFinished: ((Result<URL, Error>) -> Void)?
    var destination: URL?
    var microphone: Bool?
    var sample: URL?
    var starts = 0

    func start(to destination: URL, microphone: Bool) async throws {
        self.destination = destination
        self.microphone = microphone
        starts += 1
        if let sample { try FileManager.default.copyItem(at: sample, to: destination) }
        else { try Data("Synthetic".utf8).write(to: destination) }
        onStarted?()
    }

    func stop() {
        guard let destination else { return }
        onFinished?(.success(destination))
    }
}

private struct Scratch {
    let id = UUID().uuidString
    var folder: URL { FileManager.default.temporaryDirectory.appending(path: "Repro menu tests " + id) }
    var defaults: UserDefaults { UserDefaults(suiteName: id)! }
    var outbox: Outbox { Outbox(root: folder.appending(path: "Outbox")) }
    @MainActor func recorder() -> Recorder { Recorder(outbox: outbox, defaults: defaults) }
    func remove() {
        defaults.removePersistentDomain(forName: id)
        try? FileManager.default.removeItem(at: folder)
    }
    func workspace(binding: String? = nil, agent: String = "ready", review: Bool = false,
                   hasKey: Bool = false, media: Bool = true, speech: String? = nil) -> Workspace {
        let repos = binding.map {
            [Repository(id: $0, project: "Storefront", repo: "/workspace", apply: false, astra: review)]
        } ?? []
        return Workspace(workspaceId: id, projects: ["General", "Storefront"], repositories: repos,
                         media: media, transcriptionInfo: speech.map { .init(engine: $0) },
                         astra: hasKey, localAgent: agent, recordings: [])
    }
}

@MainActor
struct RecorderTests {
    private let screen = URL(string: "repro://record/screen")!

    @Test func screenLinkAcceptsOnlyOneLiteralRequest() throws {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        model.source = .iphone
        let original = model.confirmation
        for malformed in [
            "repro://record", "repro://record/screen/", "repro://record//screen", "repro://record/screen/../screen",
            "repro://record/%73creen", "repro://%72ecord/screen", "repro://record/screen%2F",
            "repro://user@record/screen", "repro://record:80/screen", "repro://record/screen#",
            "repro://record/screen?", "repro://record/screen?mic=on&destination=codex&project=Other",
            "repro://record/screen#start", "repro://record/usb", "repro://pair/screen",
            "REPRO://RECORD/screen", "https://record/screen", "repro:record/screen",
        ] {
            let url = try #require(URL(string: malformed))
            #expect(!model.requestScreenRecording([url]), "Accepted \(malformed)")
        }
        #expect(!model.requestScreenRecording([]))
        #expect(!model.requestScreenRecording([screen, screen]))
        #expect(!model.requestScreenRecording([try #require(URL(string: "/screen", relativeTo: screen))]))
        #expect(model.confirmation == original)
        #expect(model.phase == .idle && model.current == nil)
        #expect(f.outbox.contents().pending.isEmpty)
    }

    @Test func screenRequestSurvivesStartupWithoutChangingSavedSettings() async {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        model.source = .android
        model.microphone = false
        model.computerAudio = true
        model.notes = "Quantity does not update"
        let service = SampleCapture()
        let standalone = model.confirmation
        #expect(model.requestScreenRecording([screen]))
        let cold = model.confirmation
        #expect(!model.requestScreenRecording([screen]))
        #expect(cold == model.confirmation)
        #expect(cold.source == .display)
        #expect(ScreenCapture(cold).modes == [.singleDisplay, .singleWindow])
        #expect(f.recorder().source == .android)
        #expect(model.phase == .idle && model.current == nil)
        model.update(f.workspace(binding: f.id, review: true, hasKey: true))
        model.choose(project: "Storefront")
        model.choose(delivery: .codex)
        #expect(model.destinationNotice.contains("Storefront"))
        #expect(model.destinationNotice.contains("without editing"))
        #expect(model.destinationNotice.contains("OpenAI"))
        for stale in [standalone, cold] {
            await model.start(using: service, confirmed: stale) { Issue.record("Stale click requested audio"); return false }
        }
        #expect(service.starts == 0 && !model.working)
        let shown = model.confirmation
        await model.start(using: service, confirmed: shown) { Issue.record("Microphone was off"); return false }
        #expect(model.active && service.starts == 1 && service.microphone == false)
        #expect(model.current?.title.hasPrefix("Recording") == true)
        #expect(model.current?.repositoryId == f.id)
        #expect(model.current?.notes == model.notes)
        model.dismissScreenRequest() // The popover closes when the picker opens.
        #expect(model.screenRequested && model.source == .display)
        #expect(!model.requestScreenRecording([screen]))
        #expect(model.confirmation == shown && model.active)
        model.stop(discard: true)
        #expect(model.source == .android && !model.screenRequested)
        #expect(!model.microphone && model.computerAudio)
        #expect(model.delivery == .codex && model.project == "Storefront")
        #expect(f.outbox.contents().pending.isEmpty)
    }

    @Test func staleAndDuplicateScreenRequestsCannotStartCapture() async {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        let service = SampleCapture()
        #expect(ScreenCapture(model.confirmation).modes.contains(.singleApplication))
        model.source = .simulator
        #expect(ScreenCapture(model.confirmation).modes == [.singleWindow])
        #expect(model.requestScreenRecording([screen]))
        let dismissed = model.confirmation
        model.dismissScreenRequest()
        #expect(!model.screenRequested && model.source == .simulator)
        #expect(model.requestScreenRecording([screen]))
        #expect(model.confirmation != dismissed)
        await model.start(using: service, confirmed: dismissed) { Issue.record("Stale request"); return false }
        await model.start(using: service) { Issue.record("Missing confirmation"); return false }
        #expect(service.starts == 0 && !model.working)
        await model.start(using: service, confirmed: model.confirmation) {
            #expect(!model.requestScreenRecording([screen]))
            return false
        }
        #expect(!model.working && !model.screenRequested)
        #expect(model.source == .simulator && service.starts == 0)
        #expect(f.outbox.contents().pending.isEmpty)
    }

    @Test func permissionFailureHasNoSideEffects() async {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        let service = SampleCapture()
        await model.start(using: service) { false }
        #expect(model.phase == .idle)
        #expect(model.current == nil)
        #expect(model.error?.contains("Microphone") == true)
        #expect(service.starts == 0)
        #expect(f.outbox.contents().pending.isEmpty)
        #expect(f.outbox.contents().interrupted.isEmpty)
    }

    @Test func reviewInterceptsCountdownAndPersistsPins() async throws {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        model.update(f.workspace())
        #expect(model.afterRecording == .countdown)
        await model.start(using: SampleCapture()) { true }
        model.stop()
        #expect(model.phase == .countdown)
        #expect(!model.canSaveDraft)
        #expect(model.remaining == 5)
        let take = try #require(model.current)
        model.review(take)
        #expect(model.phase == .reviewing)
        let view = NSHostingView(rootView: RecorderMenu(model: model))
        #expect(view.fittingSize.width == 560)
        model.editMarkers { $0.append(Marker(atMs: 420, text: "Here", x: 0.15, y: 0.8)) }
        model.keepLocal()
        #expect(model.phase == .idle)
        let saved = try #require(f.outbox.contents().pending.first)
        #expect(saved.markers == [Marker(atMs: 420, text: "Here", x: 0.15, y: 0.8)])
        let payload = try JSONSerialization.jsonObject(with: saved.payload(bytes: 1)) as? [String: Any]
        let markers = try #require(payload?["markers"] as? [[String: Any]])
        #expect(markers.first?["x"] as? Double == 0.15)
        #expect(markers.first?["y"] as? Double == 0.8)
        model.review(take)
        #expect(model.current?.markers == saved.markers)
        try await Task.sleep(for: .milliseconds(1100))
        #expect(model.remaining == 5)
        #expect(model.phase == .reviewing)
        model.keepLocal()
    }

    @Test func cancelCountdownAndRememberReviewPreference() async throws {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        model.update(f.workspace())
        await model.start(using: SampleCapture()) { true }
        model.stop()
        model.keepLocal()
        #expect(model.phase == .idle)
        #expect(model.pending.count == 1)
        model.afterRecording = .review
        let next = f.recorder()
        next.update(f.workspace())
        await next.start(using: SampleCapture()) { true }
        next.stop()
        #expect(next.phase == .reviewing)
        #expect(next.pending.count == 2)
        next.keepLocal()
        next.afterRecording = .immediate
        #expect(f.recorder().afterRecording == .immediate)
    }

    @Test(arguments: [Delivery.codex, .mcp])
    func savingAPrivateDraftChangesOnlyThisRecording(_ target: Delivery) async throws {
        let f = Scratch()
        defer { f.remove() }
        // Port zero cannot accept connections. Exercise a failed upload without
        // touching a developer's workspace, then inspect the on-disk retry.
        let runtime = WorkspaceRuntime(client: WorkspaceClient(port: 0))
        let model = Recorder(runtime: runtime, outbox: f.outbox, defaults: f.defaults)
        f.defaults.set("Storefront", forKey: "workspace." + f.id)
        f.defaults.set(target == .codex ? f.id : "mcp", forKey: "workspace." + f.id + ".delivery.Storefront")
        let workspace = f.workspace(binding: f.id, review: true, hasKey: true, speech: "openai")
        model.update(workspace)
        model.afterRecording = target == .codex ? .countdown : .review
        model.notes = "Keep my note"
        await model.start(using: SampleCapture()) { true }
        model.markerText = "Wrong quantity"
        model.stop()
        let original = try #require(model.current)
        #expect(original.delivery == target)
        #expect(model.phase == (target == .codex ? .countdown : .reviewing))
        #expect(model.canSaveDraft)
        #expect(model.reviewNotice?.contains("trim or redact") == true)
        #expect(model.reviewNotice?.contains("OpenAI") == true)
        #expect(model.reviewNotice?.contains("Astra") == (target == .codex))
        if target == .mcp {
            model.editMarkers { $0[0].text = "After review" }
        }
        model.saveCurrentAsDraft()
        #expect(model.phase == .sending && model.current == nil)
        #expect(!model.canSaveDraft && model.delivery == target)
        let draft = try #require(f.outbox.contents().pending.first)
        #expect(draft.id == original.id && draft.workspaceID == f.id && draft.project == "Storefront")
        #expect(draft.delivery == .draft && draft.notes == "Keep my note")
        #expect(draft.markers.first?.text == (target == .mcp ? "After review" : "Wrong quantity"))
        let body = try #require(JSONSerialization.jsonObject(with: draft.payload(bytes: 9)) as? [String: Any])
        #expect(body["share"] as? Bool == false && body["repositoryId"] == nil)
        for _ in 0..<100 {
            if !model.working { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(model.error != nil && model.phase == .idle)
        #expect(model.retryable.map(\.delivery) == [.draft])
        model.send(original)
        #expect(model.phase == .idle)
        let reopened = f.recorder()
        reopened.update(workspace)
        #expect(reopened.delivery == target)
        #expect(reopened.retryable.map(\.delivery) == [.draft])
        reopened.review(draft)
        #expect(!reopened.canSaveDraft && reopened.cloudNotice == nil)
    }

    @Test func aReopenedHandoffCannotBeReassignedToDraft() throws {
        let f = Scratch()
        defer { f.remove() }
        var take = try Take(workspaceID: f.id, project: "General", delivery: .mcp, repo: nil, title: "Unconfirmed send")
        take.isFinal = true
        try f.outbox.persist(take)
        try Data("clip".utf8).write(to: f.outbox.movie(take))
        let model = f.recorder()
        model.update(f.workspace(speech: "whisper"))
        model.review(take)
        #expect(!model.canSaveDraft && model.cloudNotice == nil)
        model.saveCurrentAsDraft()
        #expect(model.phase == .reviewing && model.current?.delivery == .mcp)
        #expect(f.outbox.contents().pending.first?.delivery == .mcp)
    }

    @Test func failedDraftWriteStopsTheCountdown() async throws {
        let f = Scratch()
        defer { f.remove() }
        f.defaults.set("mcp", forKey: "workspace." + f.id + ".delivery.General")
        let model = f.recorder()
        model.update(f.workspace())
        await model.start(using: SampleCapture()) { true }
        model.stop()
        let take = try #require(model.current)
        #expect(model.phase == .countdown && model.canSaveDraft)
        let info = f.outbox.folder(take).appending(path: "info.json")
        try FileManager.default.removeItem(at: info)
        try FileManager.default.createDirectory(at: info, withIntermediateDirectories: false)
        model.saveCurrentAsDraft()
        model.sendCurrent()
        #expect(model.phase == .reviewing && model.error?.contains("Nothing was sent") == true)
        #expect(model.current?.id == take.id && model.remaining == 5)
        #expect(FileManager.default.fileExists(atPath: f.outbox.movie(take).path))
    }

    @Test func stopPersistsOfflineAndDiscardKeepsTheEarlierClip() async throws {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        model.microphone = false
        model.notes = "Refresh the cart total"
        let service = SampleCapture()
        await model.start(using: service) { Issue.record("Muted capture requested audio permission"); return false }
        #expect(service.microphone == false)
        #expect(model.active)
        model.markerText = "Step one"
        model.mark()
        model.markerText = "Step two"
        model.stop()
        let saved = try #require(f.outbox.contents().pending.first)
        #expect(saved.markers.map(\.text) == ["Step one", "Step two"])
        #expect(saved.notes == "Refresh the cart total")
        #expect(saved.isFinal && saved.delivery == .draft)
        #expect(model.notes.isEmpty)
        #expect(model.phase == .idle)
        await model.start(using: SampleCapture()) { true }
        model.stop(discard: true)
        #expect(f.outbox.contents().pending.map(\.id) == [saved.id])
        #expect(f.outbox.contents().interrupted.isEmpty)
        #expect(f.recorder().pending.first?.id == saved.id)
    }

    @Test func interruptedCaptureStaysLocalAfterFailureAndRelaunch() async throws {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        let workspace = f.workspace(binding: f.id)
        f.defaults.set("Storefront", forKey: "workspace." + f.id)
        f.defaults.set(f.id, forKey: "workspace." + f.id + ".delivery.Storefront")
        model.update(workspace)
        model.afterRecording = .immediate
        let service = SampleCapture()
        await model.start(using: service) { true }
        let take = try #require(model.current)
        #expect(take.delivery == .codex)
        model.refreshOutbox()
        #expect(model.interrupted.isEmpty)
        service.onFinished?(.failure(CaptureError("Screen capture failed.")))
        #expect(model.phase == .idle)
        #expect(model.error == "Screen capture failed.")
        #expect(model.interrupted.map(\.id) == [take.id])
        #expect(model.pending.isEmpty && model.retryable.isEmpty)

        let reopened = f.recorder()
        reopened.update(workspace)
        let recovered = try #require(reopened.interrupted.first)
        #expect(recovered.files.map { $0.resolvingSymlinksInPath() } == [f.outbox.movie(take).resolvingSymlinksInPath()])
        #expect(recovered.label.contains("Storefront"))
        #expect(reopened.pending.isEmpty && reopened.retryable.isEmpty)
        reopened.review(take)
        reopened.send(take)
        #expect(reopened.phase == .idle && reopened.current == nil)
        #expect(throws: CaptureError.self) { try take.payload(bytes: 9) }
        try FileManager.default.removeItem(at: f.outbox.movie(take))
        reopened.refreshOutbox()
        #expect(reopened.interrupted.isEmpty)
    }

    @Test func recoveryFindsOnlySavedCaptureMediaEvenWhenMetadataIsDamaged() throws {
        let f = Scratch()
        defer { f.remove() }
        let take = try Take(workspaceID: f.id, project: "General", delivery: .mcp, repo: nil, title: "Phone")
        try f.outbox.persist(take)
        let directory = f.outbox.folder(take)
        let screen = directory.appending(path: "Screen.mov")
        let narration = directory.appending(path: "Narration.m4a")
        try Data("video".utf8).write(to: screen)
        try Data("mic".utf8).write(to: narration)
        try Data().write(to: f.outbox.movie(take))
        try Data("unrelated".utf8).write(to: directory.appending(path: "Other.mp4"))
        let android = directory.appending(path: "Screen.mp4")
        try FileManager.default.createSymbolicLink(at: android, withDestinationURL: screen)
        let model = f.recorder()
        model.update(f.workspace())
        func selectedFiles() -> [URL] {
            model.interrupted.flatMap(\.files).map { $0.resolvingSymlinksInPath() }
        }
        #expect(model.interrupted.map(\.id) == [take.id])
        #expect(selectedFiles() == [screen, narration].map { $0.resolvingSymlinksInPath() })
        #expect(model.pending.isEmpty && model.retryable.isEmpty)
        try FileManager.default.removeItem(at: android)
        try FileManager.default.moveItem(at: screen, to: android)
        try Data("{".utf8).write(to: directory.appending(path: "info.json"))
        model.refreshOutbox()
        #expect(selectedFiles() == [android, narration].map { $0.resolvingSymlinksInPath() })
        try FileManager.default.removeItem(at: android)
        model.refreshOutbox()
        #expect(selectedFiles() == [narration.resolvingSymlinksInPath()])
        try FileManager.default.removeItem(at: narration)
        model.refreshOutbox()
        #expect(model.interrupted.isEmpty && model.pending.isEmpty)
    }

    @Test func stalePermissionCannotStartOrFinishANewTake() async {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        let cancelled = SampleCapture()
        let active = SampleCapture()
        await model.start(using: cancelled) {
            model.stop(discard: true)
            await model.start(using: active) { true }
            return true
        }
        #expect(cancelled.starts == 0)
        #expect(active.starts == 1)
        #expect(model.active)
        model.stop(discard: true)
        #expect(!model.working)
        #expect(model.pending.isEmpty)
    }

    @Test func deliveryRequiresTheOriginalProjectAndBinding() async throws {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        let repoID = UUID().uuidString
        model.update(f.workspace(binding: repoID))
        model.choose(project: "Storefront")
        model.choose(delivery: .codex)
        #expect(model.delivery == .codex)
        let reloaded = f.recorder()
        reloaded.update(f.workspace(binding: repoID))
        #expect(reloaded.delivery == .codex)
        let service = SampleCapture()
        await model.start(using: service) { true }
        model.choose(project: "General")
        model.choose(delivery: .mcp)
        #expect(model.current?.repositoryId == repoID)
        #expect(model.current?.project == "Storefront")
        #expect(model.current?.share == false)
        model.stop(discard: true)
        reloaded.update(f.workspace(binding: UUID().uuidString))
        #expect(reloaded.delivery == .draft)
        reloaded.update(f.workspace(binding: repoID, agent: "unavailable"))
        #expect(!reloaded.canRun && reloaded.delivery == .draft)
        reloaded.update(f.workspace(binding: repoID, review: true))
        #expect(!reloaded.canRun && reloaded.delivery == .draft)
        reloaded.update(f.workspace(binding: repoID, review: true, hasKey: true))
        #expect(reloaded.canRun && reloaded.delivery == .codex)
        reloaded.choose(project: "General")
        reloaded.choose(delivery: .codex)
        #expect(reloaded.delivery == .draft)
        reloaded.choose(delivery: .mcp)
        let third = f.recorder()
        third.update(f.workspace(binding: repoID))
        #expect(third.delivery == .mcp)
        third.update(Scratch().workspace(binding: repoID))
        #expect(third.delivery == .draft)
    }

    @Test func retryOnlyOffersMatchingDestinations() throws {
        let f = Scratch()
        defer { f.remove() }
        let repoID = UUID().uuidString
        let workspace = f.workspace(binding: repoID)
        for (id, mode) in [(nil, Delivery.draft), (UUID().uuidString, .mcp), (f.id, .mcp), (f.id, .codex)] {
            var take = try Take(workspaceID: id, project: "Storefront", delivery: mode,
                                repo: workspace.repositories.first, title: "New recording")
            take.isFinal = true
            try f.outbox.persist(take)
            try Data("clip".utf8).write(to: f.outbox.movie(take))
        }
        let model = f.recorder()
        model.update(workspace)
        #expect(model.pending.count == 4)
        #expect(Set(model.retryable.map(\.delivery)) == [.mcp, .codex])
        model.update(f.workspace(binding: UUID().uuidString))
        #expect(model.retryable.map(\.delivery) == [.mcp])
    }

    @Test func evidenceStaysBounded() throws {
        var take = try Take(workspaceID: nil, project: "General", delivery: .draft, repo: nil, title: "New recording")
        #expect(throws: CaptureError.self) { try take.payload(bytes: 12) }
        take.isFinal = true
        #expect(throws: CaptureError.self) { try take.payload(bytes: 1_073_741_825) }
        take.mark(at: .nan)
        take.mark(at: -1)
        for _ in 0...105 { take.mark(at: 8_000, text: String(repeating: "a", count: 800)) }
        #expect(take.markers.count == 100)
        #expect(take.markers.first?.atMs == 0)
        #expect(take.markers.last?.atMs == 1_800_000)
        #expect(take.markers.last?.text.count == 250)
        #expect(!((try take.payload(bytes: 14)).isEmpty))
    }

    @Test func portraitAndRetinaSizesFitH264() {
        let portrait = RecordingSize(points: CGSize(width: 397, height: 879), pixelScale: 2)
        #expect(portrait.width == 794 && portrait.height == 1758)
        let monitor = RecordingSize(points: CGSize(width: 3456, height: 2234), pixelScale: 2)
        #expect(monitor.width == 2560 && monitor.height.isMultiple(of: 2))
    }

    @Test func linksPreserveProjectNamesAndLibraryView() throws {
        let url = WorkspaceClient().browserURL("setup/devices", project: "Tablet & Phone / QA")
        #expect(url.host == "127.0.0.1" && url.port == 4319)
        #expect(url.path == "/setup/devices")
        #expect(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first?.value == "Tablet & Phone / QA")

        let lib = WorkspaceClient().browserURL("", project: "Storefront", query: [URLQueryItem(name: "view", value: "library")])
        let items = try #require(URLComponents(url: lib, resolvingAgainstBaseURL: false)?.queryItems)
        #expect(items.contains(URLQueryItem(name: "project", value: "Storefront")))
        #expect(items.contains(URLQueryItem(name: "view", value: "library")))
    }

    @Test func openReproStartsAtTheLibraryThenResumesWithoutNavigating() {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        var opened: [URL] = []
        var dismissals = 0
        var resumed = 0
        model.openWorkspace = { opened.append($0) }
        model.hidePanel = { dismissals += 1 }
        #expect(!model.canOpenRepro)
        model.update(f.workspace(binding: f.id))
        #expect(model.canOpenRepro && opened.isEmpty && dismissals == 0)
        model.openRepro()
        let library = model.runtime.client.browserURL("", project: model.project,
            query: [URLQueryItem(name: "view", value: "library")])
        #expect(opened == [library] && dismissals == 1)

        model.resumeWorkspace = { resumed += 1 }
        model.notes = "Keep this note"
        model.openRepro()
        #expect(resumed == 1 && dismissals == 2 && opened == [library])
        #expect(model.notes == "Keep this note")
        model.openLibrary()
        #expect(opened == [library, library] && resumed == 1)
    }

    @Test func switchingWorkspacesRestoresOnlyTheirOwnDestinations() async throws {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        let app = Repository(id: UUID().uuidString, project: "Product", repo: "/repos/desktop", apply: false)
        let site = Repository(id: UUID().uuidString, project: "Website", repo: "/repos/site", apply: true)
        func workspace(_ project: String, siteID: String = site.id) -> Workspace {
            Workspace(workspaceId: f.id, projects: ["Product", "Website"], repositories: [
                app, Repository(id: siteID, project: site.project, repo: site.repo, apply: site.apply),
            ], media: true, astra: false, localAgent: "ready", preferences: .init(
                workspaceId: f.id, project: project, delivery: ["Product": app.id, "Website": site.id]), recordings: [])
        }
        var opened: [URL] = []
        model.openWorkspace = { opened.append($0) }
        model.update(workspace("Product"))
        model.openLibrary()
        model.open("setup/repository")
        #expect(opened == [
            model.runtime.client.browserURL("", project: "Product", query: [URLQueryItem(name: "view", value: "library")]),
            model.runtime.client.browserURL("setup/repository", project: "Product"),
        ])
        #expect(model.requestScreenRecording([screen]))
        let stale = model.confirmation
        model.update(workspace("Website"))
        #expect(model.destinationNotice.contains("site"))
        let service = SampleCapture()
        await model.start(using: service, confirmed: stale) { Issue.record("Stale destination"); return false }
        #expect(service.starts == 0)
        await model.start(using: service, confirmed: model.confirmation) { true }
        #expect(model.current?.repositoryId == site.id && model.current?.project == "Website")
        model.update(workspace("Product"))
        #expect(model.current?.repositoryId == site.id && model.project == "Website")
        model.stop(discard: true)
        model.update(workspace("Website", siteID: UUID().uuidString))
        #expect(model.delivery == .draft)
        model.update(workspace("Product"))
        #expect(model.delivery == .codex && model.binding == app)
    }

    @Test func serverPreferencesSyncWithinMatchingWorkspaceOnly() throws {
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        let ws = Workspace(
            workspaceId: f.id, projects: ["General", "Storefront"], repositories: [],
            media: true, transcription: false, astra: false, localAgent: "ready",
            preferences: Workspace.Preferences(workspaceId: f.id, project: "Storefront", delivery: ["Storefront": "mcp"]),
            recordings: [
                Workspace.Existing(id: "1", title: "Demo", project: "Storefront", status: "processing", transcriptState: "pending", run: nil)
            ]
        )
        model.update(ws)
        #expect(model.project == "Storefront")
        #expect(model.delivery == .mcp)
        #expect(model.hasActiveBackgroundWork)

        let foreign = Workspace(
            workspaceId: UUID().uuidString, projects: ["General", "Storefront"], repositories: [],
            media: true, transcription: true, astra: false, localAgent: "ready",
            preferences: Workspace.Preferences(workspaceId: f.id, project: "Storefront", delivery: ["Storefront": "mcp"]),
            recordings: []
        )
        model.update(foreign)
        #expect(model.project == "General")
        #expect(model.delivery == .draft)
        #expect(!model.hasActiveBackgroundWork)
    }

    // Render the app's own offscreen view. No screen or microphone permission required.
    @Test func menuLayout() async throws {
        _ = NSApplication.shared
        let f = Scratch()
        defer { f.remove() }
        let model = f.recorder()
        model.update(f.workspace(binding: f.id))
        func render(_ label: String, updates: UpdateCommand? = nil) throws {
            let view = NSHostingView(rootView: RecorderMenu(model: model, updates: updates))
            let size = view.fittingSize
            #expect(size.width == (model.phase == .reviewing ? 560 : 356))
            #expect((250...635).contains(size.height))
            guard let directory = ProcessInfo.processInfo.environment["REPRO_RENDER_DIR"] else { return }
            view.frame = NSRect(origin: .zero, size: size)
            view.appearance = NSAppearance(named: .darkAqua)
            view.layoutSubtreeIfNeeded()
            let bitmap = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: bitmap)
            let image = try #require(bitmap.representation(using: .png, properties: [:]))
            try image.write(to: URL(fileURLWithPath: directory).appending(path: "menu-\(label).png"))
        }
        try render("ready")
        let updates = UpdateCommand(availability: Just(true), recorderBusy: { model.working }) {}
        updates.show(version: "1.3.2", stage: .notDownloaded)
        try render("update-available", updates: updates)
        updates.show(version: "1.3.2", stage: .installing)
        try render("update-ready", updates: updates)
        model.choose(project: "Storefront")
        model.choose(delivery: .codex)
        model.source = .iphone
        try render("phone")
        #expect(model.requestScreenRecording([screen]))
        try render("screen-request")
        model.dismissScreenRequest()
        await model.start(using: SampleCapture()) { true }
        model.mark()
        try render("recording")
        model.stop(discard: true)
        let service = SampleCapture()
        await model.start(using: service) { true }
        service.onFinished?(.failure(CaptureError("Capture interrupted.")))
        try render("interrupted")
        model.afterRecording = .review
        await model.start(using: SampleCapture()) { true }
        model.stop()
        model.keepLocal()
        await model.start(using: service) { true }
        service.onFinished?(.failure(CaptureError("Capture interrupted.")))
        #expect(model.interrupted.count == 2)
        #expect(model.pending.count == 1 && model.retryable.count == 1)
        try render("interrupted-and-saved")
        model.update(f.workspace(binding: f.id, review: true, hasKey: true, speech: "openai"))
        model.afterRecording = .countdown
        await model.start(using: SampleCapture()) { true }
        model.stop()
        try render("save-draft-countdown")
        model.review(try #require(model.current))
        #expect(model.canSaveDraft)
        try render("save-draft-review")
        model.keepLocal()
    }
}

extension RecorderTests {
    // Exercise the bundled app with a fresh WebKit store. The window stays
    // offscreen and uses the same temporary owner session as the menu.
    private func checkWorkspaceWindow(_ model: Recorder, sample: URL, folder: URL,
                                      completedTake: (id: String, password: String)? = nil) async throws {
        _ = NSApplication.shared
        let client = model.runtime.client
        let workspace = WorkspaceWindow(client: client, dataStore: .nonPersistent())
        defer { workspace.close() }
        let view = workspace.webView
        func waitFor(_ selector: String) async throws {
            for _ in 0..<120 {
                let matched = try? await view.callAsyncJavaScript("return !!document.querySelector(selector)",
                    arguments: ["selector": selector], contentWorld: .page)
                if matched as? Bool == true { return }
                try await Task.sleep(for: .milliseconds(50))
            }
            let notice = try? await view.evaluateJavaScript("document.querySelector('[role=alert]')?.textContent")
            Issue.record("The bundled workspace did not show \(selector). \(notice as? String ?? "")")
        }
        await workspace.navigate(to: client.browserURL("", project: completedTake == nil ? "Other" : "Testing"))
        try await waitFor("a[href='repro://record/screen']")
        if let (id, password) = completedTake {
            // Browse the real completed session and its recording in the packaged WebKit window.
            _ = try await view.evaluateJavaScript("document.querySelector('.library-sections button:last-child').click()")
            try await waitFor(".session-summary")
            #expect(try await view.evaluateJavaScript("document.querySelector('.session-summary').textContent") as? String
                == "A verified local test report.")
            _ = try await view.evaluateJavaScript("document.querySelector('.row-open').click()")
            try await waitFor("video.player")
            #expect(view.url?.path == "/recordings/" + id)
            _ = try await view.evaluateJavaScript("document.querySelector('.back').click()")
            try await waitFor(".session-summary")
            // Even without a WebKit cookie notification, the real HTTP sign-out
            // and sign-in must reach the menu bar's separate HTTP client.
            try #require(await client.ownerCookie != nil)
            view.configuration.websiteDataStore.httpCookieStore.remove(workspace)
            _ = try await view.evaluateJavaScript("document.querySelector('.sidebar-tools button:last-child').click()")
            try await waitFor("dialog .logout")
            _ = try await view.evaluateJavaScript("document.querySelector('dialog .logout').click()")
            try await waitFor(".sign-in")
            for _ in 0..<200 {
                if await client.ownerCookie == nil { break }
                try await Task.sleep(for: .milliseconds(50))
            }
            try #require(await client.ownerCookie == nil)
            await #expect(throws: WorkspaceError.self) { _ = try await client.fetch() }
            _ = try await view.callAsyncJavaScript("""
                const input = document.querySelector('.sign-in input')
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, testPassword)
                input.dispatchEvent(new Event('input', { bubbles: true }))
                input.form.requestSubmit()
                """, arguments: ["testPassword": password], contentWorld: .page)
            try await waitFor(".library-sections")
            try #require(await client.ownerCookie != nil)
            #expect(try await client.fetch().recordings.count == 1)
            return
        }
        #expect(await !workspace.hasPendingWork())

        // Check that the packaged window receives both paths from its native
        // panel, but never binds them until confirmed.
        workspace.chooseFolders = { _, multiple in
            #expect(multiple)
            return ["/tmp/Example app", "/tmp/Example API"]
        }
        _ = try await view.evaluateJavaScript("document.querySelector('.workspace-sidebar .workspace-actions button').click()")
        try await waitFor(".path-field button")
        _ = try await view.evaluateJavaScript("document.querySelector('.path-field button').click()")
        try await waitFor("#repo-path-1")
        #expect(try await view.evaluateJavaScript("document.querySelector('#repo-path-1').value") as? String == "/tmp/Example API")
        _ = try await view.evaluateJavaScript("document.querySelector('dialog .actions .quiet').click()")
        #expect(try await client.fetch().repositories.count == 2)

        // Save a recording and a local recovery blob without presenting panels.
        func download(_ href: String, named name: String) async throws -> Data {
            let output = folder.appending(path: name)
            workspace.chooseDownload = { _, _, type in
                #expect(type == output.pathExtension)
                return output
            }
            _ = try await view.callAsyncJavaScript("""
                const link = document.createElement('a')
                link.href = href || URL.createObjectURL(new Blob(['recovery'], {type: 'video/webm'}))
                link.download = name
                link.click()
                """, arguments: ["href": href, "name": name], contentWorld: .page)
            for _ in 0..<120 {
                if !workspace.hasDownloads, FileManager.default.fileExists(atPath: output.path) { break }
                try await Task.sleep(for: .milliseconds(50))
            }
            return try Data(contentsOf: output)
        }
        let downloaded = try await download("/example.mp4?download=1", named: "sample.mp4")
        #expect(downloaded == (try Data(contentsOf: sample)))
        let recovery = try await download("", named: "original.webm")
        #expect(recovery == Data("recovery".utf8))

        // Switch quickly. The Record link must be inert until the final
        // workspace selection has been saved, then offer native confirmation.
        var recordLink: URL?
        workspace.onRecord = { recordLink = $0 }
        let blocked = try await view.callAsyncJavaScript("""
            for (const name of ['Testing', 'Other', 'Testing']) {
                document.querySelector('.workspace-choice[data-project="' + name + '"]').click()
                await Promise.resolve()
            }
            return !document.querySelector('a.record-button').hasAttribute('href')
            """, contentWorld: .page) as? Bool
        #expect(blocked == true)
        try await waitFor("a[href='repro://record/screen']")
        _ = try await view.evaluateJavaScript("document.querySelector('a.record-button').click()")
        for _ in 0..<100 {
            if recordLink != nil { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let link = try #require(recordLink)
        let poll = Task { await model.refresh() }
        await Task.yield()
        try #require(model.requestScreenRecording([link]))
        await model.refreshForScreenRequest()
        await poll.value
        #expect(model.project == "Testing" && model.delivery == .codex)
        #expect(!model.working && model.current == nil)

        if let directory = ProcessInfo.processInfo.environment["REPRO_RENDER_DIR"] {
            try await Task.sleep(for: .milliseconds(250))
            let screenshot = try await view.takeSnapshot(configuration: nil)
            let tiff = try #require(screenshot.tiffRepresentation)
            let bytes = try #require(NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]))
            try bytes.write(to: URL(fileURLWithPath: directory).appending(path: "mac-library.png"))
        }

        await workspace.navigate(to: client.browserURL("setup/repository", project: "Testing"))
        try await waitFor("dialog[open] form")
        #expect(await workspace.hasPendingWork())
    }

    /// Run with npm run mac:smoke after mac:build. No developer profile, recordings,
    /// on-device capture, or real model provider are involved.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["REPRO_PACKAGED_TEST"] == "1"))
    func packagedStopToAgent() async throws {
        let f = Scratch()
        defer { f.remove() }
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let app = ProcessInfo.processInfo.environment["REPRO_TEST_APP"].map { URL(fileURLWithPath: $0) }
            ?? root.appending(path: "artifacts/Repro.app")
        let resources = app.appending(path: "Contents")
        let sample = resources.appending(path: "Resources/Workspace/dist/example.mp4")
        let executable = f.folder.appending(path: "stand-in")
        let repository = f.folder.appending(path: "Fake project")
        let other = f.folder.appending(path: "Other")
        for root in [repository, other] {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            let git = Process()
            git.executableURL = URL(fileURLWithPath: "/usr/bin/git")
            git.currentDirectoryURL = root
            git.arguments = ["init", "--quiet"]
            git.environment = ["PATH": "/usr/bin:/bin", "HOME": f.folder.path, "GIT_CONFIG_NOSYSTEM": "1"]
            try git.run()
            git.waitUntilExit()
            try #require(git.terminationStatus == 0)
        }
        try Data().write(to: repository.appending(path: ".git/expected-destination"))
        let script = """
        #!/bin/sh
        set -eu
        [ "$1" = exec ]
        [ -f .git/expected-destination ]
        case "$*" in *read-only*--image*) ;; *) exit 1;; esac
        [ -z "${REPRO_PASSWORD:-}" ]
        [ -z "${REPRO_OPENAI_API_KEY:-}" ]
        grep -q 'Cart should refresh' || exit 1
        echo 'A verified local test report.'
        """
        try script.write(to: executable, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: executable.path)
        let password = UUID().uuidString
        let client = WorkspaceClient(port: UInt16.random(in: 32000...46000))
        let runtime = WorkspaceRuntime(client: client, resources: resources, environment: [
            "HOME": f.folder.path, "REPRO_DATA_DIR": f.folder.appending(path: "Data").path, "REPRO_CODEX_BIN": executable.path,
            "REPRO_WHISPER_MODEL": "off", "REPRO_PASSWORD": password, "TMPDIR": f.folder.path,
        ], envFile: f.folder.appending(path: "isolated.env"))
        defer { runtime.close() }
        let model = Recorder(runtime: runtime, outbox: f.outbox, defaults: f.defaults)
        await model.refresh()
        try #require(runtime.managed, "The packaged workspace must start on its own")
        try #require(model.signIn, "Expected the packaged owner password gate")
        await model.login(password)
        let ws = try #require(model.workspace)
        #expect(ws.media && ws.recordings.isEmpty)
        #expect(!ws.astra)
        let (page, _) = try await URLSession.shared.data(from: client.browserURL("setup/devices"))
        #expect(String(decoding: page, as: UTF8.self).contains("Repro"))
        var choice = RepositoryChoice(repository)
        choice.project = "Testing"
        await model.link([RepositoryChoice(other), choice], apply: true, astra: true)
        try #require(model.workspace?.repositories.count == 2, Comment(rawValue: model.error ?? "Expected two workspaces"))
        #expect(model.project == "Other" && model.delivery == .draft)
        #expect(model.workspace?.repositories.allSatisfy { !$0.apply && $0.astra != true } == true)
        model.choose(project: "Testing")
        #expect(model.delivery == .draft)
        model.choose(delivery: .codex)
        model.choose(project: "Other")
        await model.refresh()
        #expect(model.project == "Other" && model.delivery == .draft)
        try await checkWorkspaceWindow(model, sample: sample, folder: f.folder)
        try #require(model.delivery == .codex, Comment(rawValue: model.error ?? "No binding"))
        let capture = SampleCapture()
        capture.sample = sample
        model.notes = "Cart should refresh"
        await model.start(using: capture, confirmed: model.confirmation) { true }
        model.markerText = "Here"
        model.mark()
        let take = try #require(model.current)
        #expect(model.active)
        model.stop()
        for _ in 0..<300 {
            if !model.working && !model.loading {
                await model.refresh()
                if let state = model.latest?.run?.state, state == "review" || state == "failed" { break }
                if model.error != nil { break }
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        #expect(model.error == nil)
        #expect(model.latest?.id == take.id)
        #expect(model.latest?.summary == "Ready for review")
        try await checkWorkspaceWindow(model, sample: sample, folder: f.folder, completedTake: (take.id, password))
        #expect(model.pending.isEmpty)
        var duplicate = take
        duplicate.isFinal = true
        try await client.upload(duplicate, movie: sample) { _ in Issue.record("An accepted upload sent duplicate bytes") }
        #expect(try await client.fetch().recordings.count == 1)
        var wrongWorkspace = try Take(workspaceID: UUID().uuidString, project: "Testing", delivery: .draft, repo: nil, title: "Ignored")
        wrongWorkspace.isFinal = true
        await #expect(throws: CaptureError.self) {
            try await client.upload(wrongWorkspace, movie: sample) { _ in Issue.record("Sent to the wrong workspace") }
        }
        runtime.close()
        for _ in 0..<60 {
            do { _ = try await client.fetch() }
            catch { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        Issue.record("Managed server did not shut down with its parent")
    }
}
