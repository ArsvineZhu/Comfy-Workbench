package diag

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const diagnosticsFileName = "diagnostics.jsonl"

type StreamLimits struct {
	MaxBytes  int64
	KeepFiles int
}

type Stream struct {
	mu               sync.Mutex
	logsDir, logPath string
	limits           StreamLimits
	file             *os.File
	size             int64
	closed           bool
}

func OpenStream(dataDir string, limits StreamLimits) (*Stream, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, NewFault(contract.ErrDataDirUnusable, "data directory path is empty", nil)
	}
	if info, err := os.Stat(dataDir); err == nil && !info.IsDir() {
		return nil, NewFault(contract.ErrDataDirUnusable, "data directory path is not a directory", map[string]any{"dataDir": dataDir})
	}
	logsDir := filepath.Join(dataDir, "logs")
	if err := cmp.Or(os.MkdirAll(logsDir, 0o700), os.Chmod(logsDir, 0o700)); err != nil {
		return nil, Wrap(err, contract.ErrDataDirUnusable, "cannot secure diagnostics log directory", map[string]any{"logsDir": logsDir})
	}
	logPath := filepath.Join(logsDir, diagnosticsFileName)
	f, size, err := openAppendFile(logPath)
	if err != nil {
		return nil, Wrap(err, contract.ErrDataDirUnusable, "cannot open diagnostics stream for append", map[string]any{"path": logPath})
	}
	limits.KeepFiles = max(0, limits.KeepFiles)
	s := &Stream{logsDir: logsDir, logPath: logPath, limits: limits, file: f, size: size}
	if s.limits.MaxBytes > 0 && s.size >= s.limits.MaxBytes {
		if err := s.rotateLocked(); err != nil {
			_ = f.Close()
			return nil, Wrap(err, contract.ErrDataDirUnusable, "cannot rotate existing diagnostics stream", map[string]any{"path": logPath})
		}
	}
	return s, nil
}

func openAppendFile(path string) (*os.File, int64, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, 0, err
	}
	st, statErr := f.Stat()
	if err := cmp.Or(f.Chmod(0o600), statErr); err != nil {
		_ = f.Close()
		return nil, 0, err
	}
	return f, st.Size(), nil
}

func (s *Stream) SetLimits(limits StreamLimits) {
	s.mu.Lock()
	defer s.mu.Unlock()
	limits.KeepFiles = max(0, limits.KeepFiles)
	s.limits = limits
	if !s.closed && s.limits.MaxBytes > 0 && s.size >= s.limits.MaxBytes {
		_ = s.rotateLocked()
	}
}

func (s *Stream) Logger() *slog.Logger { return slog.New(&streamSlogHandler{stream: s}) }

func (s *Stream) Info(ctx context.Context, name string, fields map[string]any) {
	tr := TraceFrom(ctx)
	s.writeEvent(Event{At: time.Now().UTC(), TraceID: tr.ID, SpanID: tr.SpanID, Source: SourceCore, Level: "info", Name: name, Fields: fields})
}

func (s *Stream) RecordExternal(e Event) {
	if e.At.IsZero() {
		e.At = time.Now().UTC()
	} else {
		e.At = e.At.UTC()
	}
	e.TraceID, e.Source, e.Level = cmp.Or(e.TraceID, NewTrace().ID), cmp.Or(e.Source, SourceUI), cmp.Or(e.Level, "info")
	s.writeEvent(e)
}

func (s *Stream) LogFailure(ctx context.Context, op string, err error) {
	if err == nil {
		return
	}
	tr := TraceFrom(ctx)
	fields := map[string]any{"op": op, "code": string(CodeOf(err)), "error": err.Error(), "chain": unwrapErrorChain(err)}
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
	s.writeEvent(Event{At: time.Now().UTC(), TraceID: tr.ID, SpanID: tr.SpanID, Source: SourceCore, Level: "error", Name: "operation.failed", Fields: fields})
}

func (s *Stream) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.file == nil {
		s.closed = true
		return nil
	}
	s.closed = true
	err := s.file.Close()
	s.file = nil
	return err
}

