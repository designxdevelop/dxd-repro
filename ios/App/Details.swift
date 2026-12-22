import AVKit
import SwiftUI

/// The project alone isn't unique. A server may offer draft, MCP and Codex
/// pairings for the same project, and two servers may use the same name.
struct WorkspaceChoices: View {
    @Environment(LibraryModel.self) private var model
    let selected: UUID?
    let choose: (Connection) -> Void

    var body: some View {
        ForEach(model.saved.entries) { entry in
            Button {
                choose(entry)
            } label: {
                Text(entry.displayName)
                Text(entry.target.action + " · " + entry.origin.absoluteString)
                if selected == entry.id { Image(systemName: "checkmark") }
            }
        }
    }
}

struct PairingView: View {
    @Environment(LibraryModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var removing: Connection?
    @State private var adding = false
    @State private var confirmAuto = false

    private var showLink: Bool { adding || model.connection == nil || !model.link.isEmpty }

    private func entryRow(_ entry: Connection) -> some View {
        let selected = model.saved.selectedID == entry.id
        return Button {
            model.select(entry.id)
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(entry.displayName).font(.headline).foregroundStyle(.primary)
                    Text(entry.target.action).font(.subheadline).foregroundStyle(.secondary)
                    Text(entry.origin.absoluteString).font(.footnote).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                if selected {
                    Image(systemName: "checkmark").font(.headline).foregroundStyle(Color.coral)
                        .accessibilityHidden(true)
                }
            }
            .padding(.vertical, 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .swipeActions {
            Button("Disconnect", systemImage: "link.badge.minus") { removing = entry }.tint(.red)
        }
    }

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Form {
                if !showLink, let connection = model.connection {
                    Section {
                        ForEach(model.saved.entries) { entry in entryRow(entry) }
                        Button("Pair another workspace", systemImage: "link.badge.plus") { adding = true }
                    } header: {
                        Text("Paired workspaces")
                    } footer: {
                        if model.automatic {
                            Text("Switching or pairing a workspace turns off automatic sending.")
                        } else {
                            Text("Choose a default. You can change it for individual recordings.")
                        }
                        #if targetEnvironment(simulator)
                        if CredentialStore.sessionOnly {
                            Text("This unsigned Simulator build keeps pairings only until the app closes.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        #endif
                    }
                    .disabled(!model.canChangeDestination)
                    Section {
                        Toggle("Send automatically", isOn: Binding(
                            get: { model.automatic },
                            set: { value in
                                if value { confirmAuto = true }
                                else { model.setAutomatic(to: nil) }
                            }
                        ))
                        .disabled(!model.automatic && !model.canChangeDestination)
                        if model.automatic { Text(connection.target.impact).font(.subheadline) }
                    } footer: {
                        if model.automatic {
                            Text("Return to Repro to send new recordings \(model.countdownEnabled ? "after 5 seconds" : "immediately") to \(connection.displayName). Imports and existing clips stay local.")
                        } else {
                            Text("Recordings stay on this iPhone until you send them.")
                        }
                    }
                    Section {
                        Button("Disconnect \(connection.displayName)", systemImage: "link.badge.minus", role: .destructive) {
                            removing = connection
                        }
                        .disabled(!model.canChangeDestination)
                    }
                }
                if showLink {
                    Section {
                        Text("Scan the pairing code on your computer with the iPhone Camera, or paste the link here.")
                        SecureField("repro://pair?…", text: $model.link)
                            .textContentType(.oneTimeCode)
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                            .disabled(model.pairing)
                        if let link = try? PairLink(model.link) {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(link.origin.absoluteString).font(.headline)
                                if let pin = link.pin {
                                    Text("Certificate SHA-256").font(.caption).foregroundStyle(.secondary)
                                    Text(pin).font(.caption.monospaced()).textSelection(.enabled)
                                }
                            }
                            .padding(.vertical, 4)
                        } else if !model.link.isEmpty {
                            Text("Use the full pairing link from Repro.").font(.footnote).foregroundStyle(.secondary)
                        }
                        Button {
                            Task {
                                await model.pair()
                                if model.link.isEmpty { adding = false }
                            }
                        } label: {
                            if model.pairing { ProgressView().tint(.black) }
                            else { Text("Pair workspace") }
                        }
                        .buttonStyle(PrimaryAction())
                        .disabled((try? PairLink(model.link)) == nil || !model.canChangeDestination)
                    } footer: {
                        Text(model.connection == nil
                            ? "Only pair a workspace you trust. Pairing alone never sends a recording."
                            : "Only pair a workspace you trust. This becomes your default. Your other pairings stay saved and automatic sending turns off.")
                    }
                }
                if let problem = model.pairingError {
                    Section { Text(problem).foregroundStyle(Color.coral) }
                }
                Section {
                    Link("Privacy policy", destination: URL(string: "https://designxdevelop.com/repro/privacy/")!)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.ink)
            .navigationTitle(showLink ? "Pair workspace" : "Workspaces")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if showLink && model.connection != nil {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Back") {
                            model.link = ""
                            model.pairingError = nil
                            adding = false
                        }.disabled(model.pairing)
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.disabled(model.pairing)
                }
            }
            .confirmationDialog("Disconnect this workspace?", isPresented: Binding(
                get: { removing != nil }, set: { if !$0 { removing = nil } }
            ), titleVisibility: .visible, presenting: removing) { entry in
                Button("Disconnect", role: .destructive) { model.disconnect(entry.id) }
                Button("Cancel", role: .cancel) {}
            } message: { entry in
                Text("Remove \(entry.displayName) (\(entry.target.action)) at \(entry.origin.absoluteString) from this iPhone? Your other pairings and recordings stay here.")
            }
            .confirmationDialog("Send new recordings automatically?", isPresented: $confirmAuto, titleVisibility: .visible) {
                if let connection = model.connection {
                    Button("Turn on automatic sending") { model.setAutomatic(to: connection.id) }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                if let connection = model.connection {
                    Text("New recordings will go to \(connection.displayName) at \(connection.origin.absoluteString) when you return to Repro. " + connection.target.impact)
                }
            }
        }
    }
}

private struct ReviewPlayer: UIViewControllerRepresentable {
    let player: AVPlayer?
    let placing: Bool

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        AVPlayerViewController()
    }

    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {
        if controller.player !== player { controller.player = player }
        controller.showsPlaybackControls = !placing
    }
}

