import AVFoundation

enum USBMovie {
    // Copy only screen video and, when explicitly requested, our Mac narration.
    // This also discards audio carried inside an iOS muxed input.
    static func write(screen: URL, narration: URL?, delay: Double, to destination: URL) async throws {
        let composition = AVMutableComposition()
        let source = AVURLAsset(url: screen)
        guard let video = try await source.loadTracks(withMediaType: .video).first,
              let target = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid)
        else { throw CaptureError("The phone did not send any video. Keep it unlocked and try again.") }
        let range = try await video.load(.timeRange)
        guard range.duration.isNumeric, range.duration > .zero else {
            throw CaptureError("The USB recording is empty. Keep your phone unlocked and try again.")
        }
        target.preferredTransform = try await video.load(.preferredTransform)
        try target.insertTimeRange(range, of: video, at: .zero)

        if let narration {
            let mic = AVURLAsset(url: narration)
            guard let voice = try await mic.loadTracks(withMediaType: .audio).first,
                  let audio = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
            else { throw CaptureError("The Mac microphone did not record any narration.") }
            let voiceRange = try await voice.load(.timeRange)
            let offset = CMTime(seconds: max(0, delay), preferredTimescale: 48_000)
            let length = min(range.duration - offset, voiceRange.duration)
            guard length.isNumeric, length > .zero else { throw CaptureError("The recording was too short for narration.") }
            try audio.insertTimeRange(CMTimeRange(start: voiceRange.start, duration: length), of: voice, at: offset)
        }

        guard let export = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetPassthrough) else {
            throw CaptureError("The Mac could not prepare this phone recording.")
        }
        try await export.export(to: destination, as: .mp4)
    }
}
