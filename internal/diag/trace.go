package diag

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"sync/atomic"
	"time"
)

type traceContextKey struct{}

var traceSeq atomic.Uint64

type Trace struct {
	ID, SpanID, ParentSpanID string
}

func NewTrace() Trace { return Trace{ID: randomHex(16), SpanID: randomHex(8)} }

func (t Trace) Child() Trace {
	return Trace{ID: cmp.Or(t.ID, randomHex(16)), SpanID: randomHex(8), ParentSpanID: t.SpanID}
}

func WithTrace(ctx context.Context, t Trace) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	t.ID, t.SpanID = cmp.Or(t.ID, randomHex(16)), cmp.Or(t.SpanID, randomHex(8))
	return context.WithValue(ctx, traceContextKey{}, t)
}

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
		return fmt.Sprintf("%016x%016x", uint64(time.Now().UnixNano()), traceSeq.Add(1))[:byteLen*2]
	}
	return hex.EncodeToString(buf)
}
