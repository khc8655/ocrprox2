package admin

import (
	"encoding/json"
	"testing"
)

func TestVaultFetchKeepsAKeysProject(t *testing.T) {
	provider, err := decodeVaultProviderConfig("vertex", json.RawMessage(`{"base_url":"https://aiplatform.googleapis.com/v1",
		"keys":{"a":"synthetic-a","b":"synthetic-b"},"key_meta":{"a":{"project_id":"proj-a","location":"us"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range provider.APIKeys {
		project, location := "", ""
		if key.Label == "a" {
			project, location = "proj-a", "us"
		}
		if key.ProjectID != project || key.Location != location {
			t.Errorf("key %s: project %q location %q", key.Label, key.ProjectID, key.Location)
		}
	}
}
