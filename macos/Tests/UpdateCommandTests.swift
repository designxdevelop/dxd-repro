import AppKit
import Combine
import Testing
@testable import Repro

@MainActor
struct UpdateCommandTests {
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
