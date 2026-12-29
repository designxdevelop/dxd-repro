import AppKit
import AVFoundation
import Observation

@MainActor @Observable
final class Recorder {
    enum Phase: Equatable { case idle, selecting, recording, finishing, countdown, reviewing, sending }
    enum AfterRecording: String, CaseIterable {
        case countdown = "5-second countdown"
        case review = "Always review"
        case immediate = "Send immediately"
    }
    var afterRecording: AfterRecording {
        didSet { defaults.set(afterRecording.rawValue, forKey: "afterRecording") }
    }
    private(set) var remaining = 0
    @ObservationIgnored private var timer: Task<Void, Never>?
    let runtime: WorkspaceRuntime
    let outbox: Outbox
    private let defaults: UserDefaults
    private(set) var workspace: Workspace?
    private(set) var project = "General"
    private(set) var delivery = Delivery.draft
    private var preferredSource: Source
    private var screenRequestID: UUID?
    var screenRequested: Bool { screenRequestID != nil }
    var source: Source {
        get { screenRequested ? .display : preferredSource }
        set {
            guard !screenRequested else { return }
            preferredSource = newValue
            defaults.set(newValue.rawValue, forKey: "source")
        }
    }
    var microphone: Bool { didSet { defaults.set(microphone, forKey: "microphone") } }
    var computerAudio: Bool { didSet { defaults.set(computerAudio, forKey: "systemAudio") } }
    var notes = ""
    var markerText = ""
    private(set) var pending: [Take] = []
    private(set) var interrupted: [Outbox.Interrupted] = []
    private(set) var phase: Phase = .idle
    private(set) var elapsed = 0
    private(set) var progress = 0.0
    private(set) var current: Take?
    // Only the first review is guaranteed to precede every upload attempt.
    // A reopened take may already have reached the server despite a lost reply.
    private var freshReviewID: String?
    private(set) var signIn = false
    private(set) var loading = false {
        didSet {
            if !loading {
                for waiter in pendingLoads { waiter.resume() }
                pendingLoads.removeAll()
            }
        }
    }
    private(set) var installingTools = false
    var error: String?
    var notice: String?
    var shortcuts = false

    @ObservationIgnored private var startTime: TimeInterval = 0
    @ObservationIgnored private var capture: (any Capturing)?
    @ObservationIgnored private var discarded = false
    @ObservationIgnored private var savingPreferences: Task<Void, Never>?
    @ObservationIgnored private var pendingLoads: [CheckedContinuation<Void, Never>] = []
    @ObservationIgnored var statusChanged: () -> Void = {}
    @ObservationIgnored var openPanel: () -> Void = {}
    @ObservationIgnored var hidePanel: () -> Void = {}
    @ObservationIgnored var openWorkspace: (URL) -> Void = { _ in }
    var resumeWorkspace: (() -> Void)?
    @ObservationIgnored var signedIn: () async -> Void = {}

    init(runtime: WorkspaceRuntime = WorkspaceRuntime(), outbox: Outbox = Outbox(), defaults: UserDefaults = .standard) {
        self.runtime = runtime
        self.outbox = outbox
        self.defaults = defaults
        afterRecording = AfterRecording(rawValue: defaults.string(forKey: "afterRecording") ?? "") ?? .countdown
        self.preferredSource = Source(rawValue: defaults.string(forKey: "source") ?? "") ?? .display
        self.microphone = defaults.object(forKey: "microphone") as? Bool ?? true
        self.computerAudio = defaults.bool(forKey: "systemAudio")
        refreshOutbox()
    }

    func refreshOutbox() {
        guard !working else { return }
        (pending, interrupted) = outbox.contents()
    }

