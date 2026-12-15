package external

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	toml "github.com/pelletier/go-toml/v2"
)

type localTomlConfig struct {
	Local struct {
		ComfyRoot string `toml:"comfy_root"`
		PythonExe string `toml:"python_exe"`
	} `toml:"local"`
	Studio struct {
		DataDir string `toml:"data_dir"`
	} `toml:"studio"`
}

type LocalPaths struct {
	ComfyRoot string
	PythonExe string
}

func resolveLocalTomlCandidate(localConfigPath string, extraDirs ...string) (string, bool) {
	if p := strings.TrimSpace(localConfigPath); p != "" {
		return p, true
	}
	candidates := []string{"local.toml"}
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), "local.toml"))
	}
	for _, d := range extraDirs {
		if strings.TrimSpace(d) != "" {
			candidates = append(candidates, filepath.Join(d, "local.toml"))
		}
	}
	for _, cand := range candidates {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand, false
		}
	}
	return "local.toml", false
}

func resolveRelPath(baseFile, raw string) string {
	val := strings.TrimSpace(raw)
	if val == "" {
		return ""
	}
	if exp, err := expandHome(val); err == nil {
		val = exp
	}
	if !filepath.IsAbs(val) {
		val = filepath.Join(filepath.Dir(baseFile), val)
	}
	if abs, err := filepath.Abs(val); err == nil {
		return abs
	}
	return val
}

func LoadLocalPaths(localConfigPath string, extraDirs ...string) LocalPaths {
	cand, _ := resolveLocalTomlCandidate(localConfigPath, extraDirs...)
	rawToml, err := os.ReadFile(cand)
	if err != nil {
		return LocalPaths{}
	}
	var parsed localTomlConfig
	if err := toml.Unmarshal(rawToml, &parsed); err != nil {
		return LocalPaths{}
	}
	return LocalPaths{
		ComfyRoot: resolveRelPath(cand, parsed.Local.ComfyRoot),
		PythonExe: resolveRelPath(cand, parsed.Local.PythonExe),
	}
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
	tomlCandidate, explicitToml := resolveLocalTomlCandidate(localConfigPath)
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
