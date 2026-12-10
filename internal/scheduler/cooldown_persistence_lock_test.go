package scheduler

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/khc8655/llmproxy2/internal/filelock"
)

// A known-stuck lock may give up quickly, but it is not a write lease.
// Readers still see the last complete atomic snapshot.
func TestCooldownPersistenceRequiresWriteLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "key_bans.json")
	old := []byte(`{"_version":1,"bans":{"p:demo:k:previous":{"permanent":true}}}`)
	if err := os.WriteFile(path, old, 0600); err != nil {
		t.Fatal(err)
	}
	cm := NewCooldownManager(path)
	hold, held := filelock.Lock(path+".lock", 0)
	if !held {
		t.Fatal("could not set up a contended lock")
	}
	defer func() {
		if hold != nil {
			hold()
		}
	}()
	if release, got := filelock.Lock(path+".lock", 0); got {
		release()
		t.Fatal("expected a contended lock")
	}
	// Force load from disk, not the constructor's copy.
	delete(cm.permanent, KeyTarget("demo", "previous"))
	if err := cm.LoadBans(); err != nil || !cm.IsCooledDown("demo", "", "previous") {
		t.Fatalf("read complete snapshot under contention: %v", err)
	}
	cm.permanent[KeyTarget("demo", "new")] = true
	if err := cm.SaveBans(); err == nil {
		t.Fatal("expected a retryable persistence error without the lock")
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != string(old) {
		t.Fatalf("contended save changed snapshot: %q %v", got, err)
	}
	if !cm.IsCooledDown("demo", "", "new") {
		t.Fatal("contended save lost the in-memory ban")
	}
	hold()
	hold = nil
	if err := cm.SaveBans(); err != nil {
		t.Fatal(err)
	}
	if !NewCooldownManager(path).IsCooledDown("demo", "", "new") {
		t.Fatal("subsequent locked save did not persist the ban")
	}
}
