import AVFoundation
import Testing
import VideoToolbox
@testable import Repro

private struct USBFixture {
    let folder: URL
    var screen: URL { folder.appending(path: "Example.mp4") }
    var voice: URL { folder.appending(path: "Example.m4a") }
    var destination: URL { folder.appending(path: "Final.mp4") }

    init() throws {
        folder = FileManager.default.temporaryDirectory.appending(path: "Repro USB test \(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
    }

    func remove() { try? FileManager.default.removeItem(at: folder) }

    func tools(_ commands: String) throws -> AndroidUSB.Tools {
        let script = folder.appending(path: "Fake recorder")
        let body = """
        #!/bin/sh
        set -eu
        for argument in "$@"
        do
            output="$argument"
        done
        \(commands)

        """
        try body.write(to: script, atomically: false, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: script.path)
        return AndroidUSB.Tools(scrcpy: script, adb: folder.appending(path: "No device bridge"))
    }

    // Three generated portrait frames. Never open a physical capture input, even in tests.
    func createVideo() async throws {
        let writer = try AVAssetWriter(outputURL: screen, fileType: .mp4)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 64, AVVideoHeightKey: 96,
            AVVideoEncoderSpecificationKey: [kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder as String: false],
        ])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
        writer.add(input)
        try #require(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        let deadline = ContinuousClock.now + .seconds(8)
        for index in 0..<3 {
            var frame: CVPixelBuffer?
            let result = CVPixelBufferCreate(nil, 64, 96, kCVPixelFormatType_32BGRA, nil, &frame)
            try #require(result == kCVReturnSuccess)
            let pixel = try #require(frame)
            CVPixelBufferLockBaseAddress(pixel, [])
            let base = try #require(CVPixelBufferGetBaseAddress(pixel))
            memset(base, Int32(70 * index), CVPixelBufferGetDataSize(pixel))
            CVPixelBufferUnlockBaseAddress(pixel, [])
            while !input.isReadyForMoreMediaData {
                if let error = writer.error { throw error }
                guard writer.status == .writing, .now < deadline else {
                    throw CaptureError("USB fixture encoder did not become ready.")
                }
                try await Task.sleep(for: .milliseconds(10))
            }
            try #require(adaptor.append(pixel, withPresentationTime: CMTime(value: Int64(index), timescale: 2)))
        }
        writer.endSession(atSourceTime: CMTime(value: 3, timescale: 2))
        input.markAsFinished()
        await writer.finishWriting()
        try #require(writer.status == .completed)
    }

    func createNarration() throws {
        let output = try AVAudioFile(forWriting: voice, settings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: 1,
        ])
        let samples = try #require(AVAudioPCMBuffer(pcmFormat: output.processingFormat, frameCapacity: 48_000))
        samples.frameLength = samples.frameCapacity
        let channel = try #require(samples.floatChannelData)[0]
        for index in 0..<Int(samples.frameLength) {
            channel[index] = 0.1 * sin(Float(index) * 2 * .pi * 220 / 48_000)
        }
        try output.write(from: samples)
    }
}

@MainActor
private func waitForUSB(_ condition: () -> Bool) async throws {
    let limit = ContinuousClock.now + .seconds(8)
    while !condition() {
        guard .now < limit else { throw CaptureError("USB test session timed out.") }
        try await Task.sleep(for: .milliseconds(25))
    }
}

struct USBCaptureTests {
    @Test func onlyAppleScreensQualify() {
        #expect(AppleUSB.isScreen(model: "iOS Device", external: true, muxed: true, continuity: false))
        #expect(!AppleUSB.isScreen(model: "USB webcam", external: true, muxed: true, continuity: false))
        #expect(!AppleUSB.isScreen(model: "iOS Device", external: true, muxed: true, continuity: true))
        #expect(!AppleUSB.isScreen(model: "iOS Device", external: false, muxed: true, continuity: false))
        #expect(!AppleUSB.isScreen(model: "iOS Device", external: true, muxed: false, continuity: false))
    }

    @MainActor
    @Test func usbOnlyArgumentsAndEnvironment() throws {
        let fixture = try USBFixture()
        defer { fixture.remove() }
        let tools = try fixture.tools("exit 1")
        let process = Process()
        AndroidUSB.configure(process, tools: tools, output: fixture.destination)
        let args = try #require(process.arguments)
        #expect(args.prefix(5) == ["--select-usb", "--no-audio", "--no-control", "--no-playback", "--no-window"])
        #expect(args.contains("--time-limit=1800"))
        #expect(args.suffix(2) == ["--record", fixture.destination.path])
        #expect(process.executableURL == tools.scrcpy)
        let env = try #require(process.environment)
        #expect(Set(env.keys) == Set(["PATH", "HOME", "TMPDIR", "ADB"]))
        #expect(env["ADB"] == tools.adb.path)
    }