    var binding: Repository? { workspace?.repositories.first { $0.project == project } }
    var canRun: Bool {
        guard let binding, let workspace, workspace.localAgent == "ready" else { return false }
        return binding.astra != true || workspace.astra
    }
    var retryable: [Take] {
        guard let workspace, workspace.media else { return [] }
        return pending.filter { take in
            guard take.workspaceID == workspace.workspaceId else { return false }
            guard let id = take.repositoryId else { return true }
            return workspace.localAgent == "ready" && workspace.repositories.contains { repo in
                repo.id == id && repo.project == take.project && (repo.astra != true || workspace.astra)
            }
        }
    }
    var latest: Workspace.Existing? { workspace?.recordings.first { $0.project == project } }
    var hasActiveBackgroundWork: Bool { workspace?.recordings.contains(where: \.activeWork) == true }
    var offline: Bool { workspace?.media != true }
    var working: Bool { phase != .idle }
    var active: Bool { phase == .recording }
    var elapsedLabel: String { String(format: "%02d:%02d", elapsed / 60, elapsed % 60) }
    var needsAndroidTool: Bool { source == .android && !USBCapture.availableAndroidTool() }
    var modeLabel: String {
        if offline { return "Save on Mac" }
        return delivery.label
    }
    var canSaveDraft: Bool {
        guard phase == .countdown || phase == .reviewing,
              let current, current.id == freshReviewID, current.delivery != .draft,
              let workspace, workspace.media else { return false }
        return current.workspaceID == workspace.workspaceId
    }
    var cloudNotice: String? {
        let target = current?.delivery ?? delivery
        guard let workspace, workspace.media, target != .draft else { return nil }
        if let current, current.workspaceID != workspace.workspaceId { return nil }
        let repositoryID = current?.repositoryId ?? binding?.id
        let astra = target == .codex && workspace.repositories.contains { $0.id == repositoryID && $0.astra == true }
        let speech = workspace.transcriptionInfo?.engine == "openai"
        let message: String
        switch (astra, speech) {
        case (true, true): message = "Astra sends frames and audio to OpenAI, which also transcribes the audio."
        case (true, false): message = "Astra sends frames and audio to OpenAI."
        case (false, true): message = "Direct delivery sends audio to OpenAI for transcription."
        case (false, false): return nil
        }
        return message + " API charges may apply."
    }
    var reviewNotice: String? {
        guard canSaveDraft else { return cloudNotice }
        return "Save a draft to trim or redact in Repro." + (cloudNotice.map { " " + $0 } ?? "")
    }
    var destinationNotice: String {
        guard !offline else { return "The recording stays on this Mac." }
        let cloud = cloudNotice.map { " " + $0 } ?? ""
        switch delivery {
        case .draft: return "Save a private draft in \(project)."
        case .mcp: return "Agents connected to \(project) can read this clip." + cloud
        case .codex:
            guard let repo = binding else { return "Choose a repository for \(project)." }
            let action = repo.apply ? "can edit local files" : "will review without editing"
            let location = repo.folderName == project ? project : "\(project) (\(repo.folderName))"
            return "Codex \(action) in \(location)." + cloud
        }
    }
    var status: String {
        switch phase {
        case .idle:
            if loading && workspace == nil { return "Opening workspace" }
            return offline ? "Local recording" : "Ready to record"
        case .selecting: return source.isUSB ? "Connecting device" : "Choose what to record"
        case .recording: return "Recording"
        case .finishing: return discarded ? "Discarding" : "Finishing recording"
        case .countdown: return current?.delivery == .draft ? "Saving in \(remaining)s" : "Sending in \(remaining)s"
        case .reviewing: return "Review recording"
        case .sending: return "Saving · \(Int(progress * 100))%"
        }
    }

    private var key: String { "workspace." + (workspace?.workspaceId ?? "offline") }

    private func syncPreferences(project: String? = nil, delivery: [String: String]? = nil) {
        guard let ws = workspace else { return }
        let client = runtime.client
        let workspaceID = ws.workspaceId
        // A slow response from an earlier switch must not overwrite the next
        // workspace or delivery choice. Refreshes also wait for this queue.
        let previous = savingPreferences
        savingPreferences = Task { [weak self] in
            await previous?.value
            do { try await client.savePreferences(project: project, delivery: delivery, workspaceID: workspaceID) }
            catch {
                if self?.workspace?.workspaceId == workspaceID {
                    self?.notice = "Couldn’t sync the recording destination. Check the workspace and On stop setting."
                }
            }
        }
    }

    func choose(project: String) {
        guard !working, !loading, workspace?.projects.contains(project) == true else { return }
        self.project = project
        defaults.set(project, forKey: key)
        restoreChoice()
        syncPreferences(project: project)
    }

    func choose(delivery: Delivery) {
        guard !working, !loading, !offline else { return }
        var preference = delivery.rawValue
        if delivery == .codex {
            guard let binding, canRun else { return }
            preference = binding.id
        }
        self.delivery = delivery
        defaults.set(preference, forKey: key + ".delivery." + project)
        notice = nil
        syncPreferences(delivery: [project: preference])
    }

    private func restoreChoice() {
        delivery = .draft
        guard !offline, let selection = defaults.string(forKey: key + ".delivery." + project) else { return }
        if selection == Delivery.mcp.rawValue { delivery = .mcp }
        if canRun, binding?.id == selection { delivery = .codex }
    }

