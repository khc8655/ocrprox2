package obs

import (
	"bufio"
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestUsageHeatmapDoesNotFilterByPeriod(t *testing.T) {
	mgr, err := NewManager(types.RoleFull, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	now := time.Now().UTC()
	for _, day := range []int{-400, -18, 0} {
		mgr.RecordRequest(types.RequestTrace{Timestamp: now.AddDate(0, 0, day).Unix(), ReqModel: "zz_model", Status: 200})
	}
	var previous []HeatmapDay
	for _, test := range []struct {
		period string
		calls  int
	}{{"today", 1}, {"7d", 1}, {"30d", 2}, {"all", 3}} {
		stats, err := mgr.QueryUsage(test.period, "UTC")
		if err != nil {
			t.Fatal(err)
		}
		calendar := stats["heatmap"].(Heatmap)
		if len(calendar.Days) != 2 || previous != nil && !slices.Equal(previous, calendar.Days) {
			t.Fatalf("%s: unexpected calendar: %+v", test.period, calendar.Days)
		}
		if calls := stats["totals"].(map[string]any)["requests"]; calls != test.calls {
			t.Fatalf("%s: got %v calls, want %d", test.period, calls, test.calls)
		}
		previous = calendar.Days
	}
}

func TestUsage_AsyncWriter_NoDataLossAfterFlush(t *testing.T) {
	tmpDir := t.TempDir()
	mgr, err := NewManager(types.RoleFull, tmpDir)
	if err != nil {
		t.Fatalf("NewManager error: %v", err)
	}
	defer mgr.Close()

	now := time.Now().Unix()
	const numRecords = 200

	for i := 0; i < numRecords; i++ {
		mgr.RecordRequest(types.RequestTrace{
			ID:                 "req-trace",
			Timestamp:          now,
			Mode:               "agent",
			Endpoint:           "/v1/chat/completions",
			ReqModel:           "gpt-4o",
			ServedModel:        "gpt-4o-2024-05-13",
			WinnerProvider:     "openai",
			WinnerKey:          "key-01",
			Status:             200,
			InTokens:           100,
			OutTokens:          50,
			CacheReadTokens:    25,
			CacheWriteTokens:   15,
			CacheWrite1hTokens: 5,
			FlowMillis:         1000, // 50 out tokens in 1s = 50 tok/s TPS
			TotalMillis:        1200,
			TTFTMillis:         200,
			Tries:              []types.Try{{Attempt: 1, Status: 200}},
		})
	}

	// Flush to disk
	if err := mgr.Flush(); err != nil {
		t.Fatalf("Flush error: %v", err)
	}

	// Read usage.jsonl directly from disk and verify all 200 lines were written
	ledgerFile := filepath.Join(tmpDir, "usage.jsonl")
	f, err := os.Open(ledgerFile)
	if err != nil {
		t.Fatalf("Open usage.jsonl err: %v", err)
	}
	defer f.Close()

	lineCount := 0
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		lineCount++
		var rec UsageRecord
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
			t.Fatalf("invalid json line %d: %v", lineCount, err)
		}
		if rec.OutTokens != 50 || rec.CacheWriteTokens != 15 || rec.FlowMillis != 1000 {
			t.Errorf("unexpected record contents: %+v", rec)
		}
	}
	if lineCount != numRecords {
		t.Fatalf("expected %d records written to disk, got %d", numRecords, lineCount)
	}
}

func TestUsage_LiteMode_ZeroDiskWrites(t *testing.T) {
	// Lite mode with empty dataDir
	mgr, err := NewManager(types.RoleLite, "")
	if err != nil {
		t.Fatalf("NewManager error: %v", err)
	}
	defer mgr.Close()

	mgr.RecordRequest(types.RequestTrace{
		ID:          "lite-req",
		Timestamp:   time.Now().Unix(),
		Mode:        "agent",
		Endpoint:    "/v1/messages",
		ReqModel:    "claude-3-5-sonnet",
		ServedModel: "claude-3-5-sonnet-20241022",
		Status:      200,
		InTokens:    100,
		OutTokens:   200,
	})

	stats, err := mgr.QueryUsage("today", "UTC")
	if err != nil {
		t.Fatalf("QueryUsage error: %v", err)
	}

	totals := stats["totals"].(map[string]any)
	if totals["requests"] != 1 {
		t.Errorf("expected 1 request in memory for Lite mode, got %v", totals["requests"])
	}
}

