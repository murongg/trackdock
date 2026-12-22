package trackdock

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

// Config configures a zero-dependency Trackdock Go server client.
type Config struct {
	ClientID     string
	ClientSecret string
	APIURL       string
	BatchSize    int
	HTTPClient   *http.Client
}

type envelope struct {
	Type    string         `json:"type"`
	Payload map[string]any `json:"payload"`
}

// Client batches and forwards Trackdock analytics, revenue, AI observability, and GEO events.
type Client struct {
	clientID     string
	clientSecret string
	baseURL      string
	batchSize    int
	httpClient   *http.Client

	mu         sync.Mutex
	queue      []envelope
	bgFlushing bool
	wg         sync.WaitGroup
}

func New(cfg Config) *Client {
	base := strings.TrimRight(cfg.APIURL, "/")
	if base == "" {
		base = "http://localhost:3000"
	}
	batch := cfg.BatchSize
	if batch <= 0 {
		batch = 25
	}
	if batch > 100 {
		batch = 100
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 5 * time.Second}
	}
	return &Client{
		clientID:     cfg.ClientID,
		clientSecret: cfg.ClientSecret,
		baseURL:      base,
		batchSize:    batch,
		httpClient:   hc,
	}
}

func (c *Client) enqueue(ev envelope) {
	c.mu.Lock()
	c.queue = append(c.queue, ev)
	// Cap in-memory queue so prolonged analytics outages cannot cause OOM in host services.
	if len(c.queue) > 1000 {
		c.queue = c.queue[len(c.queue)-1000:]
	}
	shouldFlush := len(c.queue) >= c.batchSize && !c.bgFlushing
	if shouldFlush {
		c.bgFlushing = true
		c.wg.Add(1)
	}
	c.mu.Unlock()
	if shouldFlush {
		// Auto-flush asynchronously so Track/Identify/Revenue never block business requests.
		go func() {
			defer func() {
				c.mu.Lock()
				c.bgFlushing = false
				c.mu.Unlock()
				c.wg.Done()
			}()
			_, _ = c.Flush(context.Background())
		}()
	}
}

// Track queues a server-side custom event.
func (c *Client) Track(name string, profileID string, path string, properties map[string]any) {
	if properties == nil {
		properties = map[string]any{}
	}
	c.enqueue(envelope{
		Type: "track",
		Payload: map[string]any{
			"name":       name,
			"source":     "server",
			"profileId":  profileID,
			"path":       path,
			"timestamp":  time.Now().UnixMilli(),
			"properties": properties,
		},
	})
}

// Identify updates a user's profile attributes. Empty email is omitted so it never wipes a stored email.
func (c *Client) Identify(profileID string, email string, properties map[string]any) {
	if properties == nil {
		properties = map[string]any{}
	}
	payload := map[string]any{
		"profileId":  profileID,
		"timestamp":  time.Now().UnixMilli(),
		"properties": properties,
	}
	if strings.TrimSpace(email) != "" {
		payload["email"] = email
	}
	c.enqueue(envelope{
		Type:    "identify",
		Payload: payload,
	})
}

// Alias links an anonymous deviceID to a canonical profileID.
func (c *Client) Alias(deviceID string, profileID string) {
	c.enqueue(envelope{
		Type: "alias",
		Payload: map[string]any{
			"deviceId":  deviceID,
			"profileId": profileID,
			"timestamp": time.Now().UnixMilli(),
		},
	})
}

// Increment atomically adds value to a profile counter.
func (c *Client) Increment(profileID string, property string, value float64) {
	c.enqueue(envelope{
		Type: "increment",
		Payload: map[string]any{
			"profileId": profileID,
			"property":  property,
			"value":     value,
			"timestamp": time.Now().UnixMilli(),
		},
	})
}

// Decrement atomically subtracts value from a profile counter.
func (c *Client) Decrement(profileID string, property string, value float64) {
	c.enqueue(envelope{
		Type: "decrement",
		Payload: map[string]any{
			"profileId": profileID,
			"property":  property,
			"value":     value,
			"timestamp": time.Now().UnixMilli(),
		},
	})
}

