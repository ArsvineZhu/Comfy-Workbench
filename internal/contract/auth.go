package contract

import "time"

type ResourceKind string

const (
	ResCollection  ResourceKind = "collection"
	ResRun         ResourceKind = "run"
	ResLoraProject ResourceKind = "loraProject"
	ResAsset       ResourceKind = "asset"
	ResDictionary  ResourceKind = "dictionary"
	ResModel       ResourceKind = "model"
)

type ResourceRef struct {
	Kind ResourceKind `json:"kind"`
	ID   string       `json:"id"`
}

type PermissionArea string

const (
	AreaStudio   PermissionArea = "studio"
	AreaRuns     PermissionArea = "runs"
	AreaAssets   PermissionArea = "assets"
	AreaLora     PermissionArea = "lora"
	AreaCompute  PermissionArea = "compute"
	AreaModels   PermissionArea = "models"
	AreaSettings PermissionArea = "settings"
)

var AllPermissionAreas = []PermissionArea{
	AreaStudio,
	AreaRuns,
	AreaAssets,
	AreaLora,
	AreaCompute,
	AreaModels,
	AreaSettings,
}

type PermissionLevel string

const (
	PermNone  PermissionLevel = "none"
	PermRead  PermissionLevel = "read"
	PermWrite PermissionLevel = "write"
)

func (l PermissionLevel) Rank() int {
	switch l {
	case PermWrite:
		return 2
	case PermRead:
		return 1
	default:
		return 0
	}
}

type ImageLevel string

const (
	ImgNone         ImageLevel = "none"
	ImgMetadataOnly ImageLevel = "metadataOnly"
	ImgSafeImages   ImageLevel = "safeImages"
	ImgAllImages    ImageLevel = "allImages"
)

func (l ImageLevel) Rank() int {
	switch l {
	case ImgAllImages:
		return 3
	case ImgSafeImages:
		return 2
	case ImgMetadataOnly:
		return 1
	default:
		return 0
	}
}

type ResourceScope string

const (
	ScopeMetadataOnly ResourceScope = "metadataOnly"
	ScopeAll          ResourceScope = "all"
	ScopeSelected     ResourceScope = "selected"
)

type GrantSpec struct {
	OwnerLevel  bool                               `json:"ownerLevel"`
	Scope       ResourceScope                      `json:"scope"`
	Permissions map[PermissionArea]PermissionLevel `json:"permissions"`
	Images      ImageLevel                         `json:"images"`
	Resources   []ResourceRef                      `json:"resources,omitempty"`
}

type CallerView struct {
	Kind        string                             `json:"kind"` // "owner" | "token" | "anonymous"
	TokenID     string                             `json:"tokenId,omitempty"`
	Name        string                             `json:"name,omitempty"`
	OwnerLevel  bool                               `json:"ownerLevel"`
	Scope       ResourceScope                      `json:"scope,omitempty"`
	Permissions map[PermissionArea]PermissionLevel `json:"permissions,omitempty"`
	Images      ImageLevel                         `json:"images,omitempty"`
	ExpiresAt   *time.Time                         `json:"expiresAt,omitempty"`
}

type TokenView struct {
	ID          string                             `json:"id"`
	Name        string                             `json:"name"`
	Note        string                             `json:"note"`
	OwnerLevel  bool                               `json:"ownerLevel"`
	Scope       ResourceScope                      `json:"scope"`
	Permissions map[PermissionArea]PermissionLevel `json:"permissions"`
	Images      ImageLevel                         `json:"images"`
	Resources   []ResourceRef                      `json:"resources"`
	CreatedAt   time.Time                          `json:"createdAt"`
	ExpiresAt   time.Time                          `json:"expiresAt"`
	LastUsedAt  *time.Time                         `json:"lastUsedAt,omitempty"`
	RevokedAt   *time.Time                         `json:"revokedAt,omitempty"`
}

type MintedTokenView struct {
	Token     TokenView `json:"token"`
	Plaintext string    `json:"plaintext"`
}

type LoginStartOutput struct {
	RequestID string    `json:"requestId"`
	UserCode  string    `json:"userCode"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type LoginPollState string

const (
	LoginPending  LoginPollState = "pending"
	LoginApproved LoginPollState = "approved"
	LoginDenied   LoginPollState = "denied"
	LoginExpired  LoginPollState = "expired"
)

type LoginPollOutput struct {
	State     LoginPollState `json:"state"`
	Plaintext string         `json:"plaintext,omitempty"`
	TokenID   string         `json:"tokenId,omitempty"`
}

type PendingLoginRequest struct {
	RequestID      string    `json:"requestId"`
	UserCode       string    `json:"userCode"`
	ClientName     string    `json:"clientName"`
	RefreshTokenID string    `json:"refreshTokenId,omitempty"`
	Requested      GrantSpec `json:"requested"`
	CreatedAt      time.Time `json:"createdAt"`
	ExpiresAt      time.Time `json:"expiresAt"`
}

type ProposalStatus string

const (
	ProposalOpen   ProposalStatus = "open"
	ProposalMerged ProposalStatus = "merged"
	ProposalClosed ProposalStatus = "closed"
)

type ProposalDiffEntry struct {
	Field  string `json:"field"`
	Before string `json:"before"`
	After  string `json:"after"`
}

type ProposalDiff struct {
	Summary         string              `json:"summary"`
	BaseRevision    string              `json:"baseRevision"`
	CurrentRevision string              `json:"currentRevision"`
	HasConflict     bool                `json:"hasConflict"`
	Entries         []ProposalDiffEntry `json:"entries"`
}

type ProposalView struct {
	ID           string         `json:"id"`
	Number       int64          `json:"number"`
	TokenID      string         `json:"tokenId"`
	TokenName    string         `json:"tokenName,omitempty"`
	Op           string         `json:"op"`
	InputJSON    string         `json:"inputJson"`
	Resource     ResourceRef    `json:"resource"`
	BaseRevision string         `json:"baseRevision"`
	Title        string         `json:"title"`
	Summary      string         `json:"summary"`
	Status       ProposalStatus `json:"status"`
	CanRevert    bool           `json:"canRevert"`
	CreatedAt    time.Time      `json:"createdAt"`
	ResolvedAt   *time.Time     `json:"resolvedAt,omitempty"`
}

type AuditDecision string

const (
	DecisionAllow    AuditDecision = "allow"
	DecisionDeny     AuditDecision = "deny"
	DecisionRedacted AuditDecision = "redacted"
)

type AuditEntry struct {
	ID        int64         `json:"id"`
	TokenID   string        `json:"tokenId"`
	Via       string        `json:"via"` // "cli" | "ui"
	Op        string        `json:"op"`
	Resource  *ResourceRef  `json:"resource,omitempty"`
	Decision  AuditDecision `json:"decision"`
	TraceID   string        `json:"traceId"`
	CreatedAt time.Time     `json:"createdAt"`
}
