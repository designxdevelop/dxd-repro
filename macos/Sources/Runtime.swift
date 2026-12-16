import Foundation

/// Reuse a local workspace, or own a child process for the lifetime of this app.
@MainActor
final class WorkspaceRuntime {
    private var process: Process?
    private var parentPipe: Pipe?
    let client: WorkspaceClient
    let resources: URL
    private let envFile: URL
    private let environment: [String: String]

    init(client: WorkspaceClient = WorkspaceClient(), resources: URL = Bundle.main.bundleURL.appending(path: "Contents"),
         environment: [String: String] = ProcessInfo.processInfo.environment,
         envFile: URL = Outbox.support.appending(path: ".env")) {
        self.client = client
        self.resources = resources
        self.environment = environment
        self.envFile = envFile
    }

    var managed: Bool { process?.isRunning == true }

    static func searchPath(helpers: URL, home: URL = .homeDirectory) -> String {
        let versions = home.appending(path: ".nvm/versions/node")
        let bins = ((try? FileManager.default.contentsOfDirectory(atPath: versions.path)) ?? [])
            .filter { $0.range(of: #"^v\d+\.\d+\.\d+$"#, options: .regularExpression) != nil }
            .sorted { $0.compare($1, options: .numeric) == .orderedDescending }
            .map { versions.appending(path: $0 + "/bin").path }
        let places = [helpers.path, "/opt/homebrew/bin", "/usr/local/bin", home.appending(path: ".local/bin").path,
                      home.appending(path: "Library/Android/sdk/platform-tools").path,
                      home.appending(path: ".volta/bin").path, home.appending(path: ".bun/bin").path]
        return (places + bins + ["/usr/bin", "/bin", "/usr/sbin", "/sbin"])
            .filter { !$0.contains(":") }.joined(separator: ":")
    }

    func connect() async throws -> Workspace {
        do { return try await client.fetch() }
        catch let failure as URLError where failure.code == .cannotConnectToHost || failure.code == .networkConnectionLost {
            if !managed { try launch() }
            for _ in 0..<60 {
                try await Task.sleep(for: .milliseconds(150))
                do { return try await client.fetch() }
                catch let error as URLError where error.code == .cannotConnectToHost || error.code == .networkConnectionLost {
                    if managed { continue }
                    break
                }
            }
            throw CaptureError("Couldn’t start the local workspace. Check port 4319 and your Repro configuration.")
        }
    }

    /// Use only our pinned installer and pass no agent credentials to the helper.
    func installAndroidTools() async throws {
        let child = Process()
        child.executableURL = resources.appending(path: "Helpers/node")
        child.currentDirectoryURL = resources.appending(path: "Resources/Workspace")
        child.arguments = ["scripts/setup-android-usb.mjs"]
        child.environment = ["HOME": FileManager.default.homeDirectoryForCurrentUser.path, "PATH": "/usr/bin:/bin"]
        child.standardInput = FileHandle.nullDevice
        child.standardOutput = FileHandle.nullDevice
        child.standardError = FileHandle.nullDevice
        let ok: Bool = try await withCheckedThrowingContinuation { continuation in
            child.terminationHandler = { result in continuation.resume(returning: result.terminationStatus == 0) }
            do { try child.run() }
            catch { continuation.resume(throwing: error) }
        }
        guard ok else { throw CaptureError("Couldn’t install scrcpy. Check your connection or install it with Homebrew.") }
        guard USBCapture.availableAndroidTool() else {
            throw CaptureError("Install Android platform tools for adb, then reopen Repro.")
        }
    }

    private func launch() throws {
        let helpers = resources.appending(path: "Helpers")
        let root = resources.appending(path: "Resources/Workspace")
        let node = helpers.appending(path: "node")
        guard FileManager.default.isExecutableFile(atPath: node.path) else {
            throw CaptureError("Open the built Repro app or start the local web workspace first.")
        }
        let child = Process()
        child.executableURL = node
        child.currentDirectoryURL = root
        child.arguments = ["--env-file-if-exists=" + envFile.path, "server/index.mjs", "--managed"]
        let vars = environment.filter { key, _ in
            ["HOME", "LANG", "USER", "LOGNAME", "LC_ALL", "TMPDIR", "CODEX_HOME",
             "REPRO_PASSWORD", "REPRO_DATA_DIR", "REPRO_CODEX_BIN", "REPRO_OPENAI_API_KEY", "REPRO_WHISPER_BIN",
             "REPRO_WHISPER_MODEL", "REPRO_DEVICE_HOST", "REPRO_DEVICE_PORT"].contains(key)
        }
        child.environment = vars.merging([
            "PATH": Self.searchPath(helpers: helpers),
            "HOST": "127.0.0.1", "PORT": String(client.origin.port!),
        ]) { _, value in value }
        let pipe = Pipe()
        child.standardInput = pipe
        child.standardOutput = FileHandle.nullDevice
        child.standardError = FileHandle.nullDevice
        try child.run()
        process = child
        parentPipe = pipe
    }

    func close() {
        try? parentPipe?.fileHandleForWriting.close()
        parentPipe = nil
        process = nil
    }
}
