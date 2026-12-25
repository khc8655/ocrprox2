package upstream

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/khc8655/llmproxy2/internal/types"
)

func TestConsoleEndpointParity(t *testing.T) {
	data, err := os.ReadFile("../../shared/contracts/endpoint-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases [][3]json.RawMessage
	if err = json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, row := range cases {
		var p types.ProviderConfig
		var path, want string
		for i, dest := range []any{&p, &path, &want} {
			if err = json.Unmarshal(row[i], dest); err != nil {
				t.Fatal(err)
			}
		}
		if got := Resolve(&p, "", "/v1/"+path); got != want {
			t.Errorf("%s: got %q want %q", path, got, want)
		}
	}
}
