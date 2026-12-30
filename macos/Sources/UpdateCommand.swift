import AppKit
import Combine
import Observation
import Sparkle

struct PendingUpdate: Equatable {
    let version: String
    let ready: Bool

    var summary: String { ready ? "Repro \(version) is ready to install" : "Repro \(version) is available" }
}

/// Both menus use Sparkle's live availability, including while it downloads in the background.
@MainActor @Observable
final class UpdateCommand: NSObject, NSMenuItemValidation {
    static let title = "Check for Updates…"
    private var canCheck = false
    private(set) var pending: PendingUpdate?
    @ObservationIgnored private weak var menuItem: NSMenuItem?
    @ObservationIgnored var onChange: () -> Void = {}
    private let recorderBusy: () -> Bool
    private let action: () -> Void
    @ObservationIgnored private var observation: AnyCancellable?

    init(availability: some Publisher<Bool, Never>, recorderBusy: @escaping () -> Bool,
         action: @escaping () -> Void) {
        self.recorderBusy = recorderBusy
        self.action = action
        super.init()
        observation = availability.sink { [weak self] in self?.canCheck = $0 }
    }

    var isEnabled: Bool { canCheck && !recorderBusy() }

    func add(to menu: NSMenu) {
        let item = menu.addItem(withTitle: Self.title, action: #selector(checkForUpdates), keyEquivalent: "")
        item.target = self
        item.subtitle = pending?.summary
        menuItem = item
    }

    func show(version: String, stage: SPUUserUpdateStage) {
        // Sparkle may present the same update again after it has already been prepared.
        if pending?.version == version, pending?.ready == true { return }
        setPending(PendingUpdate(version: version, ready: stage == .installing))
    }

    func userChose(_ choice: SPUUserUpdateChoice, version: String, stage: SPUUserUpdateStage) {
        if choice == .dismiss && stage == .installing {
            // A dismissed, prepared update is still installed when the app quits.
            show(version: version, stage: stage)
        } else if choice == .skip || choice == .dismiss {
            clear()
        }
    }

    func clear() { setPending(nil) }

    private func setPending(_ value: PendingUpdate?) {
        guard value != pending else { return }
        pending = value
        menuItem?.subtitle = value?.summary
        onChange()
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool { isEnabled }

    @objc func checkForUpdates() {
        guard isEnabled else { return }
        action()
    }
}
