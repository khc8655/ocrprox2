package obs

import (
	"bytes"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestLastModelRequestsRetainsAliasesAcrossAppendAndRotation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "usage.jsonl")
	m := &Manager{ledgerPath: path}
	models := map[string]*types.AgentModelRoute{"alias": {}, "inactive": {}}
	write := func(path, content string, flag int) {
		t.Helper()
		f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|flag, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(content); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}
	check := func(want map[string]int64) {
		t.Helper()
		if got := m.LastModelRequests(models); !reflect.DeepEqual(got, want) {
			t.Fatalf("last request times = %v, want %v", got, want)
		}
	}
	write(path+".1", "{\"req\":\"inactive\",\"t\":10}\n", os.O_TRUNC)
	write(path, "{\"req\":\"alias\",\"served\":\"upstream\",\"t\":20}\n"+
		"{\"req\":\"unconfigured\",\"t\":99}\n"+
		"{\"req\":\"alias\",\"status\":429,\"t\":", os.O_TRUNC)
	check(map[string]int64{"alias": 20, "inactive": 10})
	write(path, "30}\n{\"req\":\"alias\",\"t\":25}\n", os.O_APPEND)
	check(map[string]int64{"alias": 30, "inactive": 10})

	if err := os.Rename(path, path+".1"); err != nil {
		t.Fatal(err)
	}
	write(path, "{\"req\":\"alias\",\"t\":40}\n", os.O_TRUNC)
	check(map[string]int64{"alias": 40})

	delete(models, "inactive")
	models["unconfigured"] = &types.AgentModelRoute{}
	check(map[string]int64{"alias": 40, "unconfigured": 99})
}

func TestRecentRequestsSnapshotDoesNotFlush(t *testing.T) {
	path := filepath.Join(t.TempDir(), "usage.jsonl")
	if err := os.WriteFile(path, []byte("{\"req\":\"model\",\"t\":20,\"status\":200}\n{\"req\":\"partial\""), 0o600); err != nil {
		t.Fatal(err)
	}
	m := &Manager{ledgerPath: path, recordChan: make(chan UsageRecord, 1), flushChan: make(chan chan struct{}, 1)}
	rows, source, truncated := m.RecentRequestsSnapshot(1, false)
	if len(m.flushChan) != 0 || source != "ledger" || truncated || len(rows) != 1 || rows[0].ReqModel != "model" {
		t.Fatalf("snapshot requested a flush or read the wrong records: %v %s %v", rows, source, truncated)
	}
}

func BenchmarkRequestOverview(b *testing.B) {
	path := filepath.Join(b.TempDir(), "usage.jsonl")
	line := []byte("{\"t\":1795950000,\"mode\":\"agent\",\"ep\":\"/v1/chat/completions\",\"req\":\"public-model\",\"served\":\"upstream-model\",\"provider\":\"provider\",\"key_id\":\"test\",\"stream\":true,\"in\":12000,\"out\":300,\"ms\":4000,\"ttft_ms\":300,\"flow_ms\":3700,\"status\":200,\"tries\":1}\n")
	data := bytes.Repeat(line, UsageLedgerLimit/len(line))
	for _, file := range []string{path, path + ".1"} {
		if err := os.WriteFile(file, data, 0o600); err != nil {
			b.Fatal(err)
		}
	}
	models := map[string]*types.AgentModelRoute{"public-model": {}, "unused": {}}
	b.Run("ColdModelActivity", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			m := &Manager{ledgerPath: path}
			m.LastModelRequests(models)
		}
	})
	b.Run("WarmModelActivity", func(b *testing.B) {
		m := &Manager{ledgerPath: path}
		m.LastModelRequests(models)
		b.ResetTimer()
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			m.LastModelRequests(models)
		}
	})
	b.Run("Recent50", func(b *testing.B) {
		m := &Manager{ledgerPath: path}
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			m.RecentRequestsSnapshot(50, false)
		}
	})
}
