package contract

// Build is injected at link time via -ldflags "-X comfy-workbench/internal/contract.Build=YYYYMMDD.HHMM+<sha7>".
var Build = "dev"

type HostStateKind string

const (
	HostStarting HostStateKind = "starting"
	HostReady    HostStateKind = "ready"
	HostFailed   HostStateKind = "failed"
)

type HostStatus struct {
	Kind             HostStateKind `json:"kind"`
	Build            string        `json:"build"`
	DataDir          string        `json:"dataDir,omitempty"`
	ActiveTarget     string        `json:"activeTarget,omitempty"`
	RunningJobs      int           `json:"runningJobs"`
	OpenProposals    int           `json:"openProposals"`
	PendingApprovals int           `json:"pendingApprovals"`
	PendingLogins    int           `json:"pendingLogins"`
	Error            *APIError     `json:"error,omitempty"`
}

type MediaVariant string

const (
	MediaBlob    MediaVariant = "blob"
	MediaThumb   MediaVariant = "thumb"
	MediaMask    MediaVariant = "mask"
	MediaPreview MediaVariant = "preview"
)

type FileDialogFilter struct {
	DisplayName string `json:"displayName"`
	Pattern     string `json:"pattern"`
}

type FileDialogOpts struct {
	Title    string             `json:"title"`
	Filters  []FileDialogFilter `json:"filters,omitempty"`
	Multiple bool               `json:"multiple"`
}
