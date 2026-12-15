package contract

import (
	"encoding/json"
	"time"
)

type JobID string

type JobStatus string

const (
	JobQueued           JobStatus = "queued"
	JobAwaitingApproval JobStatus = "awaitingApproval"
	JobRunning          JobStatus = "running"
	JobWaitingInput     JobStatus = "waitingInput"
	JobSucceeded        JobStatus = "succeeded"
	JobFailed           JobStatus = "failed"
	JobCancelled        JobStatus = "cancelled"
	JobInterrupted      JobStatus = "interrupted"
)

func (s JobStatus) IsTerminal() bool {
	switch s {
	case JobSucceeded, JobFailed, JobCancelled, JobInterrupted:
		return true
	default:
		return false
	}
}

func (s JobStatus) IsActive() bool {
	return !s.IsTerminal()
}

type ResourceDomain string

const (
	DomainLocalGPU      ResourceDomain = "localGpu"
	DomainRemoteSession ResourceDomain = "remoteSession"
	DomainLocalCPU      ResourceDomain = "localCpu"
	DomainNetwork       ResourceDomain = "network"
)

type InteractivePrompt struct {
	PromptID    string `json:"promptId"`
	Title       string `json:"title"`
	Message     string `json:"message"`
	Secret      bool   `json:"secret"`
	ConfirmOnly bool   `json:"confirmOnly,omitempty"`
	URL         string `json:"url,omitempty"`
}

type JobProgress struct {
	Kind         string   `json:"kind"`  // "run" | "training" | "transfer" | "generic"
	Phase        string   `json:"phase"` // "queued" | "sampling" | "decoding" | "archiving" | "train" | "download"
	Step         int      `json:"step"`
	Total        int      `json:"total"`
	PreviewSHA   string   `json:"previewSha,omitempty"`
	Epoch        *int     `json:"epoch,omitempty"`
	TotalEpochs  *int     `json:"totalEpochs,omitempty"`
	Loss         *float64 `json:"loss,omitempty"`
	LearningRate *float64 `json:"learningRate,omitempty"`
	EtaSeconds   *int     `json:"etaSeconds,omitempty"`
	Message      string   `json:"message,omitempty"`
}

type JobView struct {
	ID            JobID              `json:"id"`
	Kind          string             `json:"kind"`
	Domain        ResourceDomain     `json:"domain"`
	Label         string             `json:"label"`
	Status        JobStatus          `json:"status"`
	CallerID      string             `json:"callerId"`
	TraceID       string             `json:"traceId"`
	Resource      *ResourceRef       `json:"resource,omitempty"`
	Progress      *JobProgress       `json:"progress,omitempty"`
	Result        json.RawMessage    `json:"result,omitempty"`
	Error         *APIError          `json:"error,omitempty"`
	PendingPrompt *InteractivePrompt `json:"pendingPrompt,omitempty"`
	CreatedAt     time.Time          `json:"createdAt"`
	StartedAt     *time.Time         `json:"startedAt,omitempty"`
	FinishedAt    *time.Time         `json:"finishedAt,omitempty"`
	UpdatedAt     time.Time          `json:"updatedAt"`
}

type JobOutputLine struct {
	JobID  JobID     `json:"jobId"`
	Seq    int64     `json:"seq"`
	At     time.Time `json:"at"`
	Stream string    `json:"stream"` // "stdout" | "milestone"
	Line   string    `json:"line"`
}

type ProposalInterceptResult struct {
	Proposal *ProposalNumberRef `json:"proposal,omitempty"`
}

type ProposalNumberRef struct {
	ID     string `json:"id"`
	Number int64  `json:"number"`
}
