// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ReproVisuals",
    platforms: [.macOS(.v15), .iOS(.v18)],
    products: [.library(name: "ReproVisuals", targets: ["ReproVisuals"])],
    targets: [.target(name: "ReproVisuals", path: ".", sources: ["Signal.swift"])]
)
