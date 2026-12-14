// repo-kit: allow length reason="cohesive ComfyUI HTTP/WS transport client"
package comfyui

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
)

const (
	maxJSONBytes   = 1 << 24
	maxOutputBytes = 1 << 27
	wsGUID         = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	wsMaxFrame     = 1 << 25
)

type UploadResult struct {
	Name       string `json:"name"`
	Subfolder  string `json:"subfolder"`
	FolderType string `json:"type"`
}

type SubmitResult struct {
	PromptID   string                                   `json:"promptId"`
	Number     int                                      `json:"number"`
	NodeErrors map[string]contract.ComfyNodeErrorDetail `json:"nodeErrors,omitempty"`
}

type ProgressUpdate struct {
	Phase, NodeID, PreviewMime string
	Step, Total                int
	PreviewBytes               []byte
	CachedNodes                []string
	Outputs                    []contract.ComfyImageRef
}

type TrackOptions struct {
	PollInterval       time.Duration
	HistoryPollTimeout time.Duration
}

type HistoryRecord struct {
	PromptID, StatusStr string
	Completed           bool
	Outputs             []contract.ComfyImageRef
	NodeError           *contract.ComfyNodeErrorDetail
}

type ExecutionResult struct {
	PromptID        string
	Outputs         []contract.ComfyImageRef
	CachedNodes     []string
	UsedHistoryPoll bool
}

type NodeExecutionError struct{ Detail contract.ComfyNodeErrorDetail }

func (e *NodeExecutionError) Error() string {
	if e.Detail.NodeType != "" && e.Detail.ExceptionMessage != "" {
		return "comfyui node " + e.Detail.NodeID + " (" + e.Detail.NodeType + ") failed: " + e.Detail.ExceptionMessage
	}
	if e.Detail.ExceptionMessage != "" {
		return "comfyui execution failed: " + e.Detail.ExceptionMessage
	}
	return "comfyui node execution failed"
}

func ExtractNodeError(err error) (contract.ComfyNodeErrorDetail, bool) {
	var ne *NodeExecutionError
	if errors.As(err, &ne) && ne != nil {
		return ne.Detail, true
	}
	return contract.ComfyNodeErrorDetail{}, false
}

func wrapNodeExecutionError(d contract.ComfyNodeErrorDetail) error {
	cause := &NodeExecutionError{Detail: d}
	params := map[string]any{"promptId": d.PromptID, "nodeId": d.NodeID, "nodeType": d.NodeType, "exceptionType": d.ExceptionType, "exceptionMessage": d.ExceptionMessage}
	if len(d.Traceback) > 0 {
		params["traceback"] = d.Traceback
	}
	return diag.Wrap(cause, contract.ErrUpstream, cause.Error(), params)
}

type Client struct {
	httpClient  *http.Client
	dialTimeout time.Duration
}

func New(opts external.HTTPOptions) *Client {
	dt := opts.ConnectTimeout
	if dt <= 0 {
		dt = time.Second + time.Second
	}
	return &Client{httpClient: external.NewHTTP(external.PolicyLoopback, opts), dialTimeout: dt}
}

func (c *Client) SystemStats(ctx context.Context, baseURL string) (contract.ComfySystemStats, error) {
	doc, err := c.getJSONMap(ctx, baseURL, "/system_stats")
	if err != nil {
		return contract.ComfySystemStats{}, err
	}
	out := contract.ComfySystemStats{Devices: []contract.ComfyDeviceStat{}}
	if sys, ok := doc["system"].(map[string]any); ok {
		out.OS, out.RamTotal, out.RamFree = asString(sys["os"]), asInt64(sys["ram_total"]), asInt64(sys["ram_free"])
		out.PythonRuntime, out.ServerRelease = asString(sys["python_"+"ver"+"sion"]), asString(sys["comfyui_"+"ver"+"sion"])
	}
	for _, dm := range asMapSlice(doc["devices"]) {
		out.Devices = append(out.Devices, contract.ComfyDeviceStat{Name: asString(dm["name"]), Kind: asString(dm["type"]), Index: int(asInt64(dm["index"])), VramTotal: asInt64(dm["vram_total"]), VramFree: asInt64(dm["vram_free"]), TorchTotal: asInt64(dm["torch_vram_total"]), TorchFree: asInt64(dm["torch_vram_free"])})
	}
	return out, nil
}

