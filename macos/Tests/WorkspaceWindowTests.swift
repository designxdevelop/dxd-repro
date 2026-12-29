import AppKit
import Testing
import WebKit
@testable import Repro

@MainActor
struct WorkspaceWindowTests {
    @Test func folderPickerAllowsBatchSetupAndSingleReplacements() async throws {
        _ = NSApplication.shared
        let client = WorkspaceClient(port: 4390)
        let window = WorkspaceWindow(client: client, dataStore: .nonPersistent())
        defer { window.close() }
        let view = window.webView
        let url = client.browserURL("setup/repository")
        view.loadSimulatedRequest(URLRequest(url: url), responseHTML: "<main>Folders</main>")
        for _ in 0..<100 {
            if !view.isLoading, view.url == url { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let paths = ["/tmp/Storefront App", "/tmp/Dashboard"]
        window.chooseFolders = { _, multiple in multiple ? paths : [paths[0]] }
        for multiple in [true, false] {
            let panel = repositoryPanel(multiple: multiple)
            #expect(panel.canChooseDirectories && !panel.canChooseFiles && !panel.canCreateDirectories)
            #expect(panel.allowsMultipleSelection == multiple)
            let result = try await view.callAsyncJavaScript(
                "return await window.webkit.messageHandlers.reproChooseFolders.postMessage(multiple)",
                arguments: ["multiple": multiple], contentWorld: .page)
            #expect(result as? [String] == (multiple ? paths : [paths[0]]))
        }
    }

    @Test func documentsStayInsideTheWorkspaceAndVideoDownloadsAreSeparate() {
        let client = WorkspaceClient(port: 4390)
        let routes = WorkspaceRoutes(origin: client.origin)
        let base = client.origin.absoluteString
        let id = UUID().uuidString.lowercased()
        for path in ["", "setup/settings", "setup/devices", "setup/codex", "setup/repository",
                     "recordings/example", "recordings/" + id] {
            let page = client.browserURL(path, project: "QA + review / tablet")
            #expect(routes.isPage(page))
            #expect(page.absoluteString.contains("%2B"))
            #expect(!routes.isDownload(page))
        }
        for target in [base + "/example.mp4?download=1", base + "/api/recordings/\(id)/video?download=1",
                       base + "/api/recordings/\(id)/original",
                       "blob:" + base + "/\(id)"] {
            #expect(routes.isDownload(URL(string: target)))
            #expect(!routes.isPage(URL(string: target)))
        }
        for target in ["https://127.0.0.1:4390/", "http://127.0.0.1:4390@example.org/",
                       "http://user@127.0.0.1:4390/", "http://127.0.0.1:4391/", "http://localhost:4390/",
                       "http://127.0.0.1.example.org:4390/", "file:///tmp/test.mp4", "javascript:alert(1)",
                       "blob:http://127.0.0.1:43900/\(id)", "blob:file:///tmp/test.mp4",
                       "repro://record/screen", "repro://pair", base + "/api/workspace",
                       base + "/recordings/other", base + "/api/recordings/\(id)/video",
                       base + "/api/recordings/\(id)/original?path=1",
                       base + "/api/recordings/\(id)/handoff?download=1", base + "/example.mp4"] {
            #expect(!routes.isPage(URL(string: target)), "Unexpected page: \(target)")
            #expect(!routes.isDownload(URL(string: target)), "Unexpected download: \(target)")
        }
    }

    @Test func shareOnlyTheOwnerSession() async throws {
        let client = WorkspaceClient(port: 4390)
        func cookie(_ value: String, origin: URL? = nil) throws -> HTTPCookie {
            try #require(HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": value], for: origin ?? client.origin).first)
        }
        let owner = try cookie("repro=test; Path=/; HttpOnly; SameSite=Strict")
        await client.setOwnerCookie(owner)
        #expect(await client.ownerCookie?.value == "test")
        for rejected in [try cookie("repro=invalid; Path=/"), try cookie("other=invalid; Path=/; HttpOnly"),
                         try cookie("repro=invalid; Path=/; HttpOnly", origin: URL(string: "https://example.org"))] {
            await client.setOwnerCookie(rejected)
            #expect(await client.ownerCookie?.value == "test")
        }
        await client.setOwnerCookie(nil)
        #expect(await client.ownerCookie == nil)
    }

    @Test func windowRestoresOwnerSessionAndHandlesCookieStoreChanges() async throws {
        _ = NSApplication.shared
        let client = WorkspaceClient(port: 4390)
        let store = WKWebsiteDataStore.nonPersistent()
        let session = try #require(HTTPCookie.cookies(withResponseHeaderFields: [
            "Set-Cookie": "repro=test; Path=/; HttpOnly; SameSite=Strict",
        ], for: client.origin).first)
        await store.httpCookieStore.setCookie(session)
        let window = WorkspaceWindow(client: client, dataStore: store)
        defer { window.close() }
        await window.syncSignIn()
        try #require(await client.ownerCookie?.value == "test")
        // Deleting directly through the native store doesn't reliably notify
        // observers on macOS 26. Test the callback here. The packaged test
        // checks notification delivery through the actual HTTP Sign out flow.
        var signInChanged = false
        window.onSignInChanged = { signInChanged = true }
        let stored = await store.httpCookieStore.allCookies()
        let owner = try #require(stored.first { $0.name == "repro" && $0.isHTTPOnly })
        await store.httpCookieStore.deleteCookie(owner)
        try #require(await store.httpCookieStore.allCookies().isEmpty)
        window.cookiesDidChange(in: store.httpCookieStore)
        for _ in 0..<100 {
            if signInChanged { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(signInChanged)
        #expect(await client.ownerCookie == nil)
    }

    @Test func windowReusesTheEditorAndHonorsPendingWork() async throws {
        _ = NSApplication.shared
        let client = WorkspaceClient(port: 4390)
        let window = WorkspaceWindow(client: client, dataStore: .nonPersistent())
        defer { window.close() }
        let view = window.webView
        let url = client.browserURL("")
        let content = """
        <input value="a draft">
        <script>
        window.reproNavigate = (url) => { window.requested = url; return true }
        window.reproHasPendingWork = () => true
        </script>
        """
        view.loadSimulatedRequest(URLRequest(url: url), responseHTML: content)
        for _ in 0..<100 {
            if !view.isLoading, view.url == url { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        let userAgent = try await view.evaluateJavaScript("navigator.userAgent") as? String
        try #require(userAgent?.contains("ReproDesktop/1") == true)
        #expect(await window.hasPendingWork())
        let target = client.browserURL("setup/settings", project: "QA & 'docs' + laptop")
        await window.navigate(to: target)
        let received = try await view.evaluateJavaScript("window.requested") as? String
        #expect(received == target.absoluteString)
        #expect(view.url == url)
        _ = try await view.evaluateJavaScript("window.reproHasPendingWork = () => false; window.reproNavigate = () => { throw Error() }; true")
        await window.navigate(to: client.browserURL("setup/repository"))
        #expect(!view.isLoading && view.url == url)
        #expect(await !window.hasPendingWork())
    }
}
