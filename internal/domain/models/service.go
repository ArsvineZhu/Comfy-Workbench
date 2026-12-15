package models

import (
	"cmp"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"database/sql"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const modelsDDL = `
CREATE TABLE model_entries (
	id TEXT PRIMARY KEY,
	dest TEXT NOT NULL,
	save_as TEXT NOT NULL,
	source TEXT NOT NULL,
	group_name TEXT NOT NULL,
	tier TEXT NOT NULL,
	url TEXT NOT NULL,
	release_asset TEXT NOT NULL,
	bytes INTEGER NOT NULL,
	sha256 TEXT NOT NULL,
	installed INTEGER NOT NULL,
	verified INTEGER NOT NULL,
	local_path TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX idx_model_entries_group_tier ON model_entries (group_name, tier);
`

const (
	resKindModel    contract.ResourceKind = "model"
	selectModelCols string                = `id, dest, save_as, source, group_name, tier, url, release_asset, bytes, sha256, installed, verified, local_path, updated_at`
)

// Schema returns the relational DDL fragment owned by the models domain.
func Schema() store.Fragment {
	return store.Fragment{
		Owner:  "models",
		DDL:    modelsDDL,
		Tables: map[string]store.DataClass{"model_entries": store.ClassUser},
	}
}

// SecretReader provides narrow read-only secret lookup for authenticated model downloads.
type SecretReader interface {
	GetSecret(key string) (string, error)
}

// SecretReaderFunc adapts a plain function to SecretReader.
type SecretReaderFunc func(key string) (string, error)

// GetSecret invokes f(key).
func (f SecretReaderFunc) GetSecret(key string) (string, error) {
	if f == nil {
		return "", nil
	}
	return f(key)
}

// Options configures filesystem directories for the models domain service.
type Options struct {
	DataDir   string
	RepoRoot  string
	ComfyRoot string
	VisionDir string
}

// Service manages model inventory, stage profiles, vision ONNX model specs, and background downloads.
type Service struct {
	db         *store.DB
	work       *work.Engine
	cfg        *config.Handle
	httpClient *http.Client
	secrets    SecretReader
	dataDir    string
	repoRoot   string
	comfyRoot  string
	visionDir  string
	manifest   *manifestCatalog
}

// New constructs the models domain service, seeds manifest entries into SQLite, and registers JobModelDownload.
func New(db *store.DB, w *work.Engine, cfg *config.Handle, httpClient *http.Client, secrets SecretReader, opts Options) (*Service, error) {
	repoRoot := resolveManifestRoot(opts.RepoRoot)
	comfyRoot := opts.ComfyRoot
	visionDir := opts.VisionDir
	if opts.DataDir != "" {
		comfyRoot = cmp.Or(comfyRoot, filepath.Join(opts.DataDir, "comfyui"))
		visionDir = cmp.Or(visionDir, filepath.Join(opts.DataDir, "models", "vision"))
	}
	svc := &Service{
		db:         db,
		work:       w,
		cfg:        cfg,
		httpClient: httpClient,
		secrets:    secrets,
		dataDir:    opts.DataDir,
		repoRoot:   repoRoot,
		comfyRoot:  comfyRoot,
		visionDir:  visionDir,
		manifest:   loadManifestCatalog(repoRoot),
	}
	if w != nil {
		w.RegisterJob(work.JobKind{
			Name:   contract.JobModelDownload,
			Domain: contract.DomainNetwork,
			Run:    svc.runDownloadJob,
		})
	}
	if db != nil && w != nil {
		if err := svc.seedManifestEntries(context.Background()); err != nil {
			return nil, err
		}
	}
	return svc, nil
}

// Schema returns the relational DDL fragment owned by this service.
func (s *Service) Schema() store.Fragment {
	return Schema()
}

func emitModelEvent(c *work.Change, id string, ev contract.DomainEvent) {
	ref := contract.ResourceRef{Kind: resKindModel, ID: id}
	c.Emit(ev, []string{string(contract.AreaModels)}, &ref, contract.SensMetadata)
}

func (s *Service) seedManifestEntries(ctx context.Context) error {
	if s.work == nil || len(s.manifest.models) == 0 {
		return nil
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	return s.work.Change(ctx, func(c *work.Change) error {
		for _, sp := range s.manifest.models {
			localPath := s.resolveModelDestPath(sp.Dest, sp.SaveAs)
			installed := 0
			if st, err := os.Stat(localPath); err == nil && !st.IsDir() && (sp.Bytes <= 0 || st.Size() == sp.Bytes) {
				installed = 1
			} else {
				localPath = ""
			}
			if _, err := c.Tx().ExecContext(
				ctx,
				`INSERT INTO model_entries (`+selectModelCols+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT(id) DO NOTHING`,
				sp.ID, sp.Dest, sp.SaveAs, sp.Source, sp.Group, string(sp.Tier), sp.URL, sp.ReleaseAsset, sp.Bytes, sp.SHA256, installed, localPath, now,
			); err != nil {
				return err
			}
		}
		return nil
	})
}

func scanModelRow(scanner interface{ Scan(dest ...any) error }) (contract.ModelEntry, error) {
	var entry contract.ModelEntry
	var tierStr string
	var updatedRaw string
	var installed int
	var verified int
	if err := scanner.Scan(
		&entry.Spec.ID,
		&entry.Spec.Dest,
		&entry.Spec.SaveAs,
		&entry.Spec.Source,
		&entry.Spec.Group,
		&tierStr,
		&entry.Spec.URL,
		&entry.Spec.ReleaseAsset,
		&entry.Spec.Bytes,
		&entry.Spec.SHA256,
		&installed,
		&verified,
		&entry.LocalPath,
		&updatedRaw,
	); err != nil {
		return contract.ModelEntry{}, err
	}
	entry.Spec.Tier = contract.StageTier(tierStr)
	entry.Spec.Installed = installed != 0
	entry.Spec.Verified = verified != 0
	entry.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return entry, nil
}

// GetModel retrieves a single model entry by ID.
func (s *Service) GetModel(ctx context.Context, id string) (contract.ModelEntry, error) {
	var out contract.ModelEntry
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		m, sErr := scanModelRow(q.QueryRowContext(ctx, `SELECT `+selectModelCols+` FROM model_entries WHERE id = ?`, strings.TrimSpace(id)))
		if errors.Is(sErr, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, "model entry not found", map[string]any{"id": id})
		}
		out = m
		return sErr
	})
	return out, err
}

// ListModels lists tracked model entries filtered by optional group, tier, and installed flag.
func (s *Service) ListModels(ctx context.Context, group, tier string, installedOnly bool) ([]contract.ModelEntry, error) {
	out := []contract.ModelEntry{}
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, qErr := q.QueryContext(ctx, `SELECT `+selectModelCols+` FROM model_entries ORDER BY id ASC`)
		if qErr != nil {
			return qErr
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			m, sErr := scanModelRow(rows)
			if sErr != nil {
				return sErr
			}
			if (group == "" || strings.EqualFold(m.Spec.Group, group)) && (tier == "" || strings.EqualFold(string(m.Spec.Tier), tier)) && (!installedOnly || m.Spec.Installed) {
				out = append(out, m)
			}
		}
		return rows.Err()
	})
	return out, err
}

// UpsertModel inserts or updates a model catalog entry in SQLite.
func (s *Service) UpsertModel(ctx context.Context, spec contract.ModelSpec, localPath string) (contract.ModelEntry, error) {
	spec.ID = strings.TrimSpace(spec.ID)
	spec.Dest = filepath.ToSlash(strings.TrimSpace(spec.Dest))
	spec.SaveAs = strings.TrimSpace(spec.SaveAs)
	if spec.ID == "" || spec.Dest == "" || spec.SaveAs == "" {
		return contract.ModelEntry{}, diag.NewFault(contract.ErrValidation, "model id, dest, and saveAs are required", nil)
	}
	resolvedDest, err := s.resolveSafeModelDestPath(spec.Dest, spec.SaveAs)
	if err != nil {
		return contract.ModelEntry{}, err
	}
	spec.Source = cmp.Or(spec.Source, "custom")
	spec.Group = cmp.Or(spec.Group, "extra")
	spec.Tier = cmp.Or(spec.Tier, contract.TierOptionalExtra)
	spec.SHA256 = strings.ToLower(strings.TrimSpace(spec.SHA256))
	if strings.TrimSpace(localPath) != "" {
		validatedLocal, vErr := s.validateManagedModelPath(localPath)
		if vErr != nil {
			return contract.ModelEntry{}, vErr
		}
		localPath = validatedLocal
	} else {
		if st, statErr := os.Stat(resolvedDest); statErr == nil && !st.IsDir() {
			localPath = resolvedDest
			spec.Installed = true
			spec.Bytes = cmp.Or(spec.Bytes, st.Size())
		}
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, execErr := c.Tx().ExecContext(
			ctx,
			`INSERT INTO model_entries (`+selectModelCols+`)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   dest = excluded.dest,
			   save_as = excluded.save_as,
			   source = excluded.source,
			   group_name = excluded.group_name,
			   tier = excluded.tier,
			   url = excluded.url,
			   release_asset = excluded.release_asset,
			   bytes = excluded.bytes,
			   sha256 = excluded.sha256,
			   installed = excluded.installed,
			   verified = excluded.verified,
			   local_path = excluded.local_path,
			   updated_at = excluded.updated_at`,
			spec.ID, spec.Dest, spec.SaveAs, spec.Source, spec.Group, string(spec.Tier), spec.URL, spec.ReleaseAsset, spec.Bytes, spec.SHA256,
			boolToInt(spec.Installed), boolToInt(spec.Verified), localPath, now,
		); execErr != nil {
			return execErr
		}
		emitModelEvent(c, spec.ID, contract.EventResourceChanged{
			Resource: contract.ResourceRef{Kind: resKindModel, ID: spec.ID},
			Action:   "updated",
		})
		return nil
	}); err != nil {
		return contract.ModelEntry{}, err
	}
	return s.GetModel(ctx, spec.ID)
}

// DeleteModel removes a model entry from SQLite and optionally deletes its local file.
func (s *Service) DeleteModel(ctx context.Context, id string, removeFile bool) error {
	entry, err := s.GetModel(ctx, id)
	if err != nil {
		return err
	}
	if removeFile && entry.LocalPath != "" {
		safePath, vErr := s.validateManagedModelPath(entry.LocalPath)
		if vErr != nil {
			return vErr
		}
		if rmErr := os.Remove(safePath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return rmErr
		}
	}
	return s.work.Change(ctx, func(c *work.Change) error {
		if _, dErr := c.Tx().ExecContext(ctx, `DELETE FROM model_entries WHERE id = ?`, entry.Spec.ID); dErr != nil {
			return dErr
		}
		emitModelEvent(c, entry.Spec.ID, contract.EventResourceDeleted{
			Resource: contract.ResourceRef{Kind: resKindModel, ID: entry.Spec.ID},
		})
		return nil
	})
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