struct RecordingDetails: View {
    @Environment(LibraryModel.self) private var model
    let id: UUID
    @State private var player: AVPlayer?
    @State private var placing = false
    @State private var confirmDelete = false
    @State private var destinationID: UUID?
    @State private var sending: Connection?
    @State private var aspect: CGFloat = 16.0 / 9.0
    @FocusState private var focused: Bool

    private var clip: Clip? { model.clips.first { $0.id == id } }

    private func field(_ keyPath: WritableKeyPath<ClipInfo, String>, limit: Int) -> Binding<String> {
        Binding(get: { clip?.info[keyPath: keyPath] ?? "" }, set: { value in
            guard var current = clip else { return }
            current.info[keyPath: keyPath] = value.limited(to: limit)
            model.update(current)
        })
    }

    private func addMoment(x: Double? = nil, y: Double? = nil) {
        guard var current = clip, let time = player?.currentTime().seconds, time.isFinite,
              current.sentTo == nil, model.uploadID != id, current.info.markers.count < Limits.markers else { return }
        player?.pause()
        let ms = max(0, min(current.durationMs - 1, Int(time * 1000)))
        current.info.markers.append(Marker(atMs: ms, text: "", x: x, y: y))
        current.info.markers.sort { $0.atMs < $1.atMs }
        model.update(current)
        placing = false
    }

