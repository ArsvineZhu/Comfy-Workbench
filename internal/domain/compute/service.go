package compute

import (
	"comfy-workbench/internal/adapter/colab"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	jobKindColabUp    = "compute.colab.up"
	jobKindColabStage = "compute.colab.stage"
)

type instanceRecord struct {
	id           string
	kind         string
	name         string
	baseURL      string
	stageProfile string
	sessionName  string
	active       bool
	tunnelPort   int
}

// Service manages compute instances, local ComfyUI supervision, Colab sessions, and loopback SSH tunnels.
type Service struct {
	dataDir      string
	db           *store.DB
	work         *work.Engine
	cfg          *config.Handle
	client       *colab.Client
	deps         Deps
	localStartMu sync.Mutex
	tunnelLocksM sync.Mutex
	tunnelLocks  map[string]*sync.Mutex
	mu           sync.Mutex
	shuttingDown bool
	localProc    *colab.LocalComfy
	tunnels      map[string]*colab.Tunnel
}

func New(dataDir string, db *store.DB, workEngine *work.Engine, cfg *config.Handle, client *colab.Client, deps Deps) *Service {
	svc := &Service{
		dataDir:     dataDir,
		db:          db,
		work:        workEngine,
		cfg:         cfg,
		client:      client,
		deps:        deps,
		tunnelLocks: map[string]*sync.Mutex{},
		tunnels:     map[string]*colab.Tunnel{},
	}
	if workEngine != nil {
		workEngine.RegisterJob(work.JobKind{Name: jobKindColabUp, Domain: contract.DomainRemoteSession, Run: svc.runColabUpJob})
		workEngine.RegisterJob(work.JobKind{Name: jobKindColabStage, Domain: contract.DomainRemoteSession, Run: svc.runColabStageJob})
	}
	return svc
}

func (s *Service) sessionTunnelMutex(sessName string) *sync.Mutex {
	s.tunnelLocksM.Lock()
	defer s.tunnelLocksM.Unlock()
	if s.tunnelLocks == nil {
		s.tunnelLocks = map[string]*sync.Mutex{}
	}
	m, ok := s.tunnelLocks[sessName]
	if !ok {
		m = &sync.Mutex{}
		s.tunnelLocks[sessName] = m
	}
	return m
}

