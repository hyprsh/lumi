// swift-tools-version: 6.2
// Everything of the app that is not a view (docs/app.md#project). A package so `swift test` runs on a Mac without a
// simulator, and so the later extensions and the macOS app can share it.
import PackageDescription

let package = Package(
    name: "LumiKit",
    platforms: [.iOS("27.0"), .macOS("27.0")],
    products: [.library(name: "LumiKit", targets: ["LumiKit"])],
    targets: [
        .target(name: "LumiKit"),
        .testTarget(name: "LumiKitTests", dependencies: ["LumiKit"]),
    ]
)
