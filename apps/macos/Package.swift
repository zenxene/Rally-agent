// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "RallyMac",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "RallyMac", path: "Sources/RallyMac")
    ]
)
