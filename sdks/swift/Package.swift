// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "Trackdock",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [.library(name: "Trackdock", targets: ["Trackdock"])],
    targets: [
        .target(name: "Trackdock"),
        .testTarget(name: "TrackdockTests", dependencies: ["Trackdock"]),
    ]
)
