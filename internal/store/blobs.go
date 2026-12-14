package store

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

const sha256HexLen = 64

// Blobs manages content-addressed binary blobs under <dataDir>/assets/blobs with atomic staging.
type Blobs struct {
	blobsDir   string
	stagingDir string
}

// NewBlobs initializes <dataDir>/assets/blobs and <dataDir>/assets/staging.
func NewBlobs(dataDir string) (*Blobs, error) {
	if dataDir == "" {
		return nil, diag.NewFault(contract.ErrDataDirUnusable, "data directory path is empty", nil)
	}
	blobsDir := filepath.Join(dataDir, "assets", "blobs")
	stagingDir := filepath.Join(dataDir, "assets", "staging")
	if err := os.MkdirAll(blobsDir, 0o700); err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create assets blobs directory", map[string]any{
			"dir": blobsDir,
		})
	}
	if err := os.MkdirAll(stagingDir, 0o700); err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create assets staging directory", map[string]any{
			"dir": stagingDir,
		})
	}
	return &Blobs{
		blobsDir:   blobsDir,
		stagingDir: stagingDir,
	}, nil
}

// Path validates that sha256Hex is strictly 64 lowercase hex characters and returns its sharded file path.
func (b *Blobs) Path(sha256Hex string) (string, error) {
	if !isValidSHA256Hex(sha256Hex) {
		return "", diag.NewFault(contract.ErrValidation, "invalid sha256 hex digest", map[string]any{
			"sha256": sha256Hex,
		})
	}
	return filepath.Join(b.blobsDir, sha256Hex[:2], sha256Hex), nil
}

// Put streams r into a temporary staging .part file, syncs to disk, and atomically commits to content-addressed storage.
func (b *Blobs) Put(r io.Reader) (string, int64, error) {
	if r == nil {
		return "", 0, diag.NewFault(contract.ErrValidation, "nil reader passed to Blobs.Put", nil)
	}
	tmp, err := os.CreateTemp(b.stagingDir, "blob-*.part")
	if err != nil {
		return "", 0, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create staging file", nil)
	}
	tmpPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := sha256.New()
	size, copyErr := io.Copy(io.MultiWriter(tmp, hasher), r)
	if copyErr != nil {
		_ = tmp.Close()
		return "", 0, copyErr
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return "", 0, err
	}
	if err := tmp.Close(); err != nil {
		return "", 0, err
	}

	digest := hex.EncodeToString(hasher.Sum(nil))
	shardDir := filepath.Join(b.blobsDir, digest[:2])
	if err := os.MkdirAll(shardDir, 0o700); err != nil {
		return "", 0, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create blob shard directory", map[string]any{
			"dir": shardDir,
		})
	}

	dstPath := filepath.Join(shardDir, digest)
	if st, statErr := os.Stat(dstPath); statErr == nil && !st.IsDir() {
		// Destination already exists; defer removes tmpPath and returns idempotently.
		return digest, size, nil
	}

	if err := os.Rename(tmpPath, dstPath); err != nil {
		if st, statErr := os.Stat(dstPath); statErr == nil && !st.IsDir() {
			return digest, size, nil
		}
		return "", 0, err
	}
	cleanupTmp = false
	return digest, size, nil
}

// PutFile streams srcPath into content-addressed blob storage.
func (b *Blobs) PutFile(srcPath string) (string, int64, error) {
	f, err := os.Open(srcPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", 0, diag.Wrap(err, contract.ErrNotFound, "source file not found", map[string]any{
				"path": srcPath,
			})
		}
		return "", 0, err
	}
	defer func() {
		_ = f.Close()
	}()
	return b.Put(f)
}

// Exists reports whether a valid blob digest is present on disk.
func (b *Blobs) Exists(sha256Hex string) bool {
	p, err := b.Path(sha256Hex)
	if err != nil {
		return false
	}
	st, statErr := os.Stat(p)
	return statErr == nil && !st.IsDir()
}

// Open opens a stored blob for reading.
func (b *Blobs) Open(sha256Hex string) (io.ReadCloser, error) {
	p, err := b.Path(sha256Hex)
	if err != nil {
		return nil, err
	}
	f, openErr := os.Open(p)
	if openErr != nil {
		if errors.Is(openErr, os.ErrNotExist) {
			return nil, diag.Wrap(openErr, contract.ErrNotFound, "blob not found", map[string]any{
				"sha256": sha256Hex,
			})
		}
		return nil, openErr
	}
	return f, nil
}

// Delete removes a blob by digest, succeeding idempotently if already absent.
func (b *Blobs) Delete(sha256Hex string) error {
	p, err := b.Path(sha256Hex)
	if err != nil {
		return err
	}
	if rmErr := os.Remove(p); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
		return rmErr
	}
	return nil
}

// ListSHAs enumerates all stored blob SHA-256 digests sorted lexicographically.
func (b *Blobs) ListSHAs() ([]string, error) {
	shards, err := os.ReadDir(b.blobsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []string{}, nil
		}
		return nil, err
	}
	out := make([]string, 0)
	for _, shard := range shards {
		if !shard.IsDir() {
			continue
		}
		shardName := shard.Name()
		if len(shardName) != 2 || !isLowerHex(shardName) {
			continue
		}
		entries, readErr := os.ReadDir(filepath.Join(b.blobsDir, shardName))
		if readErr != nil {
			return nil, readErr
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			name := entry.Name()
			if isValidSHA256Hex(name) && name[:2] == shardName {
				out = append(out, name)
			}
		}
	}
	slices.Sort(out)
	return out, nil
}

// CommitBytes atomically writes data to path via a synced sibling temp file and os.Rename.
func CommitBytes(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".commit-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func isValidSHA256Hex(s string) bool {
	return len(s) == sha256HexLen && isLowerHex(s)
}

func isLowerHex(s string) bool {
	for i := range len(s) {
		ch := s[i]
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return false
		}
	}
	return len(s) > 0
}
