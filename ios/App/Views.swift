import AVFoundation
import PhotosUI
import SwiftUI

struct PrimaryAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .multilineTextAlignment(.center)
            .padding(.horizontal, 12).padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(Color.coral, in: .rect(cornerRadius: 13))
            .foregroundStyle(Color.black)
            .opacity(enabled ? (configuration.isPressed ? 0.75 : 1) : 0.48)
            .contentShape(Rectangle())
    }
}

private struct ClockPanel: View {
    @Environment(LibraryModel.self) private var model
    var body: some View {
        ZStack {
            Trace()
            VStack(spacing: 10) {
                TimelineView(.periodic(from: .now, by: 1)) { time in
                    let seconds = model.live.map { Int(time.date.timeIntervalSince($0.started)) } ?? 0
                    Text(clockText(seconds))
                        .font(.system(size: 48, weight: .medium))
                        .monospacedDigit().tracking(-2.5)
                        .contentTransition(.numericText())
                        .accessibilityLabel("Elapsed time, " + clockText(seconds))
                }
                HStack(spacing: 6) {
                    Circle().fill(model.live == nil ? Color.secondary : .coral).frame(width: 6, height: 6)
                    Text(model.finishing ? "Saving" : model.live != nil ? "Recording" : "Ready to record")
                        .font(.footnote)
                }
                .foregroundStyle(.secondary)
            }
            .padding(.bottom, 13)
        }
        .frame(height: 218)
        .background(Color.ink)
    }
}

private struct RecorderPanel: View {
    @Environment(LibraryModel.self) private var model
    @State private var autoDestination: Connection?
    @State private var countdown = false

    var body: some View {
        VStack(spacing: 0) {
            ClockPanel()
            Divider()
            VStack(spacing: 14) {
                if let live = model.live {
                    Label(live.hasMicrophone ? "Microphone on" : "Screen only",
                          systemImage: live.hasMicrophone ? "mic" : "mic.slash")
                        .font(.subheadline).foregroundStyle(.secondary)
                } else {
                    HStack {
                        Label("Screen", systemImage: UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone")
                        Spacer()
                        Label("Choose mic at start", systemImage: "mic")
                    }
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 4)
                }
                HStack {
                    Text("On stop").foregroundStyle(.secondary)
                    Spacer()
                    Menu {
                        Button("Always review", systemImage: model.automatic ? "internaldrive" : "checkmark") {
                            model.setAutomatic(to: nil)
                        }
                        if !model.saved.entries.isEmpty {
                            ForEach([true, false], id: \.self) { timed in
                                Section(timed ? "5-second countdown" : "Send immediately") {
                                    WorkspaceChoices(selected: model.automatic && model.countdownEnabled == timed ? model.connection?.id : nil) {
                                        countdown = timed
                                        autoDestination = $0
                                    }
                                    .disabled(!model.canChangeDestination)
                                }
                            }
                        }
                        Button(model.connection == nil ? "Pair workspace…" : "Manage workspaces…", systemImage: "link") {
                            model.showPairing()
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: model.automatic ? "paperplane" : "internaldrive")
                            Text(model.automatic ? (model.countdownEnabled ? "5-second countdown" : "Send immediately") : "Always review")
                                .lineLimit(2).truncationMode(.middle)
                            Spacer(minLength: 6)
                            Image(systemName: "chevron.down").font(.caption).foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .frame(maxWidth: 224, minHeight: 44)
                        .background(.white.opacity(0.018), in: .rect(cornerRadius: 11))
                        .overlay(RoundedRectangle(cornerRadius: 11).stroke(Color.hairline))
                    }
                    .tint(.primary)
                    .disabled(!model.automatic && !model.canChangeDestination)
                }
                .font(.subheadline)
                if model.automatic, let workspace = model.connection {
                    Text("\(workspace.target.action) · \(workspace.displayName)\nReturn to Repro after stopping. " + workspace.target.impact)
                        .font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
                }
                if #available(iOS 27, *) {
                    Button {
                        model.capture()
                    } label: {
                        if model.openingPicker || model.finishing { ProgressView().tint(.black) }
                        else if model.live != nil { Label("Stop recording", systemImage: "stop.fill") }
                        else { Label("Start recording", systemImage: "record.circle") }
                    }
                    .buttonStyle(PrimaryAction())
                    .disabled(model.library == nil || model.finishing || model.openingPicker || model.importing)
                } else {
                    HStack(spacing: 8) {
                        Text(model.live == nil ? "Tap to start a broadcast" : "Tap to stop the broadcast")
                            .font(.subheadline.weight(.semibold))
                        Image(systemName: "arrow.right")
                        BroadcastPicker().frame(width: 48, height: 50)
                    }
                    .padding(.horizontal, 10)
                    .frame(maxWidth: .infinity, minHeight: 50)
                    .background(Color.coral, in: .rect(cornerRadius: 13))
                    .foregroundStyle(Color.black)
                }
            }
            .padding(16)
        }
        .background(Color.panel)
        .clipShape(.rect(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(Color.hairline))
        .confirmationDialog("Send new screen recordings automatically?", isPresented: Binding(
            get: { autoDestination != nil }, set: { if !$0 { autoDestination = nil } }
        ), titleVisibility: .visible, presenting: autoDestination) { connection in
            Button(countdown ? "Use 5-second countdown" : "Send immediately") { model.setAutomatic(to: connection.id, countdown: countdown) }
            Button("Cancel", role: .cancel) {}
        } message: { connection in
            Text("When you return to Repro, new recordings will go \(countdown ? "after 5 seconds" : "immediately") to \(connection.displayName) at \(connection.origin.absoluteString). " + connection.target.impact)
        }
    }
}

