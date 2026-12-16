// swift-tools-version: 6.0
import PackageDescription

// Host-side tests exercise the same source files Xcode compiles into both targets.
let package = Package(
    name: "ReproCore",
    platforms: [.macOS(.v15), .iOS(.v18)],
    targets: [
        .target(name: "ReproCore", path: "Shared"),
        .testTarget(name: "ReproCoreTests", dependencies: ["ReproCore"], path: "Tests", exclude: ["Integration"]),
    ]
)
