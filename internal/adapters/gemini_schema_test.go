package adapters

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestSanitizeGeminiSchemaKeepsWhatARefNamed(t *testing.T) {
	var schema any
	if err := json.Unmarshal([]byte(`{"type":"object","properties":{"node":{"$ref":"#/$defs/node"},"title":{"type":"string","title":"drop"}},
		"required":["node","title"],"$defs":{"node":{"type":"object","properties":{"name":{"type":"string"},"next":{"$ref":"#/$defs/node"}}}}}`), &schema); err != nil {
		t.Fatal(err)
	}
	out, err := json.Marshal(SanitizeGeminiSchema(schema))
	if err != nil {
		t.Fatal(err)
	}
	want := `{"properties":{"node":{"properties":{"name":{"type":"string"},"next":{"type":"object"}},"type":"object"},"title":{"type":"string"}},"required":["node","title"],"type":"object"}`
	if string(out) != want {
		t.Fatalf("got %s", out)
	}
	if strings.Contains(string(out), "$ref") {
		t.Fatal("a ref survived")
	}
}
