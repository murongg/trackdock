# Trackdock Go SDK

Official zero-dependency Go SDK for [Trackdock](https://github.com/trackdock/trackdock) — self-hosted Product Analytics, LLM Observability (`$ai_generation`), and GEO tracking.

> **Note:** This repository is a read-only Go module distribution mirror synced from [`trackdock/trackdock/sdks/go`](https://github.com/trackdock/trackdock/tree/main/sdks/go). Please open issues and pull requests in [trackdock/trackdock](https://github.com/trackdock/trackdock).

## Installation

```sh
go get github.com/trackdock/trackdock-go
```

## Quick Start

```go
package main

import (
	"context"
	trackdock "github.com/trackdock/trackdock-go"
)

func main() {
	td := trackdock.New(trackdock.Config{
		ClientID: "td_pub_your_client_id",
		APIURL:   "https://analytics.example.com",
	})
	defer td.Flush(context.Background())

	td.Identify("user_42", "user@example.com", map[string]any{"plan": "pro"})
	td.Track("api_request", "user_42", "/v1/orders", map[string]any{"status": 200})
	td.Revenue(49.0, "USD", "user_42", nil)
	td.AiGeneration("user_42", "gpt-4o-mini", "openai", 850, 240, 0.0019, 520)
}
```
