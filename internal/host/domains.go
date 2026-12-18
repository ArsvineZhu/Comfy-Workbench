package host

import (
	"cmp"
	"comfy-workbench/internal/adapter/colab"
	"comfy-workbench/internal/adapter/comfyui"
	"comfy-workbench/internal/adapter/llm"
	"comfy-workbench/internal/adapter/visionworker"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/domain/assets"
	"comfy-workbench/internal/domain/compute"
	"comfy-workbench/internal/domain/dictionary"
	"comfy-workbench/internal/domain/generation"
	"comfy-workbench/internal/domain/models"
	"comfy-workbench/internal/domain/training"
	"comfy-workbench/internal/domain/vision"
	"comfy-workbench/internal/domain/workflows"
	"comfy-workbench/internal/external"
	"comfy-workbench/internal/store"
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// RegisterCatalogDescriptors registers all system and domain capability descriptors onto cat
// for schema introspection, CLI command synthesis, and TypeScript protocol generation.
func RegisterCatalogDescriptors(cat *catalog.Catalog) {
	cat.RegisterSysOps()
	_ = (&dictionary.Service{}).Register(cat)
	_ = (&models.Service{}).Register(cat)
	_ = (&assets.Service{}).Register(cat)
	(&workflows.Service{}).RegisterOps(cat)
	(&generation.Service{}).RegisterOps(cat)
	(&vision.Service{}).RegisterCatalog(cat)
	(&compute.Service{}).RegisterCatalog(cat)
	(&training.Service{}).RegisterCatalog(cat)
}

// DefaultModules returns the complete 8-domain production module set wired via narrow consumer interfaces.
func DefaultModules(repoRoot string) []DomainModule {
	return []DomainModule{&coreDomainsModule{repoRoot: repoRoot}}
}

type coreDomainsModule struct{ repoRoot string }

func (m *coreDomainsModule) SchemaFragments() []store.Fragment {
	return []store.Fragment{
		dictionary.Schema(),
		models.Schema(),
		assets.Schema(),
		workflows.SchemaFragment(),
		generation.SchemaFragment(),
		vision.Schema(),
		compute.Schema(),
		training.Schema(),
	}
}

func (m *coreDomainsModule) Wire(rt *Runtime) error {
	repoRoot := resolveWorkspaceRoot(m.repoRoot)
	visionDir := filepath.Join(rt.DataDir, "models", "vision")
	localPaths := external.LoadLocalPaths(rt.LocalConfigPath, repoRoot)
	comfyRoot := resolveComfyRoot(repoRoot, rt.DataDir, localPaths.ComfyRoot)
	pyPath := resolveWorkerPython(repoRoot, localPaths.PythonExe)
	comfyPyPath := resolveComfyPython(comfyRoot, localPaths.PythonExe, pyPath)
	colabProxyPath := resolveColabProxyExe(repoRoot, pyPath)
	tun := rt.Config.Tuning()
	stderrLimit := int(tun.External.Process.StderrRing) << 10
	pyEnv := workerPythonEnv(repoRoot)
	colabEnv := append([]string(nil), pyEnv...)
	if colabProxyPath != "" && colabProxyPath != "colab" {
		colabEnv = append(colabEnv, "WORKBENCH_COLAB_EXE="+colabProxyPath)
	}
	httpOpts := external.HTTPOptions{
		MaxRedirects:           tun.External.Http.MaxRedirects,
		RequestTimeout:         tun.External.Http.RequestTimeout,
		ConnectTimeout:         tun.External.Http.ConnectTimeout,
		ExternalConnectTimeout: tun.External.Http.ExternalConnectTimeout,
	}
	visionClient := visionworker.New(visionworker.Options{
		PythonPath:    pyPath,
		VisionArgs:    workerModuleArgs(repoRoot, "workbench_worker.vision_worker"),
		CVArgs:        workerModuleArgs(repoRoot, "workbench_worker.cv_worker"),
		WorkDir:       repoRoot,
		Env:           pyEnv,
		ShutdownGrace: tun.Work.ShutdownGrace,
		StderrLimit:   stderrLimit,
		RPCTimeout:    tun.External.Worker.RpcTimeout,
	}, rt.Stream)
	colabRPCTimeout := max(tun.External.Worker.RpcTimeout, tun.Compute.Colab.AssignTimeout+60*time.Second)
	colabOpts := colab.Options{
		PythonPath:    pyPath,
		WorkerArgs:    workerModuleArgs(repoRoot, "workbench_worker.colab_worker"),
		ProxyPath:     colabProxyPath,
		WorkDir:       repoRoot,
		Env:           colabEnv,
		ShutdownGrace: tun.Work.ShutdownGrace,
		StderrLimit:   stderrLimit,
		RPCTimeout:    colabRPCTimeout,
	}
	if pyPath != "" && (colabProxyPath == "colab" || strings.EqualFold(filepath.Ext(colabProxyPath), ".cmd") || strings.EqualFold(filepath.Ext(colabProxyPath), ".bat")) {
		colabOpts.ProxyPath = pyPath
		colabOpts.ProxyArgs = func(sessionName, sshKeyPath string) []string {
			args := []string{"-u", "-c", "import sys; from colab_cli.cli import main; sys.exit(main())", "ssh", "--proxy-mode", "--session", sessionName}
			if strings.TrimSpace(sshKeyPath) != "" {
				args = append(args, "--identity", sshKeyPath)
			}
			return args
		}
	}
	colabClient := colab.New(colabOpts, rt.Stream)
	comfyClient := comfyui.New(httpOpts)
	llmClient := llm.New(httpOpts)

	safetyBridge := &hostSafetyBridge{}
	dictSvc, err := dictionary.New(rt.DB, rt.Work, rt.Config, rt.DataDir, repoRoot, safetyBridge)
	if err != nil {
		return err
	}
	modelsSvc, err := models.New(rt.DB, rt.Work, rt.Config, rt.ExternalHTTP, models.SecretReaderFunc(rt.Keyring.Get), models.Options{
		DataDir:   rt.DataDir,
		RepoRoot:  repoRoot,
		ComfyRoot: comfyRoot,
		VisionDir: visionDir,
	})
	if err != nil {
		return err
	}
	assetsSvc, err := assets.New(rt.DB, rt.Work, rt.Blobs, rt.Config, safetyBridge, assets.Options{
		DataDir:   rt.DataDir,
		ComfyRoot: comfyRoot,
		Vision:    safetyBridge,
	})
	if err != nil {
		return err
	}
	computeSvc := compute.New(rt.DataDir, rt.DB, rt.Work, rt.Config, colabClient, compute.Deps{
		Models:    &hostComputeModelsBridge{models: modelsSvc},
		RepoRoot:  repoRoot,
		ComfyRoot: comfyRoot,
		PythonExe: comfyPyPath,
	})
	assetPort := &hostAssetPortBridge{assets: assetsSvc}
	visionSvc := vision.New(rt.DataDir, repoRoot, rt.DB, rt.Blobs, rt.Work, rt.Config, visionClient, vision.Deps{
		Assets: assetPort,
		Models: &hostVisionModelsBridge{models: modelsSvc, dataDir: rt.DataDir, visionDir: visionDir},
		Cloud:  computeSvc,
	})
	safetyBridge.vision.Store(visionSvc)

	wfSvc, err := workflows.New(workflows.Options{
		DB:           rt.DB,
		Work:         rt.Work,
		Config:       rt.Config,
		LLM:          llmClient,
		Linter:       dictSvc,
		Secrets:      rt.Keyring,
		ObjectInfo:   &hostObjectInfoBridge{comfy: comfyClient, compute: computeSvc},
		WorkflowsDir: filepath.Join(repoRoot, "workflows"),
	})
	if err != nil {
		return err
	}
	genSvc, err := generation.New(generation.Options{
		DB:       rt.DB,
		Blobs:    rt.Blobs,
		Work:     rt.Work,
		Config:   rt.Config,
		Comfy:    comfyClient,
		Compiler: wfSvc,
		Targets:  computeSvc,
		Assets:   &hostGenerationAssetBridge{assets: assetsSvc, blobs: rt.Blobs},
	})
	if err != nil {
		return err
	}
	trainSvc := training.New(rt.DataDir, repoRoot, rt.DB, rt.Blobs, rt.Work, rt.Config, training.Deps{
		Assets: assetPort,
		Vision: visionSvc,
		Models: &hostTrainingModelsBridge{models: modelsSvc},
		Colab:  computeSvc,
	})

	rt.Catalog.SetActiveTargetProvider(func() string { return computeSvc.ActiveTargetKind(context.Background()) })
	rt.Auth.RegisterSnapshotter(contract.ResAsset, assetsSvc.Snapshotter())
	rt.Auth.RegisterSnapshotter(contract.ResCollection, wfSvc.CollectionSnapshotter())
	rt.Auth.RegisterSnapshotter(contract.ResLoraProject, trainSvc.Snapshotter())

	if err := dictSvc.Register(rt.Catalog); err != nil {
		return err
	}
	if err := modelsSvc.Register(rt.Catalog); err != nil {
		return err
	}
	if err := assetsSvc.Register(rt.Catalog); err != nil {
		return err
	}
	wfSvc.RegisterOps(rt.Catalog)
	genSvc.RegisterOps(rt.Catalog)
	visionSvc.RegisterCatalog(rt.Catalog)
	computeSvc.RegisterCatalog(rt.Catalog)
	trainSvc.RegisterCatalog(rt.Catalog)

	rt.AddCloser(func(ctx context.Context) error {
		_ = computeSvc.Shutdown(ctx)
		_ = visionClient.Close()
		return nil
	})
	return nil
}

func resolveWorkspaceRoot(explicit string) string {
	if strings.TrimSpace(explicit) != "" {
		return explicit
	}
	var seeds []string
	if cur, err := os.Getwd(); err == nil && cur != "" {
		seeds = append(seeds, cur)
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		seeds = append(seeds, filepath.Dir(exe))
	}
	for _, start := range seeds {
		cur := start
		for range 8 {
			if cur == "" {
				break
			}
			if st, err := os.Stat(filepath.Join(cur, "workflows")); err == nil && st.IsDir() {
				return cur
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			cur = parent
		}
	}
	return "."
}

func isRegularFile(path string) bool {
	if strings.TrimSpace(path) == "" {
		return false
	}
	st, err := os.Stat(path)
	return err == nil && !st.IsDir()
}

func normalizeComfyRoot(dir string) string {
	clean := strings.TrimSpace(dir)
	if clean == "" {
		return ""
	}
	if isRegularFile(filepath.Join(clean, "main.py")) {
		return clean
	}
	nested := filepath.Join(clean, "ComfyUI")
	if isRegularFile(filepath.Join(nested, "main.py")) {
		return nested
	}
	return ""
}

func resolveComfyRoot(repoRoot, dataDir, localConfigComfyRoot string) string {
	candidates := []string{
		strings.TrimSpace(os.Getenv("WORKBENCH_COMFY_ROOT")),
		strings.TrimSpace(localConfigComfyRoot),
		filepath.Join(repoRoot, "runtime", "ComfyUI"),
		filepath.Join(dataDir, "runtime", "ComfyUI"),
	}
	if runtime.GOOS == "windows" {
		if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
			installsDir := filepath.Join(localAppData, "Comfy-Desktop", "ComfyUI-Installs")
			candidates = append(candidates, filepath.Join(installsDir, "ComfyUI"))
			if entries, err := os.ReadDir(installsDir); err == nil {
				for _, entry := range entries {
					if entry.IsDir() {
						candidates = append(candidates, filepath.Join(installsDir, entry.Name()))
					}
				}
			}
		}
	}
	for _, cand := range candidates {
		if found := normalizeComfyRoot(cand); found != "" {
			return found
		}
	}
	return cmp.Or(strings.TrimSpace(os.Getenv("WORKBENCH_COMFY_ROOT")), strings.TrimSpace(localConfigComfyRoot))
}

func isValidVenvPython(path string) bool {
	if !isRegularFile(path) {
		return false
	}
	return isRegularFile(filepath.Join(filepath.Dir(filepath.Dir(path)), "pyvenv.cfg"))
}

func resolveComfyPython(comfyRoot, localConfigPython, workerPython string) string {
	if envPy := strings.TrimSpace(os.Getenv("WORKBENCH_COMFY_PYTHON")); isRegularFile(envPy) {
		return envPy
	}
	var venvCandidates, fileCandidates []string
	if cleanRoot := strings.TrimSpace(comfyRoot); cleanRoot != "" {
		if runtime.GOOS == "windows" {
			venvCandidates = append(venvCandidates,
				filepath.Join(cleanRoot, ".venv", "Scripts", "python.exe"),
				filepath.Join(cleanRoot, "venv", "Scripts", "python.exe"),
				filepath.Join(cleanRoot, ".venv.torch-backup", "Scripts", "python.exe"),
			)
			fileCandidates = append(fileCandidates,
				filepath.Join(cleanRoot, "python_embeded", "python.exe"),
				filepath.Join(filepath.Dir(cleanRoot), "python_embeded", "python.exe"),
			)
		} else {
			venvCandidates = append(venvCandidates,
				filepath.Join(cleanRoot, ".venv", "bin", "python"),
				filepath.Join(cleanRoot, "venv", "bin", "python"),
			)
		}
	}
	for _, cand := range venvCandidates {
		if isValidVenvPython(cand) {
			return cand
		}
	}
	fileCandidates = append(fileCandidates, strings.TrimSpace(localConfigPython), strings.TrimSpace(workerPython))
	for _, cand := range fileCandidates {
		if isRegularFile(cand) {
			return cand
		}
	}
	return strings.TrimSpace(workerPython)
}

func resolveWorkerPython(repoRoot, localConfigPython string) string {
	candidates := []string{strings.TrimSpace(os.Getenv("WORKBENCH_PYTHON"))}
	if runtime.GOOS == "windows" {
		candidates = append(candidates,
			filepath.Join(repoRoot, "runtime", "python", "python.exe"),
			filepath.Join(repoRoot, ".venv", "Scripts", "python.exe"),
			filepath.Join(repoRoot, "python", ".venv", "Scripts", "python.exe"),
		)
	} else {
		candidates = append(candidates,
			filepath.Join(repoRoot, "runtime", "python", "bin", "python3"),
			filepath.Join(repoRoot, ".venv", "bin", "python"),
			filepath.Join(repoRoot, "python", ".venv", "bin", "python"),
		)
	}
	candidates = append(candidates, strings.TrimSpace(localConfigPython))
	for _, p := range candidates {
		if p == "" {
			continue
		}
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

func resolveColabProxyExe(repoRoot, pyPath string) string {
	var candidates []string
	if envOverride := strings.TrimSpace(os.Getenv("WORKBENCH_COLAB_EXE")); envOverride != "" {
		candidates = append(candidates, envOverride)
	}
	if strings.TrimSpace(pyPath) != "" {
		pyDir := filepath.Dir(pyPath)
		candidates = append(candidates,
			filepath.Join(pyDir, "colab.exe"),
			filepath.Join(pyDir, "Scripts", "colab.exe"),
			filepath.Join(pyDir, "colab.cmd"),
			filepath.Join(pyDir, "Scripts", "colab.cmd"),
			filepath.Join(pyDir, "colab"),
		)
	}
	if strings.TrimSpace(repoRoot) != "" {
		candidates = append(candidates,
			filepath.Join(repoRoot, ".venv", "Scripts", "colab.exe"),
			filepath.Join(repoRoot, "python", ".venv", "Scripts", "colab.exe"),
			filepath.Join(repoRoot, "runtime", "python", "Scripts", "colab.exe"),
			filepath.Join(repoRoot, ".venv", "Scripts", "colab.cmd"),
			filepath.Join(repoRoot, "python", ".venv", "Scripts", "colab.cmd"),
			filepath.Join(repoRoot, "runtime", "python", "Scripts", "colab.cmd"),
			filepath.Join(repoRoot, ".venv", "bin", "colab"),
			filepath.Join(repoRoot, "python", ".venv", "bin", "colab"),
			filepath.Join(repoRoot, "runtime", "python", "bin", "colab"),
		)
	}
	for _, cand := range candidates {
		if cand == "" {
			continue
		}
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand
		}
	}
	if found, err := exec.LookPath("colab"); err == nil && found != "" {
		return found
	}
	return "colab"
}

func workerModuleArgs(repoRoot, moduleName string) []string {
	pyDir := filepath.Join(repoRoot, "python")
	if st, err := os.Stat(pyDir); err == nil && st.IsDir() {
		absPy, err := filepath.Abs(pyDir)
		if err != nil {
			absPy = pyDir
		}
		// Embedded Windows Python with ._pth ignores PYTHONPATH, so prepend absPy explicitly.
		return []string{
			"-c",
			"import runpy,sys;sys.path.insert(0," + strconv.Quote(absPy) + ");runpy.run_module(" + strconv.Quote(moduleName) + ",run_name='__main__')",
		}
	}
	return []string{"-m", moduleName}
}

func workerPythonEnv(repoRoot string) []string {
	env := []string{
		"PYTHONUTF8=1",
		"PYTHONIOENCODING=utf-8",
	}
	pyDir := filepath.Join(repoRoot, "python")
	if st, err := os.Stat(pyDir); err != nil || !st.IsDir() {
		return env
	}
	absPy, err := filepath.Abs(pyDir)
	if err != nil {
		absPy = pyDir
	}
	if cur := os.Getenv("PYTHONPATH"); cur != "" {
		return append(env, "PYTHONPATH="+absPy+string(os.PathListSeparator)+cur)
	}
	return append(env, "PYTHONPATH="+absPy)
}

type hostSafetyBridge struct {
	vision atomic.Pointer[vision.Service]
}

func (b *hostSafetyBridge) EvaluateAssetSafety(ctx context.Context, sha256 string) (contract.SafetyView, error) {
	v := b.vision.Load()
	if v == nil {
		return contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}, nil
	}
	return v.ResolveSafety(ctx, sha256)
}

func (b *hostSafetyBridge) EvaluateAssetsSafety(ctx context.Context, shas []string) (map[string]contract.SafetyView, error) {
	v := b.vision.Load()
	if v == nil {
		out := make(map[string]contract.SafetyView, len(shas))
		for _, raw := range shas {
			if sha := strings.ToLower(strings.TrimSpace(raw)); sha != "" {
				out[sha] = contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}
			}
		}
		return out, nil
	}
	return v.EvaluateAssetsSafety(ctx, shas)
}