private struct ClipRow: View {
    @Environment(LibraryModel.self) private var model
    let clip: Clip
    @State private var thumbnail: UIImage?

    private var status: String {
        if model.uploadID == clip.id { return "Sending · \(Int(100 * model.progress))%" }
        if let sent = clip.sentTo { return "Sent to " + sent }
        if clip.failed { return "Tap to retry" }
        return clip.created.formatted(date: .abbreviated, time: .shortened)
    }

    var body: some View {
        HStack(spacing: 13) {
            ZStack(alignment: .bottomTrailing) {
                Color.panel
                if let thumbnail {
                    Image(uiImage: thumbnail).resizable().scaledToFill().frame(width: 92, height: 60)
                } else { Image(systemName: "film").foregroundStyle(.secondary).frame(width: 92, height: 60) }
                Text(clockText(clip.durationMs / 1000)).font(.caption2.monospacedDigit()).foregroundStyle(.white)
                    .padding(3).background(.black.opacity(0.78), in: .rect(cornerRadius: 4)).padding(4)
            }
            .frame(width: 92, height: 60)
            .clipShape(.rect(cornerRadius: 9))
            VStack(alignment: .leading, spacing: 5) {
                Text(clip.info.title.isEmpty ? "Untitled" : clip.info.title).font(.subheadline.weight(.medium)).lineLimit(2)
                Text(status).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
        }
        .padding(.vertical, 14)
        .contentShape(Rectangle())
        .task(id: clip.id) {
            guard let url = model.library?.video(clip.id) else { return }
            let generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
            generator.appliesPreferredTrackTransform = true
            generator.maximumSize = .init(width: 320, height: 320)
            if let item = try? await generator.image(at: .zero) { thumbnail = UIImage(cgImage: item.image) }
        }
    }
}

struct HomeView: View {
    @Environment(LibraryModel.self) private var model
    @State private var selected: PhotosPickerItem?
    @State private var query = ""
    @State private var search = false
    @State private var oldest = false

    private var matching: [Clip] {
        let matches = model.clips.filter { query.isEmpty || $0.info.title.localizedCaseInsensitiveContains(query)
            || $0.info.notes.localizedCaseInsensitiveContains(query) }
        return oldest ? Array(matches.reversed()) : matches
    }