    @Test func exportsTimedNarrationAndDropsPhoneAudio() async throws {
        let fixture = try USBFixture()
        defer { fixture.remove() }
        try await fixture.createVideo()
        try fixture.createNarration()
        let combined = fixture.folder.appending(path: "With narration.mp4")
        try await USBMovie.write(screen: fixture.screen, narration: fixture.voice, delay: 0.22, to: combined)
        let asset = AVURLAsset(url: combined)
        let audioTracks = try await asset.loadTracks(withMediaType: .audio)
        let audio = try #require(audioTracks.first)
        let start = try await audio.load(.segments).first(where: { !$0.isEmpty })?.timeMapping.target.start
        let seconds = try #require(start?.seconds)
        #expect(abs(seconds - 0.22) < 0.05)
        try await USBMovie.write(screen: combined, narration: nil, delay: 0, to: fixture.destination)
        let silent = AVURLAsset(url: fixture.destination)
        let voices = try await silent.loadTracks(withMediaType: .audio)
        let videos = try await silent.loadTracks(withMediaType: .video)
        #expect(voices.isEmpty)
        let portrait = try #require(videos.first)
        let size = try await portrait.load(.naturalSize)
        #expect(size == CGSize(width: 64, height: 96))
        let duration = try await silent.load(.duration)
        #expect(abs(duration.seconds - 1.5) < 0.1)
    }

    @MainActor
    @Test func androidStopsOnceAndFinalizesAfterInterrupt() async throws {
        let fixture = try USBFixture()
        defer { fixture.remove() }
        try await fixture.createVideo()
        let tools = try fixture.tools("""
        trap 'touch stopped; exit 0' INT
        cp Example.mp4 "$output"
        for i in $(seq 1 400)
        do
            sleep 0.05
        done
        exit 1
        """)
        let capture = USBCapture(androidTools: tools)
        var events: [String] = []
        var result: Result<URL, any Error>?
        capture.onStarted = { events.append("start") }
        capture.onFinished = { events.append("finish"); result = $0 }
        try await capture.start(to: fixture.destination, microphone: false)
        defer { capture.stop() }
        try await waitForUSB { !events.isEmpty }
        #expect(capture.recordedBytes > 0)
        capture.stop()
        capture.stop()
        try await waitForUSB { result != nil }
        let saved = try #require(result).get()
        #expect(saved == fixture.destination)
        #expect(events == ["start", "finish"])
        #expect(FileManager.default.fileExists(atPath: fixture.folder.appending(path: "stopped").path))
        #expect(!FileManager.default.fileExists(atPath: fixture.folder.appending(path: "Screen.mp4").path))
        let video = try await AVURLAsset(url: saved).loadTracks(withMediaType: .video)
        #expect(video.count == 1)
    }

    @MainActor
    @Test func unexpectedDisconnectNeverPublishesAPartialMovie() async throws {
        let fixture = try USBFixture()
        defer { fixture.remove() }
        let capture = USBCapture(androidTools: try fixture.tools("""
        echo partial > "$output"
        for i in $(seq 1 400)
        do
            [ ! -e disconnect ] || break
            sleep 0.025
        done
        exit 2
        """))
        var events: [String] = []
        capture.onStarted = { events.append("start") }
        capture.onFinished = { result in
            switch result {
            case .failure: events.append("failure")
            case .success: Issue.record("An interrupted recording was exported.")
            }
        }
        try await capture.start(to: fixture.destination, microphone: false)
        // Never let the simulated disconnect race a busy main actor before
        // the test has exercised the recording state.
        try await waitForUSB { events.contains("start") }
        try Data().write(to: fixture.folder.appending(path: "disconnect"))
        try await waitForUSB { events.contains("failure") }
        capture.stop()
        #expect(events == ["start", "failure"])
        #expect(!FileManager.default.fileExists(atPath: fixture.destination.path))
    }

    @MainActor
    @Test func missingToolReportsLaunchFailure() async throws {
        let fixture = try USBFixture()
        defer { fixture.remove() }
        let capture = USBCapture(androidTools: AndroidUSB.Tools(scrcpy: fixture.folder.appending(path: "absent"),
                                                                adb: fixture.folder.appending(path: "absent-adb")))
        capture.onStarted = { Issue.record("Missing tool unexpectedly started") }
        capture.onFinished = { _ in Issue.record("Failure was reported twice") }
        do {
            try await capture.start(to: fixture.destination, microphone: false)
            Issue.record("Missing tool did not fail")
        } catch {
            capture.stop()
        }
    }

    @MainActor
    @Test func emptyOutputNeverBeginsATake() async throws {
        let fixture = try USBFixture()
        defer { fixture.remove() }
        let capture = USBCapture(androidTools: try fixture.tools("""
        touch "$output"
        sleep 0.15
        exit 1
        """))
        var failed = false
        capture.onStarted = { Issue.record("The recorder announced an empty file as ready.") }
        capture.onFinished = { result in
            if case .failure = result { failed = true }
        }
        try await capture.start(to: fixture.destination, microphone: false)
        try await waitForUSB { failed }
        #expect(!FileManager.default.fileExists(atPath: fixture.destination.path))
    }

    @MainActor
    @Test func cancelledBeforeConnectionNeverStarts() async throws {
        let fixture = try USBFixture()
        defer { fixture.remove() }
        let capture = USBCapture(androidTools: try fixture.tools("sleep 0.15\ntouch \"$output\""))
        var cancelled = 0
        capture.onStarted = { Issue.record("Cancelled take started") }
        capture.onFinished = { result in
            if case .failure(let error) = result, error is CancellationError { cancelled += 1 }
        }
        try await capture.start(to: fixture.destination, microphone: false)
        capture.stop()
        capture.stop()
        try await Task.sleep(for: .milliseconds(350))
        #expect(cancelled == 1)
        #expect(!FileManager.default.fileExists(atPath: fixture.destination.path))
    }
}