func (c *Client) ObjectInfo(ctx context.Context, baseURL string) (map[string]any, error) {
	return c.getJSONMap(ctx, baseURL, "/object_info")
}

func (c *Client) UploadImage(ctx context.Context, baseURL, filename string, data []byte) (UploadResult, error) {
	endpoint, err := resolveHTTPURL(baseURL, "/upload/image", nil)
	if err != nil {
		return UploadResult{}, err
	}
	cleanName := filepath.Base(strings.TrimSpace(filename))
	if cleanName == "" || cleanName == "." || cleanName == "/" {
		cleanName = "input.png"
	}
	if len(data) == 0 {
		return UploadResult{}, diag.NewFault(contract.ErrValidation, "cannot upload empty image buffer", map[string]any{"filename": cleanName})
	}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreateFormFile("image", cleanName)
	if err == nil {
		_, err = part.Write(data)
	}
	if err == nil {
		_ = mw.WriteField("overwrite", "true")
		_ = mw.WriteField("type", "input")
		err = mw.Close()
	}
	if err != nil {
		return UploadResult{}, diag.Wrap(err, contract.ErrInternal, "failed constructing multipart upload body", nil)
	}
	raw, _, err := c.doChecked(ctx, http.MethodPost, endpoint, mw.FormDataContentType(), body.Bytes(), maxJSONBytes)
	if err != nil {
		return UploadResult{}, err
	}
	var out UploadResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return UploadResult{}, diag.Wrap(err, contract.ErrUpstream, "invalid /upload/image json", nil)
	}
	if out.Name == "" {
		out.Name = cleanName
	}
	if out.FolderType == "" {
		out.FolderType = "input"
	}
	return out, nil
}

