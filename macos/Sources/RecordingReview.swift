import AVKit
import ReproVisuals
import SwiftUI

private struct Playback: NSViewRepresentable {
    let player: AVPlayer

    func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.controlsStyle = .none
        view.videoGravity = .resizeAspect
        view.player = player
        return view
    }

    func updateNSView(_ view: AVPlayerView, context: Context) {}
}

struct RecordingReview: View {
    let model: Recorder
    let take: Take
    @State private var player = AVPlayer()
    @State private var duration = 0.0
    @State private var position = 0.0
    @State private var playing = false
    @State private var size = CGSize.zero
    @State private var failed = false
    @State private var placing: Int?
    @FocusState private var editing: Int?

    var body: some View {
        VStack(spacing: 12) {
            GeometryReader { area in
                let frame = AVMakeRect(aspectRatio: size == .zero ? area.size : size,
                                       insideRect: CGRect(origin: .zero, size: area.size))
                Playback(player: player)
                    .frame(width: area.size.width, height: area.size.height)
                    .allowsHitTesting(false)
                if failed {
                    Text("Can't play this recording. Open the file in Finder.")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    pins(in: frame)
                }
            }
            .frame(height: 275).background(.black).clipShape(.rect(cornerRadius: 8))
            controls.disabled(duration <= 0 || failed)
            if !take.markers.isEmpty {
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack {
                            ForEach(take.markers.indices, id: \.self) { index in
                                row(index).id(index)
                            }
                        }
                    }.frame(height: min(110, CGFloat(take.markers.count) * 36))
                        .onChange(of: take.markers.count) { old, count in
                            if count > old { proxy.scrollTo(count - 1) }
                        }
                }
            }
            if let error = model.error { Text(error).foregroundStyle(Color.coral).font(.caption) }
            Divider()
            if let notice = model.reviewNotice {
                Text(notice).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack {
                Button("Keep on Mac", action: model.keepLocal)
                Spacer()
                Text(take.project).lineLimit(1).foregroundStyle(.secondary)
                if model.canSaveDraft {
                    Button("Save draft", action: model.saveCurrentAsDraft).buttonStyle(.bordered)
                }
                if model.retryable.contains(where: { $0.id == take.id }) {
                    Button(take.delivery.label, action: model.sendCurrent)
                        .buttonStyle(.borderedProminent).disabled(model.error != nil)
                } else {
                    Button("Show in Finder") { model.reveal(take) }.buttonStyle(.bordered)
                }
            }
        }
        .padding(16)
        .background(Color.panel)
        .task {
            player.replaceCurrentItem(with: AVPlayerItem(url: model.outbox.movie(take)))
            while !Task.isCancelled, let item = player.currentItem {
                if item.status == .failed { failed = true; return }
                if item.duration.seconds.isFinite {
                    duration = item.duration.seconds
                    size = item.presentationSize
                    playing = player.rate != 0
                    if placing == nil, player.currentTime().seconds.isFinite {
                        position = player.currentTime().seconds
                    }
                }
                do { try await Task.sleep(for: .milliseconds(80)) } catch { return }
            }
        }
        .onDisappear { player.pause() }
    }

    @ViewBuilder private func pins(in frame: CGRect) -> some View {
        ForEach(take.markers.indices, id: \.self) { index in
            let marker = take.markers[index]
            if let x = marker.x, let y = marker.y, abs(Double(marker.atMs) - position * 1000) < 500 {
                Text("\(index + 1)").font(.caption.bold()).foregroundStyle(.black)
                    .frame(width: 24, height: 24).background(Color.coral, in: Circle())
                    .overlay(Circle().stroke(.white, lineWidth: 2)).shadow(radius: 2)
                    .position(x: frame.minX + frame.width * x, y: frame.minY + frame.height * y)
                    .allowsHitTesting(false)
            }
        }
        if let placing, take.markers.indices.contains(placing) {
            Color.clear.frame(width: frame.width, height: frame.height)
                .contentShape(Rectangle())
                .onTapGesture { point in
                    model.editMarkers {
                        $0[placing].x = min(1, max(0, point.x / frame.width))
                        $0[placing].y = min(1, max(0, point.y / frame.height))
                    }
                    self.placing = nil
                    editing = placing
                }
                .position(x: frame.midX, y: frame.midY)
        }
    }

    private var controls: some View {
        HStack {
            Button(playing ? "Pause" : "Play", systemImage: playing ? "pause.fill" : "play.fill") {
                placing = nil
                if playing { player.pause() }
                else {
                    if position >= duration { seek(0) }
                    player.play()
                }
            }.labelStyle(.iconOnly)
            Text(clock(position)).monospacedDigit()
            Slider(value: Binding(get: { position }, set: { seek($0) }), in: 0...max(duration, 0.001))
                .accessibilityLabel("Playback position")
            if placing != nil {
                Text("Click video to pin").font(.caption)
                Button("Skip") { placing = nil }.buttonStyle(.bordered)
            } else {
                Button("Add marker", systemImage: "flag") {
                    player.pause()
                    let seconds = player.currentTime().seconds
                    guard seconds.isFinite else { return }
                    position = seconds
                    let atMs = min(max(0, Int(duration * 1000) - 1), max(0, Int(seconds * 1000)))
                    let index = take.markers.count
                    model.editMarkers { $0.append(Marker(atMs: atMs, text: "")) }
                    if model.error == nil { placing = index }
                }.buttonStyle(.bordered).disabled(take.markers.count >= 100 || size == .zero)
            }
        }
    }

    private func row(_ index: Int) -> some View {
        let marker = take.markers[index]
        let seconds = Double(marker.atMs) / 1000
        return HStack {
            Text("\(index + 1)").foregroundStyle(.secondary)
            Button(clock(seconds)) { seek(seconds) }.monospacedDigit().foregroundStyle(Color.coral)
            TextField("Optional note", text: Binding(get: { marker.text }, set: { value in
                model.editMarkers {
                    guard $0.indices.contains(index) else { return }
                    $0[index].text = String(value.prefix(250))
                }
            })).textFieldStyle(.roundedBorder).focused($editing, equals: index)
            Button("Place pin", systemImage: marker.x == nil ? "pin" : "pin.fill") {
                seek(seconds)
                placing = index
            }.labelStyle(.iconOnly).disabled(duration <= 0 || size == .zero)
            Button("Remove marker", systemImage: "trash") {
                placing = nil
                editing = nil
                model.editMarkers { $0.remove(at: index) }
            }.labelStyle(.iconOnly)
        }
    }

    private func seek(_ seconds: Double) {
        placing = nil
        player.pause()
        position = min(seconds, duration)
        player.seek(to: CMTime(seconds: position, preferredTimescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    private func clock(_ seconds: Double) -> String {
        String(format: "%02d:%02d", Int(seconds) / 60, Int(seconds) % 60)
    }
}
