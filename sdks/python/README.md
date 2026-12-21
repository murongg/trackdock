# trackdock

Zero-dependency Python SDK for [Trackdock](https://github.com/trackdock/trackdock) — self-hosted Product Analytics, LLM Observability (`$ai_generation`), and GEO (AI Crawler) tracking.

## Install

```bash
pip install trackdock
```

## Quick Start

```python
from trackdock import TrackdockClient

with TrackdockClient(
    client_id="td_pub_xxx",
    api_url="https://analytics.example.com",
) as td:
    td.identify("user_42", email="user@example.com", properties={"plan": "pro"})
    td.track("job_completed", profile_id="user_42", path="/v1/jobs", properties={"ms": 140})
    td.revenue(49.0, "USD", profile_id="user_42", properties={"plan": "pro"})
    td.ai_generation(
        model="gpt-4o-mini",
        provider="openai",
        input_tokens=850,
        output_tokens=240,
        cost_usd=0.0019,
        latency_ms=520,
        profile_id="user_42",
    )
```

## License

MIT
