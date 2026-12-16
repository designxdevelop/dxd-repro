import AppKit
import AVFoundation
import CoreMediaIO

/// Isolates blocking AVFoundation session start and stop from the menu bar.
actor AppleUSB {
    struct Phone: Sendable {
        let id: String
        let name: String
    }

    private var session: AVCaptureSession?
    private var movie: AVCaptureMovieFileOutput?
    private var delegate: MovieDelegate?
    private var observers: [NSObjectProtocol] = []
    private var closed = false

    static func isScreen(model: String, external: Bool, muxed: Bool, continuity: Bool) -> Bool {
        external && muxed && !continuity && ["iOS Device", "iPadOS Device"].contains(model)
    }

    private func screens() -> [AVCaptureDevice] {
        let discovery = AVCaptureDevice.DiscoverySession(deviceTypes: [.external], mediaType: .muxed, position: .unspecified)
        return discovery.devices.filter {
            $0.isConnected && !$0.isSuspended && Self.isScreen(
                model: $0.modelID, external: $0.deviceType == .external,
                muxed: $0.hasMediaType(.muxed), continuity: $0.isContinuityCamera)
        }
    }

    private func enableWiredScreens() throws {
        let system = CMIOObjectID(kCMIOObjectSystemObject)
        var address = CMIOObjectPropertyAddress(
            mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
            mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
            mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
        var allowed: UInt32 = 1
        guard CMIOObjectSetPropertyData(system, &address, 0, nil, 4, &allowed) == noErr else {
            throw CaptureError("macOS could not enable wired iPhone screens. Try capturing a mirrored window.")
        }

        // This property is per process. Keep wireless discovery off even if another component enabled it.
        address.mSelector = CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowWirelessScreenCaptureDevices)
        if CMIOObjectHasProperty(system, &address) {
            var current: UInt32 = 0
            var used: UInt32 = 0
            let status = CMIOObjectGetPropertyData(system, &address, 0, nil, 4, &used, &current)
            allowed = 0
            if status != noErr || (current != 0 && CMIOObjectSetPropertyData(system, &address, 0, nil, 4, &allowed) != noErr) {
                throw CaptureError("Could not limit screen capture to a wired device.")
            }
        }

        // Ask CoreMediaIO to refresh its device list before constructing the AVFoundation discovery session.
        address.mSelector = CMIOObjectPropertySelector(kCMIOHardwarePropertyDevices)
        var length: UInt32 = 0
        if CMIOObjectGetPropertyDataSize(system, &address, 0, nil, &length) == noErr, length > 0 {
            var list = Data(count: Int(length))
            var used: UInt32 = 0
            list.withUnsafeMutableBytes {
                guard let bytes = $0.baseAddress else { return }
                _ = CMIOObjectGetPropertyData(system, &address, 0, nil, length, &used, bytes)
            }
        }
    }

    func discover() async throws -> [Phone] {
        guard !closed else { throw CancellationError() }
        try enableWiredScreens()
        // The bridge can take several seconds to publish a newly trusted screen.
        var previous: Set<String> = []
        for _ in 0..<24 {
            try Task.checkCancellation()
            guard !closed else { throw CancellationError() }
            let phones = screens().map { Phone(id: $0.uniqueID, name: $0.localizedName) }
            let ids = Set(phones.map(\.id))
            if !ids.isEmpty, ids == previous { return phones }
            previous = ids
            try await Task.sleep(for: .milliseconds(300))
        }
        throw CaptureError("Unlock your iPhone or iPad, connect it by cable and trust this Mac. You can also capture a mirrored window.")
    }

    @MainActor
    static func choose(_ phones: [Phone]) throws -> Phone {
        guard let first = phones.first else { throw CaptureError("No iPhone or iPad is connected.") }
        guard phones.count > 1 else { return first }
        let alert = NSAlert()
        alert.messageText = "Which screen should Repro record?"
        let menu = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 300, height: 26), pullsDown: false)
        for phone in phones {
            menu.addItem(withTitle: "\(phone.name) (…\(phone.id.suffix(6)))")
        }
        alert.accessoryView = menu
        alert.addButton(withTitle: "Record")
        alert.addButton(withTitle: "Cancel")
        NSApp.activate()
        guard alert.runModal() == .alertFirstButtonReturn, phones.indices.contains(menu.indexOfSelectedItem) else {
            throw CancellationError()
        }
        return phones[menu.indexOfSelectedItem]
    }

    func start(_ phone: Phone, to url: URL, report: @escaping @Sendable (USBEvent) -> Void) throws {
        try Task.checkCancellation()
        guard !closed else { throw CancellationError() }
        guard let device = screens().first(where: { $0.uniqueID == phone.id }) else {
            throw CaptureError("The selected iPhone or iPad is no longer connected.")
        }
        let session = AVCaptureSession()
        let input = try AVCaptureDeviceInput(device: device)
        let movie = AVCaptureMovieFileOutput()
        movie.maxRecordedDuration = CMTime(seconds: 1800, preferredTimescale: 600)
        movie.maxRecordedFileSize = 1_047_000_000
        guard session.canAddInput(input) else { throw CaptureError("The iPhone screen is already in use.") }
        session.addInput(input)
        guard session.canAddOutput(movie) else { throw CaptureError("macOS could not record this iPhone screen.") }
        session.addOutput(movie)
        movie.connection(with: .audio)?.isEnabled = false
        guard movie.connection(with: .video) != nil || movie.connection(with: .muxed) != nil else {
            throw CaptureError("This device did not provide a screen. Try choosing its mirrored window.")
        }
        let delegate = MovieDelegate(report: report)
        self.delegate = delegate
        self.session = session
        self.movie = movie
        let notifications = NotificationCenter.default
        observers = [
            notifications.addObserver(forName: AVCaptureDevice.wasDisconnectedNotification, object: device, queue: nil) { _ in
                report(.failed("The iPhone or iPad disconnected. Check the USB cable and try again."))
            },
            notifications.addObserver(forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: nil) { _ in
                report(.failed("The iPhone screen stopped streaming. Unlock your device and check the USB connection."))
            },
        ]
        try Task.checkCancellation()
        session.startRunning()
        try Task.checkCancellation()
        guard session.isRunning else { throw CaptureError("Could not start recording this iPhone or iPad.") }
        movie.startRecording(to: url, recordingDelegate: delegate)
    }

    func stop() {
        movie?.stopRecording()
    }

    func close() {
        closed = true
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        if let movie, movie.isRecording { movie.stopRecording() }
        if let session, session.isRunning { session.stopRunning() }
        movie = nil
        session = nil
        delegate = nil
    }
}

private final class MovieDelegate: NSObject, AVCaptureFileOutputRecordingDelegate {
    private let report: @Sendable (USBEvent) -> Void
    init(report: @escaping @Sendable (USBEvent) -> Void) { self.report = report }

    func fileOutput(_ output: AVCaptureFileOutput, didStartRecordingTo fileURL: URL, from connections: [AVCaptureConnection]) {
        report(.started(ProcessInfo.processInfo.systemUptime - max(0, output.recordedDuration.seconds)))
    }

    func fileOutput(_ output: AVCaptureFileOutput, didFinishRecordingTo outputFileURL: URL,
                    from connections: [AVCaptureConnection], error: (any Error)?) {
        if let error, (error as NSError).userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool != true {
            report(.failed("The iPhone recording could not finish. Check the USB connection and available storage."))
        } else {
            report(.complete)
        }
    }
}
