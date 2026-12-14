package diag

import "time"

// Source identifies the origin subsystem of a diagnostic event.
type Source string

const (
	SourceCore Source = "core"
	SourceUI   Source = "ui"
)

// WorkerSource returns the canonical diagnostic source tag for a named worker.
func WorkerSource(name string) Source {
	return Source("worker:" + name)
}

// Event represents a single structured diagnostic record persisted to JSONL.
type Event struct {
	At      time.Time      `json:"at"`
	TraceID string         `json:"traceId"`
	SpanID  string         `json:"spanId,omitempty"`
	Source  Source         `json:"source"`
	Level   string         `json:"level"`
	Name    string         `json:"name"`
	Fields  map[string]any `json:"fields,omitempty"`
}