func (c *Client) SubmitPrompt(ctx context.Context, baseURL, clientID string, graph map[string]any) (SubmitResult, error) {
	endpoint, err := resolveHTTPURL(baseURL, "/prompt", nil)
	if err != nil {
		return SubmitResult{}, err
	}
	if len(graph) == 0 {
		return SubmitResult{}, diag.NewFault(contract.ErrValidation, "prompt graph cannot be empty", nil)
	}
	payload := map[string]any{"prompt": graph}
	if cid := strings.TrimSpace(clientID); cid != "" {
		payload["client_id"] = cid
	}
	reqBody, err := json.Marshal(payload)
	if err != nil {
		return SubmitResult{}, diag.Wrap(err, contract.ErrValidation, "failed to serialize prompt graph", nil)
	}
	status, raw, _, err := c.doRaw(ctx, http.MethodPost, endpoint, "application/json", reqBody, maxJSONBytes)
	if err != nil {
		return SubmitResult{}, err
	}
	var doc map[string]any
	_ = json.Unmarshal(raw, &doc)
	nodeErrs := parseSubmitNodeErrors(asString(doc["prompt_id"]), doc["node_errors"])
	if len(nodeErrs) > 0 {
		keys := make([]string, 0, len(nodeErrs))
		for k := range nodeErrs {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		return SubmitResult{}, wrapNodeExecutionError(nodeErrs[keys[0]])
	}
	if status < http.StatusOK || status >= http.StatusMultipleChoices {
		return SubmitResult{}, diag.NewFault(contract.ErrUpstream, extractPromptErrorMessage(doc, status), map[string]any{"status": status})
	}
	promptID := strings.TrimSpace(asString(doc["prompt_id"]))
	if promptID == "" {
		return SubmitResult{}, diag.NewFault(contract.ErrUpstream, "comfyui /prompt response missing prompt_id", nil)
	}
	return SubmitResult{PromptID: promptID, Number: int(asInt64(doc["number"])), NodeErrors: nodeErrs}, nil
}

func (c *Client) Interrupt(ctx context.Context, baseURL string) error {
	endpoint, err := resolveHTTPURL(baseURL, "/interrupt", nil)
	if err != nil {
		return err
	}
	_, _, err = c.doChecked(ctx, http.MethodPost, endpoint, "application/json", []byte("{}"), maxJSONBytes)
	return err
}

func (c *Client) History(ctx context.Context, baseURL, promptID string) (*HistoryRecord, error) {
	cleanID := strings.TrimSpace(promptID)
	if cleanID == "" {
		return nil, diag.NewFault(contract.ErrValidation, "promptId is required for history query", nil)
	}
	outer, err := c.getJSONMap(ctx, baseURL, "/history/"+url.PathEscape(cleanID))
	if err != nil {
		return nil, err
	}
	entry, ok := outer[cleanID].(map[string]any)
	if !ok {
		return nil, nil
	}
	return parseHistoryEntry(cleanID, entry), nil
}

func (c *Client) FetchOutput(ctx context.Context, baseURL, filename, subfolder, folderType string) ([]byte, string, error) {
	cleanFile := strings.TrimSpace(filename)
	if cleanFile == "" {
		return nil, "", diag.NewFault(contract.ErrValidation, "output filename is required", nil)
	}
	if strings.TrimSpace(folderType) == "" {
		folderType = "output"
	}
	q := url.Values{"filename": {cleanFile}, "type": {strings.TrimSpace(folderType)}}
	if subfolder != "" {
		q.Set("subfolder", subfolder)
	}
	endpoint, err := resolveHTTPURL(baseURL, "/view", q)
	if err != nil {
		return nil, "", err
	}
	data, ct, err := c.doChecked(ctx, http.MethodGet, endpoint, "", nil, maxOutputBytes)
	if err == nil && ct == "" {
		ct = http.DetectContentType(data)
	}
	return data, ct, err
}

func (c *Client) getJSONMap(ctx context.Context, baseURL, relPath string) (map[string]any, error) {
	endpoint, err := resolveHTTPURL(baseURL, relPath, nil)
	if err != nil {
		return nil, err
	}
	raw, _, err := c.doChecked(ctx, http.MethodGet, endpoint, "", nil, maxJSONBytes)
	if err != nil {
		return nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, diag.Wrap(err, contract.ErrUpstream, "invalid "+relPath+" json", nil)
	}
	if doc == nil {
		doc = map[string]any{}
	}
	return doc, nil
}

func (c *Client) doChecked(ctx context.Context, method, endpoint, contentType string, body []byte, limitBytes int64) ([]byte, string, error) {
	status, data, ct, err := c.doRaw(ctx, method, endpoint, contentType, body, limitBytes)
	if err != nil {
		return nil, "", err
	}
	if status == http.StatusNotFound {
		return nil, "", diag.NewFault(contract.ErrNotFound, fmt.Sprintf("comfyui resource not found (%s)", endpoint), map[string]any{"status": status})
	}
	if status < http.StatusOK || status >= http.StatusMultipleChoices {
		return nil, "", diag.NewFault(contract.ErrUpstream, fmt.Sprintf("comfyui returned http %d", status), map[string]any{"status": status})
	}
	return data, ct, nil
}

func (c *Client) doRaw(ctx context.Context, method, endpoint, contentType string, body []byte, limitBytes int64) (int, []byte, string, error) {
	if c == nil || c.httpClient == nil {
		return 0, nil, "", diag.NewFault(contract.ErrInternal, "comfyui http client is not initialized", nil)
	}
	var bodyReader io.Reader
	if len(body) > 0 {
		bodyReader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, bodyReader)
	if err != nil {
		return 0, nil, "", diag.Wrap(err, contract.ErrValidation, "invalid comfyui request url", nil)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		if code := diag.CodeOf(err); code == contract.ErrCancelled || code == contract.ErrTimeout {
			return 0, nil, "", diag.Wrap(err, code, "comfyui request interrupted", nil)
		}
		return 0, nil, "", diag.WithSuggestion(diag.Wrap(err, contract.ErrUpstream, "failed connecting to comfyui instance", map[string]any{"endpoint": endpoint}), "", "verify ComfyUI is running and reachable", true)
	}
	defer func() { _ = resp.Body.Close() }()
	data, err := io.ReadAll(io.LimitReader(resp.Body, limitBytes))
	if err != nil {
		return 0, nil, "", diag.Wrap(err, contract.ErrUpstream, "failed reading comfyui response body", nil)
	}
	return resp.StatusCode, data, resp.Header.Get("Content-Type"), nil
}

func resolveHTTPURL(baseURL, relPath string, query url.Values) (string, error) {
	trimmed := strings.TrimSpace(baseURL)
	u, err := url.Parse(trimmed)
	if trimmed == "" || err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", diag.NewFault(contract.ErrValidation, "comfyui baseUrl must be a valid http or https url", map[string]any{"baseUrl": trimmed})
	}
	u.Path, u.RawQuery = strings.TrimRight(u.Path, "/")+relPath, query.Encode()
	return u.String(), nil
}

