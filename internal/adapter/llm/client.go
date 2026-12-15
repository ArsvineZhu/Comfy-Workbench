package llm

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
)

const (
	maxResponseBytes = 1 << 20
	sceneSysPrompt   = `You are a Danbooru prompt tag compiler for anime/illustration generation. Convert the user's natural-language scene description into concise, canonical lowercase Danbooru tags (spaces instead of underscores). Prefer matching provided candidate tags whenever appropriate. Respond ONLY with a single valid JSON object containing exactly these nine string-array keys: {"triggers":[],"style":[],"character":[],"wardrobe":[],"pose":[],"environment":[],"lighting":[],"composition":[],"negative":[]}`
)

type Client struct {
	httpClient  *http.Client
	temperature float64
}

func New(opts external.HTTPOptions) *Client {
	return &Client{httpClient: external.NewHTTP(external.PolicyExternal, opts)}
}

func (c *Client) WithTemperature(temp float64) *Client {
	if c == nil {
		return nil
	}
	cp := *c
	cp.temperature = temp
	return &cp
}

type chatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type chatCompletionRequest struct {
	Model          string            `json:"model"`
	Messages       []chatMessage     `json:"messages"`
	Temperature    float64           `json:"temperature"`
	MaxTokens      int               `json:"max_tokens,omitempty"`
	ResponseFormat map[string]string `json:"response_format,omitempty"`
}

