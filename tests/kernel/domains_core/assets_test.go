package domains_core_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image/color"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/domain/assets"
)

func TestAssetsPNGMetaDedupFailClosedMediaProposalsAndOrphanGC(t *testing.T) {
	env := newTestEnv(t, nil)
	owner, ctx := auth.OwnerCaller(), context.Background()

	pngBytes := buildPNGWithChunks(t, 640, 480, color.NRGBA{R: 0x33, G: 0x66, B: 0xcc, A: 0xff},
		map[string]string{
			"prompt":     `{"3":{"class_type":"KSampler","inputs":{"seed":42}}}`,
			"parameters": "1girl, solo, blue_eyes\nNegative prompt: lowres\nSteps: 28, Sampler: Euler, Seed: 42",
		},
		map[string]string{"workflow": `{"last_node_id":9,"nodes":[]}`},
	)
	imgPath := filepath.Join(env.dir, "sample.png")
	must(t, os.WriteFile(imgPath, pngBytes, 0o600))

	impOut := callOp[assets.ImportAssetsOutput](t, env.cat, owner, "assets.import", assets.ImportAssetsInput{Path: imgPath})
	if len(impOut.Items) != 1 {
		t.Fatalf("expected 1 imported asset, got %d", len(impOut.Items))
	}
	det := impOut.Items[0]
	sha := det.Summary.SHA256
	if det.Summary.Width != 640 || det.Summary.Height != 480 || det.PromptMeta["prompt"] == nil || det.PromptMeta["workflow"] == nil || det.PromptMeta["parameters"] == nil {
		t.Fatalf("unexpected PNG dimensions or metadata: %+v %+v", det.Summary, det.PromptMeta)
	}

	upDet := callOp[contract.AssetDetail](t, env.cat, owner, "assets.upload", assets.UploadAssetInput{
		DataB64: base64.StdEncoding.EncodeToString(pngBytes), SourceName: "dup.png",
	})
	listed := callOp[assets.ListAssetsOutput](t, env.cat, owner, "assets.list", assets.ListAssetsInput{})
	if upDet.Summary.SHA256 != sha || len(listed.Items) != 1 {
		t.Fatalf("expected deduplicated asset sha=%s count=%d", upDet.Summary.SHA256, len(listed.Items))
	}

	must(t, env.assets.SaveAutoTags(ctx, sha, []contract.AssetTagScore{
		{Category: "general", Tag: "1girl", Score: 0.98},
		{Category: "general", Tag: "watermark", Score: 0.75},
		{Category: "general", Tag: "smile", Score: 0.65},
	}))

	dur := 24 * time.Hour
	minted, err := env.auth.CreateToken(ctx, auth.CreateTokenReq{
		Name: "tagger-agent",
		Grant: contract.GrantSpec{
			Scope:       contract.ScopeSelected,
			Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaAssets: contract.PermWrite},
			Images:      contract.ImgSafeImages,
			Resources:   []contract.ResourceRef{{Kind: contract.ResAsset, ID: sha}},
		},
		ExpiresIn: &dur,
	})
	must(t, err)
	agentCaller, err := env.auth.AuthenticateToken(ctx, minted.Plaintext)
	must(t, err)

	intercept := callOp[contract.ProposalInterceptResult](t, env.cat, agentCaller, "assets.tags.update", assets.UpdateTagsInput{
		SHA256: sha, Add: []string{"masterpiece", "blue_eyes"}, Remove: []string{"watermark"},
	})
	if intercept.Proposal == nil || intercept.Proposal.ID == "" {
		t.Fatalf("expected agent proposal creation, got %+v", intercept)
	}
	preTags := callOp[contract.AssetTagsView](t, env.cat, owner, "assets.tags.get", assets.AssetSHAInput{SHA256: sha})
	if !slices.Equal(preTags.EffectiveTags, []string{"1girl", "watermark", "smile"}) {
		t.Fatalf("tags mutated before proposal merge: %v", preTags.EffectiveTags)
	}
	_, err = env.auth.MergeProposal(ctx, intercept.Proposal.ID)
	must(t, err)
	postTags := callOp[contract.AssetTagsView](t, env.cat, owner, "assets.tags.get", assets.AssetSHAInput{SHA256: sha})
	if !slices.Equal(postTags.EffectiveTags, []string{"1girl", "smile", "blue_eyes", "masterpiece"}) {
		t.Fatalf("EffectiveTags mismatch after merge: %v", postTags.EffectiveTags)
	}
	_, err = env.auth.RevertProposal(ctx, intercept.Proposal.ID)
	must(t, err)
	revertedTags := callOp[contract.AssetTagsView](t, env.cat, owner, "assets.tags.get", assets.AssetSHAInput{SHA256: sha})
	if !slices.Equal(revertedTags.EffectiveTags, []string{"1girl", "watermark", "smile"}) {
		t.Fatalf("EffectiveTags not restored after revert: %v", revertedTags.EffectiveTags)
	}

	if rc, _, mErr := env.cat.ReadMedia(ctx, owner, "ui", contract.MediaBlob, sha); mErr == nil || diag.CodeOf(mErr) != contract.ErrForbidden {
		if rc != nil {
			_ = rc.Close()
		}
		t.Fatalf("expected fail-closed ErrForbidden on unverified media, got %v", mErr)
	}
	env.safety.failErr = errors.New("vision evaluator offline")
	if rc, _, mErr := env.cat.ReadMedia(ctx, owner, "ui", contract.MediaThumb, sha); mErr == nil {
		_ = rc.Close()
		t.Fatalf("expected fail-closed rejection on evaluator error")
	}
	env.safety.failErr = nil

	env.safety.views[sha] = contract.SafetyView{Level: contract.SafetySafe, Blurred: false, Source: contract.SafetySourceManual}
	env.safety.blocked[sha] = false
	thumbRC, thumbMime, err := env.cat.ReadMedia(ctx, owner, "ui", contract.MediaThumb, sha)
	must(t, err)
	thumbBytes, _ := io.ReadAll(thumbRC)
	_ = thumbRC.Close()
	thumbCfg, err := png.DecodeConfig(bytes.NewReader(thumbBytes))
	if err != nil || thumbMime != "image/png" || thumbCfg.Width != 384 || thumbCfg.Height != 288 {
		t.Fatalf("unexpected thumbnail %s %dx%d err=%v", thumbMime, thumbCfg.Width, thumbCfg.Height, err)
	}
	if _, err := os.Stat(filepath.Join(env.dir, "cache", "thumbs", sha+".png")); err != nil {
		t.Fatalf("expected cached thumbnail on disk: %v", err)
	}

	comfyIn, comfyCkpt := filepath.Join(env.dir, "comfyui", "input"), filepath.Join(env.dir, "comfyui", "models", "checkpoints")
	must(t, os.MkdirAll(comfyIn, 0o700))
	must(t, os.MkdirAll(comfyCkpt, 0o700))
	must(t, os.WriteFile(filepath.Join(comfyIn, "ref.png"), pngBytes, 0o600))
	must(t, os.WriteFile(filepath.Join(comfyCkpt, "wai.safetensors"), []byte("stub"), 0o600))

	synced := callOp[assets.StudioMediaListOutput](t, env.cat, owner, "assets.syncStudioMedia", assets.SyncStudioMediaInput{Folder: "input", Ingest: true})
	studioMods := callOp[contract.StudioMediaModels](t, env.cat, owner, "assets.studioMedia.models", nil)
	if len(synced.Items) != 1 || synced.Items[0].SHA256 != sha || !slices.Equal(studioMods.Checkpoints, []string{"wai.safetensors"}) {
		t.Fatalf("unexpected studio media sync/models: %+v %+v", synced.Items, studioMods)
	}

	orphanSHA, _, err := env.blobs.Put(strings.NewReader("orphan-unreferenced-blob-payload"))
	must(t, err)
	must(t, os.WriteFile(filepath.Join(env.dir, "cache", "thumbs", strings.Repeat("f", 64)+".png"), []byte("orphan"), 0o600))
	gcOut := callOp[assets.PurgeOrphansOutput](t, env.cat, owner, "assets.purgeOrphans", nil)
	if gcOut.RemovedBlobs != 1 || gcOut.RemovedThumbs != 1 || env.blobs.Exists(orphanSHA) || !env.blobs.Exists(sha) {
		t.Fatalf("unexpected orphan GC result: %+v", gcOut)
	}
}