    func update(_ workspace: Workspace) {
        guard !working else { return }
        self.workspace = workspace
        signIn = false
        if let serverPrefs = workspace.preferences, serverPrefs.workspaceId == workspace.workspaceId {
            if let serverProject = serverPrefs.project, workspace.projects.contains(serverProject) {
                defaults.set(serverProject, forKey: key)
            }
            if let map = serverPrefs.delivery {
                for (proj, value) in map {
                    defaults.set(value, forKey: key + ".delivery." + proj)
                }
            }
        }
        let name = defaults.string(forKey: key) ?? "General"
        project = workspace.projects.contains(name) ? name : workspace.projects.first ?? "General"
        restoreChoice()
    }

    func refresh() async {
        guard !working, !loading else { return }
        loading = true
        defer { loading = false }
        do {
            await savingPreferences?.value
            let fresh = try await runtime.connect()
            if workspace == nil { error = nil }
            update(fresh)
        } catch WorkspaceError.signedOut {
            workspace = nil
            signIn = true
            delivery = .draft
        } catch {
            workspace = nil
            delivery = .draft
            self.error = "Workspace unavailable. Clips will stay on this Mac."
        }
    }

    /// A refresh already in progress may have read the previous project.
    /// Wait for it, then read the selection saved by the Record button.
    func refreshForScreenRequest() async {
        let id = screenRequestID
        while loading && screenRequested {
            await withCheckedContinuation { pendingLoads.append($0) }
        }
        if screenRequested, id == screenRequestID { await refresh() }
    }

    func login(_ password: String) async {
        do {
            try await runtime.client.login(password)
            await signedIn()
            self.error = nil
            await refresh()
        } catch { show(error) }
    }

    func installAndroidTools() async {
        guard !installingTools, !working, needsAndroidTool else { return }
        installingTools = true
        error = nil
        defer { installingTools = false }
        do {
            try await runtime.installAndroidTools()
            notice = "Android USB tools installed for Repro."
        } catch { show(error) }
    }

    @discardableResult
    func link(_ choices: [RepositoryChoice], apply: Bool, allowDirty: Bool = true, astra: Bool) async -> Bool {
        guard let first = choices.first, let workspace, !working, !loading else { return false }
        self.error = nil
        loading = true
        defer { loading = false }
        let client = runtime.client
        do {
            let added: [Repository]
            if choices.count == 1 {
                added = [try await client.connect(first, apply: apply, allowDirty: allowDirty, astra: astra,
                                                  workspaceID: workspace.workspaceId)]
            } else {
                added = try await client.connect(choices, workspaceID: workspace.workspaceId)
            }
            let fresh = try await client.fetch()
            guard fresh.workspaceId == workspace.workspaceId, let selected = added.first,
                  added.count == choices.count, added.allSatisfy(fresh.repositories.contains) else {
                throw CaptureError("The workspace changed. Refresh and check your repositories.")
            }
            update(fresh)
            project = selected.project
            defaults.set(project, forKey: key)
            // Bulk setup never opts a recording into automatic delivery.
            var preferences: [String: String] = [:]
            for repo in added {
                let choice = added.count == 1 ? repo.id : Delivery.draft.rawValue
                defaults.set(choice, forKey: key + ".delivery." + repo.project)
                preferences[repo.project] = choice
            }
            restoreChoice()
            syncPreferences(project: project, delivery: preferences)
            return true
        } catch {
            show(error)
            return false
        }
    }

    func open(_ path: String = "", query: [URLQueryItem] = []) {
        hidePanel()
        openWorkspace(runtime.client.browserURL(path, project: workspace == nil ? nil : project, query: query))
    }

    func openLibrary() {
        open("", query: [URLQueryItem(name: "view", value: "library")])
    }

    var canOpenRepro: Bool { resumeWorkspace != nil || workspace != nil || signIn }

    func openRepro() {
        guard canOpenRepro else { return }
        if let resumeWorkspace {
            hidePanel()
            resumeWorkspace()
        } else {
            openLibrary()
        }
    }

    func reveal(_ take: Take? = nil) {
        if let take {
            NSWorkspace.shared.activateFileViewerSelecting([outbox.movie(take)])
        } else {
            try? FileManager.default.createDirectory(at: outbox.root, withIntermediateDirectories: true,
                                                     attributes: [.posixPermissions: 0o700])
            NSWorkspace.shared.open(outbox.root)
        }
    }

