package adapters

import "testing"

func TestGeminiSchemaPropertyNamesAndNullable(t *testing.T) {
	props := map[string]any{"title": map[string]any{"type": []any{"number", "null"}, "title": "ignored"}, "default": map[string]any{"type": "string"}}
	got := SanitizeGeminiSchema(map[string]any{"properties": props, "required": []any{"title", "default"}}).(map[string]any)
	title := got["properties"].(map[string]any)["title"].(map[string]any)
	if title["type"] != "number" || title["nullable"] != true || title["title"] != nil || len(got["required"].([]any)) != 2 {
		t.Fatalf("bad schema: %#v", got)
	}
}
