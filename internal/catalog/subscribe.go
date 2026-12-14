package catalog

import (
	"context"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
)

func requirementForEvent(ev contract.TaggedEvent) auth.Requirement {
	if _, isLag := ev.Event.(contract.EventLagged); isLag {
		return auth.Public()
	}
	switch ev.Sensitivity {
	case contract.SensPublic:
		return auth.Public()
	case contract.SensOwnerOnly:
		return auth.OwnerOnly()
	default:
	}
	for _, dom := range ev.Domains {
		switch contract.PermissionArea(dom) {
		case contract.AreaStudio, contract.AreaRuns, contract.AreaAssets,
			contract.AreaLora, contract.AreaCompute, contract.AreaModels, contract.AreaSettings:
			return auth.Area(contract.PermissionArea(dom), contract.PermRead)
		default:
		}
	}
	return auth.Metadata()
}

func redactEventImages(ev contract.TaggedEvent, imgLevel contract.ImageLevel) (contract.TaggedEvent, bool, bool) {
	needRank := 0
	switch ev.Sensitivity {
	case contract.SensSensitiveImage:
		needRank = contract.ImgAllImages.Rank()
	case contract.SensSafeImage:
		needRank = contract.ImgSafeImages.Rank()
	default:
	}

	redacted := false
	if needRank > 0 && imgLevel.Rank() < needRank {
		if imgLevel.Rank() < contract.ImgMetadataOnly.Rank() {
			return contract.TaggedEvent{}, true, true
		}
		redacted = true
	}

	if ju, ok := ev.Event.(contract.EventJobUpdated); ok && ju.Job.Progress != nil && ju.Job.Progress.PreviewSHA != "" {
		minPreviewRank := contract.ImgSafeImages.Rank()
		if ev.Sensitivity == contract.SensSensitiveImage {
			minPreviewRank = contract.ImgAllImages.Rank()
		}
		if imgLevel.Rank() < minPreviewRank {
			cpProg := *ju.Job.Progress
			cpProg.PreviewSHA = ""
			ju.Job.Progress = &cpProg
			ev.Event = ju
			redacted = true
		}
	}

	return ev, redacted, false
}

func (c *Catalog) Subscribe(ctx context.Context, caller auth.Caller, via string, fromSeq uint64) (<-chan contract.TaggedEvent, error) {
	ctx = diag.WithTrace(ctx, diag.TraceFrom(ctx))
	if c.auth != nil {
		if _, err := c.auth.Authorize(auth.WithOp(ctx, "events.subscribe"), caller, auth.Public(), nil, via); err != nil {
			if c.stream != nil {
				c.stream.LogFailure(ctx, "events.subscribe", err)
			}
			return nil, diag.Project(ctx, err)
		}
	}
	if c.work == nil {
		ch := make(chan contract.TaggedEvent)
		close(ch)
		return ch, nil
	}

	rawCh, err := c.work.Subscribe(ctx, fromSeq)
	if err != nil {
		if c.stream != nil {
			c.stream.LogFailure(ctx, "events.subscribe", err)
		}
		return nil, diag.Project(ctx, err)
	}

	return work.TransformEvents(ctx, rawCh, 64, func(ev contract.TaggedEvent) (contract.TaggedEvent, bool) {
		accessImg := contract.ImgAllImages
		if c.auth != nil {
			req := requirementForEvent(ev)
			evCtx := auth.WithSkipAudit(auth.WithOp(ctx, "event."+ev.Event.EventKind()))
			acc, authErr := c.auth.Authorize(evCtx, caller, req, ev.Resource, via)
			if authErr != nil {
				return contract.TaggedEvent{}, false
			}
			accessImg = acc.Images()
		}
		filtered, wasRedacted, drop := redactEventImages(ev, accessImg)
		if wasRedacted && c.auth != nil {
			c.auth.RecordRedaction(ctx, caller, via, "event."+ev.Event.EventKind(), ev.Resource)
		}
		if drop {
			return contract.TaggedEvent{}, false
		}
		return filtered, true
	}), nil
}
