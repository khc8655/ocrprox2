package obs

import (
	"bytes"
	"testing"
)

func TestLogDropsControlCharacters(t *testing.T) {
	var out bytes.Buffer
	in := "a\tb \x1b]52;c;aGk=\x07 \x1b[31mred\x1b[0m\r\x9b \u009b 中文\n"
	n, err := ScrubWriter{Writer: &out}.Write([]byte(in))
	if err != nil || n != len(in) {
		t.Fatalf("write: %d %v", n, err)
	}
	if want := "a\tb ]52;c;aGk= [31mred[0m\ufffd  中文\n"; out.String() != want {
		t.Fatalf("got %q want %q", out.String(), want)
	}
}
