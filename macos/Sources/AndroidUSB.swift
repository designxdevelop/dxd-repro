import Foundation

@MainActor
final class AndroidUSB {
    struct Tools {
        let scrcpy: URL
        let adb: URL

        static func installed() -> Tools? {
            let bins = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"]
            #if arch(arm64)
            let arch = "aarch64"
            #else
            let arch = "x86_64"
            #endif
            let local = Outbox.support.appending(path: "Tools/scrcpy-macos-\(arch)-v5.1").path
            let sdk = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Android/sdk/platform-tools").path
            func locate(_ name: String, in paths: [String]) -> URL? {
                paths.map { URL(fileURLWithPath: $0).appendingPathComponent(name) }
                    .first { FileManager.default.isExecutableFile(atPath: $0.path) }
            }
            guard let scrcpy = locate("scrcpy", in: [local] + bins),
                  let adb = locate("adb", in: bins + [sdk, local]) else { return nil }
            return Tools(scrcpy: scrcpy, adb: adb)
        }
    }

    private let process = Process()
    private var pending: Task<Void, Never>?
    private var stopping = false

    // Do not inherit workspace secrets, ANDROID_SERIAL, ADB_SERVER_SOCKET, or a shell PATH.
    static func configure(_ process: Process, tools: Tools, output: URL) {
        process.executableURL = tools.scrcpy
        process.arguments = [
            "--select-usb", "--no-audio", "--no-control", "--no-playback", "--no-window",
            "--video-codec=h264", "--max-size=2560", "--max-fps=30", "--video-bit-rate=4M",
            "--time-limit=1800", "--record", output.path,
        ]
        process.environment = [
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin:/opt/local/bin",
            "HOME": FileManager.default.homeDirectoryForCurrentUser.path,
            "TMPDIR": FileManager.default.temporaryDirectory.path,
            "ADB": tools.adb.path,
        ]
        process.currentDirectoryURL = output.deletingLastPathComponent()
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
    }

    func start(to file: URL, tools: Tools, report: @escaping @MainActor (USBEvent) -> Void) throws {
        Self.configure(process, tools: tools, output: file)
        process.terminationHandler = { [weak self] process in
            let success = process.terminationStatus == 0
            Task { @MainActor in
                guard let self else { return }
                let connected = self.pending == nil
                self.pending?.cancel()
                if self.stopping && success {
                    report(.complete)
                } else if connected {
                    report(.failed("Android recording ended unexpectedly. Check the USB cable and available storage."))
                } else {
                    report(.failed("Connect one Android phone by cable, approve USB debugging, and check scrcpy and adb."))
                }
            }
        }
        try process.run()
        // scrcpy opens an empty file before it receives codec configuration.
        // Wait for actual bytes before starting the take and the microphone.
        pending = Task { [weak self] in
            while !Task.isCancelled {
                if let attributes = try? FileManager.default.attributesOfItem(atPath: file.path),
                   let bytes = attributes[.size] as? NSNumber, bytes.int64Value > 0 {
                    guard let self, self.process.isRunning, !self.stopping else { return }
                    self.pending = nil
                    report(.started(ProcessInfo.processInfo.systemUptime))
                    return
                }
                do { try await Task.sleep(for: .milliseconds(25)) } catch { return }
            }
        }
    }

    func stop() {
        guard !stopping else { return }
        stopping = true
        pending?.cancel()
        if process.isRunning { process.interrupt() } // SIGINT closes the MP4 trailer.
    }

    func abandon() {
        stop()
        guard process.isRunning else { return }
        // Let scrcpy undo its temporary device session. Never signal a shared adb daemon.
        let child = process
        Task {
            try? await Task.sleep(for: .seconds(2))
            guard child.isRunning else { return }
            child.terminate()
            try? await Task.sleep(for: .seconds(2))
            if child.isRunning { kill(child.processIdentifier, SIGKILL) }
        }
    }
}
