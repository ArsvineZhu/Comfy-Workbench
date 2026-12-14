package compute

import (
	"comfy-workbench/internal/adapter/colab"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func (s *Service) ColabAuthStart(ctx context.Context, _ auth.Access) (contract.ComputeColabAuthStartOutput, error) {
	if s.client == nil {
		return contract.ComputeColabAuthStartOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	res, err := s.client.AuthStart(ctx)
	if err != nil {
		return contract.ComputeColabAuthStartOutput{}, err
	}
	return contract.ComputeColabAuthStartOutput{FlowID: res.FlowID, AuthURL: res.AuthURL}, nil
}

func (s *Service) ColabAuthComplete(ctx context.Context, _ auth.Access, in contract.ComputeColabAuthCompleteInput) (contract.RemoteSessionState, error) {
	if s.client == nil {
		return contract.RemoteSessionState{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	if err := s.client.AuthComplete(ctx, in.FlowID, in.Code); err != nil {
		return contract.RemoteSessionState{}, err
	}
	return s.ColabSessionState(ctx, "")
}

func (s *Service) CreateSSHKey(_ context.Context, _ auth.Access, in contract.ComputeSshKeyInput) (contract.ComputeSshKeyView, error) {
	keyName := strings.TrimSpace(in.KeyName)
	if keyName == "" {
		keyName = "colab_ed25519"
	}
	if keyName == "." || keyName == ".." || strings.Contains(keyName, "..") || strings.ContainsAny(keyName, `/\:`) {
		return contract.ComputeSshKeyView{}, diag.NewFault(contract.ErrValidation, "keyName must not contain path separators or traversal tokens", nil)
	}
	privPath := filepath.Join(s.dataDir, "ssh", keyName)
	pubPath := privPath + ".pub"
	if !in.Overwrite {
		if privRaw, err := os.ReadFile(privPath); err == nil && len(privRaw) > 0 {
			pubRaw, _ := os.ReadFile(pubPath)
			return contract.ComputeSshKeyView{PrivateKeyPath: privPath, PublicKeyPath: pubPath, AuthorizedKey: strings.TrimSpace(string(pubRaw))}, nil
		}
	}
	kp, err := colab.GenerateEd25519KeyPair("comfy-workbench")
	if err != nil {
		return contract.ComputeSshKeyView{}, err
	}
	if err := store.CommitBytes(privPath, kp.PrivatePEM); err != nil {
		return contract.ComputeSshKeyView{}, diag.Wrap(err, contract.ErrDataDirUnusable, "failed to persist ssh private key", nil)
	}
	if err := store.CommitBytes(pubPath, kp.AuthorizedKey); err != nil {
		return contract.ComputeSshKeyView{}, diag.Wrap(err, contract.ErrDataDirUnusable, "failed to persist ssh public key", nil)
	}
	return contract.ComputeSshKeyView{PrivateKeyPath: privPath, PublicKeyPath: pubPath, AuthorizedKey: strings.TrimSpace(string(kp.AuthorizedKey)), Fingerprint: kp.Fingerprint}, nil
}

func (s *Service) ColabUp(ctx context.Context, access auth.Access, in contract.ComputeColabUpInput) (contract.JobView, error) {
	jobID, err := s.work.Enqueue(ctx, nil, work.EnqueueReq{Kind: jobKindColabUp, Label: "compute.colab.up", CallerID: access.CallerID(), Payload: in})
	if err != nil {
		return contract.JobView{}, err
	}
	return s.work.View(ctx, jobID)
}

func (s *Service) runColabUpJob(ctx context.Context, job *work.Job) (any, error) {
	if s.client == nil {
		return nil, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	var in contract.ComputeColabUpInput
	if err := job.Payload(&in); err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid compute.colab.up payload", nil)
	}
	prefs := s.cfg.Prefs().Compute
	gpu := strings.TrimSpace(in.GPU)
	if gpu == "" {
		gpu = prefs.DefaultGpu
	}
	sessName := strings.TrimSpace(in.SessionName)
	if sessName == "" {
		sessName = "comfy-" + strings.ToLower(gpu)
	}
	profile := strings.TrimSpace(in.StageProfile)
	if profile == "" {
		profile = prefs.DefaultStageProfile
	}
	hooks, retries := colab.HooksForJob(job), prefs.Colab.GpuRetryAttempts
	sess, err := s.client.CreateSession(ctx, colab.CreateSessionRequest{Session: sessName, AssignTimeout: prefs.Colab.AssignTimeout.Seconds(), QueryTimeout: prefs.Colab.QueryTimeout.Seconds(), GPU: gpu, Retries: &retries}, hooks)
	if err != nil {
		return nil, err
	}
	if in.MountDrive {
		if _, err := s.client.DriveMount(ctx, colab.DriveRequest{Session: sess.Name, DriveRoot: s.cfg.Prefs().Lora.Cloud.DriveRoot, QueryTimeout: prefs.Colab.QueryTimeout.Seconds()}, hooks); err != nil {
			return nil, err
		}
	}
	if profile != "" && profile != "none" {
		if err := s.execStageProfile(ctx, sess.Name, profile, prefs.DefaultStageDriveLoras, job); err != nil {
			return nil, err
		}
	}
	var tunnelPort int
	var baseURL string
	if in.OpenTunnel {
		remPort := in.RemotePort
		if remPort <= 0 {
			remPort = prefs.Local.Port
		}
		tunView, tunErr := s.ColabTunnel(ctx, auth.Access{}, contract.ComputeColabTunnelInput{SessionName: sess.Name, LocalPort: in.LocalPort, RemoteAddr: fmt.Sprintf("127.0.0.1:%d", remPort)})
		if tunErr != nil {
			return nil, tunErr
		}
		tunnelPort, baseURL = tunView.LocalPort, tunView.BaseURL
	}
	now := formatTS(time.Now().UTC())
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `UPDATE compute_instances SET active = 0, updated_at = ?`, now); err != nil {
			return err
		}
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO compute_instances (id, kind, name, base_url, active, stage_profile, session_name, tunnel_port, updated_at) VALUES ('colab', 'colab', ?, ?, 1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, base_url = excluded.base_url, active = 1, stage_profile = excluded.stage_profile, session_name = excluded.session_name, tunnel_port = excluded.tunnel_port, updated_at = excluded.updated_at`,
			"Colab ("+sess.Hardware+")", baseURL, profile, sess.Name, tunnelPort, now); err != nil {
			return err
		}
		c.Emit(contract.EventComputeUpdated{ActiveTarget: "colab", State: "online"}, []string{"compute"}, nil, contract.SensMetadata)
		return nil
	}); err != nil {
		return nil, err
	}
	return map[string]any{"sessionName": sess.Name, "hardware": sess.Hardware, "baseUrl": baseURL, "tunnelPort": tunnelPort}, nil
}

func (s *Service) ColabStage(ctx context.Context, access auth.Access, in contract.ComputeColabStageInput) (contract.JobView, error) {
	jobID, err := s.work.Enqueue(ctx, nil, work.EnqueueReq{Kind: jobKindColabStage, Label: "compute.colab.stage", CallerID: access.CallerID(), Payload: in})
	if err != nil {
		return contract.JobView{}, err
	}
	return s.work.View(ctx, jobID)
}

func (s *Service) runColabStageJob(ctx context.Context, job *work.Job) (any, error) {
	var in contract.ComputeColabStageInput
	if err := job.Payload(&in); err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid compute.colab.stage payload", nil)
	}
	sessName, err := s.resolveSessionName(ctx, in.SessionName)
	if err != nil {
		return nil, err
	}
	profile := strings.TrimSpace(in.StageProfile)
	if profile == "" {
		profile = s.cfg.Prefs().Compute.DefaultStageProfile
	}
	if err := s.execStageProfile(ctx, sessName, profile, in.IncludeDriveLoR, job); err != nil {
		return nil, err
	}
	now := formatTS(time.Now().UTC())
	_ = s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `UPDATE compute_instances SET stage_profile = ?, updated_at = ? WHERE session_name = ? OR id = 'colab'`, profile, now, sessName)
		return err
	})
	return map[string]any{"sessionName": sessName, "stageProfile": profile}, nil
}

func (s *Service) execStageProfile(ctx context.Context, sessionName, profile string, includeDriveLoras bool, job *work.Job) error {
	var models []contract.ModelSpec
	if s.deps.Models != nil {
		if view, err := s.deps.Models.ResolveStageProfile(ctx, profile); err == nil {
			models = view.Models
		}
	}
	payload, err := json.Marshal(stageScriptPayload{Profile: profile, IncludeDriveLoras: includeDriveLoras, Models: models, DriveRoot: s.cfg.Prefs().Lora.Cloud.DriveRoot})
	if err != nil {
		return err
	}
	qTimeout, stream := s.cfg.Prefs().Compute.Colab.QueryTimeout.Seconds(), true
	res, err := s.client.Exec(ctx, colab.ExecRequest{Session: sessionName, Script: "STAGE_MODELS_JSON=" + string(payload), QueryTimeout: &qTimeout, Stream: &stream}, colab.HooksForJob(job))
	if err != nil {
		return err
	}
	if res.ExitCode != 0 {
		return diag.NewFault(contract.ErrUpstream, "remote model staging failed", map[string]any{"exitCode": res.ExitCode, "output": res.Output})
	}
	return nil
}

func (s *Service) ColabTunnel(ctx context.Context, _ auth.Access, in contract.ComputeColabTunnelInput) (contract.ComputeColabTunnelView, error) {
	if s.client == nil {
		return contract.ComputeColabTunnelView{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	sessName, err := s.resolveSessionName(ctx, in.SessionName)
	if err != nil {
		return contract.ComputeColabTunnelView{}, err
	}
	keyPath := strings.TrimSpace(in.SshKeyPath)
	var privPEM []byte
	if keyPath != "" {
		if hasParentTraversal(keyPath) {
			return contract.ComputeColabTunnelView{}, diag.NewFault(contract.ErrValidation, "sshKeyPath must not contain parent traversal segments", map[string]any{"sshKeyPath": keyPath})
		}
		if privPEM, err = os.ReadFile(keyPath); err != nil {
			return contract.ComputeColabTunnelView{}, diag.Wrap(err, contract.ErrNotFound, "ssh private key file not found", map[string]any{"sshKeyPath": keyPath})
		}
	} else {
		kv, kErr := s.CreateSSHKey(ctx, auth.Access{}, contract.ComputeSshKeyInput{Overwrite: false})
		if kErr != nil {
			return contract.ComputeColabTunnelView{}, kErr
		}
		keyPath = kv.PrivateKeyPath
		if privPEM, err = os.ReadFile(keyPath); err != nil {
			return contract.ComputeColabTunnelView{}, err
		}
	}
	if pubRaw, _ := os.ReadFile(keyPath + ".pub"); len(pubRaw) > 0 {
		qTimeout, stream := s.cfg.Prefs().Compute.Colab.QueryTimeout.Seconds(), false
		_, _ = s.client.Exec(ctx, colab.ExecRequest{
			Session:      sessName,
			Script:       "mkdir -p ~/.ssh && chmod 700 ~/.ssh && printf '%s\\n' " + shellQuote(strings.TrimSpace(string(pubRaw))) + " >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys",
			QueryTimeout: &qTimeout,
			Stream:       &stream,
		}, nil)
	}
	prefs, tun := s.cfg.Prefs().Compute, s.cfg.Tuning().External
	remoteAddr := strings.TrimSpace(in.RemoteAddr)
	if remoteAddr == "" {
		remoteAddr = fmt.Sprintf("127.0.0.1:%d", prefs.Local.Port)
	}
	cOpts := s.client.Options()
	s.mu.Lock()
	prev := s.tunnels[sessName]
	delete(s.tunnels, sessName)
	s.mu.Unlock()
	if prev != nil {
		_ = prev.Close()
	}
	tunnel, err := colab.OpenTunnel(context.Background(), colab.TunnelConfig{
		SessionName: sessName, LocalPort: in.LocalPort, RemoteAddr: remoteAddr, PrivateKeyPEM: privPEM,
		ProxyPath: cOpts.ProxyPath, ProxyArgs: cOpts.ProxyArgs(sessName, keyPath), ProxyEnv: cOpts.Env,
		WorkDir: cOpts.WorkDir, StartupTimeout: prefs.Tunnel.StartupTimeout, CancelGrace: prefs.CancelGrace,
		StderrLimit: tun.Process.StderrRing << 10, Max429Recoveries: prefs.Tunnel.Max429Recoveries,
		On429Clear: func(cctx context.Context) (int, error) {
			return s.client.ClearSSHSessions(cctx, sessName, prefs.Colab.QueryTimeout.Seconds())
		},
	})
	if err != nil {
		return contract.ComputeColabTunnelView{}, err
	}
	s.mu.Lock()
	s.tunnels[sessName] = tunnel
	s.mu.Unlock()
	now := formatTS(time.Now().UTC())
	_ = s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO compute_instances (id, kind, name, base_url, active, stage_profile, session_name, tunnel_port, updated_at) VALUES ('colab', 'colab', 'Colab', ?, 1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET base_url = excluded.base_url, session_name = excluded.session_name, tunnel_port = excluded.tunnel_port, updated_at = excluded.updated_at`,
			tunnel.BaseURL(), prefs.DefaultStageProfile, sessName, tunnel.LocalPort(), now); err != nil {
			return err
		}
		c.Emit(contract.EventComputeUpdated{ActiveTarget: "colab", State: "tunneled"}, []string{"compute"}, nil, contract.SensMetadata)
		return nil
	})
	return contract.ComputeColabTunnelView{SessionName: sessName, LocalPort: tunnel.LocalPort(), BaseURL: tunnel.BaseURL(), State: "connected", Recoveries: tunnel.Recoveries()}, nil
}

func (s *Service) ColabShare(ctx context.Context, _ auth.Access, in contract.ComputeColabShareInput) (contract.RemoteExecOutput, error) {
	if strings.TrimSpace(in.ShareURL) == "" {
		return contract.RemoteExecOutput{}, diag.NewFault(contract.ErrValidation, "shareUrl is required", nil)
	}
	sessName, err := s.resolveSessionName(ctx, in.SessionName)
	if err != nil {
		return contract.RemoteExecOutput{}, err
	}
	return s.ExecRemote(ctx, contract.RemoteExecRequest{SessionName: sessName, Script: "SYNC_SHARE_URL=" + shellQuote(strings.TrimSpace(in.ShareURL))}, nil)
}

func (s *Service) ColabStop(ctx context.Context, _ auth.Access, in contract.ComputeColabStopInput) (contract.ComputeStatusOutput, error) {
	if s.client == nil {
		return contract.ComputeStatusOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	sessName, err := s.resolveSessionName(ctx, in.SessionName)
	if err != nil {
		return contract.ComputeStatusOutput{}, err
	}
	s.mu.Lock()
	tun := s.tunnels[sessName]
	delete(s.tunnels, sessName)
	s.mu.Unlock()
	if tun != nil {
		_ = tun.Close()
	}
	qTimeout, tracked := s.cfg.Prefs().Compute.Colab.QueryTimeout.Seconds(), true
	if _, err := s.client.StopSession(ctx, colab.StopSessionRequest{Session: sessName, IsTracked: &tracked, VerifyTimeoutS: qTimeout, QueryTimeout: qTimeout}); err != nil {
		return contract.ComputeStatusOutput{}, err
	}
	now := formatTS(time.Now().UTC())
	_ = s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `UPDATE compute_instances SET active = 0, base_url = '', tunnel_port = 0, session_name = '', updated_at = ? WHERE id = 'colab' OR session_name = ?`, now, sessName); err != nil {
			return err
		}
		c.Emit(contract.EventComputeUpdated{ActiveTarget: "local", State: "stopped"}, []string{"compute"}, nil, contract.SensMetadata)
		return nil
	})
	return s.Status(ctx, auth.Access{})
}

