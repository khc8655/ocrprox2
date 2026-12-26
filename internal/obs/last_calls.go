package obs

// LastCall is when a source (provider, Key label, upstream model) was last sent
// a request, and whether that attempt succeeded.
type LastCall struct {
	Provider string `json:"provider"`
	Key      string `json:"key_id"`
	Model    string `json:"model"`
	At       int64  `json:"at"`
	OK       bool   `json:"ok"`
}

type lastCalls map[[3]string]LastCall

func (l lastCalls) add(r UsageRecord) {
	for _, try := range r.FailedTries {
		l.note(try.Provider, try.KeyID, try.Model, r.Timestamp, false)
	}
	if r.Status >= 200 && r.Status < 300 {
		l.note(r.Provider, r.KeyID, r.ServedModel, r.Timestamp, true)
	}
}

// note keeps the newest attempt. A success recorded in the same second as a
// failure wins, since the request moved past the failure to reach it.
func (l lastCalls) note(provider, key, model string, at int64, ok bool) {
	if provider == "" || key == "" {
		return
	}
	id := [3]string{provider, key, model}
	if prior, seen := l[id]; !seen || at > prior.At || at == prior.At && ok {
		l[id] = LastCall{Provider: provider, Key: key, Model: model, At: at, OK: ok}
	}
}

func (l lastCalls) list() []LastCall {
	out := make([]LastCall, 0, len(l))
	for _, call := range l {
		out = append(out, call)
	}
	return out
}
