package external

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	toml "github.com/pelletier/go-toml/v2"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

type localTomlConfig struct {
	Studio struct {
		DataDir string `toml:"data_dir"`
	} `toml:"studio"`
}

func expandHome(p string) (string, error) {
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil || p == "~" {
			return home, err
		}
		return filepath.Join(home, p[2:]), nil
	}
	return p, nil
}
func ResolveDataDir(flagDir, localConfigPath string) (string, error) {
	for _, src := range []struct{ val, msg string }{
		{strings.TrimSpace(flagDir), "cannot expand home directory"},
		{strings.TrimSpace(os.Getenv("WORKBENCH_DATA_DIR")), "cannot expand WORKBENCH_DATA_DIR"},
	} {
		if src.val != "" {
			exp, err := expandHome(src.val)
			if err != nil {
				return "", diag.Wrap(err, contract.ErrDataDirUnusable, src.msg, nil)
			}
			return filepath.Abs(exp)
		}
	}
	explicitToml := strings.TrimSpace(localConfigPath) != ""
	tomlCandidate := cmp.Or(strings.TrimSpace(localConfigPath), "local.toml")
	if st, err := os.Stat(tomlCandidate); err == nil && !st.IsDir() {
		rawToml, err := os.ReadFile(tomlCandidate)
		if err != nil {
			return "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot read local.toml", map[string]any{"path": tomlCandidate})
		}
		var parsed localTomlConfig
		if err := toml.Unmarshal(rawToml, &parsed); err != nil {
			return "", diag.Wrap(err, contract.ErrValidation, "invalid local.toml syntax", map[string]any{"path": tomlCandidate})
		}
		if dir := strings.TrimSpace(parsed.Studio.DataDir); dir != "" {
			exp, err := expandHome(dir)
			if err != nil {
				return "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot expand studio.data_dir", nil)
			}
			if !filepath.IsAbs(exp) {
				exp = filepath.Join(filepath.Dir(tomlCandidate), exp)
			}
			return filepath.Abs(exp)
		}
	} else if explicitToml && !os.IsNotExist(err) {
		return "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot stat local.toml", map[string]any{"path": tomlCandidate})
	}
	base, err := osUserDataBase()
	if err != nil {
		return "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot determine OS user data directory", nil)
	}
	return filepath.Abs(filepath.Join(base, "comfy-workbench"))
}
func osUserDataBase() (string, error) {
	switch runtime.GOOS {
	case "windows":
		if v := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); v != "" {
			return v, nil
		}
		return os.UserConfigDir()
	case "darwin":
		home, err := os.UserHomeDir()
		return filepath.Join(home, "Library", "Application Support"), err
	default:
		if v := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); v != "" {
			return v, nil
		}
		home, err := os.UserHomeDir()
		return filepath.Join(home, ".local", "share"), err
	}
}
