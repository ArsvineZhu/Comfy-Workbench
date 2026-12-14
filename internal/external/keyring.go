package external

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	gokeyring "github.com/zalando/go-keyring"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

var ErrSecretNotFound = errors.New("secret not found")

type Keyring struct {
	mu           sync.Mutex
	service      string
	fallbackPath string
	useFallback  bool
}

func NewKeyring(dataDir string, ephemeralSecrets bool) *Keyring {
	abs, err := filepath.Abs(dataDir)
	if err != nil {
		abs = dataDir
	}
	sum := sha256.Sum256([]byte(filepath.Clean(abs)))
	return &Keyring{
		service:      fmt.Sprintf("comfy-workbench-%x", sum[:6]),
		fallbackPath: filepath.Join(abs, ".secrets.json"),
		useFallback:  ephemeralSecrets,
	}
}

func (k *Keyring) Set(key, value string) error {
	if key == "" {
		return diag.NewFault(contract.ErrValidation, "secret key cannot be empty", nil)
	}
	k.mu.Lock()
	defer k.mu.Unlock()

	if !k.useFallback {
		if err := gokeyring.Set(k.service, key, value); err == nil {
			return nil
		}
		k.useFallback = true
	}

	m, err := k.readFallbackLocked()
	if err != nil {
		return err
	}
	m[key] = value
	return k.writeFallbackLocked(m)
}

func (k *Keyring) Get(key string) (string, error) {
	k.mu.Lock()
	defer k.mu.Unlock()

	if !k.useFallback {
		val, err := gokeyring.Get(k.service, key)
		if err == nil {
			return val, nil
		}
		if errors.Is(err, gokeyring.ErrNotFound) {
			// Also check fallback file if previously written in headless environment.
			m, ferr := k.readFallbackLocked()
			if ferr == nil {
				if v, ok := m[key]; ok {
					return v, nil
				}
			}
			return "", ErrSecretNotFound
		}
		k.useFallback = true
	}

	m, err := k.readFallbackLocked()
	if err != nil {
		return "", err
	}
	val, ok := m[key]
	if !ok {
		return "", ErrSecretNotFound
	}
	return val, nil
}

func (k *Keyring) Delete(key string) error {
	k.mu.Lock()
	defer k.mu.Unlock()

	if !k.useFallback {
		err := gokeyring.Delete(k.service, key)
		if err != nil && !errors.Is(err, gokeyring.ErrNotFound) {
			k.useFallback = true
		}
	}

	m, err := k.readFallbackLocked()
	if err != nil {
		return err
	}
	if _, exists := m[key]; !exists {
		return nil
	}
	delete(m, key)
	return k.writeFallbackLocked(m)
}

func (k *Keyring) readFallbackLocked() (map[string]string, error) {
	raw, err := os.ReadFile(k.fallbackPath)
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

func (k *Keyring) writeFallbackLocked(m map[string]string) error {
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(k.fallbackPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create secrets directory", nil)
	}
	tmp, err := os.CreateTemp(dir, ".secrets-*.tmp")
	if err != nil {
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create temporary secrets file", nil)
	}
	tmpPath := tmp.Name()
	_, writeErr := tmp.Write(raw)
	syncErr := tmp.Sync()
	closeErr := tmp.Close()
	if writeErr != nil || syncErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		return diag.NewFault(contract.ErrDataDirUnusable, "cannot flush temporary secrets file", nil)
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, k.fallbackPath); err != nil {
		_ = os.Remove(tmpPath)
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot commit secrets file", nil)
	}
	return os.Chmod(k.fallbackPath, 0o600)
}
