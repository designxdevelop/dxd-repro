import SwiftUI

@main
struct ReproApp: App {
    @State private var model = LibraryModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            NavigationStack(path: $model.path) {
                HomeView()
                    .navigationDestination(for: UUID.self) { id in RecordingDetails(id: id) }
            }
            .disabled(model.countdownClip != nil)
            .overlay {
                if let id = model.countdownClip {
                    ZStack {
                        Color.ink.opacity(0.94).ignoresSafeArea()
                        VStack(spacing: 18) {
                            Text("Sending in \(model.secondsLeft)s").font(.title.bold()).monospacedDigit()
                            Text(model.connection?.displayName ?? "").foregroundStyle(.secondary)
                            Button("Review") { model.finishCountdown(id, review: true) }
                                .buttonStyle(PrimaryAction())
                            Button("Send now") { model.finishCountdown(id, sendNow: true) }
                            Button("Cancel", role: .cancel) { model.finishCountdown(id) }
                        }
                        .padding(24).frame(maxWidth: 420)
                    }
                    .task(id: id) { await model.runCountdown(id) }
                }
            }
            .onChange(of: model.path) { model.navigationChanged() }
            .environment(model)
            .preferredColorScheme(.dark)
            .tint(.coral)
            .sheet(isPresented: $model.showingPairing, onDismiss: {
                model.link = ""
                model.refresh()
            }) {
                PairingView()
                    .environment(model)
                    .tint(.coral)
                    .preferredColorScheme(.dark)
                    .interactiveDismissDisabled(model.pairing)
            }
            .task(id: phase) { await model.sceneChanged(phase) }
            .onOpenURL { model.showPairing($0) }
            .alert("Repro", isPresented: Binding(get: { model.problem != nil }, set: { if !$0 { model.problem = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(model.problem ?? "") }
        }
    }
}
