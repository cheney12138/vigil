// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "AgentPulseNotch",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "AgentPulseNotch", targets: ["AgentPulseNotch"]),
    ],
    targets: [
        .executableTarget(
            name: "AgentPulseNotch",
            path: "Sources/AgentPulseNotch"
        ),
        .testTarget(
            name: "AgentPulseProtocolTests",
            dependencies: ["AgentPulseNotch"],
            path: "Tests/AgentPulseProtocolTests"
        ),
    ]
)