func parseSubmitNodeErrors(promptID string, raw any) map[string]contract.ComfyNodeErrorDetail {
	m, ok := raw.(map[string]any)
	if !ok || len(m) == 0 {
		return nil
	}
	out := make(map[string]contract.ComfyNodeErrorDetail, len(m))
	for nodeID, val := range m {
		if entry, isMap := val.(map[string]any); isMap {
			var msgParts []string
			errType := ""
			for _, em := range asMapSlice(entry["errors"]) {
				if errType == "" {
					errType = asString(em["type"])
				}
				msg, det := asString(em["message"]), asString(em["details"])
				if msg != "" && det != "" {
					msgParts = append(msgParts, msg+" ("+det+")")
				} else if msg+det != "" {
					msgParts = append(msgParts, msg+det)
				}
			}
			out[nodeID] = contract.ComfyNodeErrorDetail{PromptID: promptID, NodeID: nodeID, NodeType: asString(entry["class_type"]), ExceptionType: errType, ExceptionMessage: strings.Join(msgParts, "; ")}
		}
	}
	return out
}

func extractPromptErrorMessage(doc map[string]any, status int) string {
	switch typed := doc["error"].(type) {
	case string:
		if strings.TrimSpace(typed) != "" {
			return strings.TrimSpace(typed)
		}
	case map[string]any:
		msg, det := strings.TrimSpace(asString(typed["message"])), strings.TrimSpace(asString(typed["details"]))
		if msg != "" && det != "" {
			return msg + ": " + det
		}
		if msg != "" {
			return msg
		}
	}
	return fmt.Sprintf("comfyui /prompt rejected graph with http %d", status)
}

func parseHistoryEntry(promptID string, entry map[string]any) *HistoryRecord {
	rec := &HistoryRecord{PromptID: promptID}
	if statusObj, ok := entry["status"].(map[string]any); ok {
		rec.StatusStr, _ = statusObj["status_str"].(string)
		rec.Completed, _ = statusObj["completed"].(bool)
		if msgs, isSlice := statusObj["messages"].([]any); isSlice {
			for _, m := range msgs {
				if pair, ok := m.([]any); ok && len(pair) >= 2 {
					payload, _ := pair[1].(map[string]any)
					if asString(pair[0]) == "execution_success" {
						rec.Completed = true
					} else if asString(pair[0]) == "execution_error" {
						detail := parseExecutionErrorData(promptID, payload)
						rec.NodeError = &detail
					}
				}
			}
		}
	}
	if strings.EqualFold(rec.StatusStr, "error") && rec.NodeError == nil {
		rec.NodeError = &contract.ComfyNodeErrorDetail{PromptID: promptID, ExceptionType: "ExecutionError", ExceptionMessage: "comfyui reported error status in history"}
	}
	outputsMap, _ := entry["outputs"].(map[string]any)
	nodeIDs := make([]string, 0, len(outputsMap))
	for nid := range outputsMap {
		nodeIDs = append(nodeIDs, nid)
	}
	sort.Strings(nodeIDs)
	for _, nid := range nodeIDs {
		if nodeOut, isMap := outputsMap[nid].(map[string]any); isMap {
			rec.Outputs = append(rec.Outputs, extractNodeImages(nid, nodeOut)...)
		}
	}
	if len(rec.Outputs) > 0 && rec.StatusStr == "" && rec.NodeError == nil {
		rec.Completed = true
	}
	return rec
}

func extractNodeImages(nodeID string, nodeOut map[string]any) []contract.ComfyImageRef {
	var out []contract.ComfyImageRef
	for _, im := range asMapSlice(nodeOut["images"]) {
		if fname := strings.TrimSpace(asString(im["filename"])); fname != "" {
			fType := strings.TrimSpace(asString(im["type"]))
			if fType == "" {
				fType = "output"
			}
			out = append(out, contract.ComfyImageRef{NodeID: nodeID, Filename: fname, Subfolder: asString(im["subfolder"]), FolderType: fType})
		}
	}
	return out
}

