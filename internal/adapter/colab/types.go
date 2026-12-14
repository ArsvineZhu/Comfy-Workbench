package colab

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/external"
	"context"
	"time"
)

// Options configures the Python colab_worker process and default SSH proxy command.
type Options struct {
	PythonPath    string
	WorkerArgs    []string
	ProxyPath     string
	ProxyArgs     func(sessionName, sshKeyPath string) []string
	WorkDir       string
	Env           []string
	ShutdownGrace time.Duration
	StderrLimit   int
	RPCTimeout    time.Duration
}

// JobBridge decouples interactive worker notifications from internal/work concrete types.
type JobBridge interface {
	Progress(p contract.JobProgress)
	Output(stream, line string)
	AwaitInput(ctx context.Context, prompt contract.InteractivePrompt) (string, error)
}

func HooksForJob(job JobBridge) *external.WorkerHooks {
	if job == nil {
		return nil
	}
	return &external.WorkerHooks{OnProgress: job.Progress, OnOutput: job.Output, OnPrompt: job.AwaitInput}
}

type AuthStatusResult struct {
	Authenticated   bool   `json:"authenticated"`
	Account         string `json:"account,omitempty"`
	CredentialsPath string `json:"credentialsPath,omitempty"`
	Error           string `json:"error,omitempty"`
}
type AuthStartResult struct {
	FlowID  string `json:"flowId"`
	AuthURL string `json:"authUrl"`
}
type AuthCompleteRequest struct {
	FlowID string `json:"flowId"`
	Code   string `json:"code"`
}
type SessionInfo struct {
	Name      string `json:"name"`
	Endpoint  string `json:"endpoint"`
	Hardware  string `json:"hardware"`
	Shape     string `json:"shape"`
	Variant   string `json:"variant"`
	IsTracked bool   `json:"isTracked"`
}
type ListSessionsRequest struct {
	QueryTimeout float64 `json:"queryTimeout"`
}
type CreateSessionRequest struct {
	Session       string  `json:"session"`
	AssignTimeout float64 `json:"assignTimeout"`
	QueryTimeout  float64 `json:"queryTimeout"`
	GPU           string  `json:"gpu,omitempty"`
	Retries       *int    `json:"retries,omitempty"`
}
type StopSessionRequest struct {
	Session        string  `json:"session,omitempty"`
	Endpoint       string  `json:"endpoint,omitempty"`
	IsTracked      *bool   `json:"isTracked,omitempty"`
	VerifyTimeoutS float64 `json:"verifyTimeoutS"`
	QueryTimeout   float64 `json:"queryTimeout"`
}
type UsageResult struct {
	Balance           float64 `json:"balance"`
	RateHourly        float64 `json:"rateHourly"`
	ActiveAssignments int     `json:"activeAssignments"`
}
type DriveRequest struct {
	Session        string   `json:"session"`
	DriveRoot      string   `json:"driveRoot"`
	QueryTimeout   float64  `json:"queryTimeout"`
	PromptTimeoutS *float64 `json:"promptTimeoutS,omitempty"`
}
type ExecRequest struct {
	Session      string            `json:"session"`
	Script       string            `json:"script"`
	TimeoutS     float64           `json:"timeoutS,omitempty"`
	QueryTimeout *float64          `json:"queryTimeout,omitempty"`
	Env          map[string]string `json:"env,omitempty"`
	MaxRetries   *int              `json:"maxRetries,omitempty"`
	Stream       *bool             `json:"stream,omitempty"`
}
type ExecResult struct {
	ExitCode int    `json:"exitCode"`
	Output   string `json:"output"`
}
type UploadChunkedRequest struct {
	Session         string   `json:"session"`
	LocalPath       string   `json:"localPath"`
	RemoteTmpPath   string   `json:"remoteTmpPath"`
	PartPrefix      string   `json:"partPrefix"`
	UploadPartBytes int64    `json:"uploadPartBytes"`
	UploadTimeoutS  *float64 `json:"uploadTimeoutS,omitempty"`
	ExistingParts   any      `json:"existingParts,omitempty"`
	SshKeyPath      string   `json:"sshKeyPath,omitempty"`
}
type UploadChunkedResult struct {
	PartPaths       []string `json:"partPaths"`
	UsedSshFallback bool     `json:"usedSshFallback"`
}
type KernelInfo struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	ExecutionState string `json:"executionState"`
}
type StartBgKernelRequest struct {
	Session       string            `json:"session"`
	Code          string            `json:"code"`
	ReadyMarker   string            `json:"readyMarker"`
	Env           map[string]string `json:"env,omitempty"`
	ReadyTimeoutS float64           `json:"readyTimeoutS"`
}
type StartBgKernelResult struct {
	KernelID string `json:"kernelId"`
	Output   string `json:"output"`
}
type VisionBatchItem struct {
	ID        string `json:"id"`
	ImagePath string `json:"imagePath"`
}
type VisionBatchRequest struct {
	Session          string            `json:"session,omitempty"`
	Items            []VisionBatchItem `json:"items"`
	ModelSpecs       map[string][]any  `json:"modelSpecs"`
	RawThreshold     float64           `json:"rawThreshold"`
	GeneralThreshold float64           `json:"generalThreshold"`
	QueryTimeout     float64           `json:"queryTimeout"`
	ExecTimeoutS     *float64          `json:"execTimeoutS,omitempty"`
	InputSide        *int              `json:"inputSide,omitempty"`
	NumClasses       *int              `json:"numClasses,omitempty"`
	U2NetInputSide   *int              `json:"u2netInputSide,omitempty"`
	WithPalette      bool              `json:"withPalette"`
	Threshold        *float64          `json:"threshold,omitempty"`
	ColorCount       *int              `json:"colorCount,omitempty"`
	UseSubjectMask   *bool             `json:"useSubjectMask,omitempty"`
	OutputMaskDir    string            `json:"outputMaskDir,omitempty"`
}
type VisionBatchResult struct {
	Session string                    `json:"session"`
	Results map[string]map[string]any `json:"results"`
}
type ClearSSHRequest struct {
	Session      string  `json:"session"`
	QueryTimeout float64 `json:"queryTimeout"`
}
