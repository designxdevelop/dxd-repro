import Foundation
@preconcurrency import ScreenCaptureKit
import AVFoundation

struct RecordingSize: Equatable {
    let width: Int
    let height: Int

    // Preserve portrait windows and high-density text without exceeding H.264 dimensions.
    init(points: CGSize, pixelScale: CGFloat) {
        let factor = min(max(1, pixelScale), 2560 / max(points.width, points.height, 1))
        width = max(2, Int(points.width * factor) / 2 * 2)
        height = max(2, Int(points.height * factor) / 2 * 2)
    }
}

@MainActor
final class ScreenCapture: NSObject, Capturing {
    var onStarted: (() -> Void)?
    var onFinished: ((Result<URL, any Error>) -> Void)?
    let modes: SCContentSharingPickerMode
    private let computerAudio: Bool
    private var mic = true
    private var destination: URL?
    private var stream: SCStream?
    private var output: SCRecordingOutput?
    private var timeout: Task<Void, Never>?
    private enum State { case idle, picking, starting, recording, finishing, finished }
    private var state: State = .idle

    init(_ choice: Recorder.Confirmation) {
        if choice.requestID != nil { modes = [.singleDisplay, .singleWindow] }
        else if choice.source == .simulator { modes = [.singleWindow] }
        else { modes = [.singleDisplay, .singleWindow, .singleApplication] }
        computerAudio = choice.computerAudio
    }

    func start(to destination: URL, microphone: Bool) async throws {
        guard state == .idle else { throw CaptureError("This session has already started.") }
        self.destination = destination
        mic = microphone
        let picker = SCContentSharingPicker.shared
        var config = SCContentSharingPickerConfiguration()
        config.allowedPickerModes = modes
        config.allowsChangingSelectedContent = false
        config.excludedBundleIDs = [Bundle.main.bundleIdentifier ?? "dev.repro.menubar"]
        picker.defaultConfiguration = config
        picker.add(self)
        picker.isActive = true
        state = .picking
        if modes == [.singleWindow] {
            picker.present(using: .window)
        } else {
            picker.present()
        }
    }

    private func begin(_ filter: SCContentFilter) async {
        guard state == .picking, let destination else { return }
        state = .starting
        let config = SCStreamConfiguration()
        let size = RecordingSize(points: filter.contentRect.size, pixelScale: CGFloat(filter.pointPixelScale))
        config.width = size.width
        config.height = size.height
        config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        config.showsCursor = true
        config.capturesAudio = computerAudio
        config.captureMicrophone = mic
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 48_000
        config.channelCount = 2
        config.scalesToFit = true
        config.preservesAspectRatio = true
        config.queueDepth = 4
        let settings = SCRecordingOutputConfiguration()
        settings.outputURL = destination
        settings.outputFileType = .mp4
        settings.videoCodecType = .h264
        let movie = SCRecordingOutput(configuration: settings, delegate: self)
        let capture = SCStream(filter: filter, configuration: config, delegate: self)
        stream = capture
        output = movie
        do {
            try capture.addRecordingOutput(movie)
            try await capture.startCapture()
            if state == .finished { try? await capture.stopCapture() }
        } catch {
            finish(.failure(error))
        }
    }

    func stop() {
        switch state {
        case .idle, .picking:
            finish(.failure(CancellationError()))
        case .starting, .recording:
            state = .finishing
            allowFileToFinish()
            Task {
                do { try await stream?.stopCapture() }
                catch { allowFileToFinish(error) }
            }
        default:
            return
        }
    }

    private func allowFileToFinish(_ error: (any Error)? = nil) {
        guard state != .finished else { return }
        timeout?.cancel()
        timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(12)) } catch { return }
            self?.finish(.failure(error ?? CaptureError("The recording did not finish. Check the local recording folder.")))
        }
    }

    private func finish(_ result: Result<URL, any Error>) {
        guard state != .finished else { return }
        state = .finished
        timeout?.cancel()
        let picker = SCContentSharingPicker.shared
        picker.remove(self)
        picker.isActive = false
        let capture = stream
        stream = nil
        output = nil
        if case .failure = result, let capture { Task { try? await capture.stopCapture() } }
        onFinished?(result)
        onFinished = nil
        onStarted = nil
    }
}

extension ScreenCapture: SCContentSharingPickerObserver, SCRecordingOutputDelegate, SCStreamDelegate {
    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        Task { @MainActor in
            if state == .picking { finish(.failure(CancellationError())) }
        }
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker,
                                          didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        Task { @MainActor in await begin(filter) }
    }

    nonisolated func contentSharingPickerStartDidFailWithError(_ error: any Error) {
        Task { @MainActor in
            if state == .picking { finish(.failure(error)) }
        }
    }

    nonisolated func recordingOutputDidStartRecording(_ recordingOutput: SCRecordingOutput) {
        Task { @MainActor in
            guard state == .starting else { return }
            state = .recording
            onStarted?()
        }
    }

    nonisolated func recordingOutputDidFinishRecording(_ recordingOutput: SCRecordingOutput) {
        Task { @MainActor in
            guard let destination else { return }
            finish(.success(destination))
        }
    }

    nonisolated func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: any Error) {
        Task { @MainActor in finish(.failure(error)) }
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: any Error) {
        // Ending sharing from Control Center can race the file writer's final delegate callback.
        Task { @MainActor in allowFileToFinish(error) }
    }
}
