import SwiftUI
import ReproVisuals

struct ReproStatusMark: View {
    let hasUpdate: Bool

    var body: some View {
        HStack(spacing: 3) {
            ReproMark().fill(.black, style: FillStyle(eoFill: true)).frame(width: 17, height: 17)
            if hasUpdate {
                Image(systemName: "arrow.down.circle.fill").font(.system(size: 12)).foregroundStyle(.black)
            }
        }
    }
}

struct UpdateNotice: View {
    let update: PendingUpdate
    let check: () -> Void

    var body: some View {
        Button(action: check) {
            HStack(spacing: 9) {
                Image(systemName: update.ready ? "checkmark.circle.fill" : "arrow.down.circle.fill")
                    .foregroundStyle(Color.coral)
                Text(update.ready ? "Update ready" : "Update available")
                    .fontWeight(.medium)
                Text(update.version).foregroundStyle(.secondary).lineLimit(1)
                Spacer(minLength: 4)
                Text(update.ready ? "Install…" : "View…").fontWeight(.medium).foregroundStyle(Color.coral)
            }
            .font(.system(size: 13))
            .padding(.horizontal, 16).frame(height: 38)
            .background(Color.panel)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(update.summary)
        .accessibilityHint("Opens the update window.")
        .overlay(alignment: .bottom) { Divider() }
    }
}

private struct ActionButton: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 14, weight: .semibold))
            .frame(maxWidth: .infinity, minHeight: 40)
            .foregroundStyle(.black)
            .background(Color.coral, in: .rect(cornerRadius: 10))
            .opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.55)
    }
}

private struct RowLabel: View {
    let text: String
    let icon: String
    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: icon).imageScale(.medium).frame(width: 16)
            Text(text).lineLimit(1).minimumScaleFactor(0.92)
            Spacer(minLength: 0)
            Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(.secondary)
        }
        .font(.system(size: 13, weight: .medium))
        .padding(.horizontal, 8).frame(height: 34)
        .background(.white.opacity(0.028), in: .rect(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(.white.opacity(0.115)))
        .contentShape(Rectangle())
    }
}

struct RecorderMenu: View {
    @Bindable var model: Recorder
    var updates: UpdateCommand? = nil
    @State private var choices: [RepositoryChoice] = []
    @State private var connecting = false
    @State private var apply = false
    @State private var allowDirty = true
    @State private var astra = false
    @State private var password = ""
    @State private var showNotes = false
    @State private var confirmDiscard = false
    @State private var confirmAndroidTools = false

    var body: some View {
        VStack(spacing: 0) {
            header
            if !model.working, !model.screenRequested, choices.isEmpty, let updates, let pending = updates.pending {
                UpdateNotice(update: pending, check: updates.checkForUpdates)
                    .disabled(!updates.isEnabled)
            }
            if model.phase == .reviewing, let take = model.current {
                RecordingReview(model: model, take: take).id(take.id)
            } else if !choices.isEmpty, !model.screenRequested { connection }
            else {
                meter
                VStack(alignment: .leading, spacing: 13) {
                    if model.phase == .idle {
                        selection
                        notices
                    } else {
                        liveControls
                    }
                }
                .padding(16)
                .background(Color.panel)
                if !model.working { footer }
            }
        }
        .frame(width: model.phase == .reviewing ? 560 : 356)
        .fixedSize(horizontal: false, vertical: true)
        .background(Color.ink)
        .preferredColorScheme(.dark)
        .tint(.coral)
        .buttonStyle(.plain)
        .environment(\.colorScheme, .dark)
    }

