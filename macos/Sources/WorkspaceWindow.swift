import AppKit
import UniformTypeIdentifiers
import WebKit

@MainActor
func repositoryPanel(multiple: Bool) -> NSOpenPanel {
    let picker = NSOpenPanel()
    picker.canChooseFiles = false
    picker.canChooseDirectories = true
    picker.allowsMultipleSelection = multiple
    picker.canCreateDirectories = false
    picker.message = multiple ? "Choose up to 16 trusted Git repositories. Each gets its own workspace."
                              : "Choose a trusted Git repository for this workspace."
    picker.prompt = "Choose"
    return picker
}

/// Only a local Repro document can host the workspace. A recording or an
/// interrupted upload can be saved, but never loaded as an application page.
struct WorkspaceRoutes {
    let origin: URL

    func isLocal(_ url: URL) -> Bool {
        url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port &&
            url.user == nil && url.password == nil
    }

    func isPage(_ url: URL?) -> Bool {
        guard let url, isLocal(url) else { return false }
        switch url.path {
        case "", "/", "/setup/settings", "/setup/codex", "/setup/repository", "/setup/devices", "/recordings/example":
            return true
        default:
            return url.path.hasPrefix("/recordings/") && UUID(uuidString: String(url.path.dropFirst("/recordings/".count))) != nil
        }
    }

    func isDownload(_ url: URL?) -> Bool {
        guard let url else { return false }
        if url.scheme == "blob" { return url.absoluteString.hasPrefix("blob:" + origin.absoluteString + "/") }
        guard isLocal(url) else { return false }
        if url.path == "/example.mp4" { return url.query == "download=1" }
        let parts = url.pathComponents
        guard parts.count == 5, parts[1] == "api", parts[2] == "recordings",
              UUID(uuidString: parts[3]) != nil else { return false }
        return (parts[4] == "video" && url.query == "download=1") || (parts[4] == "original" && url.query == nil)
    }
}

