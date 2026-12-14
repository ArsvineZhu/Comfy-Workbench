package domains_core_test

import (
	"context"
	"encoding/json"
	"errors"
	"image/color"
	"os"
	"path/filepath"
	"testing"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/domain/assets"
	"comfy-workbench/internal/domain/models"
)

func assertErrCode(t *testing.T, err error, want contract.ErrorCode) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected error code %s, got nil", want)
	}
	var apiErr contract.APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("expected APIError(%s), got %T (%v)", want, err, err)
	}
	if apiErr.Code != want {
		t.Fatalf("expected error code %s, got %s (%s)", want, apiErr.Code, apiErr.Message)
	}
}

func TestAdversarialModelsAndAssetsPathTraversalSymlinkAndTokenGuards(t *testing.T) {
	env := newTestEnv(t, nil)
	ctx := context.Background()
	owner := auth.OwnerCaller()

	outsideDir := t.TempDir()
	outsideTarget := filepath.Join(outsideDir, "protected.safetensors")
	must(t, os.WriteFile(outsideTarget, []byte("DO_NOT_DELETE"), 0o600))

	// 1. models.upsert must reject '..' traversal in Dest or SaveAs.
	for _, bad := range []contract.ModelSpec{
		{ID: "trav_dest", Dest: "../../escape", SaveAs: "ok.safetensors", Source: "local", Group: "core", Tier: contract.TierOptionalExtra},
		{ID: "trav_save", Dest: "models/loras", SaveAs: "../escape.safetensors", Source: "local", Group: "core", Tier: contract.TierOptionalExtra},
		{ID: "abs_dest", Dest: outsideDir, SaveAs: "escape.safetensors", Source: "local", Group: "core", Tier: contract.TierOptionalExtra},
	} {
		rawIn, _ := json.Marshal(models.UpsertModelInput{Spec: bad})
		_, err := env.cat.Dispatch(ctx, owner, "cli", "models.upsert", rawIn)
		assertErrCode(t, err, contract.ErrValidation)
	}

	// 2. Symlink inside comfyui/models/loras pointing outside comfyRoot must be rejected on upsert.
	lorasDir := filepath.Join(env.dir, "comfyui", "models", "loras")
	must(t, os.MkdirAll(lorasDir, 0o700))
	symlinkSubDir := filepath.Join(lorasDir, "sym_escape")
	must(t, os.Symlink(outsideDir, symlinkSubDir))

	symUpsert, _ := json.Marshal(models.UpsertModelInput{
		Spec: contract.ModelSpec{
			ID: "sym_lora", Dest: "models/loras/sym_escape", SaveAs: "protected.safetensors",
			Source: "local", Group: "extra_loras", Tier: contract.TierStyleLora,
		},
	})
	_, symErr := env.cat.Dispatch(ctx, owner, "cli", "models.upsert", symUpsert)
	assertErrCode(t, symErr, contract.ErrValidation)
	if _, statErr := os.Stat(outsideTarget); statErr != nil {
		t.Fatalf("protected file outside comfyRoot was altered: %v", statErr)
	}

	// 3. assets.import must reject raw '..' traversal segments and non-owner symlink escapes.
	pngBytes := buildPNGWithChunks(t, 32, 32, color.NRGBA{R: 40, G: 90, B: 160, A: 255}, map[string]string{"parameters": "1girl, solo"}, nil)
	realImg := filepath.Join(outsideDir, "secret.png")
	must(t, os.WriteFile(realImg, pngBytes, 0o600))
	symImg := filepath.Join(t.TempDir(), "linked.png")
	must(t, os.Symlink(realImg, symImg))

	travImport, _ := json.Marshal(assets.ImportAssetsInput{Path: outsideDir + "/../" + filepath.Base(outsideDir) + "/secret.png"})
	_, travErr := env.cat.Dispatch(ctx, owner, "cli", "assets.import", travImport)
	assertErrCode(t, travErr, contract.ErrValidation)

	agentTok, err := env.auth.CreateToken(ctx, auth.CreateTokenReq{
		Name: "asset-writer-agent",
		Grant: contract.GrantSpec{
			Scope:       contract.ScopeAll,
			Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaAssets: contract.PermWrite},
			Images:      contract.ImgSafeImages,
		},
	})
	must(t, err)
	agentCaller, err := env.auth.AuthenticateToken(ctx, agentTok.Plaintext)
	must(t, err)

	symImport, _ := json.Marshal(assets.ImportAssetsInput{Path: symImg})
	_, agentSymErr := env.cat.Dispatch(ctx, agentCaller, "cli", "assets.import", symImport)
	assertErrCode(t, agentSymErr, contract.ErrValidation)

	// 4. Malformed non-64-hex SHA-256 identifiers must never traverse disk, and ImgNone tokens must be rejected with ErrGrantRequired.
	badSHA, _ := json.Marshal(assets.AssetSHAInput{SHA256: "../../etc/passwd"})
	_, badSHAErr := env.cat.Dispatch(ctx, owner, "cli", "assets.get", badSHA)
	assertErrCode(t, badSHAErr, contract.ErrNotFound)
	if _, blobPathErr := env.assets.BlobPath("../../etc/passwd"); blobPathErr == nil {
		t.Fatal("expected BlobPath to reject non-hex traversal SHA-256")
	}

	noImgTok, err := env.auth.CreateToken(ctx, auth.CreateTokenReq{
		Name: "no-images-agent",
		Grant: contract.GrantSpec{
			Scope:       contract.ScopeAll,
			Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaAssets: contract.PermRead},
			Images:      contract.ImgNone,
		},
	})
	must(t, err)
	noImgCaller, err := env.auth.AuthenticateToken(ctx, noImgTok.Plaintext)
	must(t, err)

	okImported := callOp[assets.ImportAssetsOutput](t, env.cat, owner, "assets.import", assets.ImportAssetsInput{Path: realImg})
	okGetIn, _ := json.Marshal(assets.AssetSHAInput{SHA256: okImported.Items[0].Summary.SHA256})
	_, noImgErr := env.cat.Dispatch(ctx, noImgCaller, "cli", "assets.get", okGetIn)
	assertErrCode(t, noImgErr, contract.ErrGrantRequired)
}