func (b *hostSafetyBridge) MediaPolicyBlocked(ctx context.Context, sha256 string) (bool, contract.SafetyView, error) {
	v := b.vision.Load()
	if v == nil {
		return true, contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}, nil
	}
	sv, err := v.ResolveSafety(ctx, sha256)
	if err != nil {
		return true, contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}, err
	}
	if sv.Level == contract.SafetyUnknown {
		_ = v.EnqueueBackgroundNSFWScan(ctx, sha256, "policy_gate")
	}
	return false, sv, nil
}

func (b *hostSafetyBridge) EnqueueSafetyScan(ctx context.Context, sha256, reason string) error {
	v := b.vision.Load()
	if v == nil {
		return nil
	}
	return v.EnqueueBackgroundNSFWScan(ctx, sha256, reason)
}

func (b *hostSafetyBridge) ReadAssetVisionMetadata(ctx context.Context, sha256 string) ([]contract.CharacterColor, []contract.WatermarkRect, []contract.WatermarkRect, bool, error) {
	v := b.vision.Load()
	if v == nil {
		return nil, nil, nil, false, nil
	}
	colors, cErr := v.ReadCharacterColors(ctx, sha256)
	if cErr != nil {
		return nil, nil, nil, false, cErr
	}
	wm, wErr := v.ReadWatermarksView(ctx, sha256)
	if wErr != nil {
		return nil, nil, nil, false, wErr
	}
	hasMask, mErr := v.HasSubjectMask(ctx, sha256)
	if mErr != nil {
		return nil, nil, nil, false, mErr
	}
	return colors, wm.Confirmed, wm.Candidates, hasMask, nil
}

