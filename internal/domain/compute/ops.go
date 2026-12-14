package compute

import (
	"context"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
)

type emptyInput struct{}

func regCompute[In, Out any](cat *catalog.Catalog, name, summary string, req auth.Requirement, risk catalog.RiskLevel, pos []string, jobKind string, fn func(context.Context, auth.Access, In) (Out, error)) {
	catalog.Register(cat, catalog.Descriptor{Name: name, Summary: summary, Req: req, Risk: risk, Positional: pos, JobKind: jobKind},
		func(ctx context.Context, x *catalog.CallCtx, in In) (Out, error) { return fn(ctx, x.Access, in) })
}

// RegisterCatalog registers all 13 compute domain descriptors with explicit Access (Req) and Risk levels.
func (s *Service) RegisterCatalog(cat *catalog.Catalog) {
	rd := auth.Area(contract.AreaCompute, contract.PermRead)
	wr := auth.Area(contract.AreaCompute, contract.PermWrite)
	ow := auth.OwnerOnly()

	regCompute(cat, "compute.status", "Inspect active and registered local, external, and Colab compute instances", rd, catalog.RiskRead, nil, "",
		func(ctx context.Context, a auth.Access, _ emptyInput) (contract.ComputeStatusOutput, error) {
			return s.Status(ctx, a)
		})
	regCompute(cat, "compute.setActive", "Select or upsert the active ComfyUI compute target", wr, catalog.RiskNormal, []string{"id"}, "", s.SetActive)
	regCompute(cat, "compute.preflight", "Run local GPU driver release, Python runtime, vision model, and Colab auth preflight checks", rd, catalog.RiskRead, nil, "",
		func(ctx context.Context, a auth.Access, _ emptyInput) (contract.PreflightReport, error) {
			return s.Preflight(ctx, a)
		})
	regCompute(cat, "compute.local.start", "Start a supervised local ComfyUI instance", wr, catalog.RiskNormal, nil, "", s.LocalStart)
	regCompute(cat, "compute.local.stop", "Stop the supervised local ComfyUI instance", wr, catalog.RiskNormal, nil, "",
		func(ctx context.Context, a auth.Access, _ emptyInput) (contract.ComputeInstanceView, error) {
			return s.LocalStop(ctx, a)
		})
	regCompute(cat, "compute.colab.authStart", "Start Google Colab OAuth authorization flow", ow, catalog.RiskNormal, nil, "",
		func(ctx context.Context, a auth.Access, _ emptyInput) (contract.ComputeColabAuthStartOutput, error) {
			return s.ColabAuthStart(ctx, a)
		})
	regCompute(cat, "compute.colab.authComplete", "Complete Google Colab OAuth authorization flow with verification code", ow, catalog.RiskNormal, []string{"flowId", "code"}, "", s.ColabAuthComplete)
	regCompute(cat, "compute.colab.createSshKey", "Generate a pure-Go Ed25519 SSH keypair for Colab tunnels", ow, catalog.RiskNormal, nil, "", s.CreateSSHKey)
	regCompute(cat, "compute.colab.up", "Provision a remote Google Colab GPU runtime session with optional Drive mount and SSH tunnel", wr, catalog.RiskProtected, nil, jobKindColabUp, s.ColabUp)
	regCompute(cat, "compute.colab.stage", "Stage manifest models onto remote Colab NVMe storage", wr, catalog.RiskNormal, []string{"stageProfile"}, jobKindColabStage, s.ColabStage)
	regCompute(cat, "compute.colab.tunnel", "Open a 127.0.0.1 loopback SSH tunnel to an active Colab session with HTTP 429 recovery", wr, catalog.RiskNormal, nil, "", s.ColabTunnel)
	regCompute(cat, "compute.colab.share", "Sync a shared Google Drive link into the active Colab runtime", ow, catalog.RiskNormal, []string{"shareUrl"}, "", s.ColabShare)
	regCompute(cat, "compute.colab.stop", "Close SSH tunnels and terminate the active Google Colab runtime session", wr, catalog.RiskNormal, []string{"sessionName"}, "", s.ColabStop)
}
