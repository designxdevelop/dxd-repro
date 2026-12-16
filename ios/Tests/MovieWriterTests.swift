import AVFoundation
import Testing
@testable import ReproCore

// A synthetic product demo checked into the web project. Exercise real H.264
// encoding and the optional PCM narration path without a device or microphone.
@Test(arguments: [true, false])
func writesPlayableMP4FromScreenAndOptionalMic(narration: Bool) async throws {
    let source = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().appending(path: "public/example.mp4")
    let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let library = try Library(root: dir)
    let take = try library.begin()
    let asset = AVURLAsset(url: source)
    let screenTracks = try await asset.loadTracks(withMediaType: .video)
    let soundTracks = try await asset.loadTracks(withMediaType: .audio)
    let screen = AVAssetReaderTrackOutput(track: try #require(screenTracks.first), outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
    ])
    let mic = AVAssetReaderTrackOutput(track: try #require(soundTracks.first), outputSettings: [
        AVFormatIDKey: kAudioFormatLinearPCM,
        AVLinearPCMBitDepthKey: 16,
        AVLinearPCMIsFloatKey: false,
        AVLinearPCMIsBigEndianKey: false,
        AVLinearPCMIsNonInterleaved: false,
    ])
    let reader = try AVAssetReader(asset: asset)
    reader.add(screen)
    if narration { reader.add(mic) }
    try #require(reader.startReading())
    defer { reader.cancelReading() }
    let first = try #require(screen.copyNextSampleBuffer())
    let writer = try MovieWriter(url: take.video, firstFrame: first, orientation: .up)
    try writer.append(first, microphone: false)
    var nextAudio = narration ? mic.copyNextSampleBuffer() : nil
    for _ in 0..<30 {
        try await Task.sleep(for: .milliseconds(8))
        guard let frame = screen.copyNextSampleBuffer() else { break }
        // AVAssetReader may coalesce multiple packets into one PCM buffer.
        while let sample = nextAudio, sample.presentationTimeStamp < frame.presentationTimeStamp {
            try writer.append(sample, microphone: true)
            nextAudio = mic.copyNextSampleBuffer()
        }
        try writer.append(frame, microphone: false)
    }
    #expect(writer.hasMicrophone == narration)
    let seconds = try writer.finish()
    #expect(seconds > 0.5)
    let clip = try library.publish(take, seconds: seconds)
    let output = AVURLAsset(url: library.video(clip.id))
    let playable = try await output.load(.isPlayable)
    let duration = try await output.load(.duration).seconds
    let videos = try await output.loadTracks(withMediaType: .video)
    let audio = try await output.loadTracks(withMediaType: .audio)
    #expect(playable)
    #expect(duration > 0.5 && duration < 2)
    #expect(videos.count == 1)
    #expect(audio.count == (narration ? 1 : 0))
}
