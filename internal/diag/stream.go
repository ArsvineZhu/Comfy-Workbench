package diag

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"comfy-workbench/internal/contract"
)

const diagnosticsFileName = "diagnostics.jsonl"

// StreamLimits controls size-based rotation and retention of JSONL diagnostic files.
type StreamLimits struct {
	MaxBytes  int64
	KeepFiles int
}

// Stream manages concurrent, redacted, size-rotated JSONL diagnostic logging.
type Stream struct {
	mu      sync.Mutex
	logsDir string
	logPath string
	limits  StreamLimits
	file    *os.File
	size    int64
	closed  bool
}

// OpenStream initializes <dataDir>/logs (0700) and opens diagnostics.jsonl exclusively for append.
func OpenStream(dataDir string, limits StreamLimits) (*Stream, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, NewFault(contract.ErrDataDirUnusable, "data directory path is empty", nil)
	}
	info, statErr := os.Stat(dataDir)
	if statErr == nil && !info.IsDir() {
		return nil, NewFault(contract.ErrDataDirUnusable, "data directory path is not a directory", map[string]any{
			"dataDir": dataDir,
		})
	}
	logsDir := filepath.Join(dataDir, "logs")
	if err := os.MkdirAll(logsDir, 0o700); err != nil {
		return nil, Wrap(err, contract.ErrDataDirUnusable, "cannot create diagnostics log directory", map[string]any{
			"logsDir": logsDir,
		})
	}
	if err := os.Chmod(logsDir, 0o700); err != nil {
		return nil, Wrap(err, contract.ErrDataDirUnusable, "cannot set permissions on diagnostics log directory", map[string]any{
			"logsDir": logsDir,
		})
	}

	logPath := filepath.Join(logsDir, diagnosticsFileName)
	f, size, err := openAppendFile(logPath)
	if err != nil {
		return nil, Wrap(err, contract.ErrDataDirUnusable, "cannot open diagnostics stream for append", map[string]any{
			"path": logPath,
		})
	}

	s := &Stream{
		logsDir: logsDir,
		logPath: logPath,
		limits:  normalizeLimits(limits),
		file:    f,
		size:    size,
	}
	if s.limits.MaxBytes > 0 && s.size >= s.limits.MaxBytes {
		if err := s.rotateLocked(); err != nil {
			_ = f.Close()
			return nil, Wrap(err, contract.ErrDataDirUnusable, "cannot rotate existing diagnostics stream", map[string]any{
				"path": logPath,
			})
		}
	}
	return s, nil
}

func normalizeLimits(l StreamLimits) StreamLimits {
	if l.KeepFiles < 0 {
		l.KeepFiles = 0
	}
	return l
}

func openAppendFile(path string) (*os.File, int64, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, 0, err
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, err
	}
	return f, st.Size(), nil
}

// SetLimits updates rotation thresholds dynamically.
func (s *Stream) SetLimits(limits StreamLimits) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.limits = normalizeLimits(limits)
	if !s.closed && s.limits.MaxBytes > 0 && s.size >= s.limits.MaxBytes {
		_ = s.rotateLocked()
	}
}

// Logger returns a *slog.Logger writing structured redacted events into the diagnostic stream.
func (s *Stream) Logger() *slog.Logger {
	return slog.New(&streamSlogHandler{stream: s})
}

// Info writes an informational core diagnostic event bound to the context trace.
func (s *Stream) Info(ctx context.Context, name string, fields map[string]any) {
	tr := TraceFrom(ctx)
	s.writeEvent(Event{
		At:      time.Now().UTC(),
		TraceID: tr.ID,
		SpanID:  tr.SpanID,
		Source:  SourceCore,
		Level:   "info",
		Name:    name,
		Fields:  fields,
	})
}

// RecordExternal persists an event originating from UI or an external worker process.
func (s *Stream) RecordExternal(e Event) {
	if e.At.IsZero() {
		e.At = time.Now().UTC()
	} else {
		e.At = e.At.UTC()
	}
	if e.TraceID == "" {
		e.TraceID = NewTrace().ID
	}
	if e.Source == "" {
		e.Source = SourceUI
	}
	if e.Level == "" {
		e.Level = "info"
	}
	s.writeEvent(e)
}

// LogFailure records one "operation.failed" error event containing the full unwrapped error chain.
func (s *Stream) LogFailure(ctx context.Context, op string, err error) {
	if err == nil {
		return
	}
	tr := TraceFrom(ctx)
	chain := unwrapErrorChain(err)
	fields := map[string]any{
		"op":    op,
		"code":  string(CodeOf(err)),
		"error": err.Error(),
		"chain": chain,
	}
	var f *Fault
	if errors.As(err, &f) {
		if len(f.params) > 0 {
			fields["params"] = f.params
		}
		if f.missingPerm != "" {
			fields["missingPermission"] = f.missingPerm
		}
		if f.suggestion != "" {
			fields["suggestion"] = f.suggestion
		}
		if f.retryable {
			fields["retryable"] = true
		}
	}
	s.writeEvent(Event{
		At:      time.Now().UTC(),
		TraceID: tr.ID,
		SpanID:  tr.SpanID,
		Source:  SourceCore,
		Level:   "error",
		Name:    "operation.failed",
		Fields:  fields,
	})
}

// Close flushes and closes the underlying append file handle.
func (s *Stream) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	if s.file == nil {
		return nil
	}
	err := s.file.Close()
	s.file = nil
	return err
}

