package catalog

import (
	"cmp"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"fmt"
	"io"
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
	c.media[variant] = fn
	c.mu.Unlock()
}

func (c *Catalog) failMedia(ctx context.Context, err error) (io.ReadCloser, string, error) {
	if c.stream != nil {
		c.stream.LogFailure(ctx, "media.read", err)
	}
	return nil, "", diag.Project(ctx, err)
}

func (c *Catalog) ReadMedia(ctx context.Context, caller auth.Caller, via string, variant contract.MediaVariant, sha256 string) (io.ReadCloser, string, error) {
	ctx = diag.WithTrace(ctx, diag.TraceFrom(ctx))
	c.mu.RLock()
	reader, ok := c.media[variant]
	c.mu.RUnlock()
	if !ok {
		return c.failMedia(ctx, diag.NewFault(contract.ErrNotFound, fmt.Sprintf("media reader for variant %q is not registered", variant), map[string]any{"variant": string(variant)}))
	}
	ms, err := reader(ctx, variant, sha256)
	if err != nil {
		return c.failMedia(ctx, err)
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
			return c.failMedia(ctx, err)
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
			return c.failMedia(ctx, diag.WithSuggestion(
				diag.NewFault(contract.ErrGrantRequired, fmt.Sprintf("image permission %s required to read media", needLevel), nil),
				fmt.Sprintf("images:%s", needLevel), fmt.Sprintf("workbench auth refresh --images %s", needLevel), false,
			))
		}
	}
	return ms.Reader, cmp.Or(ms.MimeType, "application/octet-stream"), nil
}
