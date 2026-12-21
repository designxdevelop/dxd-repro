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
private final class MenuDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate, SPUUpdaterDelegate {
    private var updates: SPUStandardUpdaterController?
    private let model = Recorder()
    private let panel = NSPopover()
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
        let view = NSHostingController(rootView: RecorderMenu(model: model))
        view.sizingOptions = .preferredContentSize
        panel.contentViewController = view
        panel.delegate = self
        panel.behavior = .transient
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.animates = false
        model.hidePanel = { [weak self] in self?.panel.performClose(nil) }
        model.openPanel = { [weak self] in self?.show() }
        model.statusChanged = { [weak self] in self?.renderStatus() }
        keys.onMark = { [weak self] in self?.model.mark() }
        keys.onStop = { [weak self] in self?.model.stop() }
        renderStatus()
        refresh = .scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.panel.isShown, !self.model.working, !self.model.signIn else { return }
                await self.model.refresh()
            }
        }
        show()
        if Bundle.main.object(forInfoDictionaryKey: "SUPublicEDKey") != nil {
            updates = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: self, userDriverDelegate: nil)
        }
    }

    func updaterShouldRelaunchApplication(_ updater: SPUUpdater) -> Bool {
        !model.working && !model.hasActiveBackgroundWork
    }

    // Launch Services can deliver a URL before the popover is wired up. The model
    // retains just the request so the normal launch path presents the same controls.
    func application(_ application: NSApplication, open urls: [URL]) {
        guard application.modalWindow == nil, model.requestScreenRecording(urls) else { return }
        if panel.contentViewController != nil { show() }
    }

    func popoverDidClose(_ notification: Notification) {
        model.dismissScreenRequest()
    }

    @objc private func toggle() {
        if NSApp.currentEvent?.type == .rightMouseUp && model.active { model.mark(); return }
        if panel.isShown { panel.performClose(nil) } else { show() }
    }

    private func show() {
        guard let button = item.button else { return }
        if !panel.isShown {
            NSApp.activate()
            panel.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        }
        Task { await model.refresh() }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if panel.contentViewController != nil, model.phase != .selecting, !panel.isShown { show() }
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
            button.toolTip = "Repro · " + model.status
            button.contentTintColor = nil
            let renderer = ImageRenderer(content: ReproMark().fill(.black, style: FillStyle(eoFill: true)).frame(width: 17, height: 17))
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
        if model.runtime.managed && model.hasActiveBackgroundWork {
            let alert = NSAlert()
            alert.messageText = "Quit Repro while work is running?"
            alert.informativeText = "An active recording conversion, transcription, or Codex run will stop."
            alert.addButton(withTitle: "Keep running")
            alert.addButton(withTitle: "Quit Repro")
            if alert.runModal() != .alertSecondButtonReturn { return .terminateCancel }
        }
        return .terminateNow
    }

    func applicationWillTerminate(_ notification: Notification) {
        keys.remove()
        clock?.invalidate()
        refresh?.invalidate()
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
