import SwiftUI
import PhotosUI

@MainActor
@Observable
final class LibraryModel {
    var library: Library?
    var clips: [Clip] = []
    var connection: Connection?
    var automatic = false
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
            connection = try CredentialStore.read()
            if let consent = group.consent { automatic = consent.connection == connection?.id }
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
        pairingError = nil
        link = url?.absoluteString ?? ""
        if url != nil, (try? PairLink(link)) == nil {
            link = ""
            problem = "The link is invalid. Scan a new pairing code from Repro."
            return
        }
        showingPairing = true
    }

    func pair() async {
        guard !pairing, uploadID == nil, let library else { return }
        pairing = true
        pairingError = nil
        defer { pairing = false }
        do {
            let paired = try await CaptureAPI.pair(PairLink(link))
            try library.setConsent(nil)
            automatic = false
            try CredentialStore.save(paired)
            connection = paired
            link = ""
        } catch {
            pairingError = (error as? ReproError)?.errorDescription ?? "Couldn’t verify this workspace. Use a fresh pairing link."
        }
    }

    func disconnect() {
        guard let library, uploadID == nil, !pairing else { return }
        do {
            try library.setConsent(nil)
            automatic = false
            try CredentialStore.clear()
            connection = nil
        } catch { pairingError = "Couldn’t disconnect this workspace." }
    }

    func setAutomatic(_ enabled: Bool) {
        guard let library, let connection else { return }
        do {
            try library.setConsent(enabled ? SendConsent(generation: UUID(), connection: connection.id) : nil)
            automatic = enabled
        } catch { report(error, fallback: "Couldn’t update the send preference.") }
    }

    private func checkQueue() {
        guard active, automatic, !showingPairing, !pairing, uploadID == nil, let connection,
              let consent = library?.consent, let clip = clips.last(where: {
                  $0.shouldSend(using: consent, connection: connection.id)
              }) else { return }
        send(clip)
    }

    func send(_ clip: Clip) {
        guard let connection, let library, clip.sentTo == nil, uploadID == nil, !pairing else { return }
        var pending = clip
        pending.pendingGeneration = nil
        pending.failed = true
        do {
            _ = try pending.info.header(durationMs: pending.durationMs)
            // A crash or background suspension must leave a manual retry. The
            // server deduplicates on the stable clip UUID if it already accepted.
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
                pending.sentTo = connection.target.project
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
