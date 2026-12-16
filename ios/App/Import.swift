import AVFoundation
import CoreTransferable
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

private struct PickedMovie: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { file in
            let size = try file.file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            try Limits.check(size: size, seconds: 1)
            let copy = FileManager.default.temporaryDirectory
                .appending(path: UUID().uuidString).appendingPathExtension(file.file.pathExtension)
            try FileManager.default.copyItem(at: file.file, to: copy)
            return PickedMovie(url: copy)
        }
    }
}

enum MovieImport {
    static func save(_ item: PhotosPickerItem, in library: Library) async throws -> Clip {
        guard let source = try await item.loadTransferable(type: PickedMovie.self) else {
            throw ReproError("Choose a video from Photos.")
        }
        defer { try? FileManager.default.removeItem(at: source.url) }
        let asset = AVURLAsset(url: source.url)
        let seconds = try await asset.load(.duration).seconds
        try Limits.check(size: try source.url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0, seconds: seconds)
        guard try await asset.load(.isPlayable), try await !asset.loadTracks(withMediaType: .video).isEmpty else {
            throw ReproError("This video can’t be opened on your iPhone.")
        }
        let take = try library.begin(imported: true)
        do {
            for preset in [AVAssetExportPresetPassthrough, AVAssetExportPresetHighestQuality] {
                try Task.checkCancellation()
                guard let session = AVAssetExportSession(asset: asset, presetName: preset),
                      session.supportedFileTypes.contains(.mp4) else { continue }
                session.metadata = []
                session.fileLengthLimit = Int64(Limits.bytes)
                do {
                    try await session.export(to: take.video, as: .mp4)
                    let duration = try await AVURLAsset(url: take.video).load(.duration).seconds
                    guard duration + 0.2 >= seconds else { throw ReproError("This video is too large to export as MP4.") }
                    return try library.publish(take, seconds: duration)
                } catch {
                    try? FileManager.default.removeItem(at: take.video)
                    if preset == AVAssetExportPresetHighestQuality { throw error }
                }
            }
            throw ReproError("Choose a video that can be exported as MP4.")
        } catch {
            library.abandon(take)
            throw error
        }
    }
}