func (b *hostSafetyBridge) IsNSFWTag(tag string) bool {
	v := b.vision.Load()
	return v != nil && v.IsNSFWTag(tag)
}

func (b *hostSafetyBridge) PurgeAssetArtifacts(ctx context.Context, shas []string) error {
	v := b.vision.Load()
	if v == nil {
		return nil
	}
	return v.PurgeAssetArtifacts(ctx, shas)
}

type hostAssetPortBridge struct{ assets *assets.Service }

func (b *hostAssetPortBridge) ResolveBlobPath(_ context.Context, sha256 string) (string, error) {
	return b.assets.BlobPath(sha256)
}

func (b *hostAssetPortBridge) ReadUserTags(ctx context.Context, sha256 string) ([]contract.AssetUserTag, error) {
	tv, err := b.assets.GetTags(ctx, sha256)
	return tv.UserTags, err
}

func (b *hostAssetPortBridge) ReadTags(ctx context.Context, sha256 string) (contract.AssetTagsView, error) {
	return b.assets.GetTags(ctx, sha256)
}

func (b *hostAssetPortBridge) SyncAutoTags(ctx context.Context, sha256 string, tags []contract.AssetTagScore) error {
	return b.assets.SaveAutoTags(ctx, sha256, tags)
}

func (b *hostAssetPortBridge) SyncPalettes(ctx context.Context, sha256 string, palettes []contract.AssetPalette) error {
	return b.assets.SavePalettes(ctx, sha256, palettes)
}