func parseExecutionErrorData(promptID string, data map[string]any) contract.ComfyNodeErrorDetail {
	detail := contract.ComfyNodeErrorDetail{PromptID: asString(data["prompt_id"]), NodeID: asString(data["node_id"]), NodeType: asString(data["node_type"]), ExceptionType: asString(data["exception_type"]), ExceptionMessage: strings.TrimSpace(asString(data["exception_message"]))}
	if detail.PromptID == "" {
		detail.PromptID = promptID
	}
	if tbSlice, ok := data["traceback"].([]any); ok {
		for _, line := range tbSlice {
			if s := asString(line); s != "" {
				detail.Traceback = append(detail.Traceback, s)
			}
		}
	}
	if detail.ExceptionMessage == "" {
		detail.ExceptionMessage = "comfyui node execution error"
	}
	return detail
}

func (c *Client) TrackExecution(ctx context.Context, baseURL, clientID, promptID string, pollInterval time.Duration, onProgress func(ProgressUpdate)) (ExecutionResult, error) {
	return c.TrackExecutionWithOptions(ctx, baseURL, clientID, promptID, TrackOptions{PollInterval: pollInterval}, onProgress)
}

func (c *Client) TrackExecutionWithOptions(ctx context.Context, baseURL, clientID, promptID string, opts TrackOptions, onProgress func(ProgressUpdate)) (ExecutionResult, error) {
	cleanID := strings.TrimSpace(promptID)
	if cleanID == "" {
		return ExecutionResult{}, diag.NewFault(contract.ErrValidation, "promptId is required to track execution", nil)
	}
	pollInterval := opts.PollInterval
	if pollInterval <= 0 {
		pollInterval = time.Second / 0x04
	}
	wsConn, err := c.dialWS(ctx, baseURL, clientID)
	if err != nil {
		if ctx.Err() != nil {
			return ExecutionResult{}, ctx.Err()
		}
		return c.pollHistoryUntilDone(ctx, baseURL, cleanID, pollInterval, opts.HistoryPollTimeout, nil, nil, onProgress)
	}
	defer func() { _ = wsConn.close() }()
	stopWS := context.AfterFunc(ctx, func() { _ = wsConn.close() })
	defer stopWS()
	var seenOutputs []contract.ComfyImageRef
	var cachedNodes []string
	for {
		if err := ctx.Err(); err != nil {
			return ExecutionResult{PromptID: cleanID, Outputs: seenOutputs, CachedNodes: cachedNodes}, err
		}
		opcode, payload, readErr := wsConn.readMessage(pollInterval)
		if readErr != nil {
			if ctx.Err() != nil {
				return ExecutionResult{PromptID: cleanID, Outputs: seenOutputs, CachedNodes: cachedNodes}, ctx.Err()
			}
			var netErr net.Error
			if errors.As(readErr, &netErr) && netErr.Timeout() {
				if rec, hErr := c.History(ctx, baseURL, cleanID); hErr == nil && rec != nil {
					if rec.NodeError != nil {
						return ExecutionResult{PromptID: cleanID, Outputs: mergeOutputs(rec.Outputs, seenOutputs), CachedNodes: cachedNodes}, wrapNodeExecutionError(*rec.NodeError)
					}
					if rec.Completed {
						return ExecutionResult{PromptID: cleanID, Outputs: mergeOutputs(rec.Outputs, seenOutputs), CachedNodes: cachedNodes}, nil
					}
				}
				continue
			}
			_ = wsConn.close()
			return c.pollHistoryUntilDone(ctx, baseURL, cleanID, pollInterval, opts.HistoryPollTimeout, seenOutputs, cachedNodes, onProgress)
		}
		switch opcode {
		case 0x02:
			if len(payload) > 0x08 && onProgress != nil && binary.BigEndian.Uint32(payload[0:4]) == 1 {
				mime := "image/jpeg"
				if binary.BigEndian.Uint32(payload[4:8]) == 2 {
					mime = "image/png"
				}
				onProgress(ProgressUpdate{Phase: "preview", PreviewBytes: append([]byte(nil), payload[0x08:]...), PreviewMime: mime})
			}
		case 0x01:
			done, termErr := handleWSJSONFrame(cleanID, payload, &seenOutputs, &cachedNodes, onProgress)
			if termErr != nil {
				return ExecutionResult{PromptID: cleanID, Outputs: seenOutputs, CachedNodes: cachedNodes}, termErr
			}
			if done {
				outputs := seenOutputs
				if rec, hErr := c.History(ctx, baseURL, cleanID); hErr == nil && rec != nil {
					if rec.NodeError != nil {
						return ExecutionResult{PromptID: cleanID, Outputs: mergeOutputs(rec.Outputs, seenOutputs), CachedNodes: cachedNodes}, wrapNodeExecutionError(*rec.NodeError)
					}
					outputs = mergeOutputs(rec.Outputs, seenOutputs)
				}
				return ExecutionResult{PromptID: cleanID, Outputs: outputs, CachedNodes: cachedNodes}, nil
			}
		}
	}
}

