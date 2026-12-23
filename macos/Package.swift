// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Repro",
    platforms: [.macOS(.v15)],
    products: [.executable(name: "Repro", targets: ["Repro"])],
    dependencies: [
        .package(path: "../shared/Apple"),
        .package(url: "https://github.com/sparkle-project/Sparkle.git", exact: "2.11.1"),
    ],
    targets: [
        .executableTarget(
            name: "Repro",
            dependencies: [
                .product(name: "ReproVisuals", package: "Apple"),
                .product(name: "Sparkle", package: "Sparkle"),
            ],
            path: "Sources",
            linkerSettings: [.unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"])]
        ),
        .testTarget(name: "ReproTests", dependencies: ["Repro"], path: "Tests"),
    ]
)