type chatCompletionResponse struct {
	Model   string `json:"model"`
	Choices []struct {
		Message chatMessage `json:"message"`
	} `json:"choices"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

func (c *Client) TestConnection(ctx context.Context, endpoint, apiKey, model string) (string, error) {
	resolvedURL, cleanModel, err := normalizeEndpointAndModel(endpoint, model)
	if err != nil {
		return "", err
	}
	resp, err := c.doChat(ctx, resolvedURL, apiKey, chatCompletionRequest{Model: cleanModel, Messages: []chatMessage{{Role: "user", Content: "Reply with OK."}}, MaxTokens: 0x10})
	if err != nil {
		return "", err
	}
	if m := strings.TrimSpace(resp.Model); m != "" {
		return m, nil
	}
	return cleanModel, nil
}

func (c *Client) SceneToTags(ctx context.Context, endpoint, apiKey, model, description string, candidates []string) (contract.SceneTagGroups, error) {
	resolvedURL, cleanModel, err := normalizeEndpointAndModel(endpoint, model)
	if err != nil {
		return contract.SceneTagGroups{}, err
	}
	desc := strings.TrimSpace(description)
	if desc == "" {
		return contract.SceneTagGroups{}, diag.NewFault(contract.ErrValidation, "scene description cannot be empty", nil)
	}
	userPrompt := "Scene description:\n" + desc
	if cleaned := normalizeTagSlice(candidates); len(cleaned) > 0 {
		userPrompt += "\n\nCandidate dictionary tags to prefer when applicable:\n" + strings.Join(cleaned, ", ")
	}
	temp := 0.0
	if c != nil && c.temperature > 0.0 {
		temp = c.temperature
	}
	resp, err := c.doChat(ctx, resolvedURL, apiKey, chatCompletionRequest{
		Model: cleanModel, Messages: []chatMessage{{Role: "system", Content: sceneSysPrompt}, {Role: "user", Content: userPrompt}},
		Temperature: temp, MaxTokens: 0x0400, ResponseFormat: map[string]string{"type": "json_object"},
	})
	if err != nil {
		return contract.SceneTagGroups{}, err
	}
	return parseSceneTagGroupsJSON(strings.TrimSpace(resp.Choices[0].Message.Content))
}

func (c *Client) doChat(ctx context.Context, resolvedURL, apiKey string, payload chatCompletionRequest) (chatCompletionResponse, error) {
	if c == nil || c.httpClient == nil {
		return chatCompletionResponse{}, diag.NewFault(contract.ErrInternal, "llm http client is not initialized", nil)
	}
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return chatCompletionResponse{}, diag.Wrap(err, contract.ErrValidation, "failed to encode chat completion request", nil)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, resolvedURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return chatCompletionResponse{}, diag.Wrap(err, contract.ErrValidation, "invalid llm request url", nil)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	if trimmedKey := strings.TrimSpace(apiKey); trimmedKey != "" {
		req.Header.Set("Authorization", "Bearer "+trimmedKey)
	}
	httpResp, err := c.httpClient.Do(req)
	if err != nil {
		if code := diag.CodeOf(err); code == contract.ErrCancelled || code == contract.ErrTimeout {
			return chatCompletionResponse{}, diag.Wrap(err, code, "llm request interrupted", nil)
		}
		return chatCompletionResponse{}, diag.WithSuggestion(diag.Wrap(err, contract.ErrUpstream, "failed to reach llm endpoint", nil), "", "verify intelligence.baseUrl and network connectivity", true)
	}
	defer func() { _ = httpResp.Body.Close() }()
	rawResp, err := io.ReadAll(io.LimitReader(httpResp.Body, maxResponseBytes))
	if err != nil {
		return chatCompletionResponse{}, diag.Wrap(err, contract.ErrUpstream, "failed to read llm response body", nil)
	}
	if httpResp.StatusCode < http.StatusOK || httpResp.StatusCode >= http.StatusMultipleChoices {
		return chatCompletionResponse{}, classifyStatusError(httpResp.StatusCode, rawResp)
	}
	var decoded chatCompletionResponse
	if err := json.Unmarshal(rawResp, &decoded); err != nil {
		return chatCompletionResponse{}, diag.Wrap(err, contract.ErrUpstream, "invalid json from llm endpoint", nil)
	}
	if decoded.Error != nil && decoded.Error.Message != "" {
		return chatCompletionResponse{}, diag.NewFault(contract.ErrUpstream, decoded.Error.Message, nil)
	}
	if len(decoded.Choices) == 0 {
		return chatCompletionResponse{}, diag.NewFault(contract.ErrUpstream, "llm endpoint returned empty choices", nil)
	}
	return decoded, nil
}

func normalizeEndpointAndModel(endpoint, model string) (string, string, error) {
	rawURL := strings.TrimSpace(endpoint)
	cleanModel := strings.TrimSpace(model)
	u, err := url.Parse(rawURL)
	if rawURL == "" || err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", "", diag.NewFault(contract.ErrValidation, "llm endpoint must be a valid http or https url", map[string]any{"endpoint": rawURL})
	}
	if cleanModel == "" {
		return "", "", diag.NewFault(contract.ErrValidation, "llm model name is required", nil)
	}
	switch p := strings.TrimRight(u.Path, "/"); {
	case strings.HasSuffix(p, "/chat/completions"):
		u.Path = p
	case p == "":
		u.Path = "/v1/chat/completions"
	default:
		u.Path = p + "/chat/completions"
	}
	return u.String(), cleanModel, nil
}

func classifyStatusError(status int, rawBody []byte) error {
	var parsed chatCompletionResponse
	msg := ""
	if json.Unmarshal(rawBody, &parsed) == nil && parsed.Error != nil {
		msg = strings.TrimSpace(parsed.Error.Message)
	}
	if msg == "" {
		msg = fmt.Sprintf("llm endpoint returned http %d", status)
	}
	params := map[string]any{"status": status}
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return diag.NewFault(contract.ErrUnauthorized, msg, params)
	case status == http.StatusNotFound:
		return diag.NewFault(contract.ErrNotFound, msg, params)
	case status == http.StatusTooManyRequests || status >= http.StatusInternalServerError:
		return diag.WithSuggestion(diag.NewFault(contract.ErrUpstream, msg, params), "", "", true)
	default:
		return diag.NewFault(contract.ErrUpstream, msg, params)
	}
}

func parseSceneTagGroupsJSON(content string) (contract.SceneTagGroups, error) {
	trimmed := strings.TrimSpace(content)
	start := strings.IndexByte(trimmed, '{')
	end := strings.LastIndexByte(trimmed, '}')
	if start < 0 || end < start {
		return contract.SceneTagGroups{}, diag.NewFault(contract.ErrUpstream, "llm response did not contain a json object", nil)
	}
	var raw map[string]any
	if err := json.Unmarshal([]byte(trimmed[start:end+1]), &raw); err != nil {
		return contract.SceneTagGroups{}, diag.Wrap(err, contract.ErrUpstream, "failed to parse llm scene tag groups json", nil)
	}
	return contract.SceneTagGroups{
		Triggers: extractGroupSlice(raw, "triggers"), Style: extractGroupSlice(raw, "style"), Character: extractGroupSlice(raw, "character"),
		Wardrobe: extractGroupSlice(raw, "wardrobe"), Pose: extractGroupSlice(raw, "pose"), Environment: extractGroupSlice(raw, "environment"),
		Lighting: extractGroupSlice(raw, "lighting"), Composition: extractGroupSlice(raw, "composition"), Negative: extractGroupSlice(raw, "negative"),
	}, nil
}

func extractGroupSlice(m map[string]any, key string) []string {
	switch typed := m[key].(type) {
	case []any:
		var raw []string
		for _, elem := range typed {
			if s, ok := elem.(string); ok {
				raw = append(raw, s)
			}
		}
		return normalizeTagSlice(raw)
	case string:
		return normalizeTagSlice(strings.Split(typed, ","))
	default:
		return []string{}
	}
}

func normalizeTagSlice(in []string) []string {
	var seenLow, out []string
	for _, item := range in {
		t := strings.Join(strings.Fields(strings.ReplaceAll(item, "_", " ")), " ")
		if low := strings.ToLower(t); t != "" && !slices.Contains(seenLow, low) {
			seenLow = append(seenLow, low)
			out = append(out, t)
		}
	}
	if out == nil {
		return []string{}
	}
	return out
}
