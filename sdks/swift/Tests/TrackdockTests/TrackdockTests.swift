import XCTest
import Trackdock

private final class Recorder: URLProtocol {
    static var events = [[String: Any]]()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        XCTAssertEqual(request.url?.absoluteString, "https://analytics.example.test/prefix/track")
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "trackdock-client-id"), "td_pub_demo")
        guard let stream = request.httpBodyStream ?? request.httpBody.map(InputStream.init(data:)) else {
            client?.urlProtocol(self, didFailWithError: TrackdockError.invalidPayload)
            return
        }
        stream.open()
        defer { stream.close() }
        let event = try! JSONSerialization.jsonObject(with: stream) as! [String: Any]
        Self.events.append(event)
        let payload = event["payload"] as! [String: Any]
        let status = payload["name"] as? String == "synth_failure" ? 503 : 202
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class TrackdockTests: XCTestCase {
    @MainActor func testEventsAndFailures() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Recorder.self]
        let td = Trackdock(clientId: "td_pub_demo", apiUrl: URL(string: "https://analytics.example.test/prefix/")!,
                           deviceId: "synth_device", session: URLSession(configuration: config))
        try await td.appLaunch()
        try await td.identify(
            "synth_user",
            email: "synth@example.test",
            firstName: "Synth",
            lastName: "User",
            avatar: "https://cdn.example.test/avatar.png",
            properties: ["plan": "demo"]
        )
        try await td.screenView("Editor")
        try await td.track("synth_event", properties: ["text": "a\"b\n"])
        try await td.increment("credits")
        try await td.decrement("credits", value: 2)
        try await td.trackAiGeneration(model: "synth_model", inputTokens: 12, latencyMs: 45)
        td.clear()
        try await td.revenue(7.5, currency: "eur")

        try await td.alias("synth_linked")
        try await td.track("linked_event")
        let events = Recorder.events
        XCTAssertEqual(events.map { $0["type"] as! String },
                       ["track", "identify", "track", "track", "increment", "decrement", "track", "revenue", "alias", "track"])
        let p = events.map { $0["payload"] as! [String: Any] }
        #if os(macOS)
        XCTAssertTrue(p.allSatisfy { $0["source"] as? String == "desktop" })
        #else
        XCTAssertTrue(p.allSatisfy { $0["source"] as? String == "mobile" })
        #endif
        XCTAssertTrue(p.allSatisfy { $0["deviceId"] as? String == "synth_device" })
        XCTAssertEqual(p[0]["name"] as? String, "app_launch")
        XCTAssertEqual(p[1]["email"] as? String, "synth@example.test")
        XCTAssertEqual(p[1]["firstName"] as? String, "Synth")
        XCTAssertEqual(p[1]["lastName"] as? String, "User")
        XCTAssertEqual(p[1]["avatar"] as? String, "https://cdn.example.test/avatar.png")
        XCTAssertEqual((p[1]["properties"] as? [String: Any])?["plan"] as? String, "demo")
        XCTAssertEqual(p[2]["profileId"] as? String, "synth_user")
        XCTAssertEqual(p[2]["path"] as? String, "/Editor")
        XCTAssertEqual((p[3]["properties"] as? [String: String])?["text"], "a\"b\n")
        XCTAssertEqual(p[5]["value"] as? Int, 2)
        XCTAssertEqual(p[6]["name"] as? String, "$ai_generation")
        XCTAssertEqual((p[6]["properties"] as? [String: Any])?["input_tokens"] as? Int, 12)
        XCTAssertNil(p[7]["profileId"])
        XCTAssertEqual(p[7]["currency"] as? String, "EUR")
        XCTAssertEqual(p[9]["profileId"] as? String, "synth_linked")
        XCTAssertNotNil((p[9]["properties"] as? [String: Any])?["os"])
        do {
            try await td.alias("synth_device")
            XCTFail("Expected distinct IDs")
        } catch TrackdockError.invalidPayload {}
        do {
            try await td.track("synth_failure")
            XCTFail("Expected the HTTP error")
        } catch TrackdockError.http(503) {}
    }
}