    var body: some View {
        let importing = model.importing
        VStack(spacing: 0) {
            HStack(spacing: 9) {
                ReproMark().fill(Color.coral, style: FillStyle(eoFill: true))
                    .frame(width: 23, height: 23).accessibilityHidden(true)
                Text("Repro").font(.title3.bold()).tracking(-0.9)
                Text("/").foregroundStyle(.tertiary)
                Group {
                    if model.saved.entries.count > 1 {
                        Menu {
                            Section(model.automatic ? "Switching turns off automatic sending" : "Default workspace") {
                                WorkspaceChoices(selected: model.connection?.id) { model.select($0.id) }
                                    .disabled(!model.canChangeDestination)
                            }
                            Button("Manage workspaces…", systemImage: "link") { model.showPairing() }
                        } label: { workspaceLabel }
                    } else {
                        Button { model.showPairing() } label: { workspaceLabel }
                    }
                }
                .tint(.secondary)
                Spacer(minLength: 0)
                Button { model.showPairing() } label: {
                    Image(systemName: model.connection == nil ? "cable.connector" : "link")
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .tint(.primary).accessibilityLabel(model.connection == nil ? "Pair workspace" : "Workspace settings")
            }
            .padding(.leading, 19).padding(.trailing, 8).frame(minHeight: 62)
            Divider()
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 6) {
                        Text("New recording").font(.title2.weight(.semibold)).tracking(-0.75)
                        Spacer(minLength: 0)
                        PhotosPicker(selection: $selected, matching: .videos, preferredItemEncoding: .current) {
                            if importing { ProgressView().frame(width: 110, height: 40) }
                            else {
                                Label("Import video", systemImage: "square.and.arrow.down")
                                    .font(.footnote.weight(.medium))
                                    .padding(.horizontal, 12).frame(height: 36)
                                    .background(.white.opacity(0.025), in: .rect(cornerRadius: 10))
                                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color.hairline))
                                    .frame(minHeight: 44)
                            }
                        }
                        .tint(.primary)
                        .disabled(model.importing || model.live != nil || model.library == nil)
                    }
                    .padding(.top, 20).padding(.bottom, 12)
                    RecorderPanel()
                    HStack(spacing: 0) {
                        Text("Recordings").font(.title3.weight(.semibold)).tracking(-0.6)
                        Spacer()
                        if !model.clips.isEmpty {
                            Button {
                                search.toggle()
                                if !search { query = "" }
                            } label: {
                                Image(systemName: "magnifyingglass").frame(width: 44, height: 44)
                            }.accessibilityLabel("Search recordings")
                            Menu {
                                Picker("Order", selection: $oldest) {
                                    Text("Newest first").tag(false)
                                    Text("Oldest first").tag(true)
                                }
                            } label: {
                                Image(systemName: "line.3.horizontal.decrease").frame(width: 44, height: 44)
                            }.accessibilityLabel("Sort recordings")
                        }
                    }
                    .tint(.secondary).padding(.top, 30).frame(minHeight: 77)
                    if search {
                        TextField("Search titles and notes", text: $query)
                            .textFieldStyle(.roundedBorder).padding(.bottom, 12)
                    }
                    Divider()
                    if model.clips.isEmpty {
                        HStack(alignment: .center, spacing: 13) {
                            Image(systemName: "rectangle.stack").font(.title3).foregroundStyle(.secondary)
                            Text("Screen recordings and imported videos will appear here.")
                                .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }.padding(.vertical, 20)
                    } else if matching.isEmpty {
                        Text("No matching recordings").foregroundStyle(.secondary).padding(.vertical)
                    } else {
                        ForEach(matching) { clip in
                            NavigationLink(value: clip.id) { ClipRow(clip: clip) }.buttonStyle(.plain)
                            Divider()
                        }
                    }
                }
                .padding(.horizontal, 18).padding(.bottom, 40)
                .frame(maxWidth: 620)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable { model.refresh() }
        }
        .background(Color.ink.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: selected) { _, item in
            guard let item else { return }
            selected = nil
            Task { await model.importVideo(item) }
        }
    }

    private var workspaceLabel: some View {
        HStack(spacing: 5) {
            Text(model.connection?.displayName ?? "On this device")
                .lineLimit(1).truncationMode(.middle)
            Image(systemName: "chevron.down").font(.caption2)
        }
        .frame(minHeight: 44)
        .font(.subheadline)
    }
}
