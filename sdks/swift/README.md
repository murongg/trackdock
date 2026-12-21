# Trackdock Swift SDK

Official Swift SDK for [Trackdock](https://github.com/trackdock/trackdock) (iOS 15+ and macOS 12+, zero external dependencies).

> **Note:** This repository is a read-only SwiftPM distribution mirror synced from [`trackdock/trackdock/sdks/swift`](https://github.com/trackdock/trackdock/tree/main/sdks/swift). Please open issues and pull requests in [trackdock/trackdock](https://github.com/trackdock/trackdock).

## Installation (Swift Package Manager)

Add the package in Xcode (**File → Add Package Dependencies…**) or in `Package.swift`:

```swift
dependencies: [
    .package(url: "https://github.com/trackdock/trackdock-swift.git", from: "0.1.0")
]
```

Then add `"Trackdock"` to your target dependencies.

## Quick Start

```swift
import Foundation
import Trackdock

let td = Trackdock(
    clientId: "td_pub_your_client_id",
    apiUrl: URL(string: "https://analytics.example.com")!,
    deviceId: persistedDeviceId
)

try await td.identify("user_42", email: "user@example.com")
try await td.screenView("Home")
try await td.track("feature_used", properties: ["plan": "pro"])
try await td.revenue(49.0, currency: "USD")
```