func (s *Service) resolveSessionName(ctx context.Context, explicit string) (string, error) {
	if strings.TrimSpace(explicit) != "" {
		return strings.TrimSpace(explicit), nil
	}
	recs, _ := s.listInstanceRecords(ctx)
	for _, r := range recs {
		if r.kind == "colab" && r.sessionName != "" {
			return r.sessionName, nil
		}
	}
	if s.client != nil {
		if list, err := s.client.ListSessions(ctx, s.cfg.Prefs().Compute.Colab.QueryTimeout.Seconds()); err == nil && len(list) > 0 {
			return list[0].Name, nil
		}
	}
	return "", diag.NewFault(contract.ErrNotFound, "no active colab session found", nil)
}

func (s *Service) ColabSessionState(ctx context.Context, preferredSession string) (contract.RemoteSessionState, error) {
	if s.client == nil {
		return contract.RemoteSessionState{}, nil
	}
	authSt, err := s.client.AuthStatus(ctx)
	if err != nil {
		return contract.RemoteSessionState{}, err
	}
	out := contract.RemoteSessionState{Authenticated: authSt.Authenticated, Account: authSt.Account}
	if !authSt.Authenticated {
		return out, nil
	}
	qTimeout := s.cfg.Prefs().Compute.Colab.QueryTimeout.Seconds()
	if sessions, listErr := s.client.ListSessions(ctx, qTimeout); listErr == nil && len(sessions) > 0 {
		chosen := sessions[0]
		for _, item := range sessions {
			if preferredSession != "" && item.Name == preferredSession {
				chosen = item
				break
			}
		}
		out.SessionAvailable, out.SessionName, out.Hardware = true, chosen.Name, chosen.Hardware
		if mounted, dErr := s.client.DriveCheck(ctx, chosen.Name, s.cfg.Prefs().Lora.Cloud.DriveRoot, qTimeout); dErr == nil {
			out.DriveMounted = mounted
		}
		s.mu.Lock()
		if tun, ok := s.tunnels[chosen.Name]; ok {
			out.TunnelPort = tun.LocalPort()
		}
		s.mu.Unlock()
	}
	return out, nil
}

