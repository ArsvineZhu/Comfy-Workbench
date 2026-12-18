package assets

import (
	"cmp"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

type ImportAssetsInput struct {
	Path       string   `json:"path,omitempty"`
	Paths      []string `json:"paths,omitempty"`
	OriginKind string   `json:"originKind,omitempty"`
}

type ImportAssetsOutput struct {
	Items           []contract.AssetDetail `json:"items"`
	SidecarCaptions map[string]string      `json:"sidecarCaptions,omitempty"`
}

func readSidecarCaption(imgPath string, allowSymlink bool) string {
	txtPath := strings.TrimSuffix(imgPath, filepath.Ext(imgPath)) + ".txt"
	if lst, err := os.Lstat(txtPath); err != nil || (lst.Mode()&os.ModeSymlink != 0 && !allowSymlink) {
		return ""
	}
	if st, err := os.Stat(txtPath); err != nil || st.IsDir() || st.Size() <= 0 || st.Size() > 0x10000 {
		return ""
	}
	raw, err := os.ReadFile(txtPath)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(strings.TrimPrefix(string(raw), "\ufeff"))
}

type UploadAssetInput struct {
	DataB64    string `json:"dataB64"`
	SourceName string `json:"sourceName,omitempty"`
	OriginKind string `json:"originKind,omitempty"`
}

type ListAssetsInput struct {
	OriginKind string `json:"originKind,omitempty"`
	Tag        string `json:"tag,omitempty"`
	Limit      int    `json:"limit,omitempty"`
	Offset     int    `json:"offset,omitempty"`
}

type ListAssetsOutput struct {
	Items []contract.AssetSummary `json:"items"`
}

type AssetSHAInput struct {
	SHA256 string `json:"sha256"`
}

type DeleteAssetInput struct {
	SHA256     string `json:"sha256"`
	DeleteBlob bool   `json:"deleteBlob,omitempty"`
}

type SyncStudioMediaInput struct {
	Folder string `json:"folder,omitempty"`
	Ingest bool   `json:"ingest,omitempty"`
}

type StudioMediaListInput struct {
	Folder string `json:"folder,omitempty"`
}

type StudioMediaListOutput struct {
	Items []contract.StudioMediaItem `json:"items"`
}

type StudioMediaMetadataInput struct {
	Folder  string `json:"folder"`
	RelPath string `json:"relPath"`
}

type UpdateTagsInput struct {
	SHA256 string   `json:"sha256"`
	Add    []string `json:"add,omitempty"`
	Remove []string `json:"remove,omitempty"`
	Clear  []string `json:"clear,omitempty"`
}

type BatchTagsInput struct {
	SHA256s []string `json:"sha256s"`
	Add     []string `json:"add,omitempty"`
	Remove  []string `json:"remove,omitempty"`
	Clear   []string `json:"clear,omitempty"`
}

type BatchTagsOutput struct {
	Items []contract.AssetTagsView `json:"items"`
}

func assetRefFromSHA(raw string) *contract.ResourceRef {
	if sha := strings.ToLower(strings.TrimSpace(raw)); sha != "" {
		return &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	}
	return nil
}

// Register binds all assets capabilities and fail-closed media readers onto the host Catalog.
func (s *Service) Register(cat *catalog.Catalog) error {
	for _, variant := range []contract.MediaVariant{contract.MediaBlob, mediaOriginal, contract.MediaThumb, contract.MediaMask} {
		cat.RegisterMediaReader(variant, s.readMediaStream)
	}
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.import", Summary: "Import local image files or directories",
		Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"path"},
	}, func(ctx context.Context, x *catalog.CallCtx, in ImportAssetsInput) (ImportAssetsOutput, error) {
		var targets []string
		for _, p := range append([]string{in.Path}, in.Paths...) {
			if trimmed := strings.TrimSpace(p); trimmed != "" {
				if contract.HasParentTraversal(trimmed) {
					return ImportAssetsOutput{}, diag.NewFault(contract.ErrValidation, "import path must not contain parent traversal segments", map[string]any{"path": trimmed})
				}
				targets = append(targets, trimmed)
			}
		}
		if len(targets) == 0 {
			return ImportAssetsOutput{}, diag.NewFault(contract.ErrValidation, "path or paths required for assets.import", nil)
		}
		var files []string
		for _, tgt := range targets {
			lst, err := os.Lstat(tgt)
			if err != nil {
				if os.IsNotExist(err) {
					return ImportAssetsOutput{}, diag.Wrap(err, contract.ErrNotFound, "import path not found", map[string]any{"path": tgt})
				}
				return ImportAssetsOutput{}, err
			}
			if lst.Mode()&os.ModeSymlink != 0 && x != nil && !x.Access.IsOwner() {
				return ImportAssetsOutput{}, diag.NewFault(contract.ErrValidation, "non-owner import paths must not be symbolic links", map[string]any{"path": tgt})
			}
			st, err := os.Stat(tgt)
			if err != nil {
				return ImportAssetsOutput{}, err
			}
			if st.IsDir() {
				files = append(files, walkFilesByExt(tgt, imageFileExts)...)
			} else {
				files = append(files, tgt)
			}
		}
		items := make([]contract.AssetDetail, len(files))
		var sidecarCaptions map[string]string
		allowSymlink := x == nil || x.Access.IsOwner()
		for i, fp := range files {
			var err error
			if items[i], err = s.IngestFile(ctx, fp, in.OriginKind); err != nil {
				return ImportAssetsOutput{}, err
			}
			if capText := readSidecarCaption(fp, allowSymlink); capText != "" {
				if sidecarCaptions == nil {
					sidecarCaptions = make(map[string]string)
				}
				sidecarCaptions[items[i].Summary.SHA256] = capText
			}
		}
		return ImportAssetsOutput{Items: items, SidecarCaptions: sidecarCaptions}, nil
	},
	)
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.upload", Summary: "Upload base64-encoded image bytes",
		Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal,
	}, func(ctx context.Context, _ *catalog.CallCtx, in UploadAssetInput) (contract.AssetDetail, error) {
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(in.DataB64))
		if err != nil {
			return contract.AssetDetail{}, diag.Wrap(err, contract.ErrValidation, "invalid base64 image payload", nil)
		}
		return s.IngestBytes(ctx, raw, cmp.Or(in.OriginKind, "uploaded"), in.SourceName)
	},
	)
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.list", Summary: "List content-addressed media assets",
		Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead,
	}, func(ctx context.Context, x *catalog.CallCtx, in ListAssetsInput) (ListAssetsOutput, error) {
		if x != nil {
			if err := requireAssetMetadataAccess(x.Access); err != nil {
				return ListAssetsOutput{}, err
			}
			if !x.Access.IsOwner() && x.Access.Images().Rank() < contract.ImgAllImages.Rank() && strings.TrimSpace(in.Tag) != "" && s.isNSFWTag(in.Tag) {
				return ListAssetsOutput{Items: []contract.AssetSummary{}}, nil
			}
		}
		items, err := s.ListAssets(ctx, in.OriginKind, in.Tag, in.Limit, in.Offset)
		return ListAssetsOutput{Items: items}, err
	},
	)
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.get", Summary: "Get detailed asset metadata, PNG chunks, tags, and palettes",
		Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead, Positional: []string{"sha256"},
		Resource: func(in any) *contract.ResourceRef { return assetRefFromSHA(in.(AssetSHAInput).SHA256) },
	}, func(ctx context.Context, x *catalog.CallCtx, in AssetSHAInput) (contract.AssetDetail, error) {
		if x != nil {
			return s.getAssetForAccess(ctx, x.Access, in.SHA256)
		}
		return s.GetAsset(ctx, in.SHA256)
	},
	)
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.delete", Summary: "Delete an asset record and optionally its blob",
		Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"sha256"},
		Resource: func(in any) *contract.ResourceRef { return assetRefFromSHA(in.(DeleteAssetInput).SHA256) },
	}, func(ctx context.Context, _ *catalog.CallCtx, in DeleteAssetInput) (catalog.AckOutput, error) {
		return catalog.AckOutput{OK: true}, s.DeleteAsset(ctx, in.SHA256, in.DeleteBlob)
	},
	)
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.purgeOrphans", Summary: "Garbage-collect unreferenced blobs and cached thumbnails",
		Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal,
	}, func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (PurgeOrphansOutput, error) {
		return s.PurgeOrphans(ctx)
	},
	)
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.syncStudioMedia", Summary: "Scan and optionally ingest ComfyUI media folders",
		Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal,
	}, func(ctx context.Context, _ *catalog.CallCtx, in SyncStudioMediaInput) (StudioMediaListOutput, error) {
		items, err := s.SyncStudioMedia(ctx, in.Folder, in.Ingest)
		return StudioMediaListOutput{Items: items}, err
	},
	)
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.studioMedia.list", Summary: "List media files in ComfyUI folders",
		Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead,
	}, func(ctx context.Context, _ *catalog.CallCtx, in StudioMediaListInput) (StudioMediaListOutput, error) {
		items, err := s.ListStudioMedia(ctx, in.Folder)
		return StudioMediaListOutput{Items: items}, err
	},
	)
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.studioMedia.metadata", Summary: "Inspect dimensions and PNG metadata of a studio media file",
		Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead,
	}, func(ctx context.Context, _ *catalog.CallCtx, in StudioMediaMetadataInput) (contract.StudioMediaItem, error) {
		return s.StudioMediaMetadata(ctx, in.Folder, in.RelPath)
	},
	)
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.studioMedia.models", Summary: "List checkpoints and LoRAs in ComfyUI folders",
		Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead,
	}, func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (contract.StudioMediaModels, error) {
		return s.StudioMediaModels(ctx)
	},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:       "assets.tags.get",
			Summary:    "Get auto, user, and effective tags for an asset",
			Req:        auth.Area(contract.AreaAssets, contract.PermRead),
			Risk:       catalog.RiskRead,
			Positional: []string{"sha256"},
			Resource:   func(in any) *contract.ResourceRef { return assetRefFromSHA(in.(AssetSHAInput).SHA256) },
		},
		func(ctx context.Context, x *catalog.CallCtx, in AssetSHAInput) (contract.AssetTagsView, error) {
			if x != nil {
				if err := requireAssetMetadataAccess(x.Access); err != nil {
					return contract.AssetTagsView{}, err
				}
			}
			tv, err := s.GetTags(ctx, in.SHA256)
			if err != nil || x == nil {
				return tv, err
			}
			return s.filterTagsViewForAccess(x.Access, tv), nil
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:       "assets.tags.update",
			Summary:    "Add or remove user tag overrides on an asset",
			Req:        auth.Area(contract.AreaAssets, contract.PermWrite),
			Risk:       catalog.RiskNormal,
			Positional: []string{"sha256"},
			Resource:   func(in any) *contract.ResourceRef { return assetRefFromSHA(in.(UpdateTagsInput).SHA256) },
			Proposable: &catalog.ProposableSpec{
				Title: func(in any) string {
					s := in.(UpdateTagsInput).SHA256
					return fmt.Sprintf("Update tags on asset %s", s[:min(len(s), 0x0c)])
				},
				Summary: func(in any) string {
					v := in.(UpdateTagsInput)
					return fmt.Sprintf("add=%d remove=%d clear=%d on %s", len(v.Add), len(v.Remove), len(v.Clear), v.SHA256)
				},
			},
		},
		func(ctx context.Context, _ *catalog.CallCtx, in UpdateTagsInput) (contract.AssetTagsView, error) {
			return s.UpdateUserTags(ctx, in.SHA256, in.Add, in.Remove, in.Clear)
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "assets.tags.batch",
			Summary: "Batch update user tag overrides across multiple assets",
			Req:     auth.Area(contract.AreaAssets, contract.PermWrite),
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in BatchTagsInput) (BatchTagsOutput, error) {
			items, err := s.BatchUpdateUserTags(ctx, in.SHA256s, in.Add, in.Remove, in.Clear)
			return BatchTagsOutput{Items: items}, err
		},
	)
	return nil
}
