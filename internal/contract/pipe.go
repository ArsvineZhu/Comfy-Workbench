package contract

import "encoding/json"

type PipeFrameType string

const (
	FrameHello     PipeFrameType = "hello"
	FrameWelcome   PipeFrameType = "welcome"
	FrameCall      PipeFrameType = "call"
	FrameResult    PipeFrameType = "result"
	FrameError     PipeFrameType = "error"
	FrameSubscribe PipeFrameType = "subscribe"
	FrameEvent     PipeFrameType = "event"
	FrameReadMedia PipeFrameType = "readMedia"
	FrameChunk     PipeFrameType = "chunk"
	FrameCancel    PipeFrameType = "cancel"
)

type PipeFrame struct {
	Type     PipeFrameType   `json:"type"`
	ID       string          `json:"id,omitempty"`
	Token    string          `json:"token,omitempty"`
	Client   string          `json:"client,omitempty"`
	Build    string          `json:"build,omitempty"`
	Caller   *CallerView     `json:"caller,omitempty"`
	Op       string          `json:"op,omitempty"`
	Input    json.RawMessage `json:"input,omitempty"`
	TraceID  string          `json:"traceId,omitempty"`
	Output   json.RawMessage `json:"output,omitempty"`
	Error    *APIError       `json:"error,omitempty"`
	FromSeq  uint64          `json:"fromSeq,omitempty"`
	Event    *TaggedEvent    `json:"event,omitempty"`
	SHA256   string          `json:"sha256,omitempty"`
	Variant  MediaVariant    `json:"variant,omitempty"`
	Seq      int             `json:"seq,omitempty"`
	MimeType string          `json:"mimeType,omitempty"`
	DataB64  string          `json:"dataB64,omitempty"`
	EOF      bool            `json:"eof,omitempty"`
}