    private var header: some View {
        HStack(spacing: 7) {
            ReproMark().fill(Color.coral, style: FillStyle(eoFill: true)).frame(width: 20, height: 20)
            Text("Repro").font(.system(size: 18, weight: .semibold)).tracking(-0.65)
            Text("/").foregroundStyle(.tertiary).font(.system(size: 16))
            if model.working {
                Text(model.current?.project ?? model.project).foregroundStyle(.secondary).lineLimit(1)
            } else {
                Menu {
                    Text("Workspaces")
                    ForEach(model.workspace?.projects ?? [], id: \.self) { project in
                        let repo = model.workspace?.repositories.first { $0.project == project }
                        let title = repo.map { $0.folderName == project ? project : project + " · " + $0.folderName } ?? project
                        Button { model.choose(project: project) } label: {
                            Label(title, systemImage: model.project == project ? "checkmark" : repo == nil ? "folder" : "arrow.triangle.branch")
                        }
                        .help(repo?.repo ?? project)
                    }
                    Divider()
                    Button("Add repository…", action: pickFolder)
                    Button("Manage repositories…") { model.open("setup/repository") }
                } label: {
                    HStack(spacing: 5) {
                        Text(model.workspace == nil ? "On this Mac" : model.project)
                            .lineLimit(1).truncationMode(.middle)
                        Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
                    }.foregroundStyle(.white.opacity(0.72))
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize(horizontal: false, vertical: true)
                .disabled(model.workspace == nil || !choices.isEmpty || model.loading)
                .accessibilityLabel("Switch workspace, currently " + model.project)
                .help(model.binding?.repo ?? "Switch workspace")
            }
            Spacer(minLength: 5)
            if !model.working {
                Button { model.open("setup/settings") } label: {
                    Image(systemName: "gearshape").frame(width: 22, height: 24)
                }
                .help("Settings & transcription").accessibilityLabel("Settings").disabled(model.workspace == nil)
                Menu {
                    Button("Open Repro", action: model.openRepro).disabled(!model.canOpenRepro)
                    Button("Open Library", action: model.openLibrary).keyboardShortcut("l").disabled(model.workspace == nil)
                    Divider()
                    Button("Add repository…", action: pickFolder)
                    Button("Manage repositories…") { model.open("setup/repository") }.disabled(model.workspace == nil)
                    Button("Codex & MCP…") { model.open("setup/codex") }.disabled(model.workspace == nil)
                    Button("Settings…") { model.open("setup/settings") }.disabled(model.workspace == nil)
                    Button("Pair phone (beta)…") { model.open("setup/devices") }.disabled(model.workspace == nil)
                    Divider()
                    Button("Show local recordings") { model.reveal() }
                    Button("Refresh workspace") { Task { await model.refresh() } }
                    Divider()
                    Button("About Repro", action: about)
                    if let updates {
                        Button(UpdateCommand.title, action: updates.checkForUpdates)
                            .disabled(!updates.isEnabled)
                    }
                    Button("Quit Repro") { NSApplication.shared.terminate(nil) }.keyboardShortcut("q")
                } label: {
                    Image(systemName: "ellipsis.circle").font(.system(size: 16)).frame(width: 23, height: 24)
                }.menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
                    .accessibilityLabel("More options")
            }
        }
        .padding(.horizontal, 16).frame(height: 51)
        .background(Color.panel)
        .overlay(alignment: .bottom) { Divider() }
    }

    private var meter: some View {
        ZStack {
            Trace()
            VStack(spacing: 4) {
                Text(model.working ? model.elapsedLabel : "00:00")
                    .font(.system(size: 40, weight: .medium)).tracking(-1.5).monospacedDigit()
                HStack(spacing: 5) {
                    Circle().fill(model.active ? Color.coral : Color.gray).frame(width: 5, height: 5)
                    Text(model.status).font(.system(size: 11)).foregroundStyle(.white.opacity(0.71))
                }
            }.offset(y: -8)
        }
        .frame(height: 137)
        .overlay(alignment: .bottom) { Divider() }
    }

    @ViewBuilder private var selection: some View {
        if model.signIn {
            HStack {
                SecureField("Workspace password", text: $password).onSubmit(login)
                Button("Unlock", action: login).buttonStyle(.bordered).disabled(password.isEmpty)
            }
        }
        HStack(spacing: 9) {
            if model.screenRequested {
                Label("Screen or window", systemImage: Source.display.symbol)
                    .fontWeight(.medium).frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Menu {
                    ForEach(Source.allCases) { source in
                        Button { model.source = source } label: { Label(source.title, systemImage: source.symbol) }
                    }
                } label: { RowLabel(text: model.source.title, icon: model.source.symbol) }
                    .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).accessibilityLabel("Recording source")
            }
            Menu {
                Toggle("Mac microphone", isOn: $model.microphone)
                if !model.source.isUSB { Toggle("Computer audio", isOn: $model.computerAudio) }
            } label: {
                RowLabel(text: model.microphone ? "Mic on" : "Mic off",
                         icon: model.microphone ? "mic" : "mic.slash")
            }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).frame(width: 110)
            .accessibilityLabel("Audio inputs")
        }
        if model.screenRequested {
            Text(model.computerAudio ? "Sharing starts recording with computer audio." : "Recording starts when you share.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        } else if model.source != .display || (model.computerAudio && !model.source.isUSB) {
            Text(model.needsAndroidTool ? "Android USB uses scrcpy and adb. Install them for Repro or record a mirrored window."
                 : model.source.help + (model.computerAudio && !model.source.isUSB ? " Computer audio is on." : ""))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        HStack {
            Text("Destination").foregroundStyle(.secondary)
            Spacer()
            Menu {
                Button("Run Codex") {
                    if model.canRun { model.choose(delivery: .codex) }
                    else if model.binding == nil { pickFolder() }
                    else { model.open("setup/repository") }
                }
                Button("Send to MCP") { model.choose(delivery: .mcp) }
                Button("Save draft") { model.choose(delivery: .draft) }
            } label: {
                RowLabel(text: model.modeLabel,
                         icon: model.delivery == .codex ? "terminal" : model.delivery == .mcp ? "cable.connector" : "doc")
            }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).frame(width: 212)
            .disabled(model.offline || model.loading).accessibilityLabel("Destination")
        }
        if !model.offline {
            Picker("After recording", selection: $model.afterRecording) {
                ForEach(Recorder.AfterRecording.allCases, id: \.self) { mode in
                    Text(mode.rawValue).tag(mode)
                }
            }.pickerStyle(.menu)
        }
        if model.screenRequested && !model.offline {
            Text(model.destinationNotice).font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        } else if let repo = model.binding, model.delivery == .codex {
            Button { model.open("setup/repository") } label: {
                Label((repo.apply ? "Local edits · " : "Review only · ") + repo.folderName, systemImage: "folder")
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            }
            .help(repo.repo + " · Edit repository settings")
        } else if model.delivery == .mcp {
            Text("Agents connected to \(model.project) can read this clip.")
                .font(.caption).foregroundStyle(.secondary)
        }
        if !model.screenRequested, let notice = model.cloudNotice {
            Text(notice).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        if showNotes || !model.notes.isEmpty {
            TextField("What needs fixing?", text: $model.notes, axis: .vertical)
                .textFieldStyle(.roundedBorder).lineLimit(2...4)
                .onChange(of: model.notes) { _, text in if text.count > 4000 { model.notes = String(text.prefix(4000)) } }
        }
        if model.needsAndroidTool {
            Button { confirmAndroidTools = true } label: {
                Label(model.installingTools ? "Installing Android USB tools…" : "Install Android USB tools",
                      systemImage: "arrow.down.circle")
            }
            .buttonStyle(ActionButton()).disabled(model.installingTools)
            .alert("Install Android USB tools?", isPresented: $confirmAndroidTools) {
                Button("Cancel", role: .cancel) {}
                Button("Install") { Task { await model.installAndroidTools() } }
            } message: {
                Text("Download scrcpy 5.1 from Genymobile’s GitHub release, verify its checksum and save it in Repro’s Application Support folder. This won’t access a phone.")
            }
        } else {
            let choice = model.confirmation
            Button { Task { await model.start(confirmed: choice) } } label: {
                Label(model.screenRequested ? "Choose screen or window" : "Start recording", systemImage: "record.circle")
            }
            .buttonStyle(ActionButton()).disabled(model.loading)
            if model.screenRequested {
                Button("Cancel", role: .cancel) {
                    model.dismissScreenRequest()
                    model.hidePanel()
                }.keyboardShortcut(.cancelAction).frame(maxWidth: .infinity)
            }
        }
    }

    @ViewBuilder private var notices: some View {
        if let error = model.error {
            HStack {
                Text(error).foregroundStyle(Color.coral).font(.caption).fixedSize(horizontal: false, vertical: true)
                Spacer()
                Button("Refresh") { Task { await model.refresh() } }.font(.caption).help("Refresh workspace")
            }
        } else if let workspace = model.workspace, !workspace.media {
            Text("Recordings stay on this Mac. Install FFmpeg and restart Repro for the library and agent handoff.")
                .font(.caption).foregroundStyle(.secondary)
        }
        if let notice = model.notice { Text(notice).font(.caption).foregroundStyle(.secondary) }
        if model.workspace?.transcription == false && model.microphone {
            Button { model.open("setup/settings") } label: {
                Label("Speech transcription is off · Set up in Settings", systemImage: "waveform")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        interruptedRecordings
        if !model.pending.isEmpty {
            Divider()
            HStack {
                Menu {
                    Button("Open folder") { model.reveal() }
                    Divider()
                    ForEach(model.pending) { take in
                        Button("Review · " + take.project + " · " + take.title) { model.review(take) }
                    }
                } label: {
                    Label("Saved on Mac (\(model.pending.count))", systemImage: "folder")
                }.menuStyle(.button).buttonStyle(.plain).fixedSize()
                Spacer()
                if !model.retryable.isEmpty {
                    Menu("Retry") {
                        ForEach(model.retryable) { take in
                            Button(take.delivery.label + " · " + take.project + " · " + take.title) { model.send(take) }
                        }
                    }.menuStyle(.button).buttonStyle(.plain).fixedSize()
                }
            }.font(.caption)
        }
    }

    @ViewBuilder private var interruptedRecordings: some View {
        if let first = model.interrupted.first {
            let count = model.interrupted.count
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Label(count == 1 ? "Interrupted recording" : "\(count) interrupted recordings",
                          systemImage: "exclamationmark.triangle")
                    Spacer()
                    if count == 1 {
                        Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting(first.files) }
                            .help(first.label)
                    } else {
                        Menu("Show in Finder") {
                            ForEach(model.interrupted) { item in
                                Button(item.label) { NSWorkspace.shared.activateFileViewerSelecting(item.files) }
                            }
                        }.menuStyle(.button).buttonStyle(.plain).fixedSize()
                    }
                }
                Text("Partial files stay on this Mac and may not play.").foregroundStyle(.secondary)
            }.font(.caption)
        }
    }

