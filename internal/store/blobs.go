package store

import (
	"bytes"
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"hash"
	"io"
	"os"
	"path/filepath"
	"slices"
)

const sha256HexLen = 64

type Blobs struct {
	blobsDir, stagingDir string
}

func NewBlobs(dataDir string) (*Blobs, error) {
	if dataDir == "" {
		return nil, diag.NewFault(contract.ErrDataDirUnusable, "data directory path is empty", nil)
	}
	blobsDir := filepath.Join(dataDir, "assets", "blobs")
	stagingDir := filepath.Join(dataDir, "assets", "staging")
	for _, dir := range []string{blobsDir, stagingDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create assets directory", map[string]any{"dir": dir})
		}
	}
	return &Blobs{blobsDir: blobsDir, stagingDir: stagingDir}, nil
}

func (b *Blobs) Path(sha256Hex string) (string, error) {
	if !isValidSHA256Hex(sha256Hex) {
		return "", diag.NewFault(contract.ErrValidation, "invalid sha256 hex digest", map[string]any{"sha256": sha256Hex})
	}
	return filepath.Join(b.blobsDir, sha256Hex[:2], sha256Hex), nil
}

func stageTempFile(dir, pattern string, r io.Reader, h hash.Hash) (string, int64, error) {
	tmp, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return "", 0, err
	}
	tmpPath := tmp.Name()
	var dst io.Writer = tmp
	if h != nil {
		dst = io.MultiWriter(tmp, h)
	}
	size, copyErr := io.Copy(dst, r)
	if err := cmp.Or(copyErr, tmp.Chmod(0o600), tmp.Sync(), tmp.Close()); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return "", 0, err
	}
	return tmpPath, size, nil
}

func (b *Blobs) Put(r io.Reader) (string, int64, error) {
	if r == nil {
		return "", 0, diag.NewFault(contract.ErrValidation, "nil reader passed to Blobs.Put", nil)
	}
	hasher := sha256.New()
	tmpPath, size, err := stageTempFile(b.stagingDir, "blob-*.part", r, hasher)
	if err != nil {
		return "", 0, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot stage blob file", nil)
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()
	digest := hex.EncodeToString(hasher.Sum(nil))
	shardDir := filepath.Join(b.blobsDir, digest[:2])
	if err := os.MkdirAll(shardDir, 0o700); err != nil {
		return "", 0, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create blob shard directory", map[string]any{"dir": shardDir})
	}
	dstPath := filepath.Join(shardDir, digest)
	if st, err := os.Stat(dstPath); err == nil && !st.IsDir() {
		return digest, size, nil
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		if st, statErr := os.Stat(dstPath); statErr == nil && !st.IsDir() {
			return digest, size, nil
		}
		return "", 0, err
	}
	cleanupTmp = false
	syncDir(shardDir)
	return digest, size, nil
}

func (b *Blobs) PutFile(srcPath string) (string, int64, error) {
	f, err := os.Open(srcPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", 0, diag.Wrap(err, contract.ErrNotFound, "source file not found", map[string]any{"path": srcPath})
		}
		return "", 0, err
	}
	defer func() { _ = f.Close() }()
	return b.Put(f)
}

func (b *Blobs) Exists(sha256Hex string) bool {
	p, err := b.Path(sha256Hex)
	if err != nil {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func (b *Blobs) Open(sha256Hex string) (io.ReadCloser, error) {
	p, err := b.Path(sha256Hex)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil, diag.Wrap(err, contract.ErrNotFound, "blob not found", map[string]any{"sha256": sha256Hex})
	}
	return f, err
}

func (b *Blobs) Delete(sha256Hex string) error {
	p, err := b.Path(sha256Hex)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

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
		shardName := shard.Name()
		if !shard.IsDir() || len(shardName) != 2 || !isLowerHex(shardName) {
			continue
		}
		entries, err := os.ReadDir(filepath.Join(b.blobsDir, shardName))
		if err != nil {
			return nil, err
		}
		for _, entry := range entries {
			if name := entry.Name(); !entry.IsDir() && isValidSHA256Hex(name) && name[:2] == shardName {
				out = append(out, name)
			}
		}
	}
	slices.Sort(out)
	return out, nil
}

func CommitBytes(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmpPath, _, err := stageTempFile(dir, ".commit-*.tmp", bytes.NewReader(data), nil)
	if err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	syncDir(dir)
	return nil
}

func syncDir(dir string) {
	if f, err := os.Open(dir); err == nil {
		_ = f.Sync()
		_ = f.Close()
	}
}

func isValidSHA256Hex(s string) bool { return len(s) == sha256HexLen && isLowerHex(s) }

func isLowerHex(s string) bool {
	for i := range len(s) {
		if ch := s[i]; (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return false
		}
	}
	return len(s) > 0
}
