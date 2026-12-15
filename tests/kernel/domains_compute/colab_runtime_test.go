package domains_compute_test

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/domain/compute"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestTypedColabStageShareFetchAndLocalComfyDefaults(t *testing.T) {
	st := newIntegratedStack(t, DefaultVWOpts(), "127.0.0.1:9")
	defer st.cleanup()
	ctx := context.Background()

	upJob, err := st.computeSvc.ColabUp(ctx, auth.Access{}, contract.ComputeColabUpInput{
		SessionName:  "stage-l4",
		GPU:          "L4",
		StageProfile: "wai",
	})
	mustOKf(t, err, "ColabUp with stageProfile=wai: %v", err)
	waitJobStatus(t, st.eng, upJob.ID, contract.JobSucceeded)

	stageJob, err := st.computeSvc.ColabStage(ctx, auth.Access{}, contract.ComputeColabStageInput{
		SessionName:     "stage-l4",
		StageProfile:    "noobai",
		IncludeDriveLoR: true,
	})
	mustOKf(t, err, "ColabStage: %v", err)
	waitJobStatus(t, st.eng, stageJob.ID, contract.JobSucceeded)

	shareOut, err := st.computeSvc.ColabShare(ctx, auth.Access{}, contract.ComputeColabShareInput{
		SessionName: "stage-l4",
		ShareURL:    "https://drive.google.com/file/d/1ShareAssetTest/view",
	})
	failIf(t, err != nil || shareOut.ExitCode != 0 || !strings.Contains(shareOut.Output, "SHARE_SYNC_OK"), "ColabShare failed: %+v err=%v", shareOut, err)

	_, err = st.trainSvc.CreateProject(ctx, auth.Access{}, contract.LoraCreateProjectInput{
		Name:           "fetch_proj",
		Preset:         "lora",
		BaseModel:      "waiIllustriousSDXL_v170.safetensors",
		PredictionType: "eps",
	})
	mustOKf(t, err, "CreateProject: %v", err)

	fetchOut, err := st.trainSvc.FetchColabModels(ctx, auth.Access{}, contract.LoraColabFetchModelsInput{
		ProjectName: "fetch_proj",
		SessionName: "stage-l4",
	})
	failIf(t, err != nil || fetchOut.ExitCode != 0 || !strings.Contains(fetchOut.Output, "ALL_ASSETS_READY"), "FetchColabModels failed: %+v err=%v", fetchOut, err)

	stateRaw, err := os.ReadFile(filepath.Join(st.simDir, "state.json"))
	mustOKf(t, err, "read sim state.json: %v", err)
	var simState struct {
		LastScript     string           `json:"lastScript"`
		StagedProfiles []map[string]any `json:"stagedProfiles"`
		SharedURLs     []string         `json:"sharedUrls"`
		FetchedModels  []map[string]any `json:"fetchedModels"`
	}
	mustDoFmt(t, json.Unmarshal(stateRaw, &simState), "unmarshal sim state: %v")
	failIf(t, len(simState.StagedProfiles) < 2, "expected >=2 typed colab.stage_models calls, got %+v", simState.StagedProfiles)
	failIf(t, len(simState.SharedURLs) != 1 || simState.SharedURLs[0] != "https://drive.google.com/file/d/1ShareAssetTest/view", "expected typed colab.sync_share_url call, got %+v", simState.SharedURLs)
	failIf(t, len(simState.FetchedModels) != 1, "expected typed colab.lora.fetch_models call, got %+v", simState.FetchedModels)
	failIf(t, strings.Contains(simState.LastScript, "_JSON=") || strings.Contains(simState.LastScript, "SYNC_SHARE_URL="), "expected zero fake env-var stubs in colab.exec, got %q", simState.LastScript)

	comfyStatsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/system_stats" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"devices":[{"name":"NVIDIA RTX 4090","type":"cuda","vram_total":25769803776,"vram_free":21474836480}]}`)
			return
		}
		http.NotFound(w, r)
	}))
	defer comfyStatsSrv.Close()
	parsedStats, err := url.Parse(comfyStatsSrv.URL)
	mustOK(t, err, err)
	_, statsPortStr, _ := net.SplitHostPort(parsedStats.Host)
	statsPort, _ := strconv.Atoi(statsPortStr)

	fakeComfyRoot := t.TempDir()
	srcSim, err := os.ReadFile(filepath.Join(st.repoRoot, "tests", "sim", "fake_local_comfy.py"))
	mustOK(t, err, err)
	mustDo(t, os.WriteFile(filepath.Join(fakeComfyRoot, "main.py"), srcSim, 0o755))

	freeLn, err := net.Listen("tcp", "127.0.0.1:0")
	mustOK(t, err, err)
	localPort := freeLn.Addr().(*net.TCPAddr).Port
	_ = freeLn.Close()

	defaultedSvc := compute.New(st.dir, st.db, st.eng, st.cfg, nil, compute.Deps{
		ComfyRoot: fakeComfyRoot,
		PythonExe: resolveTestPython(t),
	})
	defer func() { _ = defaultedSvc.Shutdown(ctx) }()

	_, err = defaultedSvc.LocalStart(ctx, auth.Access{}, contract.ComputeLocalStartInput{
		Port: localPort,
		Env:  append(os.Environ(), fmt.Sprintf("E2E_MOCK_COMFY_PORT=%d", statsPort)),
	})
	mustOKf(t, err, "LocalStart with omitted PythonPath/MainPath/WorkDir failed: %v", err)

	deadline := time.Now().Add(5 * time.Second)
	var online bool
	for time.Now().Before(deadline) {
		tgt, _ := defaultedSvc.ActiveTarget(ctx)
		if tgt.ID == "local" && tgt.Online {
			online = true
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	failIf(t, !online, "expected LocalStart with compute.Deps{ComfyRoot, PythonExe} defaults to bring local ComfyUI online")
	_, err = defaultedSvc.LocalStop(ctx, auth.Access{})
	mustOKf(t, err, "LocalStop: %v", err)
}