func TestUsage_TPS_CacheHitRate_Series_Heatmap(t *testing.T) {
	tmpDir := t.TempDir()
	mgr, err := NewManager(types.RoleFull, tmpDir)
	if err != nil {
		t.Fatalf("NewManager error: %v", err)
	}
	defer mgr.Close()

	loc := time.UTC
	now := time.Now().In(loc)

	// Record 1: 100 in, 50 out, 50 cache read, OutputMillis 500ms -> TPS = 50 / 0.5s = 100 tok/s
	mgr.RecordRequest(types.RequestTrace{
		ID:               "req-1",
		Timestamp:        now.Unix(),
		Mode:             "agent",
		Endpoint:         "/v1/chat/completions",
		ReqModel:         "claude-3-7-sonnet",
		ServedModel:      "claude-3-7-sonnet-20250219",
		WinnerProvider:   "anthropic",
		WinnerKey:        "ant-key-1",
		Status:           200,
		InTokens:         100,
		OutTokens:        50,
		CacheReadTokens:  50,
		CacheWriteTokens: 20,
		TTFTMillis:       200,
		Stream:           true,
		OutputMillis:     500,
		TotalMillis:      700,
		Tries:            []types.Try{{Attempt: 1, Status: 200}},
	})

	// Record 2: 200 in, 100 out, 0 cache read, OutputMillis 1000ms -> TPS = 100 / 1.0s = 100 tok/s
	mgr.RecordRequest(types.RequestTrace{
		ID:               "req-2",
		Timestamp:        now.Unix(),
		Mode:             "agent",
		Endpoint:         "/v1/chat/completions",
		ReqModel:         "claude-3-7-sonnet",
		ServedModel:      "claude-3-7-sonnet-20250219",
		WinnerProvider:   "anthropic",
		WinnerKey:        "ant-key-1",
		Status:           200,
		InTokens:         200,
		OutTokens:        100,
		CacheReadTokens:  0,
		CacheWriteTokens: 0,
		TTFTMillis:       300,
		Stream:           true,
		OutputMillis:     1000,
		TotalMillis:      1300,
		Tries:            []types.Try{{Attempt: 1, Status: 200}},
	})

	// 1. Check Today (hourly buckets)
	statsToday, err := mgr.QueryUsage("today", "UTC")
	if err != nil {
		t.Fatalf("QueryUsage today err: %v", err)
	}

	totals := statsToday["totals"].(map[string]any)
	if totals["requests"] != 2 {
		t.Errorf("expected 2 requests, got %v", totals["requests"])
	}

	// TPS calculation: (50 + 100) / (0.5s + 1.0s) = 150 / 1.5s = 100 tok/s
	tpsVal, ok := totals["tps"].(float64)
	if !ok || tpsVal != 100.0 {
		t.Errorf("expected TPS 100.0, got %v", totals["tps"])
	}
	if totals["tok_per_sec"] != 100.0 {
		t.Errorf("expected tok_per_sec 100.0, got %v", totals["tok_per_sec"])
	}

	// Cache hit rate calculation:
	// OpenAI counts cache as part of the prompt. Only the first request reports it.
	hitRate, ok := totals["cache_hit_rate"].(float64)
	if !ok || hitRate != 0.5 || totals["cache_prompt_tokens"] != 100 {
		t.Errorf("expected 50/100 cache hit rate, got %v / %v", totals["cache_hit_rate"], totals["cache_prompt_tokens"])
	}

	// Series for "today" must have 24 hourly points
	if statsToday["bucket"] != "hour" {
		t.Errorf("expected bucket 'hour', got %v", statsToday["bucket"])
	}
	seriesToday, ok := statsToday["series"].([]SeriesPoint)
	if !ok {
		t.Fatalf("expected []SeriesPoint, got %T", statsToday["series"])
	}
	if len(seriesToday) != 24 {
		t.Fatalf("expected 24 hourly series points, got %d", len(seriesToday))
	}
	currentHour := now.Hour()
	if seriesToday[currentHour].Requests != 2 {
		t.Errorf("expected 2 requests in hour %d bucket, got %d", currentHour, seriesToday[currentHour].Requests)
	}

	// 2. Check 7d (daily buckets)
	stats7d, err := mgr.QueryUsage("7d", "UTC")
	if err != nil {
		t.Fatalf("QueryUsage 7d err: %v", err)
	}
	if stats7d["bucket"] != "day" {
		t.Errorf("expected bucket 'day' for 7d, got %v", stats7d["bucket"])
	}
	series7d, ok := stats7d["series"].([]SeriesPoint)
	if !ok || len(series7d) != 7 {
		t.Fatalf("expected 7 daily series points, got %d", len(series7d))
	}

	// 3. Check Heatmap (53 weeks)
	heatmap, ok := statsToday["heatmap"].(Heatmap)
	if !ok {
		t.Fatalf("expected Heatmap struct, got %T", statsToday["heatmap"])
	}
	if heatmap.From == "" || heatmap.To == "" {
		t.Errorf("heatmap From or To is empty: %+v", heatmap)
	}
	if len(heatmap.Days) == 0 {
		t.Errorf("expected at least 1 day with calls in heatmap, got %d", len(heatmap.Days))
	} else {
		todayStr := now.Format("2006-01-02")
		foundToday := false
		for _, d := range heatmap.Days {
			if d.Date == todayStr {
				foundToday = true
				if d.Calls != 2 {
					t.Errorf("expected 2 calls on today in heatmap, got %d", d.Calls)
				}
			}
		}
		if !foundToday {
			t.Errorf("did not find today %s in heatmap days: %+v", todayStr, heatmap.Days)
		}
	}

	// 4. Verify endpoint, channel, status_counts, and rate fields
	mgr.RecordRequest(types.RequestTrace{
		ID:             "req-kb-ocr",
		Timestamp:      now.Unix(),
		Mode:           "kb",
		Endpoint:       "/v1/ocr",
		ReqModel:       "ocr",
		ServedModel:    "qwen-vl-ocr",
		WinnerProvider: "alibaba",
		WinnerKey:      "k-ocr",
		Status:         200,
		InTokens:       500,
		OutTokens:      80,
		TTFTMillis:     350,
		TotalMillis:    450,
		Tries: []types.Try{
			{Attempt: 1, Provider: "alibaba", KeyID: "k-bad", Status: 429},
			{Attempt: 2, Provider: "alibaba", KeyID: "k-ocr", Status: 200},
		},
	})
	mgr.RecordRequest(types.RequestTrace{
		ID:          "req-429-fail",
		Timestamp:   now.Unix(),
		Mode:        "agent",
		Endpoint:    "/v1/messages",
		ReqModel:    "claude-sonnet-4",
		Status:      429,
		TotalMillis: 120,
	})

	fullStats, err := mgr.QueryUsage("today", "UTC")
	if err != nil {
		t.Fatalf("QueryUsage err: %v", err)
	}
	fullTotals := fullStats["totals"].(map[string]any)
	channels := fullTotals["channels"].(map[string]int)
	if channels["agent"] != 3 || channels["kb"] != 1 {
		t.Errorf("unexpected channels breakdown: %+v", channels)
	}
	sc := fullTotals["status_counts"].(map[string]int)
	if sc["2xx"] != 3 || sc["429"] != 1 {
		t.Errorf("unexpected status_counts: %+v", sc)
	}
	if fullTotals["retried_requests"] != 1 {
		t.Errorf("expected retried_requests=1, got %v", fullTotals["retried_requests"])
	}
	eps, ok := fullStats["endpoints"]
	if !ok || eps == nil {
		t.Fatalf("expected endpoints slice in QueryUsage result")
	}
}

