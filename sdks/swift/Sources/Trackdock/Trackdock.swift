import Foundation

public enum TrackdockError: Error {
    case invalidPayload
    case http(Int)
}

@MainActor
public final class Trackdock {
    public let deviceId: String
    private let clientId: String
    private let endpoint: URL
    private let session: URLSession
    private var profileId: String?

    #if os(macOS)
    private let source = "desktop"
    private let osName = "macOS"
    #else
    private let source = "mobile"
    private let osName = "iOS"
    #endif

    /// Creates a Trackdock client.
    ///
    /// Pass a persisted `deviceId` (for example, saved in `UserDefaults`) so anonymous sessions,
    /// funnels, and retention remain linked across app launches.
    public init(clientId: String, apiUrl: URL, deviceId: String = UUID().uuidString,
                session: URLSession = .shared) {
        self.clientId = clientId
        self.endpoint = apiUrl.appendingPathComponent("track")
        self.deviceId = deviceId
        self.session = session
    }

    public func track(_ name: String, properties: [String: Any] = [:]) async throws {
        try await send("track", ["name": name], properties)
    }

    public func appLaunch(properties: [String: Any] = [:]) async throws {
        try await track("app_launch", properties: properties)
    }

    public func screenView(_ screen: String, properties: [String: Any] = [:]) async throws {
        let path = "/" + screen.drop(while: { $0 == "/" })
        try await send("track", ["name": "screen_view", "path": path], properties)
    }

    public func identify(
        _ profileId: String,
        email: String? = nil,
        firstName: String? = nil,
        lastName: String? = nil,
        avatar: String? = nil,
        properties: [String: Any] = [:]
    ) async throws {
        guard !profileId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw TrackdockError.invalidPayload
        }
        self.profileId = profileId
        // Server reads top-level profile traits from payload rather than payload.properties.
        var fields: [String: Any] = [:]
        if let email { fields["email"] = email }
        if let firstName { fields["firstName"] = firstName }
        if let lastName { fields["lastName"] = lastName }
        if let avatar { fields["avatar"] = avatar }
        try await send("identify", fields, properties)
    }

    public func alias(_ profileId: String) async throws {
        guard !profileId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, profileId != deviceId else {
            throw TrackdockError.invalidPayload
        }
        self.profileId = profileId
        try await send("alias", [:])
    }

    public func clear() { profileId = nil }

    public func increment(_ property: String, value: Double = 1) async throws {
        try await send("increment", ["property": property, "value": value])
    }

    public func decrement(_ property: String, value: Double = 1) async throws {
        try await send("decrement", ["property": property, "value": value])
    }

    public func revenue(_ amount: Double, currency: String = "USD", properties: [String: Any] = [:]) async throws {
        try await send("revenue", ["name": "$revenue", "revenue": amount, "currency": currency.uppercased()], properties)
    }

    public func trackAiGeneration(model: String, provider: String = "custom", inputTokens: Int = 0,
                                  outputTokens: Int = 0, costUsd: Double = 0, latencyMs: Double = 0,
                                  status: String = "ok", properties: [String: Any] = [:]) async throws {
        let usage: [String: Any] = [
            "model": model, "provider": provider, "input_tokens": inputTokens, "output_tokens": outputTokens,
            "cost_usd": costUsd, "latency_ms": latencyMs, "status": status,
        ]
        try await track("$ai_generation", properties: properties.merging(usage) { _, metric in metric })
    }

    private func send(_ type: String, _ fields: [String: Any], _ properties: [String: Any] = [:]) async throws {
        var payload = fields
        payload["deviceId"] = deviceId
        payload["profileId"] = profileId
        payload["source"] = source
        payload["timestamp"] = Int64(Date().timeIntervalSince1970 * 1000)
        payload["properties"] = properties.merging(["os": osName]) { value, _ in value }
        let event: [String: Any] = ["type": type, "payload": payload]
        guard !clientId.isEmpty, !deviceId.isEmpty, JSONSerialization.isValidJSONObject(event) else {
            throw TrackdockError.invalidPayload
        }

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(clientId, forHTTPHeaderField: "trackdock-client-id")
        request.httpBody = try JSONSerialization.data(withJSONObject: event)
        let (_, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200...299).contains(http.statusCode) else { throw TrackdockError.http(http.statusCode) }
    }
}
