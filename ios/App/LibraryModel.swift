import SwiftUI
import PhotosUI

@MainActor
@Observable
final class LibraryModel {
    var library: Library?
    var clips: [Clip] = []
    private(set) var saved = SavedConnections()
    var connection: Connection? { saved.selected }
    private(set) var automatic = false
    private var loadedConnections = false
    var canChangeDestination: Bool {
        uploadID == nil && !pairing && live == nil && !openingPicker && !finishing
    }
    var live: LiveStatus?
    var openingPicker = false
    var finishing = false
    var active = false
    var problem: String?
    var pairingError: String?
    var showingPairing = false
    var pairing = false
    var link = ""
    var importing = false
    var uploadID: UUID?
    var progress: Double = 0
    var path: [UUID] = []
    private var display: (any DisplaySession)?
    private var uploadTask: Task<Void, Never>?

    init() {
        do {
            let group = try Library.shared()
            library = group
            group.cleanInterrupted()
            loadConnections()
            refresh()
        } catch { report(error, fallback: "Couldn’t open the recording library.") }
    }

    func report(_ error: Error, fallback: String) {
        problem = (error as? ReproError)?.errorDescription ?? fallback
    }

    func refresh() {
        guard let library else { return }
        do {
            let latest = try library.list()
            if clips != latest { clips = latest }
            if #unavailable(iOS 27) { live = library.broadcast }
            checkQueue()
        } catch { report(error, fallback: "Couldn’t refresh the library.") }
    }

