package domains_core_test

import (
	"bytes"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/domain/assets"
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
)

func TestAssetsPNGMetaDedupFailClosedMediaProposalsAndOrphanGC(t *testing.T) {
	env := newTestEnv(t, nil)
	owner := auth.OwnerCaller()
	ctx := context.Background()
	pngBytes := buildPNGWithChunks(t, 640, 480, color.NRGBA{R: 0x33, G: 0x66, B: 0xcc, A: 0xff},
		map[string]string{"prompt": `{"3":{"class_type":"KSampler","inputs":{"seed":42}}}`, "parameters": "1girl, solo, blue_eyes\nNegative prompt: lowres\nSteps: 28, Sampler: Euler, Seed: 42"},
		map[string]string{"workflow": `{"last_node_id":9,"nodes":[]}`},
	)
	imgPath := filepath.Join(env.dir, "sample.png")
	must(t, os.WriteFile(imgPath, pngBytes, 0o600))
	must(t, os.WriteFile(filepath.Join(env.dir, "sample.txt"), []byte("\ufeffashley_sp, 1girl, solo\n"), 0o600))
	impOut := callOp[assets.ImportAssetsOutput](t, env.cat, owner, "assets.import", assets.ImportAssetsInput{Path: imgPath})
	failIf(t, len(impOut.Items) != 1, "expected 1 imported asset, got %d", len(impOut.Items))
	det := impOut.Items[0]
	sha := det.Summary.SHA256
	failIf(t, impOut.SidecarCaptions[sha] != "ashley_sp, 1girl, solo", "expected sidecar caption for %s, got %q", sha, impOut.SidecarCaptions[sha])
	failIf(t, det.Summary.Width != 640 || det.Summary.Height != 480 || det.PromptMeta["prompt"] == nil || det.PromptMeta["workflow"] == nil || det.PromptMeta["parameters"] == nil, "unexpected PNG dimensions or metadata: %+v %+v", det.Summary, det.PromptMeta)
	upDet := callOp[contract.AssetDetail](t, env.cat, owner, "assets.upload", assets.UploadAssetInput{DataB64: base64.StdEncoding.EncodeToString(pngBytes), SourceName: "dup.png"})
	listed := callOp[assets.ListAssetsOutput](t, env.cat, owner, "assets.list", assets.ListAssetsInput{})
	failIf(t, upDet.Summary.SHA256 != sha || len(listed.Items) != 1, "expected deduplicated asset sha=%s count=%d", upDet.Summary.SHA256, len(listed.Items))
	must(t, env.assets.SaveAutoTags(ctx, sha, []contract.AssetTagScore{{Category: "general", Tag: "1girl", Score: 0.98}, {Category: "general", Tag: "watermark", Score: 0.75}, {Category: "general", Tag: "smile", Score: 0.65}}))
	dur := 24 * time.Hour
	minted, err := env.auth.CreateToken(ctx, auth.CreateTokenReq{Name: "tagger-agent", Grant: contract.GrantSpec{Scope: contract.ScopeSelected, Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaAssets: contract.PermWrite}, Images: contract.ImgSafeImages, Resources: []contract.ResourceRef{{Kind: contract.ResAsset, ID: sha}}}, ExpiresIn: &dur})
	must(t, err)
	agentCaller, err := env.auth.AuthenticateToken(ctx, minted.Plaintext)
	must(t, err)
	intercept := callOp[contract.ProposalInterceptResult](t, env.cat, agentCaller, "assets.tags.update", assets.UpdateTagsInput{SHA256: sha, Add: []string{"masterpiece", "blue_eyes"}, Remove: []string{"watermark"}})
	failIf(t, intercept.Proposal == nil || intercept.Proposal.ID == "", "expected agent proposal creation, got %+v", intercept)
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
	failIf(t, err != nil || thumbMime != "image/png" || thumbCfg.Width != 384 || thumbCfg.Height != 288, "unexpected thumbnail %s %dx%d err=%v", thumbMime, thumbCfg.Width, thumbCfg.Height, err)
	if _, err := os.Stat(filepath.Join(env.dir, "cache", "thumbs", sha+".png")); err != nil {
		t.Fatalf("expected cached thumbnail on disk: %v", err)
	}
	comfyIn := filepath.Join(env.dir, "comfyui", "input")
	comfyCkpt := filepath.Join(env.dir, "comfyui", "models", "checkpoints")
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
	failIf(t, gcOut.RemovedBlobs != 1 || gcOut.RemovedThumbs != 1 || env.blobs.Exists(orphanSHA) || !env.blobs.Exists(sha), "unexpected orphan GC result: %+v", gcOut)

	// Valid 512x256 lossless VP8L WebP must decode via x/image/webp and produce a resized 384x192 PNG thumbnail.
	validWebP512x256 := []byte{
		0x52, 0x49, 0x46, 0x46, 0x28, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
		0x56, 0x50, 0x38, 0x4c, 0x1b, 0x00, 0x00, 0x00, 0x2f, 0xff, 0xc1, 0x3f,
		0x00, 0x07, 0x50, 0xbc, 0xa2, 0x94, 0xbb, 0xff, 0x01, 0x00, 0x45, 0xfa,
		0xff, 0x9f, 0x22, 0xfa, 0x9f, 0xfa, 0xdf, 0xff, 0xfe, 0xf7, 0x1f, 0x00,
	}
	webpDet := callOp[contract.AssetDetail](t, env.cat, owner, "assets.upload", assets.UploadAssetInput{
		DataB64: base64.StdEncoding.EncodeToString(validWebP512x256), SourceName: "sample.webp",
	})
	webpSHA := webpDet.Summary.SHA256
	failIf(t, webpDet.Summary.Width != 512 || webpDet.Summary.Height != 256 || webpDet.Summary.MimeType != "image/webp", "expected decoded 512x256 image/webp metadata, got %+v", webpDet.Summary)
	env.safety.views[webpSHA] = contract.SafetyView{Level: contract.SafetySafe, Blurred: false, Source: contract.SafetySourceManual}
	env.safety.blocked[webpSHA] = false
	blobRC, blobMime, err := env.cat.ReadMedia(ctx, owner, "ui", contract.MediaBlob, webpSHA)
	must(t, err)
	servedBlob, _ := io.ReadAll(blobRC)
	_ = blobRC.Close()
	failIf(t, blobMime != "image/webp" || !bytes.Equal(servedBlob, validWebP512x256), "expected MediaBlob to serve original image/webp bytes, got mime=%q len=%d", blobMime, len(servedBlob))
	webpThumbRC, webpThumbMime, err := env.cat.ReadMedia(ctx, owner, "ui", contract.MediaThumb, webpSHA)
	must(t, err)
	webpThumbBytes, _ := io.ReadAll(webpThumbRC)
	_ = webpThumbRC.Close()
	webpThumbCfg, err := png.DecodeConfig(bytes.NewReader(webpThumbBytes))
	failIf(t, err != nil || webpThumbMime != "image/png" || webpThumbCfg.Width != 384 || webpThumbCfg.Height != 192, "expected resized 384x192 image/png thumbnail for WebP, got mime=%q %dx%d err=%v", webpThumbMime, webpThumbCfg.Width, webpThumbCfg.Height, err)

	// Corrupt WebP bitstream with valid header must fail thumbnail generation instead of serving raw unresized bytes.
	corruptWebP := []byte{
		'R', 'I', 'F', 'F', 22, 0, 0, 0, 'W', 'E', 'B', 'P',
		'V', 'P', '8', 'L', 10, 0, 0, 0, 0x2f, 0x01, 0x40, 0x00, 0x00, 0, 0, 0, 0, 0,
	}
	corruptDet := callOp[contract.AssetDetail](t, env.cat, owner, "assets.upload", assets.UploadAssetInput{
		DataB64: base64.StdEncoding.EncodeToString(corruptWebP), SourceName: "corrupt.webp",
	})
	corruptSHA := corruptDet.Summary.SHA256
	env.safety.views[corruptSHA] = contract.SafetyView{Level: contract.SafetySafe, Blurred: false, Source: contract.SafetySourceManual}
	env.safety.blocked[corruptSHA] = false
	if rc, _, tErr := env.cat.ReadMedia(ctx, owner, "ui", contract.MediaThumb, corruptSHA); tErr == nil {
		if rc != nil {
			_ = rc.Close()
		}
		t.Fatal("expected corrupt WebP MediaThumb to return error rather than raw bytes")
	}
}