type hostComputeModelsBridge struct{ models *models.Service }

func (b *hostComputeModelsBridge) ResolveStageProfile(ctx context.Context, name string, includeTiers, extraIDs []string) (contract.StageProfileView, error) {
	return b.models.ResolveStageProfile(ctx, name, includeTiers, extraIDs)
}

func (b *hostComputeModelsBridge) ListVisionModels(ctx context.Context) ([]contract.VisionModelSpec, error) {
	return b.models.VisionSpecs(ctx)
}

type hostVisionModelsBridge struct {
	models    *models.Service
	dataDir   string
	visionDir string
}

var visionModelKeyAliases = map[string]string{
	"pixai_onnx":         "pixai-tagger",
	"pixai_config":       "pixai-config",
	"watermark_detector": "yolo11-watermark",
	"u2net":              "u2net",
}

func (b *hostVisionModelsBridge) ResolveVisionModel(ctx context.Context, key string) (contract.VisionModelSpec, string, error) {
	specs, err := b.models.VisionSpecs(ctx)
	if err != nil {
		return contract.VisionModelSpec{}, "", err
	}
	want := key
	if mapped, ok := visionModelKeyAliases[key]; ok {
		want = mapped
	}
	for _, sp := range specs {
		if sp.Key == want || sp.Key == key {
			for _, dir := range []string{b.visionDir, filepath.Join(b.dataDir, "vision_models")} {
				if dir == "" {
					continue
				}
				cand := filepath.Join(dir, filepath.FromSlash(sp.RelPath))
				if st, statErr := os.Stat(cand); statErr == nil && !st.IsDir() {
					sp.Installed = true
					return sp, cand, nil
				}
			}
			return contract.VisionModelSpec{}, "", diag.NewFault(contract.ErrModelNotReady, "vision model file is not installed", map[string]any{"key": key, "specKey": sp.Key})
		}
	}
	return contract.VisionModelSpec{}, "", diag.NewFault(contract.ErrNotFound, "vision model spec not found", map[string]any{"key": key})
}

