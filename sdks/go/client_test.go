package trackdock

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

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