func TestUsage_RotationAndTimestampSanity(t *testing.T) {
	tmpDir := t.TempDir()
	mgr, err := NewManager(types.RoleFull, tmpDir)
	if err != nil {
		t.Fatalf("NewManager error: %v", err)
	}
	defer mgr.Close()

	// Verify default rotation limit is 10 MiB
	if mgr.ledgerLimit.Load() != 10<<20 {
		t.Fatalf("expected default UsageLedgerLimit 10 MiB, got %d", mgr.ledgerLimit.Load())
	}

	// Lower rotation limit to 2 KiB in test to exercise rotation deterministically
	mgr.ledgerLimit.Store(2048)

	now := time.Now().Unix()
	// Record 1 corrupt zero-timestamp record + 40 valid records forcing rotation
	mgr.RecordRequest(types.RequestTrace{
		ID:        "corrupt-zero-ts",
		Timestamp: 0,
		Mode:      "agent",
		ReqModel:  "gpt-4o",
		Status:    200,
		InTokens:  10,
	})
	mgr.RecordRequest(types.RequestTrace{
		ID:        "corrupt-ancient-ts",
		Timestamp: 1000,
		Mode:      "agent",
		ReqModel:  "gpt-4o",
		Status:    200,
		InTokens:  10,
	})

	for i := 0; i < 40; i++ {
		mgr.RecordRequest(types.RequestTrace{
			ID:             "req-rot",
			Timestamp:      now,
			Mode:           "agent",
			Endpoint:       "/v1/chat/completions",
			ReqModel:       "gpt-4o",
			ServedModel:    "gpt-4o",
			WinnerProvider: "openai",
			WinnerKey:      "k1",
			Status:         200,
			InTokens:       50,
			OutTokens:      25,
		})
	}

	if err := mgr.Flush(); err != nil {
		t.Fatalf("Flush error: %v", err)
	}

	// Check usage.jsonl.1 was created by rotation
	rotatedPath := filepath.Join(tmpDir, "usage.jsonl.1")
	if fi, err := os.Stat(rotatedPath); err != nil || fi.Size() == 0 {
		t.Fatalf("expected rotated usage.jsonl.1 to exist and be non-empty, err=%v", err)
	}

	// Query period="all" -> zero/ancient timestamps must NOT allocate 20k series buckets!
	statsAll, err := mgr.QueryUsage("all", "UTC")
	if err != nil {
		t.Fatalf("QueryUsage(all) error: %v", err)
	}
	seriesAll, ok := statsAll["series"].([]SeriesPoint)
	if !ok {
		t.Fatalf("expected []SeriesPoint, got %T", statsAll["series"])
	}
	if len(seriesAll) != 30 {
		t.Fatalf("expected 30 series buckets despite corrupt Timestamp=0, got %d", len(seriesAll))
	}
}