// CrawlerHit represents a server-side AI crawler request for GEO telemetry.
type CrawlerHit struct {
	Path          string `json:"path"`
	UserAgent     string `json:"user_agent"`
	Method        string `json:"method,omitempty"`
	StatusCode    int    `json:"status_code,omitempty"`
	LatencyMs     int    `json:"latency_ms,omitempty"`
	ResponseBytes int    `json:"response_bytes,omitempty"`
	BotName       string `json:"bot_name,omitempty"`
	BotCategory   string `json:"bot_category,omitempty"`
	Timestamp     int64  `json:"timestamp,omitempty"`
	ClientIP      string `json:"client_ip,omitempty"` // Direct peer or trusted proxy address.
}

// TrackCrawlerHits sends one or more AI crawler hits to POST /v1/ingest/crawlers.
func (c *Client) TrackCrawlerHits(ctx context.Context, hits []CrawlerHit) error {
	if len(hits) == 0 {
		return nil
	}
	hits = slices.Clone(hits)
	for i := range hits {
		if net.ParseIP(hits[i].ClientIP) == nil {
			hits[i].ClientIP = ""
		}
		if hits[i].Method == "" {
			hits[i].Method = "GET"
		}
		if hits[i].StatusCode == 0 {
			hits[i].StatusCode = 200
		}
		if hits[i].Timestamp == 0 {
			hits[i].Timestamp = time.Now().UnixMilli()
		}
	}
	raw, err := json.Marshal(map[string]any{"hits": hits})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/v1/ingest/crawlers", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("trackdock-client-id", c.clientID)
	if c.clientSecret != "" {
		req.Header.Set("trackdock-client-secret", c.clientSecret)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("trackdock crawler ingest failed: HTTP %d", resp.StatusCode)
	}
	return nil
}

// Revenue tracks an attributed monetization event ($revenue).
func (c *Client) Revenue(amount float64, currency string, profileID string, properties map[string]any) {
	if currency == "" {
		currency = "USD"
	}
	if properties == nil {
		properties = map[string]any{}
	}
	c.enqueue(envelope{
		Type: "revenue",
		Payload: map[string]any{
			"name":       "$revenue",
			"source":     "server",
			"profileId":  profileID,
			"revenue":    amount,
			"currency":   strings.ToUpper(currency),
			"timestamp":  time.Now().UnixMilli(),
			"properties": properties,
		},
	})
}

// AiGeneration tracks an LLM invocation ($ai_generation) for AI Observability.
func (c *Client) AiGeneration(profileID, model, provider string, inputTokens, outputTokens int, costUSD, latencyMs float64) {
	c.Track("$ai_generation", profileID, "", map[string]any{
		"model":         model,
		"provider":      provider,
		"input_tokens":  inputTokens,
		"output_tokens": outputTokens,
		"cost_usd":      costUSD,
		"latency_ms":    latencyMs,
		"status":        "ok",
	})
}

// Flush sends up to 100 queued events to POST /track.
func (c *Client) Flush(ctx context.Context) (int, error) {
	c.mu.Lock()
	if len(c.queue) == 0 {
		c.mu.Unlock()
		return 0, nil
	}
	n := len(c.queue)
	if n > 100 {
		n = 100
	}
	batch := make([]envelope, n)
	copy(batch, c.queue[:n])
	c.queue = c.queue[n:]
	c.mu.Unlock()

	raw, err := json.Marshal(batch)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/track", bytes.NewReader(raw))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("trackdock-client-id", c.clientID)
	if c.clientSecret != "" {
		req.Header.Set("trackdock-client-secret", c.clientSecret)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		c.requeue(batch)
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if resp.StatusCode >= 500 || resp.StatusCode == 429 {
			c.requeue(batch)
		}
		return 0, fmt.Errorf("trackdock flush failed: HTTP %d", resp.StatusCode)
	}
	return len(batch), nil
}

func (c *Client) requeue(batch []envelope) {
	c.mu.Lock()
	c.queue = append(batch, c.queue...)
	if len(c.queue) > 1000 {
		c.queue = c.queue[:1000]
	}
	c.mu.Unlock()
}

// Shutdown waits for any in-flight auto-flush and drains remaining queued events.
func (c *Client) Shutdown(ctx context.Context) (int, error) {
	c.wg.Wait()
	total := 0
	for {
		n, err := c.Flush(ctx)
		total += n
		if err != nil {
			return total, err
		}
		if n == 0 {
			return total, nil
		}
	}
}
