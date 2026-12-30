import AppKit
import Combine
import SwiftUI
import Testing
@testable import Repro

@MainActor
struct UpdateCommandTests {
    @Test func onlyPreparedUpdatesShowReadyAndSurviveClosingThePrompt() throws {
        _ = NSApplication.shared
        let available = CurrentValueSubject<Bool, Never>(true)
        var checks = 0
        var changes = 0
        let command = UpdateCommand(availability: available, recorderBusy: { false }) { checks += 1 }
        command.onChange = { changes += 1 }
        let menu = NSMenu()
        command.add(to: menu)
        let item = try #require(menu.items.first)
        #expect(item.subtitle == nil)
        command.show(version: "1.4.0", stage: .notDownloaded)
        command.show(version: "1.4.0", stage: .downloaded)
        #expect(item.subtitle == "Repro 1.4.0 is available")
        #expect(command.pending?.ready == false)
        #expect(changes == 1)
        available.send(false)
        command.show(version: "1.4.0", stage: .installing)
        #expect(item.subtitle == "Repro 1.4.0 is ready to install")
        command.checkForUpdates()
        #expect(checks == 0)
        available.send(true)
        command.show(version: "1.4.0", stage: .downloaded)
        command.userChose(.dismiss, version: "1.4.0", stage: .installing)
        #expect(command.pending?.ready == true)
        #expect(changes == 2)
        menu.performActionForItem(at: 0)
        #expect(checks == 1)
        command.userChose(.skip, version: "1.4.0", stage: .installing)
        #expect(item.subtitle == nil)
        #expect(command.pending == nil)
        #expect(changes == 3)
    }

    @Test func laterVersionsAndSnoozedPromptsDoNotReuseAStaleReadyState() {
        let command = UpdateCommand(availability: Just(true), recorderBusy: { false }) {}
        command.show(version: "1.4.0", stage: .installing)
        command.show(version: "1.4.1", stage: .notDownloaded)
        #expect(command.pending == PendingUpdate(version: "1.4.1", ready: false))
        command.userChose(.dismiss, version: "1.4.1", stage: .notDownloaded)
        #expect(command.pending == nil)
        command.show(version: "1.4.1", stage: .downloaded)
        command.clear()
        #expect(command.pending == nil)
    }

    @Test func statusMarkAndNoticeFitTheMenuBarAndRecorder() throws {
        _ = NSApplication.shared
        let normal = try #require(ImageRenderer(content: ReproStatusMark(hasUpdate: false)).nsImage)
        let waiting = try #require(ImageRenderer(content: ReproStatusMark(hasUpdate: true)).nsImage)
        #expect(normal.size.width == 17)
        #expect(waiting.size.width > normal.size.width)
        #expect(waiting.size.height == normal.size.height)
        let notice = UpdateNotice(update: PendingUpdate(version: "1.3.2", ready: true), check: {})
        let view = NSHostingView(rootView: notice.frame(width: 356))
        #expect(view.fittingSize == NSSize(width: 356, height: 38))
    }

    @Test func appMenuAndRecorderUseTheSameInteractiveCheck() throws {
        _ = NSApplication.shared
        let available = CurrentValueSubject<Bool, Never>(true)
        var checks = 0
        let command = UpdateCommand(availability: available, recorderBusy: { false }) {
            checks += 1
            available.send(false)
        }
        let menu = NSMenu(title: "Repro")
        command.add(to: menu)
        let item = try #require(menu.item(withTitle: "Check for Updates…"))
        #expect(item.target === command)
        #expect(command.validateMenuItem(item))
        menu.performActionForItem(at: 0)
        #expect(checks == 1)
        #expect(!command.isEnabled)
        #expect(!command.validateMenuItem(item))
        command.checkForUpdates()
        #expect(checks == 1)
        available.send(true)
        command.checkForUpdates()
        #expect(checks == 2)
    }

    @Test func recordingAndUnavailableUpdaterBlockEvenAStaleAction() {
        let available = CurrentValueSubject<Bool, Never>(false)
        var recording = false
        var checks = 0
        let command = UpdateCommand(availability: available, recorderBusy: { recording }) { checks += 1 }
        command.checkForUpdates()
        recording = true
        available.send(true)
        #expect(!command.isEnabled)
        command.checkForUpdates()
        #expect(checks == 0)
        recording = false
        #expect(command.isEnabled)
        command.checkForUpdates()
        #expect(checks == 1)
    }
}
