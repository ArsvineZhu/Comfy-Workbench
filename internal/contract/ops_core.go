package contract

import "time"

// JobModelDownload is the background job kind registered on work.Engine for streaming model downloads.
const JobModelDownload = "models.download"

// CustomTagEntry represents a user-defined or whitelisted tag overlay stored in SQLite.
type CustomTagEntry struct {
	Tag         string    `json:"tag"`
	Category    int       `json:"category"`
	Count       int       `json:"count"`
	Zh          string    `json:"zh,omitempty"`
	Aliases     []string  `json:"aliases,omitempty"`
	Whitelisted bool      `json:"whitelisted"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

// ModelEntry pairs a canonical or custom ModelSpec with its resolved local filesystem state.
type ModelEntry struct {
	Spec      ModelSpec `json:"spec"`
	LocalPath string    `json:"localPath,omitempty"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// ModelDownloadPayload configures a background HTTP model download job.
type ModelDownloadPayload struct {
	ID           string `json:"id"`
	URL          string `json:"url,omitempty"`
	Dest         string `json:"dest,omitempty"`
	SaveAs       string `json:"saveAs,omitempty"`
	ExpectedSHA  string `json:"expectedSha,omitempty"`
	ExpectedSize int64  `json:"expectedSize,omitempty"`
	Force        bool   `json:"force,omitempty"`
}

// ModelDownloadResult reports the verified output of a completed JobModelDownload execution.
type ModelDownloadResult struct {
	ID        string `json:"id"`
	LocalPath string `json:"localPath"`
	SHA256    string `json:"sha256"`
	Bytes     int64  `json:"bytes"`
	Resumed   bool   `json:"resumed"`
}

// AssetTagsView aggregates automatic tags, user tag overrides, and deterministic effective tags.
type AssetTagsView struct {
	SHA256        string          `json:"sha256"`
	AutoTags      []AssetTagScore `json:"autoTags"`
	UserTags      []AssetUserTag  `json:"userTags"`
	EffectiveTags []string        `json:"effectiveTags"`
}

// StudioMediaItem describes an image file inside ComfyUI's input or output media directories.
type StudioMediaItem struct {
	Folder     string         `json:"folder"`
	RelPath    string         `json:"relPath"`
	Name       string         `json:"name"`
	MimeType   string         `json:"mimeType"`
	SizeBytes  int64          `json:"sizeBytes"`
	Width      int            `json:"width"`
	Height     int            `json:"height"`
	SHA256     string         `json:"sha256,omitempty"`
	ModifiedAt time.Time      `json:"modifiedAt"`
	PromptMeta map[string]any `json:"promptMeta,omitempty"`
}

// StudioMediaModels lists locally available checkpoints and LoRA weights discovered in ComfyUI folders.
type StudioMediaModels struct {
	Checkpoints []string `json:"checkpoints"`
	Loras       []string `json:"loras"`
}
