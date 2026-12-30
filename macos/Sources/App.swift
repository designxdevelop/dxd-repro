import AppKit
import Carbon.HIToolbox
import SwiftUI
import Sparkle
import ReproVisuals

@main
struct ReproApp {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = MenuDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        withExtendedLifetime(delegate) { app.run() }
    }
}

@MainActor
private final class MenuDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate, SPUUpdaterDelegate,
                                  @MainActor SPUStandardUserDriverDelegate {
    private var updates: UpdateCommand?
    private let model = Recorder()
    private let panel = NSPopover()
    private var workspaceWindow: WorkspaceWindow?
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let keys = RecordingKeys()
    private var clock: Timer?
    private var refresh: Timer?
    private var markIndicator: Task<Void, Never>?
    private var lastMarks = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let button = item.button else { NSApp.terminate(nil); return }
        button.target = self
        button.action = #selector(toggle)
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        button.imagePosition = .imageLeading
        button.font = .monospacedDigitSystemFont(ofSize: 13, weight: .medium)
        button.setAccessibilityLabel("Repro")
        if Bundle.main.object(forInfoDictionaryKey: "SUPublicEDKey") != nil {
            let controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: self, userDriverDelegate: self)
            updates = UpdateCommand(availability: controller.updater.publisher(for: \.canCheckForUpdates),
                                    recorderBusy: { [model] in model.working }) { [weak self] in
                self?.panel.performClose(nil)
                NSApp.activate()
                controller.checkForUpdates(nil)
            }
            updates?.onChange = { [weak self] in self?.renderStatus() }
        }
        let view = NSHostingController(rootView: RecorderMenu(model: model, updates: updates))
        view.sizingOptions = .preferredContentSize
        panel.contentViewController = view
        panel.delegate = self
        panel.behavior = .transient
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.animates = false
        model.hidePanel = { [weak self] in self?.panel.performClose(nil) }
        model.openPanel = { [weak self] in self?.show() }
        model.openWorkspace = { [weak self] url in self?.openWorkspace(url) }
        model.signedIn = { [weak self] in await self?.workspaceWindow?.syncSignIn() }
        model.statusChanged = { [weak self] in self?.renderStatus() }
        keys.onMark = { [weak self] in self?.model.mark() }
        keys.onStop = { [weak self] in self?.model.stop() }
        renderStatus()
        refresh = .scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.panel.isShown, !self.model.working, !self.model.signIn,
                      !self.model.screenRequested else { return }
                await self.model.refresh()
            }
        }
        installMenu()
        // Normal launches and screen links both start with the compact
        // recorder. Create the full window only after an explicit request.
        show()
    }

    var supportsGentleScheduledUpdateReminders: Bool { true }

    func standardUserDriverWillHandleShowingUpdate(_ handleShowingUpdate: Bool, forUpdate update: SUAppcastItem,
                                                  state: SPUUserUpdateState) {
        updates?.show(version: update.displayVersionString, stage: state.stage)
    }

    func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
                 immediateInstallationBlock: @escaping () -> Void) -> Bool {
        updates?.show(version: item.displayVersionString, stage: .installing)
        // Sparkle keeps its normal scheduling, confirmation and install-on-quit behavior.
        return false
    }

    func updater(_ updater: SPUUpdater, userDidMake choice: SPUUserUpdateChoice, forUpdate item: SUAppcastItem,
                 state: SPUUserUpdateState) {
        updates?.userChose(choice, version: item.displayVersionString, stage: state.stage)
    }

    func updaterDidNotFindUpdate(_ updater: SPUUpdater, error: Error) {
        updates?.clear()
    }

    func userDidCancelDownload(_ updater: SPUUpdater) {
        updates?.clear()
    }

    func updater(_ updater: SPUUpdater, didAbortWithError error: Error) {
        updates?.clear()
    }

    func updaterShouldRelaunchApplication(_ updater: SPUUpdater) -> Bool {
        !model.working && !model.hasActiveBackgroundWork && workspaceWindow?.hasDownloads != true
    }

    // Launch Services can deliver a URL before the popover is wired up. The model
    // retains just the request so the normal launch path presents the same controls.
    func application(_ application: NSApplication, open urls: [URL]) {
        guard application.modalWindow == nil, model.requestScreenRecording(urls) else { return }
        if panel.contentViewController != nil { show() }
    }

    func popoverDidClose(_ notification: Notification) {
        if model.phase == .reviewing { model.keepLocal() }
        model.dismissScreenRequest()
    }

    @objc private func toggle() {
        if NSApp.currentEvent?.type == .rightMouseUp && model.active { model.mark(); return }
        if panel.isShown { panel.performClose(nil) } else { show() }
    }

    private func show(refresh: Bool = true) {
        guard let button = item.button else { return }
        if !panel.isShown {
            // The user may have moved or deleted recovered files in Finder.
            model.refreshOutbox()
            NSApp.activate()
            panel.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        }
        if refresh { Task { await model.refresh() } }
    }

    private func openWorkspace(_ url: URL) {
        if workspaceWindow == nil {
            let workspace = WorkspaceWindow(client: model.runtime.client)
            workspace.onRecord = { [weak self] link in
                guard let self else { return }
                if self.model.active { self.show(refresh: false); return }
                guard self.model.requestScreenRecording([link]) else { return }
                // The library may just have selected another repo. Fetch its
                // saved destination before presenting the native confirmation.
                Task {
                    await self.model.refreshForScreenRequest()
                    if self.model.screenRequested { self.show(refresh: false) }
                }
            }
            workspace.onSignInChanged = { [weak self] in Task { await self?.model.refresh() } }
            workspace.onClose = { NSApp.setActivationPolicy(.accessory) }
            model.resumeWorkspace = { [weak workspace] in workspace?.resume() }
            workspaceWindow = workspace
        }
        workspaceWindow?.open(url)
    }

    @objc private func showRecorder() {
        if model.phase != .selecting { show() }
    }

    @objc private func showRepro() {
        model.openRepro()
    }

    @objc private func showLibrary() {
        openWorkspace(model.runtime.client.browserURL("", query: [URLQueryItem(name: "view", value: "library")]))
    }

    @objc private func showSettings() {
        openWorkspace(model.runtime.client.browserURL("setup/settings"))
    }

    private func installMenu() {
        let menu = NSMenu()
        func submenu(_ title: String) -> NSMenu {
            let submenu = NSMenu(title: title)
            menu.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = submenu
            return submenu
        }
        let repro = submenu("Repro")
        repro.addItem(withTitle: "About Repro", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        updates?.add(to: repro)
        repro.addItem(.separator())
        repro.addItem(withTitle: "Settings…", action: #selector(showSettings), keyEquivalent: ",").target = self
        repro.addItem(.separator())
        repro.addItem(withTitle: "Hide Repro", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        repro.addItem(withTitle: "Quit Repro", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let file = submenu("File")
        file.addItem(withTitle: "New Recording…", action: #selector(showRecorder), keyEquivalent: "n").target = self
        file.addItem(withTitle: "Open Repro", action: #selector(showRepro), keyEquivalent: "").target = self
        file.addItem(withTitle: "Open Library", action: #selector(showLibrary), keyEquivalent: "l").target = self
        file.addItem(.separator())
        file.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let edit = submenu("Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let windows = submenu("Window")
        windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        NSApp.windowsMenu = windows
        NSApp.mainMenu = menu
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        guard panel.contentViewController != nil, model.phase != .selecting, !panel.isShown else { return true }
        if sender.activationPolicy() == .regular, let workspaceWindow { workspaceWindow.resume() }
        else { show() }
        return true
    }

    private func renderStatus() {
        guard let button = item.button else { return }
        let recording = model.active
        if recording && clock == nil {
            let timer = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.model.tick() }
            }
            RunLoop.main.add(timer, forMode: .common)
            clock = timer
            model.shortcuts = keys.install()
        } else if !recording && clock != nil {
            clock?.invalidate()
            clock = nil
            keys.remove()
            model.shortcuts = false
            markIndicator?.cancel()
        }
        let count = model.current?.markers.count ?? 0
        let pending = model.working ? nil : updates?.pending
        button.setAccessibilityLabel(pending?.summary ?? "Repro")
        if recording {
            button.title = " " + model.elapsedLabel
            button.toolTip = "Repro · Right-click to mark a moment"
            button.contentTintColor = .systemRed
            if count > lastMarks {
                button.image = NSImage(systemSymbolName: "flag.fill", accessibilityDescription: "Marked")
                markIndicator?.cancel()
                markIndicator = Task { [weak self] in
                    do { try await Task.sleep(for: .milliseconds(650)) } catch { return }
                    self?.markIndicator = nil
                    self?.renderStatus()
                }
            } else if markIndicator == nil {
                button.image = NSImage(systemSymbolName: "record.circle.fill", accessibilityDescription: model.status)
            }
        } else {
            markIndicator = nil
            button.title = ""
            button.toolTip = pending?.summary ?? ("Repro · " + model.status)
            button.contentTintColor = nil
            let renderer = ImageRenderer(content: ReproStatusMark(hasUpdate: pending != nil))
            renderer.scale = 2
            let image = renderer.nsImage
            image?.isTemplate = true
            button.image = image
        }
        lastMarks = count
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if model.working {
            show()
            NSSound.beep()
            return .terminateCancel
        }
        let backgroundWork = model.runtime.managed && model.hasActiveBackgroundWork
        guard let workspaceWindow else {
            return !backgroundWork || confirmQuit() ? .terminateNow : .terminateCancel
        }
        Task {
            let busy = await workspaceWindow.hasPendingWork()
            sender.reply(toApplicationShouldTerminate: !model.working && (!(busy || backgroundWork) || confirmQuit()))
        }
        return .terminateLater
    }

    private func confirmQuit() -> Bool {
        let alert = NSAlert()
        alert.messageText = "Quit Repro with unfinished work?"
        alert.informativeText = "You may lose unsaved changes or interrupt a transfer, recording conversion, transcription, or Codex run."
        alert.addButton(withTitle: "Keep running")
        alert.addButton(withTitle: "Quit Repro")
        return alert.runModal() == .alertSecondButtonReturn
    }

    func applicationWillTerminate(_ notification: Notification) {
        keys.remove()
        clock?.invalidate()
        refresh?.invalidate()
        workspaceWindow?.close()
        model.runtime.close()
    }
}

// Register precisely two shortcuts only during active capture. No input monitoring permission.
@MainActor
private final class RecordingKeys {
    var onMark: () -> Void = {}
    var onStop: () -> Void = {}
    private var eventHandler: EventHandlerRef?
    private var keys: [EventHotKeyRef] = []
    private static weak var current: RecordingKeys?

    func install() -> Bool {
        Self.current = self
        var event = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        guard InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
            guard let event else { return OSStatus(eventNotHandledErr) }
            var id = EventHotKeyID()
            guard GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                    nil, MemoryLayout<EventHotKeyID>.size, nil, &id) == noErr,
                  id.signature == 0x5250524F else { return OSStatus(eventNotHandledErr) }
            let which = id.id
            Task { @MainActor in
                if which == 1 { RecordingKeys.current?.onMark() } else { RecordingKeys.current?.onStop() }
            }
            return noErr
        }, 1, &event, nil, &eventHandler) == noErr else { return false }
        for (index, key) in [kVK_ANSI_M, kVK_ANSI_R].enumerated() {
            var reference: EventHotKeyRef?
            let id = EventHotKeyID(signature: 0x5250524F, id: UInt32(index + 1))
            guard RegisterEventHotKey(UInt32(key), UInt32(controlKey | shiftKey), id,
                                      GetApplicationEventTarget(), 0, &reference) == noErr, let reference else {
                remove()
                return false
            }
            keys.append(reference)
        }
        return true
    }

    func remove() {
        keys.forEach { UnregisterEventHotKey($0) }
        keys.removeAll()
        if let eventHandler { RemoveEventHandler(eventHandler) }
        eventHandler = nil
        Self.current = nil
    }
}
