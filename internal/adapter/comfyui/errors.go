package comfyui

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"errors"
	"fmt"
	"strings"
)

type NodeExecutionError struct {
	Detail contract.ComfyNodeErrorDetail
}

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
	params := map[string]any{
		"promptId":         d.PromptID,
		"nodeId":           d.NodeID,
		"nodeType":         d.NodeType,
		"exceptionType":    d.ExceptionType,
		"exceptionMessage": d.ExceptionMessage,
		"nodeError":        d,
	}
	if len(d.Traceback) > 0 {
		params["traceback"] = d.Traceback
	}
	return diag.Wrap(cause, contract.ErrUpstream, cause.Error(), params)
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
				msg := asString(em["message"])
				det := asString(em["details"])
				if msg != "" && det != "" {
					msgParts = append(msgParts, msg+" ("+det+")")
				} else if msg+det != "" {
					msgParts = append(msgParts, msg+det)
				}
			}
			out[nodeID] = contract.ComfyNodeErrorDetail{
				PromptID:         promptID,
				NodeID:           nodeID,
				NodeType:         asString(entry["class_type"]),
				ExceptionType:    errType,
				ExceptionMessage: strings.Join(msgParts, "; "),
			}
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
		msg := strings.TrimSpace(asString(typed["message"]))
		det := strings.TrimSpace(asString(typed["details"]))
		if msg != "" && det != "" {
			return msg + ": " + det
		}
		if msg != "" {
			return msg
		}
	}
	return fmt.Sprintf("comfyui /prompt rejected graph with http %d", status)
}

func parseExecutionErrorData(promptID string, data map[string]any) contract.ComfyNodeErrorDetail {
	detail := contract.ComfyNodeErrorDetail{
		PromptID:         asString(data["prompt_id"]),
		NodeID:           asString(data["node_id"]),
		NodeType:         asString(data["node_type"]),
		ExceptionType:    asString(data["exception_type"]),
		ExceptionMessage: strings.TrimSpace(asString(data["exception_message"])),
	}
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
