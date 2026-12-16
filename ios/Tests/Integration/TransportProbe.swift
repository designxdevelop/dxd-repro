import Foundation

// Compiled with the same transport and models as the app. This executable
// receives only the loopback URL and a synthetic certificate fingerprint.
@main
struct TransportProbe {
    static func main() async throws {
        let args = CommandLine.arguments
        guard args.count == 4, let origin = URL(string: args[1]), origin.host == "127.0.0.1" else {
            throw ReproError("Expected the HTTPS loopback test runner.")
        }
        let encoded = origin.absoluteString.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
        func link(_ character: String, pin: String?) throws -> PairLink {
            let code = "pc_" + String(repeating: character, count: 43)
            return try PairLink("repro://pair?v=1&origin=" + encoded + "&code=" + code + (pin.map { "&pin=" + $0 } ?? ""))
        }

        for rejected in [
            try link("X", pin: nil),                      // Self-signed without explicit pin.
            try link("Y", pin: String(repeating: "0", count: 64)),
            try link("R", pin: args[2]),                  // Valid TLS, redirect forbidden.
            try link("L", pin: args[2]),                  // Oversized body without a Content-Length.
        ] {
            do {
                _ = try await CaptureAPI.pair(rejected)
                throw Failure.acceptedInvalidRequest
            } catch is ReproError {}
        }
        let paired = try await CaptureAPI.pair(link("A", pin: args[2]))
        guard paired.target.project == "Vinyl", paired.target.destination == .codex,
              !paired.target.apply, paired.target.astra else { throw Failure.wrongTarget }
        let clip = Clip(id: UUID(), created: Date(),
                        info: ClipInfo(title: "Cart", notes: "Two copies 🛒", markers: [Marker(atMs: 4600, text: "Tap +")]),
                        durationMs: 12000)
        let video = URL(fileURLWithPath: args[3])
        for _ in 0..<2 { try await CaptureAPI.upload(clip, video: video, to: paired) { _ in } }
        do {
            try await CaptureAPI.upload(clip, video: video, to: paired) { _ in }
            throw Failure.acceptedInvalidRequest
        } catch is ReproError {}
    }

    enum Failure: Error { case acceptedInvalidRequest, wrongTarget }
}
