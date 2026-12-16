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
