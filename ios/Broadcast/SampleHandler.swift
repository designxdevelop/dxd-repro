import ReplayKit
import ImageIO

// iOS 27 replaces the extension with the in-app ScreenCaptureKit picker.
@available(iOS, introduced: 18, deprecated: 27)
final class SampleHandler: RPBroadcastSampleHandler {
    private var library: Library?
    private var take: Take?
    private var movie: MovieWriter?
    private var lastUpdate = Date.distantPast
    private var paused = false

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        do {
            let shared = try Library.shared()
            library = shared
            take = try shared.begin()
            heartbeat()
        } catch { fail(error) }
    }

    override func broadcastPaused() { paused = true }
    override func broadcastResumed() { paused = false }

    override func processSampleBuffer(_ sample: CMSampleBuffer, with type: RPSampleBufferType) {
        guard let take, !paused, type == .video || type == .audioMic else { return }
        do {
            if movie == nil, type == .video, sample.imageBuffer != nil {
                let value = CMGetAttachment(sample, key: RPVideoSampleOrientationKey as CFString, attachmentModeOut: nil)
                let orientation = CGImagePropertyOrientation(rawValue: (value as? NSNumber)?.uint32Value ?? 1) ?? .up
                movie = try MovieWriter(url: take.video, firstFrame: sample, orientation: orientation)
            }
            guard let movie else { return }
            try movie.append(sample, microphone: type == .audioMic)
            if Date().timeIntervalSince(lastUpdate) >= 1 {
                heartbeat()
                let size = try take.video.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                if movie.seconds >= Double(Limits.seconds - 2) || size >= Limits.bytes - 12_000_000 {
                    try publish(allowAuto: false)
                    finishBroadcastWithError(ReproError("Recording limit reached. The clip was saved on your iPhone."))
                }
            }
        } catch { fail(error) }
    }

    override func broadcastFinished() {
        guard take != nil else { return }
        do { try publish(allowAuto: true) } catch { fail(error) }
    }

    private func publish(allowAuto: Bool) throws {
        guard let take, let movie, let library else { throw ReproError("No screen frames were received.") }
        let seconds = try movie.finish()
        try library.publish(take, seconds: seconds, allowAuto: allowAuto)
        clear()
    }

    private func heartbeat() {
        guard let take else { return }
        lastUpdate = Date()
        library?.setBroadcast(LiveStatus(started: take.created, updated: lastUpdate,
                                         hasMicrophone: movie?.hasMicrophone == true))
    }

    private func clear() {
        library?.setBroadcast(nil)
        movie = nil
        take = nil
    }

    private func fail(_ error: Error) {
        movie?.cancel()
        if let take { library?.abandon(take) }
        clear()
        finishBroadcastWithError(error as? ReproError ?? ReproError("Couldn’t save the recording. Check available storage."))
    }
}
