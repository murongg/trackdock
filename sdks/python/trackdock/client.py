from __future__ import annotations

import ipaddress
import json
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional


class TrackdockClient:
    """Zero-dependency Python SDK for Trackdock (/track & /v1/ingest/crawlers)."""

    def __init__(
        self,
        client_id: str,
        api_url: str = "http://localhost:3000",
        client_secret: Optional[str] = None,
        batch_size: int = 25,
        timeout_seconds: float = 5.0,
        fail_silently: bool = False,
    ) -> None:
        self.client_id = client_id
        self.api_url = api_url.rstrip("/")
        self.client_secret = client_secret
        self.batch_size = max(1, min(batch_size, 100))
        self.timeout_seconds = timeout_seconds
        self.fail_silently = fail_silently
        self._lock = threading.Lock()
        self._queue: List[Dict[str, Any]] = []
        self._bg_flushing = False
        self._bg_thread: Optional[threading.Thread] = None

    def __enter__(self) -> "TrackdockClient":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def close(self) -> int:
        """Waits for any background flush and drains queued events across 100-item batches."""
        with self._lock:
            thread = self._bg_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=max(1.0, self.timeout_seconds + 1.0))
        total = 0
        while True:
            flushed = self.flush()
            total += flushed
            if flushed == 0:
                return total

    def _headers(self) -> Dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "trackdock-client-id": self.client_id,
        }
        if self.client_secret:
            headers["trackdock-client-secret"] = self.client_secret
        return headers

    def _post_json(self, path: str, body: Any) -> Dict[str, Any]:
        data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(
            f"{self.api_url}{path}",
            data=data,
            headers=self._headers(),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout_seconds) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}

    def _bg_flush_worker(self) -> None:
        try:
            self.flush()
        except Exception:
            # Auto-flush triggered by track()/identify() must never crash host threads.
            pass
        finally:
            with self._lock:
                self._bg_flushing = False

    def _enqueue(self, envelope: Dict[str, Any]) -> None:
        thread: Optional[threading.Thread] = None
        with self._lock:
            self._queue.append(envelope)
            if len(self._queue) > 1000:
                self._queue = self._queue[-1000:]
            if len(self._queue) >= self.batch_size and not self._bg_flushing:
                self._bg_flushing = True
                thread = threading.Thread(target=self._bg_flush_worker, daemon=True)
                self._bg_thread = thread
        if thread is not None:
            thread.start()

    @staticmethod
    def _now_ms() -> int:
        return int(time.time() * 1000)

    def track(
        self,
        name: str,
        *,
        profile_id: Optional[str] = None,
        device_id: Optional[str] = None,
        session_id: Optional[str] = None,
        path: Optional[str] = None,
        referrer: Optional[str] = None,
        properties: Optional[Dict[str, Any]] = None,
        timestamp_ms: Optional[int] = None,
    ) -> None:
        self._enqueue(
            {
                "type": "track",
                "payload": {
                    "name": name,
                    "source": "server",
                    "profileId": profile_id,
                    "deviceId": device_id,
                    "sessionId": session_id,
                    "path": path,
                    "referrer": referrer,
                    "timestamp": timestamp_ms or self._now_ms(),
                    "properties": properties or {},
                },
            }
        )

    def identify(
        self,
        profile_id: str,
        *,
        email: Optional[str] = None,
        first_name: Optional[str] = None,
        last_name: Optional[str] = None,
        avatar: Optional[str] = None,
        device_id: Optional[str] = None,
        properties: Optional[Dict[str, Any]] = None,
    ) -> None:
        self._enqueue(
            {
                "type": "identify",
                "payload": {
                    "profileId": profile_id,
                    "deviceId": device_id,
                    "email": email,
                    "firstName": first_name,
                    "lastName": last_name,
                    "avatar": avatar,
                    "timestamp": self._now_ms(),
                    "properties": properties or {},
                },
            }
        )

    def alias(self, device_id: str, profile_id: str) -> None:
        self._enqueue(
            {
                "type": "alias",
                "payload": {
                    "deviceId": device_id,
                    "profileId": profile_id,
                    "timestamp": self._now_ms(),
                },
            }
        )

    def increment(self, profile_id: str, prop: str, value: float = 1.0) -> None:
        self._enqueue(
            {
                "type": "increment",
                "payload": {
                    "profileId": profile_id,
                    "property": prop,
                    "value": value,
                    "timestamp": self._now_ms(),
                },
            }
        )

    def decrement(self, profile_id: str, prop: str, value: float = 1.0) -> None:
        self._enqueue(
            {
                "type": "decrement",
                "payload": {
                    "profileId": profile_id,
                    "property": prop,
                    "value": value,
                    "timestamp": self._now_ms(),
                },
            }
        )

    def revenue(
        self,
        amount: float,
        currency: str = "USD",
        *,
        profile_id: Optional[str] = None,
        path: Optional[str] = None,
        properties: Optional[Dict[str, Any]] = None,
    ) -> None:
        self._enqueue(
            {
                "type": "revenue",
                "payload": {
                    "name": "$revenue",
                    "source": "server",
                    "profileId": profile_id,
                    "path": path,
                    "revenue": amount,
                    "currency": currency.upper(),
                    "timestamp": self._now_ms(),
                    "properties": properties or {},
                },
            }
        )

    def ai_generation(
        self,
        *,
        model: str,
        provider: str,
        input_tokens: int,
        output_tokens: int,
        cost_usd: float = 0.0,
        latency_ms: float = 0.0,
        status: str = "ok",
        profile_id: Optional[str] = None,
        properties: Optional[Dict[str, Any]] = None,
    ) -> None:
        props = dict(properties or {})
        props.update(
            {
                "model": model,
                "provider": provider,
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "cost_usd": cost_usd,
                "latency_ms": latency_ms,
                "status": status,
            }
        )
        self.track("$ai_generation", profile_id=profile_id, properties=props)

    def track_crawler_hits(self, hits: List[Dict[str, Any]]) -> Dict[str, Any]:
        """Each hit may include client_ip from a direct peer or trusted proxy."""
        batch = [hit.copy() for hit in hits]
        for hit in batch:
            ip = hit.pop("client_ip", None)
            if not isinstance(ip, str) or "%" in ip:
                continue
            try:
                ipaddress.ip_address(ip)
            except ValueError:
                continue
            hit["client_ip"] = ip
        try:
            return self._post_json("/v1/ingest/crawlers", {"hits": batch})
        except Exception:
            if self.fail_silently:
                return {"accepted": 0, "ignored": 0}
            raise

    def flush(self) -> int:
        with self._lock:
            if not self._queue:
                return 0
            batch = self._queue[:100]
            self._queue = self._queue[100:]
        try:
            self._post_json("/track", batch)
        except Exception as err:
            should_requeue = True
            if isinstance(err, urllib.error.HTTPError) and 400 <= err.code < 500 and err.code != 429:
                should_requeue = False
            if should_requeue:
                with self._lock:
                    self._queue = (batch + self._queue)[:1000]
            if self.fail_silently:
                return 0
            raise
        return len(batch)