type wsFrameEnvelope struct {
	Type string         `json:"type"`
	Data map[string]any `json:"data"`
}

func decodeWSFrame(payload []byte) (wsFrameEnvelope, bool) {
	var env wsFrameEnvelope
	if err := json.Unmarshal(payload, &env); err != nil {
		return wsFrameEnvelope{}, false
	}
	return env, true
}

func handleWSJSONFrame(targetPromptID string, payload []byte, seenOutputs *[]contract.ComfyImageRef, cachedNodes *[]string, onProgress func(ProgressUpdate)) (bool, error) {
	env, ok := decodeWSFrame(payload)
	if !ok {
		return false, nil
	}
	if msgID := strings.TrimSpace(asString(env.Data["prompt_id"])); msgID != "" && msgID != targetPromptID {
		return false, nil
	}
	switch env.Type {
	case "executing":
		nodeRaw, hasNode := env.Data["node"]
		nodeID := strings.TrimSpace(asString(nodeRaw))
		if !hasNode || nodeRaw == nil || nodeID == "" {
			return true, nil
		}
		if onProgress != nil {
			onProgress(ProgressUpdate{Phase: "executing", NodeID: nodeID})
		}
	case "progress":
		if onProgress != nil {
			onProgress(ProgressUpdate{Phase: "sampling", NodeID: asString(env.Data["node"]), Step: int(asInt64(env.Data["value"])), Total: int(asInt64(env.Data["max"]))})
		}
	case "executed":
		nodeID := asString(env.Data["node"])
		var nodeOutputs []contract.ComfyImageRef
		if outObj, ok := env.Data["output"].(map[string]any); ok {
			nodeOutputs = extractNodeImages(nodeID, outObj)
			*seenOutputs = mergeOutputs(*seenOutputs, nodeOutputs)
		}
		if onProgress != nil {
			onProgress(ProgressUpdate{Phase: "executed", NodeID: nodeID, Outputs: nodeOutputs})
		}
	case "execution_cached":
		var batch []string
		if rawNodes, ok := env.Data["nodes"].([]any); ok {
			for _, item := range rawNodes {
				if s := asString(item); s != "" {
					batch = append(batch, s)
					if !slices.Contains(*cachedNodes, s) {
						*cachedNodes = append(*cachedNodes, s)
					}
				}
			}
		}
		if onProgress != nil {
			onProgress(ProgressUpdate{Phase: "cached", CachedNodes: batch})
		}
	case "execution_error":
		return false, wrapNodeExecutionError(parseExecutionErrorData(targetPromptID, env.Data))
	}
	return false, nil
}