    @ViewBuilder private var liveControls: some View {
        if model.active {
            HStack {
                Label(model.modeLabel, systemImage: model.source.symbol)
                Spacer()
                let count = model.current?.markers.count ?? 0
                Text(count == 1 ? "1 mark" : "\(count) marks").foregroundStyle(.secondary)
            }
            TextField("Add a note to this moment", text: $model.markerText)
                .onSubmit { model.mark() }.textFieldStyle(.roundedBorder)
            HStack {
                Button { model.mark() } label: { Label("Mark", systemImage: "flag") }
                    .buttonStyle(.bordered).controlSize(.large)
                    .disabled((model.current?.markers.count ?? 0) >= 100)
                Button { model.stop() } label: { Label("Stop recording", systemImage: "stop.fill") }
                    .buttonStyle(ActionButton())
            }
            HStack {
                Text(model.shortcuts ? "⌃⇧M  Mark      ⌃⇧R  Stop" : "Right-click the timer to mark")
                    .font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("Discard") { confirmDiscard = true }.font(.caption)
                    .confirmationDialog("Discard this recording?", isPresented: $confirmDiscard) {
                        Button("Discard recording", role: .destructive) { model.stop(discard: true) }
                        Button("Keep recording", role: .cancel) {}
                    }
            }
        } else if model.phase == .selecting {
            HStack {
                Text(model.source.title)
                Spacer()
                Button("Cancel") { model.stop(discard: true) }.buttonStyle(.bordered)
            }
        } else if model.phase == .countdown, let take = model.current {
            HStack {
                Text(take.delivery.label + " · " + take.project).lineLimit(1)
                Spacer()
                Button("Cancel", action: model.keepLocal).help("Keep on this Mac")
            }
            if let notice = model.reviewNotice {
                Text(notice).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Button("Review") { model.review(take) }.buttonStyle(ActionButton())
                if model.canSaveDraft {
                    Button("Save draft", action: model.saveCurrentAsDraft).buttonStyle(.bordered).controlSize(.large)
                }
                Button(take.delivery == .draft ? "Save now" : "Send now", action: model.sendCurrent)
                    .buttonStyle(.bordered).controlSize(.large)
            }
        } else if model.phase == .sending {
            ProgressView(value: model.progress).tint(.coral)
        } else {
            Label("Finishing your recording…", systemImage: "film")
        }
    }

