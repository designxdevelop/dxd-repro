import AppKit
import Combine
import Observation

/// Both menus use Sparkle's live availability, including while it downloads in the background.
@MainActor @Observable
final class UpdateCommand: NSObject, NSMenuItemValidation {
    static let title = "Check for Updates…"
    private var available = false
    private let recorderBusy: () -> Bool
    private let action: () -> Void
    @ObservationIgnored private var observation: AnyCancellable?

    init(availability: some Publisher<Bool, Never>, recorderBusy: @escaping () -> Bool,
         action: @escaping () -> Void) {
        self.recorderBusy = recorderBusy
        self.action = action
        super.init()
        observation = availability.sink { [weak self] in self?.available = $0 }
    }

    var isEnabled: Bool { available && !recorderBusy() }

    func add(to menu: NSMenu) {
        menu.addItem(withTitle: Self.title, action: #selector(checkForUpdates), keyEquivalent: "").target = self
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool { isEnabled }

    @objc func checkForUpdates() {
        guard isEnabled else { return }
        action()
    }
}