func (s *Service) ExecRemote(ctx context.Context, req contract.RemoteExecRequest, job *work.Job) (contract.RemoteExecOutput, error) {
	if s.client == nil {
		return contract.RemoteExecOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	sessName, err := s.resolveSessionName(ctx, req.SessionName)
	if err != nil {
		return contract.RemoteExecOutput{}, err
	}
	qTimeout, stream := s.cfg.Prefs().Compute.Colab.QueryTimeout.Seconds(), req.Stream
	var jb colab.JobBridge
	if job != nil {
		jb = job
	}
	res, err := s.client.Exec(ctx, colab.ExecRequest{Session: sessName, Script: req.Script, TimeoutS: req.TimeoutSeconds, QueryTimeout: &qTimeout, Env: req.Env, Stream: &stream}, colab.HooksForJob(jb))
	if err != nil {
		return contract.RemoteExecOutput{}, err
	}
	return contract.RemoteExecOutput{ExitCode: res.ExitCode, Output: res.Output}, nil
}

func (s *Service) UploadChunked(ctx context.Context, req contract.RemoteChunkUploadRequest, job *work.Job) (contract.RemoteChunkUploadOutput, error) {
	if s.client == nil {
		return contract.RemoteChunkUploadOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	sessName, err := s.resolveSessionName(ctx, req.SessionName)
	if err != nil {
		return contract.RemoteChunkUploadOutput{}, err
	}
	var jb colab.JobBridge
	if job != nil {
		jb = job
	}
	res, err := s.client.UploadChunked(ctx, colab.UploadChunkedRequest{Session: sessName, LocalPath: req.LocalPath, RemoteTmpPath: req.RemoteTmpPath, PartPrefix: req.PartPrefix, UploadPartBytes: s.cfg.Prefs().Compute.Colab.UploadPartBytes, ExistingParts: req.ExistingParts, SshKeyPath: req.SshKeyPath}, colab.HooksForJob(jb))
	if err != nil {
		return contract.RemoteChunkUploadOutput{}, err
	}
	return contract.RemoteChunkUploadOutput{PartPaths: res.PartPaths, UsedSshFallback: res.UsedSshFallback}, nil
}

func (s *Service) RunCloudVisionBatch(ctx context.Context, req contract.CloudVisionBatchRequest, job *work.Job) (contract.CloudVisionBatchOutput, error) {
	if s.client == nil {
		return contract.CloudVisionBatchOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	items := make([]colab.VisionBatchItem, 0, len(req.Items))
	for _, it := range req.Items {
		items = append(items, colab.VisionBatchItem{ID: it.ID, ImagePath: it.ImagePath})
	}
	specs := make(map[string][]any, len(req.ModelSpecs))
	for k, triple := range req.ModelSpecs {
		var row []any
		for _, sVal := range triple {
			if sVal == "" {
				row = append(row, nil)
			} else {
				row = append(row, sVal)
			}
		}
		specs[k] = row
	}
	vReq := colab.VisionBatchRequest{
		Session: req.SessionName, Items: items, ModelSpecs: specs,
		RawThreshold: req.RawThreshold, GeneralThreshold: req.GeneralThreshold,
		QueryTimeout: s.cfg.Prefs().Compute.Colab.QueryTimeout.Seconds(),
		WithPalette:  req.WithPalette, OutputMaskDir: req.OutputMaskDir,
	}
	if req.InputSide > 0 {
		v := req.InputSide
		vReq.InputSide = &v
	}
	if req.NumClasses > 0 {
		v := req.NumClasses
		vReq.NumClasses = &v
	}
	if req.U2NetInputSide > 0 {
		v := req.U2NetInputSide
		vReq.U2NetInputSide = &v
	}
	if req.WithPalette {
		th, cc := req.MaskThreshold, req.ColorCount
		vReq.Threshold, vReq.ColorCount = &th, &cc
	}
	var jb colab.JobBridge
	if job != nil {
		jb = job
	}
	res, err := s.client.VisionBatch(ctx, vReq, colab.HooksForJob(jb))
	if err != nil {
		return contract.CloudVisionBatchOutput{}, err
	}
	out := contract.CloudVisionBatchOutput{SessionName: res.Session, Results: map[string]contract.CloudVisionItemResult{}}
	for id, rawMap := range res.Results {
		var item contract.CloudVisionItemResult
		if b, mErr := json.Marshal(rawMap); mErr == nil {
			_ = json.Unmarshal(b, &item)
		}
		out.Results[id] = item
	}
	return out, nil
}

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\"'\"'") + "'" }
