import AVFoundation
import ReplayKit
import SwiftUI

@MainActor
protocol DisplaySession: AnyObject {
    func present()
    func stop()
}

// Keep the OS-owned control accessible. No synthetic taps or access to the
// private buttons inside RPSystemBroadcastPickerView.
@available(iOS, introduced: 18, deprecated: 27)
struct BroadcastPicker: UIViewRepresentable {
    func makeUIView(context: Context) -> RPSystemBroadcastPickerView {
        let picker = RPSystemBroadcastPickerView()
        picker.preferredExtension = Bundle.main.object(forInfoDictionaryKey: "ReproBroadcastID") as? String
        picker.showsMicrophoneButton = true
        picker.tintColor = .black
        picker.overrideUserInterfaceStyle = .light
        return picker
    }

    func updateUIView(_ view: RPSystemBroadcastPickerView, context: Context) {}
}

#if canImport(ScreenCaptureKit)
@preconcurrency import ScreenCaptureKit

@available(iOS 27, *)
@MainActor
final class DisplayCapture: NSObject, DisplaySession, SCContentSharingPickerObserver, SCStreamDelegate,
                            SCRecordingOutputDelegate, SCStreamOutput {
    private weak var model: LibraryModel?
    private let library: Library
    private let picker = SCContentSharingPicker.shared
    private var stream: SCStream?
    private var output: SCRecordingOutput?
    private var take: Take?
    private var monitor: Task<Void, Never>?
    private var stopping = false
    private var reachedLimit = false
    private var interrupted = false
    private var audioActive = false

    init(_ model: LibraryModel, library: Library) {
        self.model = model
        self.library = library
    }

    func present() {
        if !picker.isAvailable {
            model?.problem = "Screen capture is unavailable here. Try a physical iPhone or iPad or import a video from Photos."
            return
        }
        guard stream == nil, model?.openingPicker == false else { return }
        var config = SCContentSharingPickerConfiguration()
        config.showsMicrophoneControl = true
        picker.defaultConfiguration = config
        picker.add(self)
        picker.isActive = true
        model?.openingPicker = true
        picker.present()
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        Task { @MainActor in if self.stream == nil { self.reset() } }
    }

    nonisolated func contentSharingPickerStartDidFailWithError(_ error: any Error) {
        Task { @MainActor in self.fail("The recording picker couldn’t open. Try again on your device.") }
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter,
                                          for stream: SCStream?) {
        Task { @MainActor in await self.start(filter) }
    }

    private func start(_ filter: SCContentFilter) async {
        guard stream == nil, model?.openingPicker == true else { return }
        do {
            let take = try library.begin()
            self.take = take
            if filter.isMicrophoneEnabled {
                let session = AVAudioSession.sharedInstance()
                try session.setCategory(.playAndRecord, options: [.mixWithOthers, .defaultToSpeaker])
                try session.setActive(true)
                audioActive = true
            }
            let configuration = SCStreamConfiguration()
            configuration.capturesAudio = false
            let capture = SCStream(filter: filter, configuration: configuration, delegate: self)
            stream = capture
            let outputs = DispatchQueue(label: "Repro.ScreenCapture", qos: .userInitiated)
            try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: outputs)
            if filter.isMicrophoneEnabled {
                // iOS routes the mic through the system picker. The sample tap
                // keeps the chosen input active while the MP4 output encodes.
                try capture.addStreamOutput(self, type: .microphone, sampleHandlerQueue: outputs)
            }
            let config = SCRecordingOutputConfiguration()
            config.outputURL = take.video
            config.videoCodecType = .h264
            config.outputFileType = .mp4
            let recording = SCRecordingOutput(configuration: config, delegate: self)
            output = recording
            try capture.addRecordingOutput(recording)
            try await capture.startCapture()
            guard stream === capture else { return }
            model?.openingPicker = false
            model?.live = LiveStatus(started: Date(), updated: Date(), hasMicrophone: filter.isMicrophoneEnabled)
            monitor = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(1))
                    guard let self, !Task.isCancelled, !self.stopping, let output = self.output else { return }
                    if output.recordedDuration.seconds >= Double(Limits.seconds - 3) ||
                       output.recordedFileSize >= Limits.bytes - 24_000_000 {
                        self.reachedLimit = true
                        self.stop()
                        return
                    }
                }
            }
        } catch {
            fail("Couldn’t begin recording. Check microphone access and available storage.")
        }
    }

    nonisolated func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
                            of type: SCStreamOutputType) {
        // SCRecordingOutput writes and synchronizes the selected audio track.
    }

    func stop() {
        guard let stream, !stopping else { return }
        waitForFile()
        Task {
            do { try await stream.stopCapture() }
            catch {
                if self.stream === stream, !stream.isCapturing { return }
                if self.stream === stream { self.fail("Couldn’t stop screen sharing. Use the system recording indicator.") }
            }
        }
    }

    private func waitForFile() {
        guard !stopping else { return }
        stopping = true
        model?.finishing = true
        monitor?.cancel()
        monitor = Task { [weak self] in
            try? await Task.sleep(for: .seconds(15))
            if !Task.isCancelled { self?.fail("The recording didn’t finish. Check your available storage.") }
        }
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: any Error) {
        let userStopped = (error as? SCStreamError)?.code == .userStopped
        Task { @MainActor in
            // A person can also stop with the system indicator while another
            // app is open. The file is readable only after didFinishRecording.
            guard self.stream === stream else { return }
            if !self.stopping && !userStopped { self.interrupted = true }
            self.waitForFile()
        }
    }

    nonisolated func recordingOutputDidFinishRecording(_ recordingOutput: SCRecordingOutput) {
        Task { @MainActor in
            guard self.output === recordingOutput, let take = self.take else { return }
            self.monitor?.cancel()
            do {
                let duration = try await AVURLAsset(url: take.video).load(.duration)
                guard self.output === recordingOutput else { return }
                try self.library.publish(take, seconds: duration.seconds, allowAuto: !self.reachedLimit && !self.interrupted)
                if self.reachedLimit { self.model?.problem = "Recording limit reached. Your clip was saved locally." }
                if self.interrupted { self.model?.problem = "Recording was interrupted. Review the local clip before sending." }
                self.reset()
                self.model?.refresh()
            } catch { self.fail("Couldn’t save this recording. Check storage and keep clips below 30 minutes and 1 GiB.") }
        }
    }

    nonisolated func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: any Error) {
        Task { @MainActor in
            if self.output === recordingOutput { self.fail("Couldn’t save the recording. Check available storage.") }
        }
    }

    private func fail(_ message: String) {
        if let take { library.abandon(take) }
        model?.problem = message
        reset()
    }

    private func reset() {
        monitor?.cancel()
        monitor = nil
        picker.remove(self)
        picker.isActive = false
        if let stream, stream.isCapturing { Task { try? await stream.stopCapture() } }
        if audioActive { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
        audioActive = false
        stopping = false
        reachedLimit = false
        interrupted = false
        stream = nil
        output = nil
        take = nil
        model?.openingPicker = false
        model?.finishing = false
        model?.live = nil
    }
}
#endif
