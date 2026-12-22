package trackdock

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestCrawlerIPPerHit(t *testing.T) {
	var batch struct{ Hits []map[string]any }
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
			t.Error(err)
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer srv.Close()
	td := New(Config{ClientID: "td_pub_demo", APIURL: srv.URL})
	hits := []CrawlerHit{
		{Path: "/docs", UserAgent: "GPTBot/1.0", ClientIP: "192.0.2.10"},
		{Path: "/docs", UserAgent: "GPTBot/1.0", ClientIP: "2001:db8::7"},
		{Path: "/docs", UserAgent: "GPTBot/1.0", ClientIP: "192.0.2.10, 192.0.2.11"},
		{Path: "/docs", UserAgent: "GPTBot/1.0"},
	}
	if err := td.TrackCrawlerHits(context.Background(), hits); err != nil {
		t.Fatal(err)
	}
	if len(batch.Hits) != 4 || batch.Hits[0]["client_ip"] != "192.0.2.10" || batch.Hits[1]["client_ip"] != "2001:db8::7" {
		t.Fatalf("unexpected crawler hits: %v", batch.Hits)
	}
	for _, hit := range batch.Hits[2:] {
		if _, ok := hit["client_ip"]; ok {
			t.Error("unexpected client_ip")
		}
	}
}

func TestClientFlushTrackRevenueAndAiGeneration(t *testing.T) {
	var gotClientID, gotSecret string
	var gotBatch []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/track" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		gotClientID = r.Header.Get("trackdock-client-id")
		gotSecret = r.Header.Get("trackdock-client-secret")
		if err := json.NewDecoder(r.Body).Decode(&gotBatch); err != nil {
			t.Fatalf("decode failed: %v", err)
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer srv.Close()

	td := New(Config{
		ClientID:     "td_pub_go123",
		ClientSecret: "td_sec_go456",
		APIURL:       srv.URL,
		BatchSize:    10,
	})

	td.Identify("user_go_1", "go@example.test", map[string]any{"plan": "pro"})
	td.Revenue(99.5, "usd", "user_go_1", nil)
	td.AiGeneration("user_go_1", "gpt-4o-mini", "openai", 640, 210, 0.0018, 390)

	flushed, err := td.Flush(context.Background())
	if err != nil {
		t.Fatalf("flush error: %v", err)
	}
	if flushed != 3 {
		t.Fatalf("expected 3 flushed events, got %d", flushed)
	}
	if gotClientID != "td_pub_go123" || gotSecret != "td_sec_go456" {
		t.Fatalf("unexpected auth headers: cid=%q sec=%q", gotClientID, gotSecret)
	}
	if len(gotBatch) != 3 {
		t.Fatalf("expected 3 decoded events, got %d", len(gotBatch))
	}
	aiPayload := gotBatch[2]["payload"].(map[string]any)
	if aiPayload["name"] != "$ai_generation" || aiPayload["source"] != "server" {
		t.Fatalf("unexpected ai payload: %+v", aiPayload)
	}
}

func TestTrackAutoFlushIsNonBlockingAndShutdownWaits(t *testing.T) {
	release := make(chan struct{})
	delivered := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release
		delivered <- struct{}{}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer srv.Close()

	td := New(Config{
		ClientID:  "td_pub_go_async",
		APIURL:    srv.URL,
		BatchSize: 1,
	})

	start := time.Now()
	td.Track("synth_nonblocking", "user_1", "/pricing", nil)
	if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
		close(release)
		t.Fatalf("Track blocked caller for %v", elapsed)
	}

	close(release)
	if _, err := td.Shutdown(context.Background()); err != nil {
		t.Fatalf("shutdown failed: %v", err)
	}
	select {
	case <-delivered:
	default:
		t.Fatal("expected background flush to complete before Shutdown returned")
	}
}
