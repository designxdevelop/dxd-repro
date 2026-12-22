import AVKit
import SwiftUI

struct PairingView: View {
    @Environment(LibraryModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var disconnect = false
    @State private var replacing = false
    @State private var confirmAuto = false

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Form {
                if let connection = model.connection {
                    Section("Paired workspace") {
                        LabeledContent("Project", value: connection.target.project)
                        LabeledContent("On send", value: connection.target.action)
                        Text(connection.origin.absoluteString).font(.footnote).foregroundStyle(.secondary)
                        Text(connection.target.impact).font(.subheadline)
                        #if targetEnvironment(simulator)
                        if CredentialStore.sessionOnly {
                            Text("This unsigned Simulator build keeps its connection only until the app closes.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        #endif
                    }
                    Section {
                        Toggle("Send automatically", isOn: Binding(
                            get: { model.automatic },
                            set: { value in
                                if value { confirmAuto = true }
                                else { model.setAutomatic(false) }
                            }
                        ))
                        .disabled(model.live != nil || model.openingPicker)
                    } footer: {
                        Text("New screen recordings send when you return to Repro. Imported videos and existing clips stay local until you send them.")
                    }
                    if !replacing && model.link.isEmpty {
                        Section {
                            Button("Pair another workspace", systemImage: "link.badge.plus") { replacing = true }
                            Button("Disconnect", systemImage: "link.badge.minus", role: .destructive) { disconnect = true }
                        }
                        .disabled(model.uploadID != nil || model.pairing)
                    }
                }
                if model.connection == nil || replacing || !model.link.isEmpty {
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
                                if model.link.isEmpty { replacing = false }
                            }
                        } label: {
                            if model.pairing { ProgressView().tint(.black) }
                            else { Text(model.connection == nil ? "Pair workspace" : "Replace workspace") }
                        }
                        .buttonStyle(PrimaryAction())
                        .disabled((try? PairLink(model.link)) == nil || model.pairing || model.uploadID != nil)
                    } footer: {
                        Text("Only pair a workspace you trust. Pairing alone never sends a recording.")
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
            .navigationTitle(model.connection == nil ? "Pair workspace" : "Workspace")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.disabled(model.pairing)
                }
            }
            .confirmationDialog("Disconnect this iPhone?", isPresented: $disconnect, titleVisibility: .visible) {
                Button("Disconnect", role: .destructive) { model.disconnect() }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("This removes the key from this iPhone and turns off automatic sending. Your local recordings stay here.")
            }
            .confirmationDialog("Send new recordings automatically?", isPresented: $confirmAuto, titleVisibility: .visible) {
                Button("Turn on automatic sending") { model.setAutomatic(true) }
                Button("Cancel", role: .cancel) {}
            } message: {
                if let connection = model.connection {
                    Text("New recordings will go to \(connection.target.project) when you return to Repro. " + connection.target.impact)
                }
            }
        }
    }
}

struct RecordingDetails: View {
    @Environment(LibraryModel.self) private var model
    let id: UUID
    @State private var player: AVPlayer?
    @State private var confirmDelete = false
    @State private var confirmSend = false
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

    private func addMoment() {
        guard var current = clip, let time = player?.currentTime().seconds, time.isFinite,
              current.info.markers.count < Limits.markers else { return }
        player?.pause()
        let ms = max(0, min(current.durationMs - 1, Int(time * 1000)))
        current.info.markers.append(Marker(atMs: ms, text: ""))
        model.update(current)
    }

    private func marker(_ index: Int, value: Marker) -> some View {
        HStack {
            Button(clockText(value.atMs / 1000)) {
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
            Button(role: .destructive) {
                guard var current = clip, current.info.markers.indices.contains(index) else { return }
                current.info.markers.remove(at: index)
                model.update(current)
            } label: {
                Image(systemName: "minus.circle").frame(width: 44, height: 44)
            }.accessibilityLabel("Remove moment")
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
        } else if let connection = model.connection {
            VStack(alignment: .leading, spacing: 8) {
                Text(connection.target.project).font(.headline)
                Text(connection.target.impact).font(.footnote).foregroundStyle(.secondary)
                Button {
                    focused = false
                    confirmSend = true
                } label: {
                    Label(clip.failed ? "Retry upload" : connection.target.action, systemImage: "paperplane")
                }
                .buttonStyle(PrimaryAction())
                .disabled(model.uploadID != nil || clip.info.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        } else {
            Button { model.showPairing() } label: {
                Label("Pair workspace to send", systemImage: "link")
            }
            .buttonStyle(PrimaryAction())
        }
    }

    var body: some View {
        ScrollView {
            if let clip, let url = model.library?.video(id) {
                VStack(alignment: .leading, spacing: 18) {
                    VideoPlayer(player: player)
                        .aspectRatio(max(aspect, 0.78), contentMode: .fit)
                        .frame(maxWidth: .infinity)
                        .background(.black)
                        .clipShape(.rect(cornerRadius: 16))
                        .task(id: id) {
                            let asset = AVURLAsset(url: url)
                            player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
                            if let track = try? await asset.loadTracks(withMediaType: .video).first,
                               let size = try? await track.load(.naturalSize), let transform = try? await track.load(.preferredTransform) {
                                let shown = size.applying(transform)
                                if shown.height != 0 { aspect = abs(shown.width / shown.height) }
                            }
                        }
                    VStack(alignment: .leading, spacing: 14) {
                        TextField("Recording title", text: field(\.title, limit: Limits.title), axis: .vertical)
                            .font(.title2.weight(.semibold)).focused($focused)
                        TextField("Add notes about the issue…", text: field(\.notes, limit: Limits.notes), axis: .vertical)
                            .lineLimit(3...8).focused($focused)
                            .padding(14).background(Color.panel, in: .rect(cornerRadius: 12))
                        ForEach(Array(clip.info.markers.enumerated()), id: \.offset) { index, value in
                            marker(index, value: value)
                        }
                        if clip.sentTo == nil {
                            Button("Mark current moment", systemImage: "bookmark") { addMoment() }
                                .font(.subheadline.weight(.medium))
                                .disabled(player == nil || clip.info.markers.count >= Limits.markers)
                        }
                    }
                    .disabled(model.uploadID == id || clip.sentTo != nil)
                    Divider()
                    delivery(clip)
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
        .confirmationDialog("Send this recording?", isPresented: $confirmSend, titleVisibility: .visible) {
            if let clip, let connection = model.connection {
                Button(connection.target.action) { model.send(clip) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            if let connection = model.connection {
                Text("The video, any audio, title, notes and markers will go to \(connection.target.project) at \(connection.origin.absoluteString). " + connection.target.impact)
            }
        }
    }
}