    func sceneChanged(_ phase: ScenePhase) async {
        active = phase == .active
        guard active else { return }
        if !loadedConnections { loadConnections() }
        refresh()
        if #unavailable(iOS 27) {
            // The extension finishes outside this process and may publish a
            // moment after the app comes back to the foreground.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(live == nil ? 3 : 1))
                guard active, !Task.isCancelled else { return }
                refresh()
            }
        }
    }

    @available(iOS 27, *)
    func capture() {
        #if canImport(ScreenCaptureKit)
        guard let library else { return }
        if live != nil { display?.stop() }
        else {
            if display == nil { display = DisplayCapture(self, library: library) }
            display?.present()
        }
        #else
        problem = "Full-screen recording requires a physical iPhone. Use Import video to review a clip in Simulator."
        #endif
    }

    func importVideo(_ item: PhotosPickerItem) async {
        guard let library, !importing else { return }
        importing = true
        defer { importing = false }
        do {
            let clip = try await MovieImport.save(item, in: library)
            refresh()
            path = [clip.id]
        } catch { report(error, fallback: "Couldn’t import that video. Check available storage and try again.") }
    }

    func update(_ clip: Clip) {
        guard let library, let index = clips.firstIndex(where: { $0.id == clip.id }) else { return }
        do {
            try library.save(clip)
            clips[index] = clip
        } catch { report(error, fallback: "Couldn’t save your changes.") }
    }

    func delete(_ id: UUID) {
        guard let library, id != uploadID else { return }
        do {
            try library.delete(id)
            path.removeAll { $0 == id }
            refresh()
        } catch { report(error, fallback: "Couldn’t delete the recording.") }
    }

    func showPairing(_ url: URL? = nil) {
        guard !pairing else { return }
        if !loadedConnections {
            loadConnections()
            guard loadedConnections else { return }
        }
        pairingError = nil
        link = url?.absoluteString ?? ""
        if url != nil, (try? PairLink(link)) == nil {
            link = ""
            problem = "The link is invalid. Scan a new pairing code from Repro."
            return
        }
        showingPairing = true
    }

    private func loadConnections() {
        do {
            saved = try CredentialStore.read()
            automatic = connection.map { library?.consent?.connection == $0.id } ?? false
            loadedConnections = true
        } catch {
            report(error, fallback: "Couldn’t open saved workspaces. Your recordings are still available.")
        }
    }

    // Clear consent before changing defaults. An interrupted write must never
    // authorize an old take for a new workspace, even after an app restart.
    private func saveConnections(_ next: SavedConnections) throws {
        guard loadedConnections, let library else { throw ReproError("Couldn’t open saved workspaces.") }
        if next.selectedID != saved.selectedID {
            try library.setConsent(nil)
            automatic = false
        }
        try CredentialStore.save(next)
        saved = next
        pairingError = nil
    }

    func pair() async {
        guard canChangeDestination, loadedConnections, library != nil else { return }
        pairing = true
        pairingError = nil
        defer { pairing = false }
        do {
            let paired = try await CaptureAPI.pair(PairLink(link))
            var next = saved
            next.add(paired)
            try saveConnections(next)
            link = ""
        } catch {
            pairingError = (error as? ReproError)?.errorDescription ?? "Couldn’t verify this workspace. Use a fresh pairing link."
        }
    }

    func select(_ id: UUID) {
        guard canChangeDestination, id != saved.selectedID, saved.connection(id) != nil else { return }
        var next = saved
        next.select(id)
        do { try saveConnections(next) }
        catch { connectionError(error, fallback: "Couldn’t switch workspaces.") }
    }

    func disconnect(_ id: UUID) {
        guard canChangeDestination, saved.connection(id) != nil else { return }
        var next = saved
        next.remove(id)
        do { try saveConnections(next) }
        catch { connectionError(error, fallback: "Couldn’t disconnect this workspace.") }
    }

    private func connectionError(_ error: Error, fallback: String) {
        if showingPairing { pairingError = (error as? ReproError)?.errorDescription ?? fallback }
        else { report(error, fallback: fallback) }
    }

    func setAutomatic(to id: UUID?) {
        // Opting out can always stop the remaining queue. The current transfer
        // retains the credential and recording ID it started with.
        guard id == nil || canChangeDestination, let library else { return }
        do {
            if let id, id != saved.selectedID {
                guard saved.connection(id) != nil else { return }
                var next = saved
                next.select(id)
                try saveConnections(next)
            }
            try library.setConsent(id.map { SendConsent(generation: UUID(), connection: $0) })
            automatic = id != nil
            pairingError = nil
        } catch { connectionError(error, fallback: "Couldn’t update the send preference.") }
    }

    private func checkQueue() {
        guard active, automatic, !showingPairing, !pairing, uploadID == nil, let connection,
              let consent = library?.consent, let clip = clips.last(where: {
                  $0.shouldSend(using: consent, connection: connection.id)
              }) else { return }
        send(clip, to: connection.id)
    }

    func send(_ clip: Clip, to id: UUID, confirmedReroute: Bool = false) {
        guard let connection = saved.connection(id), let library, clip.sentTo == nil,
              uploadID == nil, !pairing, clips.contains(clip) else { return }
        var pending: Clip
        do {
            pending = try clip.preparingUpload(to: id, confirmedReroute: confirmedReroute)
            try library.save(pending)
        } catch {
            report(error, fallback: "Couldn’t prepare the recording.")
            return
        }
        uploadID = clip.id
        progress = 0
        refresh()
        uploadTask = Task { [weak self] in
            guard let self else { return }
            defer {
                uploadID = nil
                uploadTask = nil
                checkQueue()
            }
            do {
                try await CaptureAPI.upload(pending, video: library.video(clip.id), to: connection) { [weak self] ratio in
                    Task { @MainActor in
                        guard let self, self.uploadID == clip.id else { return }
                        self.progress = min(1, max(0, ratio))
                    }
                }
                pending.sentTo = connection.displayName
                pending.failed = false
                update(pending)
            } catch is CancellationError {
                problem = "Upload cancelled. If it was already accepted, retrying uses the same recording ID."
            } catch {
                report(error, fallback: "Couldn’t send the recording. Open it to try again.")
            }
        }
    }

    func cancelUpload() { uploadTask?.cancel() }
}