    private var footer: some View {
        VStack(spacing: 12) {
            if let latest = model.latest {
                Button { model.open("recordings/" + latest.id) } label: {
                    HStack(spacing: 10) {
                        Image(systemName: latest.running ? "hourglass" : "play.rectangle").foregroundStyle(.secondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(latest.title).lineLimit(1).fontWeight(.medium)
                            Text(latest.summary).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                    }.contentShape(Rectangle())
                }
                Divider()
            }
            HStack {
                if model.binding == nil && !model.offline {
                    Button(action: pickFolder) { Label("Connect repo", systemImage: "point.3.connected.trianglepath.dotted") }
                } else {
                    Button { model.open("setup/codex") } label: { Label("Codex & MCP", systemImage: "powerplug") }
                        .disabled(model.workspace == nil)
                }
                Spacer()
                Button { showNotes.toggle() } label: { Image(systemName: "square.and.pencil") }
                    .accessibilityLabel("Add feedback notes").help("Add feedback notes")
                Button(action: model.openRepro) { Label("Open Repro", systemImage: "macwindow") }
                    .help("Browse recordings and sessions")
                    .accessibilityHint("Shows recordings and sessions in the full window.")
                    .disabled(!model.canOpenRepro).padding(.leading, 9)
            }.font(.system(size: 12, weight: .medium)).foregroundStyle(.white.opacity(0.78))
        }.padding(.vertical, 14).padding(.horizontal, 16)
    }

    private func about() {
        model.hidePanel()
        let credits = NSMutableAttributedString(string: "FFmpeg and FFprobe run as separate programs under the GNU LGPL 2.1 or later.\n")
        let source = URL(string: "https://designxdevelop.com/repro/downloads/ffmpeg-9.1.tar.xz")!
        credits.append(NSAttributedString(string: "FFmpeg source", attributes: [.link: source]))
        if let license = Bundle.main.url(forResource: "FFmpeg", withExtension: "txt", subdirectory: "Licenses") {
            credits.append(NSAttributedString(string: "   ·   "))
            credits.append(NSAttributedString(string: "License", attributes: [.link: license]))
        }
        NSApp.activate()
        NSApp.orderFrontStandardAboutPanel(options: [.credits: credits])
    }

    private func login() {
        let value = password
        password = ""
        Task { await model.login(value) }
    }

    private func pickFolder() {
        guard model.workspace?.localAgent == "ready" else {
            if model.workspace != nil { model.open("setup/repository") }
            return
        }
        let picker = repositoryPanel(multiple: true)
        model.hidePanel()
        NSApp.activate()
        if picker.runModal() == .OK {
            choices = picker.urls.map(RepositoryChoice.init)
            apply = false
            allowDirty = true
            astra = false
            model.error = nil
        }
        model.openPanel()
    }

    private var connection: some View {
        let many = choices.count > 1
        let names = choices.map { $0.project.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        let invalid = names.contains { $0.isEmpty || $0.utf16.count > 100 }
        let duplicate = Set(names).count != choices.count
        let action = many ? "Add \(choices.count) workspaces" : apply ? "Connect & allow edits" : "Connect for review"
        return VStack(alignment: .leading, spacing: 14) {
            Text(many ? "Add repositories" : "Add repository").font(.title3.weight(.semibold))
            if many {
                Text("Each repository gets a separate workspace. Start with read-only access and Save draft on stop.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                ScrollView { folderNames.padding(3) }
                    .frame(height: min(CGFloat(choices.count) * 60, 262))
                if choices.count > 16 {
                    Text("Choose up to 16 repositories at once.").font(.caption).foregroundStyle(Color.coral)
                } else if duplicate {
                    Text("Give each workspace a different name.").font(.caption).foregroundStyle(Color.coral)
                }
            } else {
                folderNames
                repositorySettings
            }
            if let error = model.error { Text(error).font(.caption).foregroundStyle(Color.coral) }
            Button(action) {
                connecting = true
                Task {
                    if await model.link(choices, apply: apply, allowDirty: apply && allowDirty, astra: astra) {
                        choices = []
                    }
                    connecting = false
                }
            }
            .buttonStyle(ActionButton())
            .disabled(model.loading || model.workspace == nil || invalid || duplicate || choices.count > 16)
            Button("Cancel") { choices = []; model.error = nil }.frame(maxWidth: .infinity)
        }.padding(18).disabled(connecting)
    }

    private var folderNames: some View {
        VStack(alignment: .leading, spacing: 11) {
            ForEach($choices) { $choice in
                VStack(alignment: .leading, spacing: 4) {
                    Text(choice.repo).lineLimit(1).truncationMode(.middle).help(choice.repo)
                        .font(.caption).foregroundStyle(.secondary)
                    TextField("Workspace name", text: $choice.project).textFieldStyle(.roundedBorder)
                        .accessibilityLabel("Workspace name for " + choice.repo)
                }
            }
        }
    }

    private var repositorySettings: some View {
        VStack(alignment: .leading, spacing: 14) {
            Toggle("Allow local edits", isOn: $apply).toggleStyle(.switch)
            Text(apply ? "Codex can modify files in this checkout. Review changes in Git before committing." :
                         "Codex will investigate and reply without editing files.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if apply {
                Toggle("Allow uncommitted changes", isOn: $allowDirty).toggleStyle(.switch)
                Text(allowDirty ? "Run edits even when you have local work in progress." :
                                  "Require a clean Git working tree before editing.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if model.workspace?.astra == true {
                Toggle("Astra video review", isOn: $astra).toggleStyle(.switch)
                if astra {
                    Text("Send requested frames and audio to OpenAI using separately billed API access.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            } else {
                Button {
                    choices = []
                    model.open("setup/settings")
                } label: {
                    Text("Configure OpenAI API key in Settings for Astra").font(.caption).foregroundStyle(Color.coral)
                }
            }
            Text("On Stop, Repro starts Codex in this folder. Recording content and code may go to your model provider.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }
}
