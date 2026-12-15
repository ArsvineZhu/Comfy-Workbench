package catalog

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
	"context"
	"slices"
)

func requirementForEvent(ev contract.TaggedEvent) auth.Requirement {
	if _, isLag := ev.Event.(contract.EventLagged); isLag || ev.Sensitivity == contract.SensPublic {
		return auth.Public()
	}
	if ev.Sensitivity == contract.SensOwnerOnly {
		return auth.OwnerOnly()
	}
	for _, dom := range ev.Domains {
		if a := contract.PermissionArea(dom); slices.Contains(contract.AllPermissionAreas, a) {
			return auth.Area(a, contract.PermRead)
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
		minRank := max(needRank, contract.ImgSafeImages.Rank())
		if imgLevel.Rank() < minRank {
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
	failSub := func(err error) (<-chan contract.TaggedEvent, error) {
		if c.stream != nil {
			c.stream.LogFailure(ctx, "events.subscribe", err)
		}
		return nil, diag.Project(ctx, err)
	}
	if c.auth != nil {
		if _, err := c.auth.Authorize(auth.WithOp(ctx, "events.subscribe"), caller, auth.Public(), nil, via); err != nil {
			return failSub(err)
		}
	}
	if c.work == nil {
		ch := make(chan contract.TaggedEvent)
		close(ch)
		return ch, nil
	}
	rawCh, err := c.work.Subscribe(ctx, fromSeq)
	if err != nil {
		return failSub(err)
	}
	return work.TransformEvents(ctx, rawCh, 64, func(ev contract.TaggedEvent) (contract.TaggedEvent, bool) {
		accessImg := contract.ImgAllImages
		if c.auth != nil {
			acc, authErr := c.auth.Authorize(auth.WithSkipAudit(auth.WithOp(ctx, "event."+ev.Event.EventKind())), caller, requirementForEvent(ev), ev.Resource, via)
			if authErr != nil {
				return contract.TaggedEvent{}, false
			}
			accessImg = acc.Images()
		}
		filtered, wasRedacted, drop := redactEventImages(ev, accessImg)
		if wasRedacted && c.auth != nil {
			c.auth.RecordRedaction(ctx, caller, via, "event."+ev.Event.EventKind(), ev.Resource)
		}
		return filtered, !drop
	}), nil
}