@MainActor
final class WorkspaceWindow: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate,
                             WKDownloadDelegate, WKHTTPCookieStoreObserver {
    private let client: WorkspaceClient
    private let routes: WorkspaceRoutes
    private let window: NSWindow
    let webView: WKWebView
    private let cookies: WKHTTPCookieStore
    private var downloads = Set<WKDownload>()
    var hasDownloads: Bool { !downloads.isEmpty }
    private var navigation: Task<Void, Never>?
    private var lastPage: URL?
    var onRecord: (URL) -> Void = { _ in }
    var onSignInChanged: () -> Void = {}
    var onClose: () -> Void = {}
    var chooseFolders: @MainActor (NSWindow, Bool) async -> [String] = { window, multiple in
        guard window.isKeyWindow, window.attachedSheet == nil else { return [] }
        let picker = repositoryPanel(multiple: multiple)
        return await picker.beginSheetModal(for: window) == .OK ? picker.urls.map(\.path) : []
    }

    // WebKit retains handlers. Only accept requests from the local main
    // document. No passwords or session values cross the JavaScript bridge.
    private final class WorkspaceBridge: NSObject, WKScriptMessageHandlerWithReply {
        weak var host: WorkspaceWindow?

        func userContentController(_ controller: WKUserContentController,
                                   didReceive message: WKScriptMessage) async -> (Any?, String?) {
            guard let host, message.webView === host.webView, message.frameInfo.isMainFrame,
                  host.routes.isPage(host.webView.url),
                  host.routes.isPage(message.frameInfo.request.url) else { return ([], nil) }
            // macOS 26 can omit the cookie observer notification for an HTTP
            // sign-in or sign-out. Re-read the trusted store after the response.
            if message.name == "reproSessionChanged" {
                await host.importSignIn()
                return (nil, nil)
            }
            guard message.name == "reproChooseFolders", let multiple = message.body as? Bool else { return ([], nil) }
            let folders = await host.chooseFolders(host.window, multiple)
            guard host.routes.isPage(host.webView.url) else { return ([], nil) }
            return (folders, nil)
        }
    }
    var chooseDownload: (NSWindow, String, String) async -> URL? = saveVideo

    init(client: WorkspaceClient, dataStore: WKWebsiteDataStore = .default()) {
        self.client = client
        routes = WorkspaceRoutes(origin: client.origin)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = dataStore
        config.applicationNameForUserAgent = "ReproDesktop/1"
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.preferences.tabFocusesLinks = true
        // Closing the window keeps this page and any in-flight uploads alive.
        config.preferences.inactiveSchedulingPolicy = .throttle
        cookies = config.websiteDataStore.httpCookieStore
        webView = WKWebView(frame: .zero, configuration: config)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1100, height: 760),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: true)
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        let bridge = WorkspaceBridge()
        bridge.host = self
        for name in ["reproChooseFolders", "reproSessionChanged"] {
            config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: name)
        }
        window.delegate = self
        window.title = "Repro"
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentMinSize = NSSize(width: 640, height: 480)
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.tabbingMode = .disallowed
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("Repro Workspace")
        cookies.add(self)
    }

    private func present() {
        if NSApp.activationPolicy() != .regular { NSApp.setActivationPolicy(.regular) }
        NSApp.activate()
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
    }

    // Reopening a retained editor must not navigate, even within the web app.
    // Retry only if the initial load failed before a document was available.
    func resume() {
        if webView.url == nil, !webView.isLoading, let lastPage { open(lastPage) }
        else { present() }
    }

    func open(_ url: URL) {
        present()
        navigation?.cancel()
        navigation = Task { await navigate(to: url) }
    }

    func navigate(to url: URL) async {
        guard routes.isPage(url) else { return }
        if webView.url == nil { await syncSignIn() }
        guard !Task.isCancelled else { return }
        if routes.isPage(webView.url) {
            // Pass the destination as data. Only fall back to a full load if
            // the route hook is unavailable, never after an error or refusal.
            let handled = try? await webView.callAsyncJavaScript(
                "return window.reproNavigate?.(destination) === true",
                arguments: ["destination": url.absoluteString], contentWorld: .page)
            guard handled as? Bool == false, !Task.isCancelled else { return }
        }
        lastPage = url
        webView.load(URLRequest(url: url))
    }

    func windowWillClose(_ notification: Notification) {
        webView.pauseAllMediaPlayback(completionHandler: nil)
        onClose()
    }

    func hasPendingWork() async -> Bool {
        guard !hasDownloads else { return true }
        guard routes.isPage(webView.url) else { return false }
        let pending = try? await webView.evaluateJavaScript("window.reproHasPendingWork?.() === true")
        return pending as? Bool ?? true
    }

    func syncSignIn() async {
        if let session = await client.ownerCookie {
            await cookies.setCookie(session)
        } else {
            // An independently running workspace may still have a valid
            // WebKit session when the menu's ephemeral URLSession restarts.
            await importSignIn()
        }
    }

    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        Task { await importSignIn() }
    }

    private func importSignIn() async {
        let session = await cookies.allCookies().first {
            $0.domain == routes.origin.host && $0.name == "repro" && $0.isHTTPOnly && $0.path == "/"
        }
        guard await client.ownerCookie?.value != session?.value else { return }
        await client.setOwnerCookie(session)
        onSignInChanged()
    }

    func close() {
        navigation?.cancel()
        cookies.remove(self)
        window.close()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        let fromWorkspace = action.sourceFrame.isMainFrame && routes.isPage(webView.url)
        if fromWorkspace, action.shouldPerformDownload, routes.isDownload(url) { return .download }
        if action.targetFrame?.isMainFrame == true, routes.isPage(url) { return .allow }
        if fromWorkspace, action.navigationType == .linkActivated {
            if url.absoluteString == "repro://record/screen" {
                onRecord(url)
            } else if url.scheme == "https", url.host != nil, url.user == nil, url.password == nil {
                NSWorkspace.shared.open(url)
            }
        }
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        response.isForMainFrame && routes.isPage(response.response.url) && response.canShowMIMEType ? .allow : .cancel
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if let url = webView.url ?? lastPage, routes.isPage(url) { webView.load(URLRequest(url: url)) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled, window.isVisible, let lastPage else { return }
        let alert = NSAlert()
        alert.messageText = "Couldn’t open Repro"
        alert.informativeText = "Check that your local workspace is running, then try again."
        alert.addButton(withTitle: "Retry")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { [weak self] result in
            if result == .alertFirstButtonReturn { self?.open(lastPage) }
        }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        guard frame.isMainFrame, routes.isPage(webView.url) else { return nil }
        let picker = NSOpenPanel()
        picker.allowedContentTypes = [.mpeg4Movie, .quickTimeMovie, UTType(filenameExtension: "webm") ?? .movie]
        picker.prompt = "Choose video"
        return await picker.beginSheetModal(for: window) == .OK ? picker.urls : nil
    }

    // Capture always goes through the menu and the native source picker.
    func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
                 initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision {
        .deny
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        downloads.insert(download)
        download.delegate = self
    }

    func download(_ download: WKDownload, decidedPolicyForHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest) async -> WKDownload.RedirectPolicy { .cancel }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String) async -> URL? {
        guard routes.isDownload(response.url), (response as? HTTPURLResponse).map({ $0.statusCode == 200 }) ?? true else {
            downloads.remove(download)
            return nil
        }
        let name = URL(fileURLWithPath: suggestedFilename).lastPathComponent
        let original = response.url?.lastPathComponent == "original"
        let ext = (name as NSString).pathExtension.lowercased()
        let type = original && ext == "bin" ? "bin" : ["mov", "webm"].contains(ext) ? ext : "mp4"
        let file = await chooseDownload(window, (name as NSString).deletingPathExtension + "." + type, type)
        if file == nil { downloads.remove(download) }
        return file
    }

    private static func saveVideo(in window: NSWindow, name: String, type: String) async -> URL? {
        let save = NSSavePanel()
        save.allowedContentTypes = [UTType(filenameExtension: type) ?? .movie]
        save.nameFieldStringValue = name
        while await save.beginSheetModal(for: window) == .OK, let file = save.url {
            if !FileManager.default.fileExists(atPath: file.path) { return file }
            // WebKit only permits a new file. Never delete an existing video.
            save.message = "This file already exists. Choose another name to keep both videos."
        }
        return nil
    }

    func downloadDidFinish(_ download: WKDownload) {
        downloads.remove(download)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard downloads.remove(download) != nil else { return }
        NSAlert(error: error).beginSheetModal(for: window)
    }
}