    private func pinOverlay(_ clip: Clip) -> some View {
        GeometryReader { proxy in
            let rect = AVMakeRect(aspectRatio: CGSize(width: aspect, height: 1),
                                  insideRect: CGRect(origin: .zero, size: proxy.size))
            ZStack(alignment: .topLeading) {
                if clip.info.markers.contains(where: { $0.x != nil }) {
                    TimelineView(.periodic(from: .now, by: 0.1)) { _ in
                        let time = (player?.currentTime().seconds ?? 0) * 1000
                        ZStack {
                            ForEach(Array(clip.info.markers.enumerated()), id: \.offset) { index, marker in
                                if let x = marker.x, let y = marker.y, abs(time - Double(marker.atMs)) < 500 {
                                    Text(String(index + 1)).font(.caption.bold()).foregroundStyle(.black)
                                        .frame(width: 24, height: 24).background(Color.coral, in: Circle())
                                        .overlay(Circle().stroke(.white, lineWidth: 2))
                                        .position(x: rect.minX + x * rect.width, y: rect.minY + y * rect.height)
                                }
                            }
                        }
                    }
                    .allowsHitTesting(false)
                }
                if placing {
                    Color.clear.frame(width: rect.width, height: rect.height)
                        .contentShape(Rectangle())
                        .onTapGesture { point in
                            guard rect.width > 0, rect.height > 0 else { return }
                            addMoment(x: min(1, max(0, point.x / rect.width)), y: min(1, max(0, point.y / rect.height)))
                        }
                        .position(x: rect.midX, y: rect.midY)
                }
            }
        }
    }

    @ViewBuilder private func markerControls(_ clip: Clip) -> some View {
        if clip.sentTo == nil && model.uploadID != id {
            if placing {
                Text("Tap a spot in the video to pin this moment.").font(.subheadline)
                HStack {
                    Button("Time only") { addMoment() }
                    Spacer()
                    Button("Cancel", role: .cancel) { placing = false }
                }
            } else {
                Button("Add marker", systemImage: "mappin.and.ellipse") {
                    focused = false
                    player?.pause()
                    placing = true
                }
                .frame(minHeight: 44)
                .disabled(player == nil || clip.info.markers.count >= Limits.markers)
            }
        }
    }

    private func marker(_ index: Int, value: Marker) -> some View {
        HStack {
            Text(String(index + 1)).font(.caption.bold()).foregroundStyle(.black)
                .frame(width: 24, height: 24).background(Color.coral, in: Circle())
            Button(clockText(value.atMs / 1000)) {
                player?.pause()
                player?.seek(to: CMTime(value: Int64(value.atMs), timescale: 1000),
                             toleranceBefore: .zero, toleranceAfter: .zero)
            }.font(.subheadline.monospacedDigit())
            TextField("What happened?", text: Binding(
                get: {
                    guard let current = clip, current.info.markers.indices.contains(index) else { return "" }
                    return current.info.markers[index].text
                },
                set: { text in
                    guard var current = clip, current.info.markers.indices.contains(index) else { return }
                    current.info.markers[index].text = text.limited(to: Limits.markerText)
                    model.update(current)
                }
            ), axis: .vertical)
            .focused($focused)
            .disabled(model.uploadID == id || clip?.sentTo != nil)
            Button(role: .destructive) {
                guard var current = clip, current.info.markers.indices.contains(index) else { return }
                current.info.markers.remove(at: index)
                model.update(current)
            } label: {
                Image(systemName: "minus.circle").frame(width: 44, height: 44)
            }.accessibilityLabel("Remove moment")
                .disabled(model.uploadID == id || clip?.sentTo != nil)
        }
        .font(.subheadline)
    }

