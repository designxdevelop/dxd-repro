import Foundation

enum Source: String, CaseIterable, Identifiable {
    case display, simulator, iphone, android
    var id: String { rawValue }
    var symbol: String {
        switch self {
        case .display: "macwindow.on.rectangle"
        case .simulator: "iphone.and.arrow.forward.inward"
        case .iphone: "iphone.gen3"
        case .android: "cable.connector"
        }
    }
    var title: String {
        switch self {
        case .display: "Screen or window"
        case .simulator: "Simulator or emulator"
        case .iphone: "iPhone or iPad via USB"
        case .android: "Android via USB"
        }
    }
    var help: String {
        switch self {
        case .display: "Choose a screen, app or window in the Mac picker."
        case .simulator: "Open your simulator or emulator, then choose its window."
        case .iphone: "Unlock your device, connect it by cable and trust this Mac."
        case .android: "Connect one phone with USB debugging authorized on this Mac."
        }
    }
    var isUSB: Bool { self == .iphone || self == .android }
}

struct CaptureError: LocalizedError {
    let errorDescription: String?
    init(_ detail: String) { errorDescription = detail }
}

@MainActor
protocol Capturing: AnyObject {
    // The destination is a fresh .mp4 file URL inside a private per-take folder.
    // Session events are delivered on the main actor, once each, in order.
    var onStarted: (() -> Void)? { get set }
    var onFinished: ((Result<URL, Error>) -> Void)? { get set }
    func start(to destination: URL, microphone: Bool) async throws
    func stop()
}

