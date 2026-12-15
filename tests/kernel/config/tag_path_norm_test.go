package config_test

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"compress/zlib"
	"encoding/binary"
	"hash/crc32"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func buildPNGChunk(chunkType string, data []byte) []byte {
	var buf bytes.Buffer
	var lenBytes [4]byte
	binary.BigEndian.PutUint32(lenBytes[:], uint32(len(data)))
	buf.Write(lenBytes[:])
	buf.WriteString(chunkType)
	buf.Write(data)
	crc := crc32.NewIEEE()
	_, _ = crc.Write([]byte(chunkType))
	_, _ = crc.Write(data)
	var crcBytes [4]byte
	binary.BigEndian.PutUint32(crcBytes[:], crc.Sum32())
	buf.Write(crcBytes[:])
	return buf.Bytes()
}

func TestUnifiedTagAlgebraAndPromptTokenizer(t *testing.T) {
	// Aspect ratio tags must never lose their ":9" / ":3" / ":1" suffix
	for _, ratio := range []string{"16:9", "4:3", "1:1", "21:9"} {
		if got := contract.CanonicalTagKey(ratio); got != ratio {
			t.Fatalf("CanonicalTagKey(%q) = %q, want %q", ratio, got, ratio)
		}
	}

	// Weighted, bracketed, escaped, and mixed-whitespace tags normalize identically
	cases := []struct {
		raw       string
		wantKey   string
		wantSpace string
	}{
		{"(nude:1.25)", "nude", "nude"},
		{"((blue hair:1.1))", "blue_hair", "blue hair"},
		{"{topless:0.9}", "topless", "topless"},
		{`rem_\(re:zero\)`, "rem_(re:zero)", "rem (re:zero)"},
		{`  Silver_  Hair  `, "silver_hair", "silver hair"},
		{`(rem_\(re:zero\):1.15)`, "rem_(re:zero)", "rem (re:zero)"},
	}
	for _, tc := range cases {
		if got := contract.CanonicalTagKey(tc.raw); got != tc.wantKey {
			t.Fatalf("CanonicalTagKey(%q) = %q, want %q", tc.raw, got, tc.wantKey)
		}
		if got := contract.CanonicalKeywordSpace(tc.raw); got != tc.wantSpace {
			t.Fatalf("CanonicalKeywordSpace(%q) = %q, want %q", tc.raw, got, tc.wantSpace)
		}
	}

	// Word-boundary prefix matching: "cum" word-boundary prefix must NOT match "cumulus"
	if contract.MatchKeywordPrefix("cumulus", "cum", true) {
		t.Fatal("expected word-boundary prefix 'cum' not to match 'cumulus'")
	}
	if !contract.MatchKeywordPrefix("cum on body", "cum", true) || !contract.MatchKeywordPrefix("cum", "cum", true) {
		t.Fatal("expected word-boundary prefix 'cum' to match 'cum' and 'cum on body'")
	}

	// Escape- and brace-aware prompt splitting
	tokens := contract.ParsePromptTokens(`1girl, emoticon_:\(, (dark, night:1.2), {nude, topless}, foo_\(bar\, baz\)`)
	wantTokens := []string{
		"1girl",
		`emoticon_:\(`,
		"(dark, night:1.2)",
		"{nude, topless}",
		`foo_\(bar\, baz\)`,
	}
	if !slices.Equal(tokens, wantTokens) {
		t.Fatalf("ParsePromptTokens mismatch:\n got: %#v\nwant: %#v", tokens, wantTokens)
	}
}

func TestPathContainmentDanglingSymlinkAndCompressedPNGChunks(t *testing.T) {
	if !contract.HasParentTraversal(`a\..\b`) || !contract.HasParentTraversal("a/../b") {
		t.Fatal("expected HasParentTraversal to detect both Windows and POSIX '..' segments")
	}

	root := filepath.Join(t.TempDir(), "allowed")
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}

	if !contract.IsWithinRoot(root, filepath.Join(root, "sub", "future.png")) {
		t.Fatal("expected non-existent child inside root to be allowed")
	}
	if contract.IsWithinRoot(root, filepath.Join(outside, "escape.png")) {
		t.Fatal("expected outside path to be rejected")
	}

	// Dangling symlink pointing outside root must fail closed
	danglingLink := filepath.Join(root, "dangling_escape")
	if err := os.Symlink(filepath.Join(outside, "nonexistent_target"), danglingLink); err == nil {
		if contract.IsWithinRoot(root, danglingLink) || contract.IsWithinRoot(root, filepath.Join(danglingLink, "leaf.txt")) {
			t.Fatal("expected dangling symlink escaping root to fail closed")
		}
	}

	// PNG zTXt and compressed iTXt chunk extraction
	var ztxtPayload bytes.Buffer
	ztxtPayload.WriteString("parameters\x00\x00")
	zw := zlib.NewWriter(&ztxtPayload)
	_, _ = zw.Write([]byte("1girl, nude, masterpiece"))
	_ = zw.Close()

	var itxtComp bytes.Buffer
	itxtComp.WriteString("prompt\x00\x01\x00en\x00\x00")
	zw2 := zlib.NewWriter(&itxtComp)
	_, _ = zw2.Write([]byte(`{"positive":"silver_hair, lingerie"}`))
	_ = zw2.Close()

	var pngBuf bytes.Buffer
	pngBuf.WriteString("\x89PNG\r\n\x1a\n")
	pngBuf.Write(buildPNGChunk("tEXt", []byte("comment\x00safe_portrait")))
	pngBuf.Write(buildPNGChunk("zTXt", ztxtPayload.Bytes()))
	pngBuf.Write(buildPNGChunk("iTXt", itxtComp.Bytes()))
	pngBuf.Write(buildPNGChunk("IEND", nil))

	chunks := contract.ExtractPNGTextChunks(pngBuf.Bytes())
	wantChunks := []string{
		"safe_portrait",
		"1girl, nude, masterpiece",
		`{"positive":"silver_hair, lingerie"}`,
	}
	if !slices.Equal(chunks, wantChunks) {
		t.Fatalf("ExtractPNGTextChunks = %#v, want %#v", chunks, wantChunks)
	}
}