    @ViewBuilder private func delivery(_ clip: Clip) -> some View {
        if model.uploadID == id {
            ProgressView(value: model.progress)
            HStack {
                Text(model.progress >= 1 ? "Waiting for workspace…" : "Sending \(Int(model.progress * 100))%")
                Spacer()
                Button("Cancel upload", role: .destructive) { model.cancelUpload() }
            }
            .font(.subheadline)
        } else if let project = clip.sentTo {
            Label("Sent to " + project, systemImage: "checkmark.circle").foregroundStyle(.secondary)
        } else if !model.saved.entries.isEmpty {
            let connection = model.saved.destination(for: clip, choice: destinationID)
            VStack(alignment: .leading, spacing: 12) {
                Menu {
                    WorkspaceChoices(selected: connection?.id) { destinationID = $0.id }
                    Button("Manage workspaces…", systemImage: "link") { model.showPairing() }
                } label: {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Send to").font(.subheadline).foregroundStyle(.secondary)
                            Text(connection?.displayName ?? "Choose workspace").font(.headline)
                            if let connection {
                                Text(connection.origin.absoluteString).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        Image(systemName: "chevron.up.chevron.down").font(.subheadline)
                    }
                    .multilineTextAlignment(.leading)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .tint(.primary)
                .disabled(model.uploadID != nil)
                if let connection {
                    let rerouting = clip.needsRerouteWarning(to: connection.id)
                    if rerouting { Text(rerouteWarning).font(.footnote).foregroundStyle(Color.coral) }
                    Text(connection.target.impact).font(.footnote).foregroundStyle(.secondary)
                    Button {
                        focused = false
                        sending = connection
                    } label: {
                        Label(clip.failed && !rerouting ? "Retry upload" : connection.target.action, systemImage: "paperplane")
                    }
                    .buttonStyle(PrimaryAction())
                    .disabled(model.uploadID != nil || clip.info.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } else if clip.failed {
                    Text("Choose a workspace to try again. Check for a previous upload first.").font(.footnote)
                }
            }
        } else {
            Button { model.showPairing() } label: {
                Label("Pair workspace to send", systemImage: "link")
            }
            .buttonStyle(PrimaryAction())
        }
    }

    private let rerouteWarning = "Your previous upload may have arrived. Sending with a different pairing can create a second recording or start another run."

    var body: some View {
        ScrollView {
            if let clip, let url = model.library?.video(id) {
                VStack(alignment: .leading, spacing: 18) {
                    ReviewPlayer(player: player, placing: placing)
                        .aspectRatio(max(aspect, 0.78), contentMode: .fit)
                        .frame(maxWidth: .infinity)
                        .background(.black)
                        .overlay { pinOverlay(clip) }
                        .clipShape(.rect(cornerRadius: 16))
                        .task(id: id) {
                            let asset = AVURLAsset(url: url)
                            player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
                            if let track = try? await asset.loadTracks(withMediaType: .video).first,
                               let size = try? await track.load(.naturalSize), let transform = try? await track.load(.preferredTransform) {
                                let shown = size.applying(transform)
                                if shown.height != 0 && shown.width != 0 { aspect = abs(shown.width / shown.height) }
                            }
                        }
                    markerControls(clip)
                    ForEach(Array(clip.info.markers.enumerated()), id: \.offset) { index, value in
                        marker(index, value: value)
                    }
                    VStack(alignment: .leading, spacing: 14) {
                        TextField("Recording title", text: field(\.title, limit: Limits.title), axis: .vertical)
                            .font(.title2.weight(.semibold)).focused($focused)
                        TextField("Add notes about the issue…", text: field(\.notes, limit: Limits.notes), axis: .vertical)
                            .lineLimit(3...8).focused($focused)
                            .padding(14).background(Color.panel, in: .rect(cornerRadius: 12))
                    }
                    .disabled(model.uploadID == id || clip.sentTo != nil)
                    Divider()
                    delivery(clip).disabled(placing)
                    Button("Delete recording", systemImage: "trash", role: .destructive) {
                        confirmDelete = true
                    }.disabled(model.uploadID == id).padding(.vertical)
                }
                .frame(maxWidth: 600)
                .padding(18)
            }
        }
        .background(Color.ink.ignoresSafeArea())
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("Recording")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                if let url = model.library?.video(id) {
                    ShareLink(item: url, subject: Text(clip?.info.title ?? "Recording")) {
                        Label("Share video", systemImage: "square.and.arrow.up")
                    }
                }
            }
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { focused = false }
            }
        }
        .onDisappear { player?.pause() }
        .confirmationDialog("Delete this recording from your iPhone?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete recording", role: .destructive) {
                player?.pause()
                player = nil
                model.delete(id)
            }
            Button("Cancel", role: .cancel) {}
        } message: { Text("This removes the local video, notes and markers. Copies you’ve sent are unchanged.") }
        .confirmationDialog("Send this recording?", isPresented: Binding(
            get: { sending != nil }, set: { if !$0 { sending = nil } }
        ), titleVisibility: .visible, presenting: sending) { connection in
            if let clip {
                let rerouting = clip.needsRerouteWarning(to: connection.id)
                Button(rerouting ? "Send with this pairing" : connection.target.action) {
                    model.send(clip, to: connection.id, confirmedReroute: rerouting)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { connection in
            let warning = clip?.needsRerouteWarning(to: connection.id) == true ? rerouteWarning + "\n\n" : ""
            Text(warning + "The video, any audio, title, notes and markers will go to \(connection.displayName) at \(connection.origin.absoluteString). " + connection.target.impact)
        }
    }
}