func (s *Stream) writeEvent(e Event) {
	sanitized := Event{
		At:      e.At.UTC(),
		TraceID: RedactString(e.TraceID),
		SpanID:  RedactString(e.SpanID),
		Source:  Source(RedactString(string(e.Source))),
		Level:   RedactString(e.Level),
		Name:    RedactString(e.Name),
		Fields:  redactMap(e.Fields),
	}
	if sanitized.At.IsZero() {
		sanitized.At = time.Now().UTC()
	}
	raw, err := json.Marshal(sanitized)
	if err != nil {
		return
	}
	raw = append(raw, '\n')

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.file == nil {
		return
	}

	lineLen := int64(len(raw))
	if s.limits.MaxBytes > 0 && s.size > 0 && (s.size >= s.limits.MaxBytes || s.size+lineLen > s.limits.MaxBytes) {
		if err := s.rotateLocked(); err != nil {
			return
		}
	}

	n, err := s.file.Write(raw)
	s.size += int64(n)
	if err != nil {
		return
	}

	if s.limits.MaxBytes > 0 && s.size >= s.limits.MaxBytes {
		_ = s.rotateLocked()
	}
}

func (s *Stream) rotateLocked() error {
	if s.file != nil {
		if err := s.file.Close(); err != nil {
			return err
		}
		s.file = nil
	}

	s.pruneExcessRotatedLocked()

	keep := s.limits.KeepFiles
	if keep <= 0 {
		if err := os.Remove(s.logPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	} else {
		oldest := fmt.Sprintf("%s.%d", s.logPath, keep)
		if err := os.Remove(oldest); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		for i := keep - 1; i >= 1; i-- {
			src := fmt.Sprintf("%s.%d", s.logPath, i)
			dst := fmt.Sprintf("%s.%d", s.logPath, i+1)
			if _, statErr := os.Stat(src); statErr == nil {
				if err := os.Rename(src, dst); err != nil {
					return err
				}
			}
		}
		if _, statErr := os.Stat(s.logPath); statErr == nil {
			if err := os.Rename(s.logPath, s.logPath+".1"); err != nil {
				return err
			}
		}
	}

	f, size, err := openAppendFile(s.logPath)
	if err != nil {
		return err
	}
	s.file = f
	s.size = size
	return nil
}

func (s *Stream) pruneExcessRotatedLocked() {
	entries, err := os.ReadDir(s.logsDir)
	if err != nil {
		return
	}
	prefix := diagnosticsFileName + "."
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, prefix) {
			continue
		}
		idx, convErr := strconv.Atoi(strings.TrimPrefix(name, prefix))
		if convErr != nil {
			continue
		}
		if idx > s.limits.KeepFiles {
			_ = os.Remove(filepath.Join(s.logsDir, name))
		}
	}
}

func unwrapErrorChain(err error) []string {
	var chain []string
	var visit func(e error)
	visit = func(e error) {
		if e == nil {
			return
		}
		chain = append(chain, RedactString(e.Error()))
		if multi, ok := e.(interface{ Unwrap() []error }); ok {
			for _, child := range multi.Unwrap() {
				visit(child)
			}
			return
		}
		if next := errors.Unwrap(e); next != nil {
			visit(next)
		}
	}
	visit(err)
	return chain
}

type streamSlogHandler struct {
	stream *Stream
	attrs  []slog.Attr
	groups []string
}

func (h *streamSlogHandler) Enabled(_ context.Context, _ slog.Level) bool {
	return true
}

func (h *streamSlogHandler) Handle(ctx context.Context, r slog.Record) error {
	tr := TraceFrom(ctx)
	fields := make(map[string]any)
	for _, a := range h.attrs {
		putSlogAttr(fields, h.groups, a)
	}
	r.Attrs(func(a slog.Attr) bool {
		putSlogAttr(fields, h.groups, a)
		return true
	})
	at := r.Time
	if at.IsZero() {
		at = time.Now().UTC()
	}
	var finalFields map[string]any
	if len(fields) > 0 {
		finalFields = fields
	}
	h.stream.writeEvent(Event{
		At:      at.UTC(),
		TraceID: tr.ID,
		SpanID:  tr.SpanID,
		Source:  SourceCore,
		Level:   strings.ToLower(r.Level.String()),
		Name:    r.Message,
		Fields:  finalFields,
	})
	return nil
}

func (h *streamSlogHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	cloned := make([]slog.Attr, 0, len(h.attrs)+len(attrs))
	cloned = append(cloned, h.attrs...)
	cloned = append(cloned, attrs...)
	groups := make([]string, len(h.groups))
	copy(groups, h.groups)
	return &streamSlogHandler{
		stream: h.stream,
		attrs:  cloned,
		groups: groups,
	}
}

func (h *streamSlogHandler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	cloned := make([]slog.Attr, len(h.attrs))
	copy(cloned, h.attrs)
	groups := make([]string, 0, len(h.groups)+1)
	groups = append(groups, h.groups...)
	groups = append(groups, name)
	return &streamSlogHandler{
		stream: h.stream,
		attrs:  cloned,
		groups: groups,
	}
}

func putSlogAttr(root map[string]any, groups []string, a slog.Attr) {
	a.Value = a.Value.Resolve()
	if a.Equal(slog.Attr{}) {
		return
	}
	target := root
	for _, g := range groups {
		sub, ok := target[g].(map[string]any)
		if !ok {
			sub = make(map[string]any)
			target[g] = sub
		}
		target = sub
	}
	if a.Value.Kind() == slog.KindGroup {
		groupAttrs := a.Value.Group()
		if len(groupAttrs) == 0 {
			return
		}
		nextGroups := groups
		if a.Key != "" {
			sub, ok := target[a.Key].(map[string]any)
			if !ok {
				sub = make(map[string]any)
				target[a.Key] = sub
			}
			for _, ga := range groupAttrs {
				putSlogAttr(sub, nil, ga)
			}
			return
		}
		for _, ga := range groupAttrs {
			putSlogAttr(root, nextGroups, ga)
		}
		return
	}
	target[a.Key] = a.Value.Any()
}