    // Any app or website can open the scheme. A link can only prepare the native
    // confirmation, never select a project, alter preferences or start a capture.
    func requestScreenRecording(_ urls: [URL]) -> Bool {
        guard urls.count == 1, urls[0].baseURL == nil, urls[0].absoluteString == "repro://record/screen",
              !working, !installingTools, !screenRequested else { return false }
        screenRequestID = UUID()
        return true
    }

    func dismissScreenRequest() {
        if !working { screenRequestID = nil }
    }

    // Reject a stale click if a URL, dismissal or workspace refresh changed the
    // settings between rendering the button and starting its asynchronous task.
    struct Confirmation: Equatable {
        let requestID: UUID?
        let source: Source
        let microphone: Bool
        let computerAudio: Bool
        let workspaceID: String?
        let project: String
        let delivery: Delivery?
        let repo: Repository?
    }

    var confirmation: Confirmation {
        Confirmation(requestID: screenRequestID, source: source, microphone: microphone, computerAudio: computerAudio,
                     workspaceID: workspace?.workspaceId, project: project, delivery: offline ? nil : delivery, repo: binding)
    }

    func start(confirmed choice: Confirmation) async {
        let service: any Capturing = choice.source.isUSB ? USBCapture(source: choice.source)
            : ScreenCapture(choice)
        await start(using: service, confirmed: choice) {
            await AVCaptureDevice.requestAccess(for: .audio)
        }
    }

    func start(using service: any Capturing, confirmed choice: Confirmation? = nil, permission: () async -> Bool) async {
        guard !working, !loading, (choice == nil && !screenRequested) || choice == confirmation else { return }
        error = nil
        notice = nil
        elapsed = 0
        discarded = false
        markerText = ""
        phase = .selecting
        statusChanged()
        let label = Date.now.formatted(date: .abbreviated, time: .shortened)
        let prefix = source == .display ? "Recording" : source.title
        let useMic = microphone
        var sessionID: String?
        do {
            let take = try Take(workspaceID: workspace?.workspaceId, project: project,
                                delivery: offline ? .draft : delivery, repo: binding,
                                title: prefix + " · " + label, notes: String(notes.prefix(4000)))
            sessionID = take.id
            current = take
            if useMic {
                let allowed = await permission()
                guard phase == .selecting, current?.id == take.id else { return }
                guard allowed else { throw CaptureError("Allow Microphone in System Settings, or turn off mic recording.") }
            }
            try outbox.persist(take)
            capture = service
            service.onStarted = { [weak self] in
                guard let self, self.current?.id == take.id, self.phase == .selecting else { return }
                self.phase = .recording
                self.startTime = ProcessInfo.processInfo.systemUptime
                self.statusChanged()
                self.hidePanel()
            }
            service.onFinished = { [weak self] result in
                guard let self, self.current?.id == take.id else { return }
                self.end(result)
            }
            hidePanel()
            try await service.start(to: outbox.movie(take), microphone: useMic)
        } catch {
            if current?.id == sessionID { end(.failure(error)) }
        }
    }

