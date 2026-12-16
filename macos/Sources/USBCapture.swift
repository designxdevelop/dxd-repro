import AVFoundation

enum USBEvent: Sendable {
    case started(TimeInterval)
    case complete
    case failed(String)
}

@MainActor
final class USBCapture: NSObject, Capturing, AVAudioRecorderDelegate {
    var onStarted: (() -> Void)?
    var onFinished: ((Result<URL, any Error>) -> Void)?

    private enum State { case idle, preparing, recording, stopping, exporting, finished }
    private var state = State.idle
    private let source: Source
    private let tools: AndroidUSB.Tools?
    private var apple: AppleUSB?
    private var android: AndroidUSB?
    private var mic: AVAudioRecorder?
    private var delay: TimeInterval = 0
    private var screen: URL?
    private var destination: URL?
    private var timeout: Task<Void, Never>?
    private var opening: Task<Void, any Error>?
    private var export: Task<Void, Never>?

    init(source: Source) {
        self.source = source
        tools = source == .android ? AndroidUSB.Tools.installed() : nil
    }

    init(androidTools: AndroidUSB.Tools) {
        source = .android
        tools = androidTools
    }

    static func availableAndroidTool() -> Bool { AndroidUSB.Tools.installed() != nil }

    var recordedBytes: Int {
        [screen, mic?.url].compactMap { $0 }.reduce(0) { size, file in
            size + ((try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        }
    }

    func start(to destination: URL, microphone: Bool) async throws {
        guard state == .idle else { throw CaptureError("This session has already started.") }
        guard source.isUSB else { throw CaptureError("Choose a USB phone to start this recording.") }
        state = .preparing
        self.destination = destination
        let folder = destination.deletingLastPathComponent()
        let screen = folder.appending(path: source == .iphone ? "Screen.mov" : "Screen.mp4")
        self.screen = screen
        do {
            var selection: AppleUSB.Phone?
            if source == .iphone {
                guard await AVCaptureDevice.requestAccess(for: .video) else {
                    throw CaptureError("Allow Repro in System Settings → Privacy & Security → Camera to record an iPhone screen.")
                }
                guard state == .preparing else { return }
                let input = AppleUSB()
                apple = input
                let phones = try await input.discover()
                guard state == .preparing else { return }
                selection = try AppleUSB.choose(phones)
            } else if tools == nil {
                throw CaptureError("Install scrcpy and Android platform tools, or choose a mirrored window.")
            }
            guard state == .preparing else { return }
            try Task.checkCancellation()
            if microphone {
                let recorder = try AVAudioRecorder(url: folder.appending(path: "Narration.m4a"), settings: [
                    AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48_000,
                    AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 96_000,
                ])
                recorder.delegate = self
                guard recorder.prepareToRecord() else { throw CaptureError("Check the Mac microphone input and try again.") }
                mic = recorder
            }
            deadline(seconds: 20, message: "The phone did not start streaming. Unlock it and check the USB connection.")
            if let apple, let selection {
                // stop() can arrive while AVFoundation is starting the session off the main actor.
                let start = Task { [weak self] in
                    try await apple.start(selection, to: screen) { [weak self] event in
                        Task { @MainActor in self?.handle(event) }
                    }
                }
                opening = start
                defer { opening = nil }
                try await start.value
            } else if let tools {
                let input = AndroidUSB()
                android = input
                try input.start(to: screen, tools: tools) { [weak self] event in self?.handle(event) }
            }
        } catch {
            guard state == .preparing else { return }
            cleanup()
            throw error
        }
    }

    func stop() {
        switch state {
        case .idle, .preparing:
            finish(.failure(CancellationError()))
        case .recording:
            state = .stopping
            mic?.stop()
            deadline(seconds: 12, message: "Phone recording did not finish. Check your local recording folder.")
            if let apple { Task { await apple.stop() } }
            android?.stop()
        default:
            break
        }
    }

    private func handle(_ event: USBEvent) {
        guard state != .finished, state != .exporting else { return }
        switch event {
        case .started(let start):
            guard state == .preparing else { return }
            timeout?.cancel()
            if let mic {
                guard mic.record() else { return finish(.failure(CaptureError("The Mac microphone could not start."))) }
                delay = max(0, ProcessInfo.processInfo.systemUptime - start - mic.currentTime)
            }
            state = .recording
            onStarted?()
        case .failed(let detail):
            finish(.failure(CaptureError(detail)))
        case .complete:
            guard state == .stopping, let screen, let destination else {
                return finish(.failure(CaptureError("The phone stopped streaming before you stopped recording.")))
            }
            state = .exporting
            deadline(seconds: 120, message: "Saving the phone recording timed out. Check the local recording folder.")
            let voice = mic?.url
            export = Task {
                await apple?.close()
                apple = nil
                do {
                    try Task.checkCancellation()
                    try await USBMovie.write(screen: screen, narration: voice, delay: delay, to: destination)
                    try Task.checkCancellation()
                    try? FileManager.default.removeItem(at: screen)
                    if let voice { try? FileManager.default.removeItem(at: voice) }
                    export = nil
                    finish(.success(destination))
                } catch {
                    export = nil
                    finish(.failure(CaptureError("Could not save this phone recording. Check the local recording folder.")))
                }
            }
        }
    }

    private func deadline(seconds: Int, message: String) {
        timeout?.cancel()
        timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            self?.finish(.failure(CaptureError(message)))
        }
    }

    private func cleanup() {
        state = .finished
        timeout?.cancel()
        opening?.cancel()
        export?.cancel()
        export = nil
        mic?.delegate = nil
        mic?.stop()
        mic = nil
        if let apple { Task { await apple.close() } }
        apple = nil
        android?.abandon()
        android = nil
    }

    private func finish(_ result: Result<URL, any Error>) {
        guard state != .finished else { return }
        cleanup()
        let done = onFinished
        onFinished = nil
        onStarted = nil
        done?(result)
    }

    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        Task { @MainActor in
            if !flag || state == .recording { handle(.failed("The microphone disconnected. Check the Mac audio input.")) }
        }
    }

    nonisolated func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: (any Error)?) {
        Task { @MainActor in handle(.failed("The Mac could not record microphone audio. Check the input and storage.")) }
    }
}