func (s *Stream) writeEvent(e Event) {
	at := e.At.UTC()
	if at.IsZero() {
		at = time.Now().UTC()
	}
	raw, err := json.Marshal(Event{
		At: at, TraceID: RedactString(e.TraceID), SpanID: RedactString(e.SpanID),
		Source: Source(RedactString(string(e.Source))), Level: RedactString(e.Level),
		Name: RedactString(e.Name), Fields: redactMap(e.Fields),
	})
	if err != nil {
		return
	}
	raw = append(raw, '\n')
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.file == nil {
		return
	}
	if s.limits.MaxBytes > 0 && s.size > 0 && s.size+int64(len(raw)) > s.limits.MaxBytes {
		if s.rotateLocked() != nil {
			return
		}
	}
	n, err := s.file.Write(raw)
	s.size += int64(n)
	if err == nil && s.limits.MaxBytes > 0 && s.size >= s.limits.MaxBytes {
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
	if entries, err := os.ReadDir(s.logsDir); err == nil {
		prefix := diagnosticsFileName + "."
		for _, entry := range entries {
			if name := entry.Name(); strings.HasPrefix(name, prefix) {
				if idx, err := strconv.Atoi(strings.TrimPrefix(name, prefix)); err == nil && idx > s.limits.KeepFiles {
					_ = os.Remove(filepath.Join(s.logsDir, name))
				}
			}
		}
	}
	if keep := s.limits.KeepFiles; keep <= 0 {
		if err := os.Remove(s.logPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	} else {
		if err := os.Remove(fmt.Sprintf("%s.%d", s.logPath, keep)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		for i := keep - 1; i >= 1; i-- {
			src := fmt.Sprintf("%s.%d", s.logPath, i)
			dst := fmt.Sprintf("%s.%d", s.logPath, i+1)
			if _, err := os.Stat(src); err == nil {
				if err := os.Rename(src, dst); err != nil {
					return err
				}
			}
		}
		if _, err := os.Stat(s.logPath); err == nil {
			if err := os.Rename(s.logPath, s.logPath+".1"); err != nil {
				return err
			}
		}
	}
	f, size, err := openAppendFile(s.logPath)
	s.file = f
	s.size = size
	return err
}

func unwrapErrorChain(err error) []string {
	var chain []string
	var visit func(error)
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
		visit(errors.Unwrap(e))
	}
	visit(err)
	return chain
}

type streamSlogHandler struct {
	stream *Stream
	attrs  []slog.Attr
	groups []string
}

func (h *streamSlogHandler) Enabled(_ context.Context, _ slog.Level) bool { return true }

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
	h.stream.writeEvent(Event{At: at.UTC(), TraceID: tr.ID, SpanID: tr.SpanID, Source: SourceCore, Level: strings.ToLower(r.Level.String()), Name: r.Message, Fields: finalFields})
	return nil
}

func (h *streamSlogHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return &streamSlogHandler{stream: h.stream, attrs: append(slices.Clone(h.attrs), attrs...), groups: slices.Clone(h.groups)}
}

func (h *streamSlogHandler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	return &streamSlogHandler{stream: h.stream, attrs: slices.Clone(h.attrs), groups: append(slices.Clone(h.groups), name)}
}

func ensureSubMap(m map[string]any, key string) map[string]any {
	sub, ok := m[key].(map[string]any)
	if !ok {
		sub = make(map[string]any)
		m[key] = sub
	}
	return sub
}

func putSlogAttr(root map[string]any, groups []string, a slog.Attr) {
	a.Value = a.Value.Resolve()
	if a.Equal(slog.Attr{}) {
		return
	}
	target := root
	for _, g := range groups {
		target = ensureSubMap(target, g)
	}
	if a.Value.Kind() == slog.KindGroup {
		if groupAttrs := a.Value.Group(); len(groupAttrs) > 0 {
			if a.Key != "" {
				sub := ensureSubMap(target, a.Key)
				for _, ga := range groupAttrs {
					putSlogAttr(sub, nil, ga)
				}
			} else {
				for _, ga := range groupAttrs {
					putSlogAttr(root, groups, ga)
				}
			}
		}
		return
	}
	target[a.Key] = a.Value.Any()
}