type hostTrainingModelsBridge struct{ models *models.Service }

func (b *hostTrainingModelsBridge) ListBaseModels(ctx context.Context) ([]contract.ModelSpec, error) {
	entries, err := b.models.ListModels(ctx, "checkpoints", "", false)
	if err != nil {
		return nil, err
	}
	out := make([]contract.ModelSpec, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.Spec)
	}
	return out, nil
}

type hostObjectInfoBridge struct {
	comfy   *comfyui.Client
	compute *compute.Service
}

func (b *hostObjectInfoBridge) ActiveObjectInfo(ctx context.Context) (map[string]any, error) {
	tgt, err := b.compute.ActiveTarget(ctx)
	if err != nil || strings.TrimSpace(tgt.BaseURL) == "" {
		return nil, err
	}
	return b.comfy.ObjectInfo(ctx, tgt.BaseURL)
}

type hostGenerationAssetBridge struct {
	assets *assets.Service
	blobs  *store.Blobs
}

func (b *hostGenerationAssetBridge) IngestAsset(ctx context.Context, data []byte, filename, originKind string) (string, error) {
	det, err := b.assets.IngestBytes(ctx, data, originKind, filename)
	if err != nil {
		return "", err
	}
	return det.Summary.SHA256, nil
}

func (b *hostGenerationAssetBridge) ReadAsset(_ context.Context, sha256Hex string) ([]byte, error) {
	rc, err := b.blobs.Open(sha256Hex)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rc.Close() }()
	return io.ReadAll(rc)
}
