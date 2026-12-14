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

// Query scans all retained rotated files and the active diagnostics file for traceID in chronological order.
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
		if readErr != nil {
			if errors.Is(readErr, os.ErrNotExist) {
				continue
			}
			return nil, readErr
		}
		matched = append(matched, events...)
	}

	slices.SortStableFunc(matched, func(a, b Event) int {
		return a.At.Compare(b.At)
	})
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
		name := entry.Name()
		if name == diagnosticsFileName {
			hasCurrent = true
			continue
		}
		if !strings.HasPrefix(name, prefix) {
			continue
		}
		idx, convErr := strconv.Atoi(strings.TrimPrefix(name, prefix))
		if convErr != nil || idx <= 0 {
			continue
		}
		rotated = append(rotated, rotatedFile{
			index: idx,
			path:  filepath.Join(s.logsDir, name),
		})
	}

	// Read oldest rotated files first (.N -> .1) followed by the active diagnostics.jsonl.
	slices.SortFunc(rotated, func(a, b rotatedFile) int {
		return b.index - a.index
	})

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
	defer func() {
		_ = f.Close()
	}()

	reader := bufio.NewReaderSize(f, 64*1024)
	var out []Event
	for {
		line, readErr := reader.ReadBytes('\n')
		line = bytes.TrimSpace(line)
		if len(line) > 0 {
			var ev Event
			if jsonErr := json.Unmarshal(line, &ev); jsonErr == nil && ev.TraceID == traceID {
				out = append(out, ev)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return nil, readErr
		}
	}
	return out, nil
}
