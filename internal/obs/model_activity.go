package obs

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"sync"

	"github.com/khc8655/llmproxy2/internal/types"
)

// The index is populated only by admin reads. It retains timestamps for
// configured aliases and keeps each ledger generation separate for rotation.
type modelActivityIndex struct {
	mu      sync.Mutex
	names   map[string]struct{}
	active  modelActivityFile
	archive modelActivityFile
}

type modelActivityFile struct {
	info   os.FileInfo
	offset int64
	latest map[string]int64
}

// LastModelRequests returns the latest published timestamp by configured
// request model, across successes and failures. Probes never enter the ledger.
func (m *Manager) LastModelRequests(models map[string]*types.AgentModelRoute) map[string]int64 {
	latest := make(map[string]int64)
	if m == nil || len(models) == 0 {
		return latest
	}
	if m.ledgerPath == "" {
		m.mu.Lock()
		defer m.mu.Unlock()
		for _, rec := range m.memRecords {
			if _, ok := models[rec.ReqModel]; ok && rec.Timestamp > latest[rec.ReqModel] {
				latest[rec.ReqModel] = rec.Timestamp
			}
		}
		return latest
	}

	idx := &m.modelActivity
	idx.mu.Lock()
	defer idx.mu.Unlock()
	sameNames := len(idx.names) == len(models)
	if sameNames {
		for name := range models {
			if _, ok := idx.names[name]; !ok {
				sameNames = false
				break
			}
		}
	}
	if !sameNames {
		idx.names = make(map[string]struct{}, len(models))
		for name := range models {
			idx.names[name] = struct{}{}
		}
		idx.active, idx.archive = modelActivityFile{}, modelActivityFile{}
	}
	idx.archive.read(m.ledgerPath+".1", idx.names)
	idx.active.read(m.ledgerPath, idx.names)
	for name := range idx.names {
		if timestamp := max(idx.active.latest[name], idx.archive.latest[name]); timestamp > 0 {
			latest[name] = timestamp
		}
	}
	return latest
}

func (f *modelActivityFile) read(path string, names map[string]struct{}) {
	file, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			*f = modelActivityFile{}
		}
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return
	}
	if f.info == nil || !os.SameFile(f.info, info) || info.Size() < f.offset {
		*f = modelActivityFile{info: info, latest: make(map[string]int64)}
	}
	if info.Size() == f.offset {
		return
	}
	if _, err := file.Seek(f.offset, io.SeekStart); err != nil {
		return
	}
	scan := bufio.NewScanner(io.LimitReader(file, info.Size()-f.offset))
	scan.Buffer(make([]byte, 0, 4096), 1024*1024)
	scan.Split(func(data []byte, _ bool) (int, []byte, error) {
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			f.offset += int64(i + 1)
			return i + 1, data[:i], nil
		}
		// Retry a partial final record on the next read.
		return 0, nil, nil
	})
	for scan.Scan() {
		var rec struct {
			Timestamp int64  `json:"t"`
			Model     string `json:"req"`
		}
		if json.Unmarshal(scan.Bytes(), &rec) == nil {
			if _, ok := names[rec.Model]; ok && rec.Timestamp > f.latest[rec.Model] {
				f.latest[rec.Model] = rec.Timestamp
			}
		}
	}
}
