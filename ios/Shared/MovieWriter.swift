import AVFoundation
import ImageIO

// ReplayKit delivers one sample at a time on its private serial queue. Never
// retain a frame or queue extra work behind a busy video encoder.
final class MovieWriter {
    private let writer: AVAssetWriter
    private let screen: AVAssetWriterInput
    private let mic: AVAssetWriterInput
    private let start: CMTime
    private var lastVideo: CMTime?
    private var lastAudio: CMTime?
    private(set) var seconds = 0.0
    var hasMicrophone: Bool { lastAudio != nil }

    init(url: URL, firstFrame: CMSampleBuffer, orientation: CGImagePropertyOrientation) throws {
        guard let image = firstFrame.imageBuffer else { throw ReproError("No screen frames were received.") }
        let sourceW = CVPixelBufferGetWidth(image)
        let sourceH = CVPixelBufferGetHeight(image)
        let scale = min(1.0, 1920.0 / Double(max(sourceW, sourceH)))
        let width = max(2, Int(Double(sourceW) * scale) / 2 * 2)
        let height = max(2, Int(Double(sourceH) * scale) / 2 * 2)
        start = firstFrame.presentationTimeStamp
        writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        screen = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
            AVVideoScalingModeKey: AVVideoScalingModeResizeAspect,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: 4_000_000, AVVideoExpectedSourceFrameRateKey: 30,
                AVVideoMaxKeyFrameIntervalKey: 60, AVVideoAllowFrameReorderingKey: false,
            ],
        ])
        switch orientation {
        case .right, .rightMirrored:
            screen.transform = CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: CGFloat(height), ty: 0)
        case .left, .leftMirrored:
            screen.transform = CGAffineTransform(a: 0, b: -1, c: 1, d: 0, tx: 0, ty: CGFloat(width))
        case .down, .downMirrored:
            screen.transform = CGAffineTransform(a: -1, b: 0, c: 0, d: -1, tx: CGFloat(width), ty: CGFloat(height))
        default: break
        }
        mic = AVAssetWriterInput(mediaType: .audio, outputSettings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 44_100,
            AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 96_000,
        ])
        for input in [screen, mic] {
            input.expectsMediaDataInRealTime = true
            guard writer.canAdd(input) else { throw ReproError("Couldn’t configure screen recording.") }
            writer.add(input)
        }
        guard writer.startWriting() else { throw ReproError("Couldn’t start the recording. Check available storage.") }
        writer.startSession(atSourceTime: start)
    }

    func append(_ sample: CMSampleBuffer, microphone: Bool) throws {
        guard writer.status == .writing else { throw ReproError("Recording stopped. Check available storage.") }
        let time = sample.presentationTimeStamp
        guard sample.isValid, sample.dataReadiness == .ready, time.isNumeric, time >= start else { return }
        let input = microphone ? mic : screen
        if let last = microphone ? lastAudio : lastVideo {
            guard time > last, microphone || (time - last).seconds >= 0.032 else { return }
        }
        guard input.isReadyForMoreMediaData else { return }
        guard input.append(sample) else { throw ReproError("An audio or video sample could not be recorded.") }
        if microphone { lastAudio = time } else { lastVideo = time }
        let length = sample.duration.isNumeric ? sample.duration.seconds : 0
        seconds = max(seconds, (time - start).seconds + max(0, length))
    }

    func finish() throws -> Double {
        guard writer.status == .writing, lastVideo != nil else { throw ReproError("No video was captured.") }
        screen.markAsFinished()
        mic.markAsFinished()
        // broadcastFinished() has no asynchronous completion hook. The extension
        // can be terminated as soon as it returns. Bound the wait on this
        // synchronous ReplayKit worker, never on the app's main thread.
        let finished = DispatchSemaphore(value: 0)
        writer.finishWriting { finished.signal() }
        guard finished.wait(timeout: .now() + 6) == .success, writer.status == .completed else {
            throw ReproError("Couldn’t finish writing the recording.")
        }
        return max(1.0 / 30, seconds)
    }

    func cancel() {
        if writer.status == .writing { writer.cancelWriting() }
    }
}
