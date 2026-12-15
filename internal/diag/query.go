package diag

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

func (s *Stream) Query(traceID string) ([]Event, error) {
	if traceID == "" {
		return []Event{}, nil
	}
	s.mu.Lock()
	paths, err := s.discoverLogFilesLocked()
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	matched := make([]Event, 0)
	for _, p := range paths {
		events, readErr := readTraceEventsFromFile(p, traceID)
		if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
			return nil, readErr
		}
		matched = append(matched, events...)
	}
	slices.SortStableFunc(matched, func(a, b Event) int { return a.At.Compare(b.At) })
	return matched, nil
}

func (s *Stream) discoverLogFilesLocked() ([]string, error) {
	entries, err := os.ReadDir(s.logsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	type rotatedFile struct {
		index int
		path  string
	}
	var rotated []rotatedFile
	prefix := diagnosticsFileName + "."
	hasCurrent := false
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		if name := entry.Name(); name == diagnosticsFileName {
			hasCurrent = true
		} else if idx, convErr := strconv.Atoi(strings.TrimPrefix(name, prefix)); strings.HasPrefix(name, prefix) && convErr == nil && idx > 0 {
			rotated = append(rotated, rotatedFile{index: idx, path: filepath.Join(s.logsDir, name)})
		}
	}
	slices.SortFunc(rotated, func(a, b rotatedFile) int { return b.index - a.index })
	paths := make([]string, 0, len(rotated)+1)
	for _, rf := range rotated {
		paths = append(paths, rf.path)
	}
	if hasCurrent {
		paths = append(paths, s.logPath)
	}
	return paths, nil
}

func readTraceEventsFromFile(path, traceID string) ([]Event, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	reader := bufio.NewReaderSize(f, 64*1024)
	var out []Event
	for {
		line, readErr := reader.ReadBytes('\n')
		if line = bytes.TrimSpace(line); len(line) > 0 {
			var ev Event
			if json.Unmarshal(line, &ev) == nil && ev.TraceID == traceID {
				out = append(out, ev)
			}
		}
		if errors.Is(readErr, io.EOF) {
			return out, nil
		}
		if readErr != nil {
			return nil, readErr
		}
	}
}