func formatTS(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func defaultSystemPython() string {
	if runtime.GOOS == "windows" {
		return "python"
	}
	return "python3"
}

func (s *Service) resolveDefaultPython() string {
	if py := strings.TrimSpace(s.deps.PythonExe); py != "" {
		return py
	}
	if s.client != nil {
		if py := strings.TrimSpace(s.client.Options().PythonPath); py != "" {
			return py
		}
	}
	return defaultSystemPython()
}

func (s *Service) newProber() *colab.Prober {
	compTun := s.cfg.Tuning().Compute
	tun := s.cfg.Tuning().External
	return colab.NewProber(colab.ProberOptions{
		MaxRedirects:   tun.Http.MaxRedirects,
		ProbeTimeout:   compTun.ProbeTimeout,
		ConnectTimeout: tun.Http.ConnectTimeout,
		StderrLimit:    tun.Process.StderrRing << 10,
	})
}

func (s *Service) defaultLocalURL() string {
	loc := s.cfg.Prefs().Compute.Local
	host := strings.TrimSpace(loc.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	return fmt.Sprintf("http://%s:%d", host, loc.Port)
}

func (s *Service) listInstanceRecords(ctx context.Context) ([]instanceRecord, error) {
	var rowsOut []instanceRecord
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(rctx, `SELECT id, kind, name, base_url, active, stage_profile, session_name, tunnel_port FROM compute_instances ORDER BY id ASC`)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var rec instanceRecord
			var activeInt int
			if err := rows.Scan(&rec.id, &rec.kind, &rec.name, &rec.baseURL, &activeInt, &rec.stageProfile, &rec.sessionName, &rec.tunnelPort); err != nil {
				return err
			}
			rec.active = activeInt == 1
			rowsOut = append(rowsOut, rec)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	if len(rowsOut) == 0 {
		rowsOut = []instanceRecord{{
			id:           "local",
			kind:         "local",
			name:         "Local ComfyUI",
			baseURL:      s.defaultLocalURL(),
			active:       s.cfg.Prefs().Compute.Target == "local",
			stageProfile: s.cfg.Prefs().Compute.DefaultStageProfile,
		}}
	}
	return rowsOut, nil
}

// ActiveTargetKind resolves the configured active compute instance kind without probing network endpoints.
func (s *Service) ActiveTargetKind(ctx context.Context) string {
	recs, err := s.listInstanceRecords(ctx)
	if err != nil || len(recs) == 0 {
		return "local"
	}
	for _, rec := range recs {
		if rec.active && rec.kind != "" {
			return rec.kind
		}
	}
	if recs[0].kind != "" {
		return recs[0].kind
	}
	return "local"
}

func (s *Service) Status(ctx context.Context, _ auth.Access) (contract.ComputeStatusOutput, error) {
	recs, err := s.listInstanceRecords(ctx)
	if err != nil {
		return contract.ComputeStatusOutput{}, err
	}
	prober := s.newProber()
	activeID := ""
	views := make([]contract.ComputeInstanceView, 0, len(recs))
	for _, rec := range recs {
		probe := prober.ProbeComfyEndpoint(ctx, rec.baseURL)
		tunState := ""
		if rec.kind == "colab" {
			s.mu.Lock()
			_, hasTun := s.tunnels[rec.sessionName]
			s.mu.Unlock()
			tunState = "disconnected"
			if hasTun {
				tunState = "connected"
			}
		}
		if rec.active {
			activeID = rec.id
		}
		views = append(views, contract.ComputeInstanceView{
			ID:           rec.id,
			Kind:         rec.kind,
			Name:         rec.name,
			BaseURL:      rec.baseURL,
			Active:       rec.active,
			Online:       probe.Online,
			GpuName:      probe.GpuName,
			VramUsedMiB:  probe.VramUsedMiB,
			VramTotalMiB: probe.VramTotalMiB,
			StageProfile: rec.stageProfile,
			TunnelState:  tunState,
		})
	}
	if activeID == "" && len(views) > 0 {
		activeID = views[0].ID
	}
	return contract.ComputeStatusOutput{ActiveID: activeID, Instances: views}, nil
}

func (s *Service) ActiveTarget(ctx context.Context) (contract.ComputeTarget, error) {
	st, err := s.Status(ctx, auth.Access{})
	if err != nil {
		return contract.ComputeTarget{}, err
	}
	for _, inst := range st.Instances {
		if inst.ID == st.ActiveID || inst.Active {
			return contract.ComputeTarget{
				ID:      inst.ID,
				Kind:    inst.Kind,
				Name:    inst.Name,
				BaseURL: inst.BaseURL,
				Online:  inst.Online,
			}, nil
		}
	}
	return contract.ComputeTarget{
		ID:      "local",
		Kind:    "local",
		Name:    "Local ComfyUI",
		BaseURL: s.defaultLocalURL(),
	}, nil
}

func (s *Service) SetActive(ctx context.Context, _ auth.Access, in contract.ComputeSetActiveInput) (contract.ComputeInstanceView, error) {
	id := strings.TrimSpace(in.ID)
	if id == "" {
		return contract.ComputeInstanceView{}, diag.NewFault(contract.ErrValidation, "compute instance id is required", nil)
	}
	kind := strings.TrimSpace(in.Kind)
	if kind == "" {
		switch id {
		case "local", "colab":
			kind = id
		default:
			kind = "external"
		}
	}
	if kind != "local" && kind != "colab" && kind != "external" {
		return contract.ComputeInstanceView{}, diag.NewFault(contract.ErrValidation, "invalid compute instance kind", map[string]any{"kind": kind})
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = id
	}
	baseURL := strings.TrimSpace(in.BaseURL)
	if baseURL == "" && kind == "local" {
		baseURL = s.defaultLocalURL()
	}
	defProfile := s.cfg.Prefs().Compute.DefaultStageProfile
	now := formatTS(time.Now().UTC())
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `UPDATE compute_instances SET active = 0, updated_at = ?`, now); err != nil {
			return err
		}
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO compute_instances (id, kind, name, base_url, active, stage_profile, session_name, tunnel_port, updated_at) VALUES (?, ?, ?, ?, 1, ?, '', 0, ?) ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = CASE WHEN excluded.name != '' THEN excluded.name ELSE compute_instances.name END, base_url = CASE WHEN excluded.base_url != '' THEN excluded.base_url ELSE compute_instances.base_url END, active = 1, updated_at = excluded.updated_at`,
			id, kind, name, baseURL, defProfile, now); err != nil {
			return err
		}
		c.Emit(contract.EventComputeUpdated{ActiveTarget: id, State: "active"}, []string{"compute"}, nil, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.ComputeInstanceView{}, err
	}
	st, err := s.Status(ctx, auth.Access{})
	if err != nil {
		return contract.ComputeInstanceView{}, err
	}
	for _, inst := range st.Instances {
		if inst.ID == id {
			return inst, nil
		}
	}
	return contract.ComputeInstanceView{}, diag.NewFault(contract.ErrNotFound, "compute instance not found after update", map[string]any{"id": id})
}

func (s *Service) Preflight(ctx context.Context, _ auth.Access) (contract.PreflightReport, error) {
	pyPath := s.resolveDefaultPython()
	hostProbe := s.newProber().ProbeHost(ctx, pyPath)
	visionReady := false
	if s.deps.Models != nil {
		if specs, err := s.deps.Models.ListVisionModels(ctx); err == nil && len(specs) > 0 {
			visionReady = true
			for _, sp := range specs {
				if !sp.Installed {
					visionReady = false
					break
				}
			}
		}
	} else if s.dataDir != "" {
		if st, err := os.Stat(filepath.Join(s.dataDir, "vision_models", "pixai-tagger-v1.0", "model_fp16.onnx")); err == nil && !st.IsDir() {
			visionReady = true
		}
	}
	colabAuthed := false
	if s.client != nil {
		if st, err := s.client.AuthStatus(ctx); err == nil {
			colabAuthed = st.Authenticated
		}
	}
	summary := "NEEDS_SETUP"
	if hostProbe.LocalGpuAvailable && hostProbe.PythonReady {
		summary = "READY_LOCAL"
	} else if colabAuthed && hostProbe.PythonReady {
		summary = "READY_CLOUD"
	}
	return contract.PreflightReport{
		LocalGpuAvailable: hostProbe.LocalGpuAvailable,
		DriverRelease:     hostProbe.DriverRelease,
		PythonReady:       hostProbe.PythonReady,
		VisionModelsReady: visionReady,
		ColabAuthed:       colabAuthed,
		SummaryCode:       summary,
	}, nil
}

func (s *Service) LocalStart(ctx context.Context, _ auth.Access, in contract.ComputeLocalStartInput) (contract.ComputeInstanceView, error) {
	s.localStartMu.Lock()
	defer s.localStartMu.Unlock()

	s.mu.Lock()
	if s.shuttingDown {
		s.mu.Unlock()
		return contract.ComputeInstanceView{}, diag.NewFault(contract.ErrCancelled, "compute service is shutting down", nil)
	}
	if s.localProc != nil && s.localProc.Running() {
		baseURL := s.localProc.BaseURL()
		s.mu.Unlock()
		return s.SetActive(ctx, auth.Access{}, contract.ComputeSetActiveInput{
			ID:      "local",
			Kind:    "local",
			Name:    "Local ComfyUI",
			BaseURL: baseURL,
		})
	}
	s.mu.Unlock()

	prefs := s.cfg.Prefs().Compute
	tun := s.cfg.Tuning().External
	workDir := strings.TrimSpace(in.WorkDir)
	if workDir == "" {
		workDir = strings.TrimSpace(s.deps.ComfyRoot)
	}
	pyPath := strings.TrimSpace(in.PythonPath)
	if pyPath == "" {
		pyPath = s.resolveDefaultPython()
	}
	mainPath := strings.TrimSpace(in.MainPath)
	if mainPath == "" {
		if workDir != "" {
			mainPath = filepath.Join(workDir, "main.py")
		} else {
			mainPath = filepath.Join(s.dataDir, "runtime", "ComfyUI", "main.py")
		}
	}
	host := strings.TrimSpace(in.Host)
	if host == "" {
		host = prefs.Local.Host
	}
	port := in.Port
	if port <= 0 {
		port = prefs.Local.Port
	}
	proc, err := colab.StartLocalComfy(context.Background(), colab.LocalComfySpec{
		PythonPath:     pyPath,
		MainPath:       mainPath,
		WorkDir:        workDir,
		Host:           host,
		Port:           port,
		ExtraArgs:      in.ExtraArgs,
		Env:            in.Env,
		CancelGrace:    s.cfg.Tuning().Compute.CancelGrace,
		StartupTimeout: s.cfg.Tuning().Compute.Tunnel.StartupTimeout,
		ProbeTimeout:   s.cfg.Tuning().Compute.ProbeTimeout,
		StderrLimit:    tun.Process.StderrRing << 10,
	})
	if err != nil {
		return contract.ComputeInstanceView{}, err
	}

	s.mu.Lock()
	if s.shuttingDown {
		s.mu.Unlock()
		_ = proc.Stop()
		return contract.ComputeInstanceView{}, diag.NewFault(contract.ErrCancelled, "compute service shut down during local ComfyUI start", nil)
	}
	oldProc := s.localProc
	s.localProc = proc
	s.mu.Unlock()
	if oldProc != nil && oldProc != proc {
		_ = oldProc.Stop()
	}

	return s.SetActive(ctx, auth.Access{}, contract.ComputeSetActiveInput{
		ID:      "local",
		Kind:    "local",
		Name:    "Local ComfyUI",
		BaseURL: proc.BaseURL(),
	})
}

func (s *Service) LocalStop(ctx context.Context, _ auth.Access) (contract.ComputeInstanceView, error) {
	s.mu.Lock()
	proc := s.localProc
	s.localProc = nil
	s.mu.Unlock()
	if proc != nil {
		_ = proc.Stop()
	}
	now := formatTS(time.Now().UTC())
	_ = s.work.Change(ctx, func(c *work.Change) error {
		c.Emit(contract.EventComputeUpdated{ActiveTarget: "local", State: "stopped"}, []string{"compute"}, nil, contract.SensMetadata)
		_, _ = c.Tx().ExecContext(ctx, `UPDATE compute_instances SET updated_at = ? WHERE id = 'local'`, now)
		return nil
	})
	st, err := s.Status(ctx, auth.Access{})
	if err != nil {
		return contract.ComputeInstanceView{}, err
	}
	for _, inst := range st.Instances {
		if inst.ID == "local" {
			return inst, nil
		}
	}
	return contract.ComputeInstanceView{
		ID:      "local",
		Kind:    "local",
		Name:    "Local ComfyUI",
		BaseURL: s.defaultLocalURL(),
	}, nil
}

func (s *Service) Shutdown(_ context.Context) error {
	s.mu.Lock()
	s.shuttingDown = true
	proc := s.localProc
	s.localProc = nil
	tuns := make([]*colab.Tunnel, 0, len(s.tunnels))
	for k, t := range s.tunnels {
		tuns = append(tuns, t)
		delete(s.tunnels, k)
	}
	s.mu.Unlock()
	var errs []error
	if proc != nil {
		errs = append(errs, proc.Stop())
	}
	for _, t := range tuns {
		errs = append(errs, t.Close())
	}
	if s.client != nil {
		errs = append(errs, s.client.Close())
	}
	return errors.Join(errs...)
}
