package external

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	gokeyring "github.com/zalando/go-keyring"
)

var ErrSecretNotFound = errors.New("secret not found")

type Keyring struct {
	mu                sync.Mutex
	service, filePath string
	fileOnly          bool
}

func NewKeyring(dataDir string, ephemeralSecrets bool) *Keyring {
	abs, err := filepath.Abs(dataDir)
	if err != nil {
		abs = dataDir
	}
	sum := sha256.Sum256([]byte(filepath.Clean(abs)))
	return &Keyring{service: fmt.Sprintf("comfy-workbench-%x", sum[:6]), filePath: filepath.Join(abs, ".secrets.json"), fileOnly: ephemeralSecrets}
}

func (k *Keyring) Set(key, value string) error {
	if key == "" {
		return diag.NewFault(contract.ErrValidation, "secret key cannot be empty", nil)
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if !k.fileOnly {
		if gokeyring.Set(k.service, key, value) == nil {
			return nil
		}
		k.fileOnly = true
	}
	m, err := k.readFileLocked()
	if err != nil {
		return err
	}
	m[key] = value
	return k.writeFileLocked(m)
}

func (k *Keyring) Get(key string) (string, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if !k.fileOnly {
		if val, err := gokeyring.Get(k.service, key); err == nil {
			return val, nil
		} else if errors.Is(err, gokeyring.ErrNotFound) {
			if m, ferr := k.readFileLocked(); ferr == nil {
				if v, ok := m[key]; ok {
					return v, nil
				}
			}
			return "", ErrSecretNotFound
		}
		k.fileOnly = true
	}
	m, err := k.readFileLocked()
	if err != nil {
		return "", err
	}
	if val, ok := m[key]; ok {
		return val, nil
	}
	return "", ErrSecretNotFound
}

func (k *Keyring) Delete(key string) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	if !k.fileOnly {
		if err := gokeyring.Delete(k.service, key); err != nil && !errors.Is(err, gokeyring.ErrNotFound) {
			k.fileOnly = true
		}
	}
	m, err := k.readFileLocked()
	if err != nil {
		return err
	}
	if _, exists := m[key]; !exists {
		return nil
	}
	delete(m, key)
	return k.writeFileLocked(m)
}

func (k *Keyring) readFileLocked() (map[string]string, error) {
	raw, err := os.ReadFile(k.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]string{}, nil
		}
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot read secrets file", nil)
	}
	if len(raw) == 0 {
		return map[string]string{}, nil
	}
	var m map[string]string
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "corrupt secrets file", nil)
	}
	if m == nil {
		m = map[string]string{}
	}
	return m, nil
}

func (k *Keyring) writeFileLocked(m map[string]string) error {
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(k.filePath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create secrets directory", nil)
	}
	tmp, err := os.CreateTemp(dir, ".secrets-*.tmp")
	if err != nil {
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create temporary secrets file", nil)
	}
	tmpPath := tmp.Name()
	chmodErr := tmp.Chmod(0o600)
	_, writeErr := tmp.Write(raw)
	if cmp.Or(chmodErr, writeErr, tmp.Sync(), tmp.Close()) != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return diag.NewFault(contract.ErrDataDirUnusable, "cannot flush temporary secrets file", nil)
	}
	if err := os.Rename(tmpPath, k.filePath); err != nil {
		_ = os.Remove(tmpPath)
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot commit secrets file", nil)
	}
	if df, err := os.Open(dir); err == nil {
		_ = df.Sync()
		_ = df.Close()
	}
	return os.Chmod(k.filePath, 0o600)
}
