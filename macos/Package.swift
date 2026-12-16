// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Repro",
    platforms: [.macOS(.v15)],
    products: [.executable(name: "Repro", targets: ["Repro"])],
    dependencies: [.package(path: "../shared/Apple")],
    targets: [
        .executableTarget(name: "Repro", dependencies: [.product(name: "ReproVisuals", package: "Apple")], path: "Sources"),
        .testTarget(name: "ReproTests", dependencies: ["Repro"], path: "Tests"),
    ]
)

