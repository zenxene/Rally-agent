// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "RallyMac",
    platforms: [.macOS(.v14)],
    dependencies: [
        // Exact pin (project rule for direct dependencies). 1.21.0 is the
        // last 1.x release on swift-tools 6.0; the 1.99.x pre-2.0 line
        // requires swift-tools 6.2, which would raise the toolchain floor
        // for Intel Mac builds. Revisit when 2.0 ships stable.
        .package(url: "https://github.com/migueldeicaza/SwiftTerm.git", exact: "1.21.0"),
    ],
    targets: [
        .executableTarget(
            name: "RallyMac",
            dependencies: [
                .product(name: "SwiftTerm", package: "SwiftTerm"),
            ],
            path: "Sources/RallyMac"
        ),
        .testTarget(
            name: "RallyMacTests",
            dependencies: ["RallyMac"],
            path: "Tests/RallyMacTests"
        ),
    ]
)