    func tick() {
        guard active else { return }
        let seconds = Int(ProcessInfo.processInfo.systemUptime - startTime)
        guard seconds != elapsed else { return }
        elapsed = seconds
        statusChanged()
        guard let take = current else { return }
        let size = (capture as? USBCapture)?.recordedBytes
            ?? (try? outbox.movie(take).resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
        // Leave space for the MP4 index, mic muxing and the last frames.
        if seconds >= 1795 || size >= 1_020_000_000 { stop() }
    }

    func mark() {
        guard active, let take = current, take.markers.count < 100 else { return }
        let text = markerText.trimmingCharacters(in: .whitespacesAndNewlines)
        current?.mark(at: ProcessInfo.processInfo.systemUptime - startTime, text: text)
        markerText = ""
        if let current { try? outbox.persist(current) }
        statusChanged()
    }

    func stop(discard: Bool = false) {
        guard phase == .recording || phase == .selecting else { return }
        if !discard && !markerText.isEmpty { mark() }
        discarded = discard || phase == .selecting
        phase = .finishing
        statusChanged()
        if let capture { capture.stop() } else { end(.failure(CancellationError())) }
    }

    private func end(_ result: Result<URL, any Error>) {
        guard phase == .selecting || phase == .recording || phase == .finishing else { return }
        capture?.onStarted = nil
        capture?.onFinished = nil
        capture = nil
        screenRequestID = nil
        phase = .idle
        statusChanged()
        guard var take = current else {
            if case .failure(let failure) = result { show(failure) }
            openPanel()
            return
        }
        current = nil
        if discarded {
            try? outbox.discard(take)
            notice = "Recording discarded"
            openPanel()
            return
        }
        do {
            let file = try result.get()
            guard file.standardizedFileURL == outbox.movie(take).standardizedFileURL,
                  let bytes = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize, bytes > 0 else {
                throw CaptureError("No video was captured. Try a longer recording.")
            }
            take.isFinal = true
            try outbox.persist(take)
            refreshOutbox()
            notes = ""
            guard !offline else {
                notice = "Saved on this Mac. Open the folder to view your video."
                openPanel()
                return
            }
            freshReviewID = afterRecording == .immediate ? nil : take.id
            switch afterRecording {
            case .immediate: send(take)
            case .review: review(take)
            case .countdown:
                current = take
                phase = .countdown
                remaining = 5
                statusChanged()
                openPanel()
                timer = Task { [weak self] in
                    for _ in 0..<5 {
                        do { try await Task.sleep(for: .seconds(1)) } catch { return }
                        guard let self, self.phase == .countdown, self.current?.id == take.id else { return }
                        self.remaining -= 1
                        if self.remaining == 0 { self.sendCurrent() }
                    }
                }
            }
        } catch {
            if let files = try? FileManager.default.contentsOfDirectory(atPath: outbox.folder(take).path),
               files.allSatisfy({ $0 == "info.json" }) {
                try? outbox.discard(take)
            }
            refreshOutbox()
            if !(error is CancellationError) { show(error) }
            openPanel()
        }
    }

    func review(_ take: Take) {
        guard phase == .idle || (phase == .countdown && current?.id == take.id),
              let saved = pending.first(where: { $0.id == take.id }) else { return }
        timer?.cancel()
        current = saved
        phase = .reviewing
        error = nil
        statusChanged()
        openPanel()
    }

    func editMarkers(_ edit: (inout [Marker]) -> Void) {
        guard phase == .reviewing, var take = current else { return }
        edit(&take.markers)
        do {
            try outbox.persist(take)
            current = take
            if let index = pending.firstIndex(where: { $0.id == take.id }) { pending[index] = take }
            error = nil
        } catch { show(error) }
    }

    private func finishReview() {
        timer?.cancel()
        timer = nil
        freshReviewID = nil
        current = nil
        phase = .idle
        statusChanged()
    }

    func keepLocal() {
        guard phase == .countdown || phase == .reviewing else { return }
        finishReview()
        notice = "Saved on this Mac."
    }

    func saveCurrentAsDraft() {
        guard canSaveDraft, var take = current, let index = pending.firstIndex(where: { $0.id == take.id }) else { return }
        timer?.cancel()
        take.share = false
        take.repositoryId = nil
        // Persist the private destination before sending any bytes. A retry
        // after a disconnect must never fall back to the original agent.
        do {
            try outbox.persist(take)
            pending[index] = take
        } catch {
            if phase == .countdown { review(take) }
            self.error = "Couldn’t save the draft on this Mac. Nothing was sent. Check storage and try again."
            return
        }
        finishReview()
        send(take)
    }

    func sendCurrent() {
        guard error == nil, phase == .countdown || phase == .reviewing, let take = current else { return }
        finishReview()
        send(take)
    }

    func send(_ selection: Take) {
        guard selection.isFinal, !working, let workspace, workspace.media,
              let take = pending.first(where: { $0.id == selection.id }),
              take.share == selection.share, take.repositoryId == selection.repositoryId else { return }
        guard take.workspaceID == workspace.workspaceId else {
            error = "This recording belongs to a different workspace. Open its folder to import it manually."
            return
        }
        error = nil
        notice = nil
        progress = 0
        phase = .sending
        statusChanged()
        Task {
            do {
                try await runtime.client.upload(take, movie: outbox.movie(take)) { [weak self] fraction in
                    await self?.updateProgress(fraction)
                }
                do { try outbox.discard(take) }
                catch { notice = "Recording saved. A copy is still in the local folder." }
                phase = .idle
                refreshOutbox()
                await refresh()
            } catch {
                phase = .idle
                show(error)
                refreshOutbox()
            }
            statusChanged()
            openPanel()
        }
    }

    private func updateProgress(_ value: Double) { progress = value }

    func show(_ error: any Error) {
        if error is WorkspaceError { signIn = true }
        self.error = error is WorkspaceError ? "Sign in to your workspace again." : error.localizedDescription
    }
}
