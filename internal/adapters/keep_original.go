package adapters

import (
	"bytes"
	"encoding/json"
	"reflect"
	"slices"
)

// maxKeepOriginalBytes bounds the second parse that comparing two bodies needs.
// A larger rewrite goes out as it was marshaled.
const maxKeepOriginalBytes = 4 << 20

// KeepOriginal returns rewritten with everything it did not change spelled the
// way original had it. A rewrite goes through map[string]any, which sorts
// members, escapes <>& and rounds integers past 2^53; the upstream and the
// client should see only the fields a rule actually changed.
func KeepOriginal(original, rewritten []byte) []byte {
	if bytes.Equal(original, rewritten) || len(original) > maxKeepOriginalBytes || len(rewritten) > maxKeepOriginalBytes || !json.Valid(original) {
		return rewritten
	}
	var now any
	if json.Unmarshal(rewritten, &now) != nil {
		return rewritten
	}
	var out bytes.Buffer
	out.Grow(len(rewritten))
	original = bytes.TrimSpace(original)
	// A request body nearly always differs somewhere (the model name), so an
	// object goes straight to its members instead of being decoded whole first.
	if members, ok := now.(map[string]any); ok && original[0] == '{' {
		mergeObject(&out, original, members)
	} else {
		mergeValue(&out, original, now)
	}
	return out.Bytes()
}

// mergeValue writes now, reusing original wherever the two hold the same value.
// Both sides are compared as decoded by encoding/json, so a number that only
// lost precision in the rewrite still counts as unchanged.
func mergeValue(out *bytes.Buffer, original []byte, now any) {
	var was any
	if json.Unmarshal(original, &was) == nil && reflect.DeepEqual(was, now) {
		out.Write(original)
		return
	}
	switch value := now.(type) {
	case map[string]any:
		if len(original) > 0 && original[0] == '{' {
			mergeObject(out, original, value)
			return
		}
	case []any:
		if len(original) > 0 && original[0] == '[' {
			mergeArray(out, original, value)
			return
		}
	}
	writeValue(out, now)
}

// A part is one value of an original object or array, with the bytes that led to
// it: whitespace, and in an object the name and colon.
type part struct {
	name  string
	lead  []byte
	value json.RawMessage
}

// splitContainer cuts an original object or array into its parts and the bytes
// after the last one, so unchanged text can be copied rather than rebuilt.
func splitContainer(original []byte, object bool) (parts []part, tail []byte, ok bool) {
	decoder := json.NewDecoder(bytes.NewReader(original))
	if _, err := decoder.Token(); err != nil {
		return nil, nil, false
	}
	end := decoder.InputOffset()
	for decoder.More() {
		var next part
		if object {
			token, err := decoder.Token()
			if next.name, ok = token.(string); err != nil || !ok {
				return nil, nil, false
			}
		}
		if decoder.Decode(&next.value) != nil {
			return nil, nil, false
		}
		start := decoder.InputOffset() - int64(len(next.value))
		next.lead = bytes.TrimPrefix(bytes.TrimLeft(original[end:start], " \t\r\n"), []byte(","))
		if len(parts) == 0 {
			next.lead = original[end:start]
		}
		end = decoder.InputOffset()
		parts = append(parts, next)
	}
	return parts, original[end:], true
}

// mergeObject keeps the original member order; new members follow, sorted.
func mergeObject(out *bytes.Buffer, original []byte, now map[string]any) {
	parts, tail, ok := splitContainer(original, true)
	if !ok {
		writeValue(out, now)
		return
	}
	written := make(map[string]bool, len(now))
	separate := func(name string) {
		if len(written) > 0 {
			out.WriteByte(',')
		}
		written[name] = true
	}
	out.WriteByte('{')
	for _, member := range parts {
		// A repeated name is written once, where it first appeared.
		if value, keep := now[member.name]; keep && !written[member.name] {
			separate(member.name)
			out.Write(member.lead)
			mergeValue(out, member.value, value)
		}
	}
	added := make([]string, 0, len(now)-len(written))
	for name := range now {
		if !written[name] {
			added = append(added, name)
		}
	}
	slices.Sort(added)
	for _, name := range added {
		separate(name)
		writeValue(out, name)
		out.WriteByte(':')
		writeValue(out, now[name])
	}
	out.Write(tail)
}

// mergeArray finds each element's original by value, so merging or dropping one
// message leaves the others as sent. An edited element is compared with the one
// at its position.
func mergeArray(out *bytes.Buffer, original []byte, now []any) {
	parts, tail, ok := splitContainer(original, false)
	if !ok {
		writeValue(out, now)
		return
	}
	same := make(map[string]json.RawMessage, len(parts))
	for _, item := range parts {
		var was any
		if json.Unmarshal(item.value, &was) == nil {
			if key, err := json.Marshal(was); err == nil {
				same[string(key)] = item.value
			}
		}
	}
	out.WriteByte('[')
	for i, element := range now {
		if i > 0 {
			out.WriteByte(',')
		}
		if i < len(parts) {
			out.Write(parts[i].lead)
		}
		key, err := json.Marshal(element)
		if raw, found := same[string(key)]; err == nil && found {
			out.Write(raw)
		} else if i < len(parts) {
			mergeValue(out, parts[i].value, element)
		} else {
			writeValue(out, element)
		}
	}
	out.Write(tail)
}

// writeValue marshals a changed value without HTML escaping.
func writeValue(out *bytes.Buffer, value any) {
	encoder := json.NewEncoder(out)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(value) != nil {
		out.WriteString("null")
		return
	}
	out.Truncate(out.Len() - 1) // Encode appends a newline.
}
