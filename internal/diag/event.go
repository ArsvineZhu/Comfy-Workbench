package diag

import "time"

type Source string

const (
	SourceCore Source = "core"
	SourceUI   Source = "ui"
)

func WorkerSource(name string) Source { return Source("worker:" + name) }

type Event struct {
	At      time.Time      `json:"at"`
	TraceID string         `json:"traceId"`
	SpanID  string         `json:"spanId,omitempty"`
	Source  Source         `json:"source"`
	Level   string         `json:"level"`
	Name    string         `json:"name"`
	Fields  map[string]any `json:"fields,omitempty"`
}
