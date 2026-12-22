import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from trackdock import TrackdockClient


class _RecorderHandler(BaseHTTPRequestHandler):
    received = []

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length).decode("utf-8"))
        self.__class__.received.append(
            {
                "path": self.path,
                "client_id": self.headers.get("trackdock-client-id"),
                "client_secret": self.headers.get("trackdock-client-secret"),
                "body": body,
            }
        )
        self.send_response(202)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"accepted":1}')

    def log_message(self, format, *args):
        return


class TrackdockPythonSdkTest(unittest.TestCase):
    def setUp(self):
        _RecorderHandler.received = []
        self.server = HTTPServer(("127.0.0.1", 0), _RecorderHandler)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_crawler_ip_is_optional_per_hit(self):
        td = TrackdockClient("td_pub_demo", api_url=f"http://127.0.0.1:{self.port}")
        hit = {"path": "/docs", "user_agent": "GPTBot/1.0"}
        invalid = dict(hit, client_ip="192.0.2.10, 192.0.2.11")
        td.track_crawler_hits([
            dict(hit, client_ip="192.0.2.10"), dict(hit, client_ip="2001:db8::7"), invalid, hit,
        ])
        hits = _RecorderHandler.received[0]["body"]["hits"]
        self.assertEqual(hits[0]["client_ip"], "192.0.2.10")
        self.assertEqual(hits[1]["client_ip"], "2001:db8::7")
        self.assertNotIn("client_ip", hits[2])
        self.assertNotIn("client_ip", hits[3])
        self.assertIn("client_ip", invalid)

    def test_batch_track_revenue_and_ai_generation(self):
        with TrackdockClient(
            client_id="td_pub_py123",
            client_secret="td_sec_py456",
            api_url=f"http://127.0.0.1:{self.port}",
            batch_size=10,
        ) as td:
            td.identify("user_py_1", email="py@example.test")
            td.revenue(49.0, "usd", profile_id="user_py_1", properties={"plan": "pro"})
            td.ai_generation(
                model="gpt-4o-mini",
                provider="openai",
                input_tokens=500,
                output_tokens=150,
                cost_usd=0.0012,
                latency_ms=420,
                profile_id="user_py_1",
            )

        self.assertEqual(len(_RecorderHandler.received), 1)
        req = _RecorderHandler.received[0]
        self.assertEqual(req["path"], "/track")
        self.assertEqual(req["client_id"], "td_pub_py123")
        self.assertEqual(req["client_secret"], "td_sec_py456")
        self.assertEqual(len(req["body"]), 3)
        self.assertEqual(req["body"][0]["type"], "identify")
        self.assertEqual(req["body"][1]["payload"]["currency"], "USD")
        self.assertEqual(req["body"][2]["payload"]["name"], "$ai_generation")
        self.assertEqual(req["body"][2]["payload"]["source"], "server")

    def test_track_auto_flush_is_non_blocking_and_does_not_raise(self):
        td = TrackdockClient(
            client_id="td_pub_py_unreachable",
            api_url="http://127.0.0.1:1",
            batch_size=1,
            timeout_seconds=0.2,
            fail_silently=True,
        )
        # Must not raise when batch_size triggers auto-flush against an unreachable endpoint.
        td.track("checkout_clicked", profile_id="user_py_2")
        # close() with fail_silently=True must also not raise.
        self.assertEqual(td.close(), 0)


if __name__ == "__main__":
    unittest.main()
