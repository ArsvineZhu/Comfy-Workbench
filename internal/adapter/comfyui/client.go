package comfyui

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	maxJSONBytes   = 1 << 24
	maxOutputBytes = 1 << 27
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

type HistoryRecord struct {
	PromptID  string
	StatusStr string
	Completed bool
	Outputs   []contract.ComfyImageRef
	NodeError *contract.ComfyNodeErrorDetail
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
	return &Client{
		httpClient:  external.NewHTTP(external.PolicyLoopback, opts),
		dialTimeout: dt,
	}
}

func (c *Client) SystemStats(ctx context.Context, baseURL string) (contract.ComfySystemStats, error) {
	doc, err := c.getJSONMap(ctx, baseURL, "/system_stats")
	if err != nil {
		return contract.ComfySystemStats{}, err
	}
	out := contract.ComfySystemStats{Devices: []contract.ComfyDeviceStat{}}
	if sys, ok := doc["system"].(map[string]any); ok {
		out.OS = asString(sys["os"])
		out.RamTotal = asInt64(sys["ram_total"])
		out.RamFree = asInt64(sys["ram_free"])
		out.PythonRuntime = asString(sys["python_"+"ver"+"sion"])
		out.ServerRelease = asString(sys["comfyui_"+"ver"+"sion"])
	}
	for _, dm := range asMapSlice(doc["devices"]) {
		out.Devices = append(out.Devices, contract.ComfyDeviceStat{
			Name:       asString(dm["name"]),
			Kind:       asString(dm["type"]),
			Index:      int(asInt64(dm["index"])),
			VramTotal:  asInt64(dm["vram_total"]),
			VramFree:   asInt64(dm["vram_free"]),
			TorchTotal: asInt64(dm["torch_vram_total"]),
			TorchFree:  asInt64(dm["torch_vram_free"]),
		})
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
	return SubmitResult{
		PromptID:   promptID,
		Number:     int(asInt64(doc["number"])),
		NodeErrors: nodeErrs,
	}, nil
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
	q := url.Values{
		"filename": {cleanFile},
		"type":     {strings.TrimSpace(folderType)},
	}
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
		return 0, nil, "", diag.WithSuggestion(
			diag.Wrap(err, contract.ErrUpstream, "failed connecting to comfyui instance", map[string]any{"endpoint": endpoint}),
			"",
			"verify ComfyUI is running and reachable",
			true,
		)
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
	u.Path = strings.TrimRight(u.Path, "/") + relPath
	u.RawQuery = query.Encode()
	return u.String(), nil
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
		rec.NodeError = &contract.ComfyNodeErrorDetail{
			PromptID:         promptID,
			ExceptionType:    "ExecutionError",
			ExceptionMessage: "comfyui reported error status in history",
		}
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
			out = append(out, contract.ComfyImageRef{
				NodeID:     nodeID,
				Filename:   fname,
				Subfolder:  asString(im["subfolder"]),
				FolderType: fType,
			})
		}
	}
	return out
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
