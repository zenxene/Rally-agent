// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "RallyMac",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "RallyMac", path: "Sources/RallyMac"),
        .testTarget(
            name: "RallyMacTests",
            dependencies: ["RallyMac"],
            path: "Tests/RallyMacTests"
        ),
    ]
)
