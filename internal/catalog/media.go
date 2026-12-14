package catalog

import (
	"context"
	"fmt"
	"io"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

type MediaStream struct {
	Reader      io.ReadCloser
	MimeType    string
	Area        contract.PermissionArea
	Resource    *contract.ResourceRef
	Sensitivity contract.Sensitivity
}

type MediaReader func(ctx context.Context, variant contract.MediaVariant, sha256 string) (*MediaStream, error)

func (c *Catalog) RegisterMediaReader(variant contract.MediaVariant, fn MediaReader) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.media[variant] = fn
}

func (c *Catalog) ReadMedia(ctx context.Context, caller auth.Caller, via string, variant contract.MediaVariant, sha256 string) (io.ReadCloser, string, error) {
	ctx = diag.WithTrace(ctx, diag.TraceFrom(ctx))
	c.mu.RLock()
	reader, ok := c.media[variant]
	c.mu.RUnlock()
	if !ok {
		err := diag.NewFault(contract.ErrNotFound, fmt.Sprintf("media reader for variant %q is not registered", variant), map[string]any{"variant": string(variant)})
		if c.stream != nil {
			c.stream.LogFailure(ctx, "media.read", err)
		}
		return nil, "", diag.Project(ctx, err)
	}

	ms, err := reader(ctx, variant, sha256)
	if err != nil {
		if c.stream != nil {
			c.stream.LogFailure(ctx, "media.read", err)
		}
		return nil, "", diag.Project(ctx, err)
	}

	req := auth.Metadata()
	if ms.Sensitivity == contract.SensOwnerOnly {
		req = auth.OwnerOnly()
	} else if ms.Area != "" {
		req = auth.Area(ms.Area, contract.PermRead)
	}

	if c.auth != nil {
		acc, err := c.auth.Authorize(auth.WithOp(ctx, "media.read"), caller, req, ms.Resource, via)
		if err != nil {
			_ = ms.Reader.Close()
			if c.stream != nil {
				c.stream.LogFailure(ctx, "media.read", err)
			}
			return nil, "", diag.Project(ctx, err)
		}
		needLevel := contract.ImgSafeImages
		switch ms.Sensitivity {
		case contract.SensSensitiveImage:
			needLevel = contract.ImgAllImages
		case contract.SensPublic, contract.SensMetadata:
			needLevel = contract.ImgNone
		default:
		}
		if acc.Images().Rank() < needLevel.Rank() {
			_ = ms.Reader.Close()
			c.auth.RecordRedaction(ctx, caller, via, "media.read", ms.Resource)
			missing := fmt.Sprintf("images:%s", needLevel)
			hint := fmt.Sprintf("workbench auth refresh --images %s", needLevel)
			gerr := diag.WithSuggestion(
				diag.NewFault(contract.ErrGrantRequired, fmt.Sprintf("image permission %s required to read media", needLevel), nil),
				missing, hint, false,
			)
			if c.stream != nil {
				c.stream.LogFailure(ctx, "media.read", gerr)
			}
			return nil, "", diag.Project(ctx, gerr)
		}
	}

	mimeType := ms.MimeType
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	return ms.Reader, mimeType, nil
}