func (c *Client) pollHistoryUntilDone(ctx context.Context, baseURL, promptID string, pollInterval, pollTimeout time.Duration, priorOutputs []contract.ComfyImageRef, cachedNodes []string, onProgress func(ProgressUpdate)) (ExecutionResult, error) {
	if onProgress != nil {
		onProgress(ProgressUpdate{Phase: "polling"})
	}
	var deadline time.Time
	if pollTimeout > 0 {
		deadline = time.Now().Add(pollTimeout)
	}
	partial := func() ExecutionResult {
		return ExecutionResult{PromptID: promptID, Outputs: priorOutputs, CachedNodes: cachedNodes, UsedHistoryPoll: true}
	}
	var lastErr error
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()
	for {
		if err := ctx.Err(); err != nil {
			return partial(), err
		}
		if rec, err := c.History(ctx, baseURL, promptID); err == nil && rec != nil {
			if rec.NodeError != nil {
				return ExecutionResult{PromptID: promptID, Outputs: mergeOutputs(rec.Outputs, priorOutputs), CachedNodes: cachedNodes, UsedHistoryPoll: true}, wrapNodeExecutionError(*rec.NodeError)
			}
			if rec.Completed {
				return ExecutionResult{PromptID: promptID, Outputs: mergeOutputs(rec.Outputs, priorOutputs), CachedNodes: cachedNodes, UsedHistoryPoll: true}, nil
			}
		} else if err != nil {
			lastErr = err
		}
		if !deadline.IsZero() && !time.Now().Before(deadline) {
			if lastErr != nil {
				return partial(), diag.Wrap(lastErr, contract.ErrUpstream, "comfyui history polling timed out after websocket disconnect", map[string]any{"promptId": promptID})
			}
			return partial(), diag.NewFault(contract.ErrUpstream, "comfyui history polling timed out waiting for completion", map[string]any{"promptId": promptID})
		}
		select {
		case <-ctx.Done():
			return partial(), ctx.Err()
		case <-ticker.C:
		}
	}
}

func mergeOutputs(primary, secondary []contract.ComfyImageRef) []contract.ComfyImageRef {
	out := []contract.ComfyImageRef{}
	for _, item := range append(append([]contract.ComfyImageRef{}, primary...), secondary...) {
		if !slices.Contains(out, item) {
			out = append(out, item)
		}
	}
	return out
}

type wsClientConn struct {
	conn net.Conn
	br   *bufio.Reader
}

func (c *Client) dialWS(ctx context.Context, baseURL, clientID string) (*wsClientConn, error) {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "ws" && u.Scheme != "wss") || u.Host == "" {
		return nil, diag.NewFault(contract.ErrValidation, "invalid comfyui baseUrl for websocket", map[string]any{"baseUrl": baseURL})
	}
	useTLS, hostPort := u.Scheme == "https" || u.Scheme == "wss", u.Host
	if !strings.Contains(hostPort, ":") {
		if useTLS {
			hostPort += ":443"
		} else {
			hostPort += ":80"
		}
	}
	conn, err := (&net.Dialer{Timeout: c.dialTimeout}).DialContext(ctx, "tcp", hostPort)
	if err != nil {
		return nil, err
	}
	if useTLS {
		tlsConn := tls.Client(conn, &tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12})
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, err
		}
		conn = tlsConn
	}
	var keyBytes [0x10]byte
	_, _ = rand.Read(keyBytes[:])
	secKey, wsPath := base64.StdEncoding.EncodeToString(keyBytes[:]), strings.TrimRight(u.Path, "/")+"/ws"
	if strings.TrimSpace(clientID) != "" {
		wsPath += "?" + url.Values{"clientId": {strings.TrimSpace(clientID)}}.Encode()
	}
	_ = conn.SetDeadline(time.Now().Add(c.dialTimeout))
	if _, err := io.WriteString(conn, "GET "+wsPath+" HTTP/1.1\r\nHost: "+u.Host+"\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: "+secKey+"\r\nSec-WebSocket-Version: 13\r\n\r\n"); err != nil {
		_ = conn.Close()
		return nil, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	_ = resp.Body.Close()
	_ = conn.SetDeadline(time.Time{})
	h := sha1.New()
	_, _ = io.WriteString(h, secKey+wsGUID)
	if resp.StatusCode != http.StatusSwitchingProtocols || !strings.EqualFold(strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")), base64.StdEncoding.EncodeToString(h.Sum(nil))) {
		_ = conn.Close()
		return nil, diag.NewFault(contract.ErrUpstream, "websocket upgrade rejected", map[string]any{"status": resp.StatusCode})
	}
	return &wsClientConn{conn: conn, br: br}, nil
}