// TestUsage_LedgerRecordsFailureReason proves the ledger keeps the normalized
// failure reason (not just a status code) and never stores a raw key. The Error
// value here is what the scheduler writes: CompressError + ScrubStringWithSecrets.
func TestUsage_LedgerRecordsFailureReason(t *testing.T) {
	tmpDir := t.TempDir()
	mgr, err := NewManager(types.RoleFull, tmpDir)
	if err != nil {
		t.Fatalf("NewManager error: %v", err)
	}
	defer mgr.Close()

	const secret = "sk-live-abcdef123456"
	scrubbed := ScrubStringWithSecrets("Incorrect API key provided: "+secret, secret)

	mgr.RecordRequest(types.RequestTrace{
		ID:          "req-401",
		Timestamp:   time.Now().Unix(),
		Mode:        "agent",
		Endpoint:    "/v1/chat/completions",
		ReqModel:    "gpt-4o",
		Status:      401,
		TotalMillis: 40,
		Tries: []types.Try{{
			Attempt:      1,
			Provider:     "openai",
			KeyID:        "k1",
			Model:        "gpt-4o",
			Status:       401,
			Millis:       30,
			Reason:       "auth_invalid",
			ErrType:      "authentication_error",
			Error:        scrubbed,
			RequestID:    "req_abc123",
			ErrorSnippet: `{"error":{"type":"authentication_error"}}`,
		}},
	})
	// A request that succeeded after failover must still record its failed try.
	mgr.RecordRequest(types.RequestTrace{
		ID:          "req-failover",
		Timestamp:   time.Now().Unix(),
		Mode:        "agent",
		Endpoint:    "/v1/chat/completions",
		ReqModel:    "gpt-4o",
		ServedModel: "gpt-4o",
		Status:      200,
		TotalMillis: 120,
		Tries: []types.Try{
			{Attempt: 1, Provider: "openai", KeyID: "k2", Status: 429, Reason: "quota_exhausted", ErrType: "insufficient_quota", Error: "quota exceeded"},
			{Attempt: 2, Provider: "openai", KeyID: "k1", Status: 200},
		},
	})

	if err := mgr.Flush(); err != nil {
		t.Fatalf("Flush error: %v", err)
	}

	raw, err := os.ReadFile(filepath.Join(tmpDir, "usage.jsonl"))
	if err != nil {
		t.Fatalf("read usage.jsonl: %v", err)
	}
	if bytes.Contains(raw, []byte(secret)) {
		t.Fatalf("usage.jsonl leaked the API key: %s", raw)
	}

	var recs []UsageRecord
	sc := bufio.NewScanner(bytes.NewReader(raw))
	for sc.Scan() {
		var rec UsageRecord
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
			t.Fatalf("invalid ledger line %q: %v", sc.Text(), err)
		}
		recs = append(recs, rec)
	}
	if len(recs) != 2 {
		t.Fatalf("expected 2 ledger records, got %d", len(recs))
	}

	failed := recs[0].FailedTries
	if len(failed) != 1 {
		t.Fatalf("expected 1 failed try on the 401 record, got %+v", recs[0])
	}
	ft := failed[0]
	if ft.Reason != "auth_invalid" {
		t.Errorf("reason = %q, want auth_invalid", ft.Reason)
	}
	if ft.ErrType != "authentication_error" {
		t.Errorf("err_type = %q, want authentication_error", ft.ErrType)
	}
	if ft.RequestID != "req_abc123" {
		t.Errorf("rid = %q, want req_abc123", ft.RequestID)
	}
	if !strings.Contains(ft.Error, "Incorrect API key provided") || !strings.Contains(ft.Error, "…") {
		t.Errorf("err = %q, want scrubbed upstream text", ft.Error)
	}
	if strings.Contains(ft.Error, secret) {
		t.Errorf("err leaked the key: %q", ft.Error)
	}

	if len(recs[1].FailedTries) != 1 {
		t.Fatalf("successful failover must record its failed try, got %+v", recs[1].FailedTries)
	}
	if got := recs[1].FailedTries[0]; got.Reason != "quota_exhausted" || got.KeyID != "k2" {
		t.Errorf("failover failed try = %+v, want quota_exhausted on k2", got)
	}
}
