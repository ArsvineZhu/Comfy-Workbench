package diag

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"sync/atomic"
	"time"
)

type traceContextKey struct{}

var fallbackSeq atomic.Uint64

// Trace carries correlation identifiers across call boundaries and spans.
type Trace struct {
	ID           string
	SpanID       string
	ParentSpanID string
}

// NewTrace generates a new root Trace with fresh cryptographic trace and span IDs.
func NewTrace() Trace {
	return Trace{
		ID:     randomHex(16),
		SpanID: randomHex(8),
	}
}

// Child derives a child span sharing the root trace ID and linking the current SpanID as ParentSpanID.
func (t Trace) Child() Trace {
	traceID := t.ID
	if traceID == "" {
		traceID = randomHex(16)
	}
	return Trace{
		ID:           traceID,
		SpanID:       randomHex(8),
		ParentSpanID: t.SpanID,
	}
}

// WithTrace attaches t to ctx, ensuring a non-empty trace ID.
func WithTrace(ctx context.Context, t Trace) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	if t.ID == "" {
		t.ID = randomHex(16)
	}
	if t.SpanID == "" {
		t.SpanID = randomHex(8)
	}
	return context.WithValue(ctx, traceContextKey{}, t)
}

// TraceFrom extracts the Trace stored in ctx, or generates a fresh Trace if none is present.
func TraceFrom(ctx context.Context) Trace {
	if ctx != nil {
		if t, ok := ctx.Value(traceContextKey{}).(Trace); ok && t.ID != "" {
			return t
		}
	}
	return NewTrace()
}

func randomHex(byteLen int) string {
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		seq := fallbackSeq.Add(1)
		return fmt.Sprintf("%016x%016x", uint64(time.Now().UnixNano()), seq)[:byteLen*2]
	}
	return hex.EncodeToString(buf)
}