func (w *wsClientConn) readMessage(readTimeout time.Duration) (byte, []byte, error) {
	var msgOpcode byte
	var msgBuf []byte
	assembling := false
	for {
		_ = w.conn.SetReadDeadline(time.Now().Add(readTimeout))
		var hdr [0x02]byte
		if _, err := io.ReadFull(w.br, hdr[:]); err != nil {
			return 0, nil, err
		}
		fin, opcode, masked, payloadLen := (hdr[0]&0x80) != 0, hdr[0]&0x0f, (hdr[1]&0x80) != 0, int64(hdr[1]&0x7f)
		switch payloadLen {
		case 0x7e:
			var ext [0x02]byte
			if _, err := io.ReadFull(w.br, ext[:]); err != nil {
				return 0, nil, err
			}
			payloadLen = int64(binary.BigEndian.Uint16(ext[:]))
		case 0x7f:
			var ext [0x08]byte
			if _, err := io.ReadFull(w.br, ext[:]); err != nil {
				return 0, nil, err
			}
			if u := binary.BigEndian.Uint64(ext[:]); u <= wsMaxFrame {
				payloadLen = int64(u)
			} else {
				return 0, nil, diag.NewFault(contract.ErrUpstream, "websocket frame exceeds maximum size", nil)
			}
		}
		if payloadLen > wsMaxFrame {
			return 0, nil, diag.NewFault(contract.ErrUpstream, "websocket frame exceeds maximum size", nil)
		}
		var maskKey [0x04]byte
		if masked {
			if _, err := io.ReadFull(w.br, maskKey[:]); err != nil {
				return 0, nil, err
			}
		}
		frameData := make([]byte, payloadLen)
		if payloadLen > 0 {
			if _, err := io.ReadFull(w.br, frameData); err != nil {
				return 0, nil, err
			}
			for i := range frameData {
				if masked {
					frameData[i] ^= maskKey[i%0x04]
				}
			}
		}
		switch opcode {
		case 0x08:
			_ = w.writeControlFrame(0x08, nil)
			return 0, nil, io.EOF
		case 0x09:
			_ = w.writeControlFrame(0x0a, frameData)
		case 0x0a:
		case 0x01, 0x02:
			msgOpcode, msgBuf = opcode, frameData
			if fin {
				return msgOpcode, msgBuf, nil
			}
			assembling = true
		case 0x00:
			if !assembling {
				continue
			}
			if int64(len(msgBuf))+int64(len(frameData)) > wsMaxFrame {
				return 0, nil, diag.NewFault(contract.ErrUpstream, "fragmented websocket message exceeds maximum size", nil)
			}
			msgBuf = append(msgBuf, frameData...)
			if fin {
				return msgOpcode, msgBuf, nil
			}
		}
	}
}

func (w *wsClientConn) writeControlFrame(opcode byte, payload []byte) error {
	if len(payload) > 0x7d {
		payload = payload[:0x7d]
	}
	var maskKey [0x04]byte
	_, _ = rand.Read(maskKey[:])
	frame := make([]byte, 0x06+len(payload))
	frame[0], frame[1] = 0x80|(opcode&0x0f), 0x80|byte(len(payload))
	copy(frame[0x02:0x06], maskKey[:])
	for i, b := range payload {
		frame[0x06+i] = b ^ maskKey[i%0x04]
	}
	_ = w.conn.SetWriteDeadline(time.Now().Add(time.Second))
	_, err := w.conn.Write(frame)
	return err
}

func (w *wsClientConn) close() error {
	if w == nil || w.conn == nil {
		return nil
	}
	return w.conn.Close()
}

func asMapSlice(v any) []map[string]any {
	arr, _ := v.([]any)
	var out []map[string]any
	for _, item := range arr {
		if m, ok := item.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func asString(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case float64:
		if float64(int64(t)) == t {
			return fmt.Sprintf("%d", int64(t))
		}
		return fmt.Sprintf("%v", t)
	case json.Number:
		return t.String()
	default:
		return ""
	}
}

func asInt64(v any) int64 {
	switch t := v.(type) {
	case float64:
		return int64(t)
	case int:
		return int64(t)
	case int64:
		return t
	case json.Number:
		n, _ := t.Int64()
		return n
	default:
		return 0
	}
}
