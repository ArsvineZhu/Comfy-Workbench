package contract

import "time"

// --- Dictionary & Prompt Lint Contracts ---

type TagEntry struct {
	Tag      string   `json:"tag"`
	Category int      `json:"category"`
	Count    int      `json:"count"`
	Zh       string   `json:"zh,omitempty"`
	Aliases  []string `json:"aliases,omitempty"`
	Redacted bool     `json:"redacted,omitempty"`
	Custom   bool     `json:"custom,omitempty"`
}

type SpellSuggestion struct {
	Input       string   `json:"input"`
	Suggestions []string `json:"suggestions"`
}

type LintSeverity string

const (
	SeverityInfo    LintSeverity = "info"
	SeverityWarning LintSeverity = "warning"
	SeverityError   LintSeverity = "error"
)

type LintRule struct {
	ID       string       `json:"id"`
	Kind     string       `json:"kind"` // "mutuallyExclusive" | "contradiction"
	Label    string       `json:"label"`
	Severity LintSeverity `json:"severity"`
	Tags     []string     `json:"tags,omitempty"`
	Left     []string     `json:"left,omitempty"`
	Right    []string     `json:"right,omitempty"`
	Message  string       `json:"message,omitempty"`
	Enabled  bool         `json:"enabled"`
}

type LintRulesDocument struct {
	ExemptPatterns []string   `json:"exemptPatterns"`
	Rules          []LintRule `json:"rules"`
}

type LintDiagnostic struct {
	ID          string       `json:"id"`
	Kind        string       `json:"kind"` // "conflict" | "duplicate" | "crossPolarity" | "unknownTag" | "syntax"
	Severity    LintSeverity `json:"severity"`
	Code        string       `json:"code"`
	RuleID      string       `json:"ruleId,omitempty"`
	Tags        []string     `json:"tags"`
	TokenIDs    []string     `json:"tokenIds,omitempty"`
	Suggestions []string     `json:"suggestions,omitempty"`
}

// --- Models & Tiered Warmup Contracts ---

type StageTier string

const (
	TierRequired      StageTier = "required"
	TierStyleLora     StageTier = "styleLora"
	TierCharacterLora StageTier = "characterLora"
	TierOptionalExtra StageTier = "optionalExtra"
)

type ModelSpec struct {
	ID           string    `json:"id"`
	Dest         string    `json:"dest"`
	SaveAs       string    `json:"saveAs"`
	Source       string    `json:"source"`
	Group        string    `json:"group"`
	Tier         StageTier `json:"tier"`
	URL          string    `json:"url,omitempty"`
	ReleaseAsset string    `json:"releaseAsset,omitempty"`
	Bytes        int64     `json:"bytes"`
	SHA256       string    `json:"sha256"`
	Installed    bool      `json:"installed"`
	Verified     bool      `json:"verified"`
}

type VisionModelSpec struct {
	Key        string `json:"key"`
	Name       string `json:"name"`
	RelPath    string `json:"relPath"`
	URL        string `json:"url"`
	SizeBytes  int64  `json:"sizeBytes"`
	SHA256     string `json:"sha256,omitempty"`
	InputSide  int    `json:"inputSide,omitempty"`
	NumClasses int    `json:"numClasses,omitempty"`
	FullSide   int    `json:"fullSide,omitempty"`
	CropSide   int    `json:"cropSide,omitempty"`
	Installed  bool   `json:"installed"`
}

type StageProfileView struct {
	Name        string      `json:"name"`
	Groups      []string    `json:"groups"`
	Include     []string    `json:"include,omitempty"`
	Exclude     []string    `json:"exclude,omitempty"`
	TotalBytes  int64       `json:"totalBytes"`
	ModelsCount int         `json:"modelsCount"`
	Models      []ModelSpec `json:"models,omitempty"`
}

// --- Assets, Vision & Content Safety Contracts ---

type SafetyLevel string

const (
	SafetyUnknown      SafetyLevel = "unknown"
	SafetySafe         SafetyLevel = "safe"
	SafetyQuestionable SafetyLevel = "questionable"
	SafetyExplicit     SafetyLevel = "explicit"
)

type SafetySource string

const (
	SafetySourceNone   SafetySource = "none"
	SafetySourceFast   SafetySource = "fast"
	SafetySourcePixAI  SafetySource = "pixai"
	SafetySourceManual SafetySource = "manual"
)

type SafetyView struct {
	Level   SafetyLevel  `json:"level"`
	Blurred bool         `json:"blurred"`
	Score   float64      `json:"score"`
	Source  SafetySource `json:"source"`
}

type AssetSummary struct {
	SHA256      string     `json:"sha256"`
	Width       int        `json:"width"`
	Height      int        `json:"height"`
	MimeType    string     `json:"mimeType"`
	SizeBytes   int64      `json:"sizeBytes"`
	OriginKind  string     `json:"originKind"`
	BlobMissing bool       `json:"blobMissing"`
	Safety      SafetyView `json:"safety"`
	CreatedAt   time.Time  `json:"createdAt"`
	UpdatedAt   time.Time  `json:"updatedAt"`
}

type AssetTagScore struct {
	Category string  `json:"category"`
	Tag      string  `json:"tag"`
	Score    float64 `json:"score"`
}

type AssetUserTag struct {
	Tag   string `json:"tag"`
	State string `json:"state"` // "added" | "removed"
}

type PaletteSwatch struct {
	Hex   string  `json:"hex"`
	Ratio float64 `json:"ratio"`
}

type AssetPalette struct {
	IsSubject          bool            `json:"isSubject"`
	Coverage           float64         `json:"coverage"`
	AverageHex         string          `json:"averageHex"`
	SelectedAverageHex string          `json:"selectedAverageHex"`
	Swatches           []PaletteSwatch `json:"swatches"`
}

type CharacterColor struct {
	Role  string  `json:"role"`
	Hex   string  `json:"hex"`
	Ratio float64 `json:"ratio"`
}

type WatermarkRect struct {
	X          float64 `json:"x"`
	Y          float64 `json:"y"`
	W          float64 `json:"w"`
	H          float64 `json:"h"`
	Confidence float64 `json:"confidence,omitempty"`
	Label      string  `json:"label,omitempty"`
}

type AssetDetail struct {
	Summary         AssetSummary     `json:"summary"`
	AutoTags        []AssetTagScore  `json:"autoTags"`
	UserTags        []AssetUserTag   `json:"userTags"`
	EffectiveTags   []string         `json:"effectiveTags"`
	Palettes        []AssetPalette   `json:"palettes"`
	CharacterColors []CharacterColor `json:"characterColors"`
	Watermarks      []WatermarkRect  `json:"watermarks"`
	Candidates      []WatermarkRect  `json:"watermarkCandidates"`
	HasMask         bool             `json:"hasMask"`
	PromptMeta      map[string]any   `json:"promptMeta,omitempty"`
}

type NsfwEvaluationReport struct {
	TotalSamples   int     `json:"totalSamples"`
	TruePositives  int     `json:"truePositives"`
	FalsePositives int     `json:"falsePositives"`
	TrueNegatives  int     `json:"trueNegatives"`
	FalseNegatives int     `json:"falseNegatives"`
	Precision      float64 `json:"precision"`
	Recall         float64 `json:"recall"`
	ExplicitThresh float64 `json:"explicitThreshold"`
	MissingImages  int     `json:"missingImages"`
}

// --- Workflows, Collections & Single-Side Prompt Compilation Contracts ---

type TagToken struct {
	ID       string `json:"id"`
	Raw      string `json:"raw"`
	Enabled  bool   `json:"enabled"`
	Redacted bool   `json:"redacted,omitempty"`
}

type TagSection struct {
	ID     string     `json:"id"`
	Title  string     `json:"title"`
	Tokens []TagToken `json:"tokens"`
}

type WardrobeMode string

const (
	WardrobeInherit WardrobeMode = "inherit"
	WardrobePatch   WardrobeMode = "patch"
	WardrobeReplace WardrobeMode = "replace"
)

type SceneOverride struct {
	WardrobeMode       WardrobeMode `json:"wardrobeMode"`
	WardrobeDisabled   bool         `json:"wardrobeDisabled,omitempty"`
	WardrobeTokens     []TagToken   `json:"wardrobeTokens"`
	SuppressedTokenIDs []string     `json:"suppressedTokenIds"`
}

type SceneWorkflowState struct {
	Overrides   map[string]any    `json:"overrides,omitempty"`
	InputAssets map[string]string `json:"inputAssets,omitempty"`
}

type PromptScene struct {
	ID       string             `json:"id"`
	Title    string             `json:"title"`
	FolderID string             `json:"folderId,omitempty"`
	Sections []TagSection       `json:"sections"`
	Override SceneOverride      `json:"override"`
	Negative []TagToken         `json:"negative"`
	Workflow SceneWorkflowState `json:"workflow"`
}

type SceneFolder struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

type ModelSlot struct {
	Name     string  `json:"name"`
	Strength float64 `json:"strength"`
}

type ModelBinding struct {
	Checkpoint    string     `json:"checkpoint,omitempty"`
	StyleLora     *ModelSlot `json:"styleLora,omitempty"`
	CharacterLora *ModelSlot `json:"characterLora,omitempty"`
}

type CollectionShared struct {
	Triggers  []TagToken `json:"triggers"`
	Style     []TagToken `json:"style"`
	Character []TagToken `json:"character"`
	Wardrobe  []TagToken `json:"wardrobe"`
	Negative  []TagToken `json:"negative"`
}

type PromptCollection struct {
	Kind            string             `json:"kind"` // "prompt-ide.collection"
	ID              string             `json:"id"`
	Title           string             `json:"title"`
	BasePresetID    string             `json:"basePresetId,omitempty"`
	WorkflowName    string             `json:"workflowName,omitempty"`
	ActiveSceneID   string             `json:"activeSceneId,omitempty"`
	ModelBinding    ModelBinding       `json:"modelBinding"`
	Shared          CollectionShared   `json:"shared"`
	WorkflowDefault SceneWorkflowState `json:"workflowDefault"`
	SceneFolders    []SceneFolder      `json:"sceneFolders,omitempty"`
	Scenes          []PromptScene      `json:"scenes"`
}

type StoredCollection struct {
	Collection PromptCollection `json:"collection"`
	Revision   string           `json:"revision"`
	CreatedAt  time.Time        `json:"createdAt"`
	UpdatedAt  time.Time        `json:"updatedAt"`
}

type CollectionSummary struct {
	ID            string    `json:"id"`
	Title         string    `json:"title"`
	WorkflowName  string    `json:"workflowName,omitempty"`
	SceneCount    int       `json:"sceneCount"`
	CharacterLora string    `json:"characterLora,omitempty"`
	Revision      string    `json:"revision"`
	UpdatedAt     time.Time `json:"updatedAt"`
}

type PromptBasePreset struct {
	Kind           string     `json:"kind"` // "prompt-ide.preset"
	ID             string     `json:"id"`
	Title          string     `json:"title"`
	StyleTokens    []TagToken `json:"styleTokens"`
	NegativeTokens []TagToken `json:"negativeTokens"`
	StyleLora      *ModelSlot `json:"styleLora,omitempty"`
}

type StoredPreset struct {
	Preset    PromptBasePreset `json:"preset"`
	Revision  string           `json:"revision"`
	CreatedAt time.Time        `json:"createdAt"`
	UpdatedAt time.Time        `json:"updatedAt"`
}

type CollectionBundle struct {
	Collections []PromptCollection `json:"collections"`
	Presets     []PromptBasePreset `json:"presets,omitempty"`
}

type ResolvedTokenEntry struct {
	Token       TagToken `json:"token"`
	Layer       string   `json:"layer"` // "preset" | "shared" | "scene"
	SourceLabel string   `json:"sourceLabel"`
	Suppressed  bool     `json:"suppressed"`
	Polarity    string   `json:"polarity"` // "positive" | "negative"
	SectionID   string   `json:"sectionId,omitempty"`
	SharedKey   string   `json:"sharedKey,omitempty"`
}

type PreviewCompileOutput struct {
	Positive          string               `json:"positive"`
	Negative          string               `json:"negative"`
	DisplayPositive   string               `json:"displayPositive"`
	DisplayNegative   string               `json:"displayNegative"`
	PositiveTokens    []ResolvedTokenEntry `json:"positiveTokens"`
	NegativeTokens    []ResolvedTokenEntry `json:"negativeTokens"`
	EffectiveControls map[string]any       `json:"effectiveControls"`
	ControlProvenance map[string]string    `json:"controlProvenance"`
	Diagnostics       []LintDiagnostic     `json:"diagnostics"`
}

type ControlField struct {
	Key        string   `json:"key"`
	BindingKey string   `json:"bindingKey,omitempty"`
	NodeID     string   `json:"nodeId"`
	NodeTitle  string   `json:"nodeTitle"`
	InputName  string   `json:"inputName"`
	Label      string   `json:"label,omitempty"`
	LabelEn    string   `json:"labelEn,omitempty"`
	Group      string   `json:"group"`
	Kind       string   `json:"kind"` // "enum" | "int" | "float" | "bool" | "string" | "image"
	Advanced   bool     `json:"advanced,omitempty"`
	EnabledBy  string   `json:"enabledBy,omitempty"`
	Default    any      `json:"default,omitempty"`
	Min        *float64 `json:"min,omitempty"`
	Max        *float64 `json:"max,omitempty"`
	Step       *float64 `json:"step,omitempty"`
	Choices    []string `json:"choices,omitempty"`
}

type WorkflowDetail struct {
	Name        string         `json:"name"`
	Controls    []ControlField `json:"controls"`
	ModeInputs  []string       `json:"modeInputs"`
	OutputNodes []string       `json:"outputNodes"`
}

// --- Generation & Runs Contracts ---

type RunOutputItem struct {
	Position    int         `json:"position"`
	NodeID      string      `json:"nodeId"`
	Filename    string      `json:"filename"`
	Subfolder   string      `json:"subfolder"`
	Stage       string      `json:"stage"`
	AssetSHA256 string      `json:"assetSha256,omitempty"`
	Safety      *SafetyView `json:"safety,omitempty"`
}

type RunView struct {
	SubmissionID string                `json:"submissionId"`
	InstanceKind string                `json:"instanceKind"`
	InstanceName string                `json:"instanceName"`
	WorkflowID   string                `json:"workflowId"`
	State        string                `json:"state"`
	Title        string                `json:"title"`
	Positive     string                `json:"positive"`
	Negative     string                `json:"negative"`
	Params       map[string]any        `json:"params"`
	Outputs      []RunOutputItem       `json:"outputs"`
	Error        *APIError             `json:"error,omitempty"`
	NodeError    *ComfyNodeErrorDetail `json:"nodeError,omitempty"`
	CreatedAt    time.Time             `json:"createdAt"`
	UpdatedAt    time.Time             `json:"updatedAt"`
}

type BatchItemView struct {
	ID           string `json:"id"`
	Position     int    `json:"position"`
	SceneID      string `json:"sceneId"`
	Title        string `json:"title"`
	WorkflowName string `json:"workflowName"`
	Seed         *int64 `json:"seed,omitempty"`
	Status       string `json:"status"`
	ErrorCode    string `json:"errorCode,omitempty"`
	Attempts     int    `json:"attempts"`
}

type BatchView struct {
	ID           string          `json:"id"`
	Kind         string          `json:"kind"` // "single" | "collection"
	CollectionID string          `json:"collectionId,omitempty"`
	Title        string          `json:"title"`
	InstanceKind string          `json:"instanceKind"`
	InstanceName string          `json:"instanceName"`
	Items        []BatchItemView `json:"items"`
	CreatedAt    time.Time       `json:"createdAt"`
	UpdatedAt    time.Time       `json:"updatedAt"`
}

// --- Compute & Colab Session Contracts ---

type ComputeTarget struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"` // "local" | "colab" | "external"
	Name    string `json:"name"`
	BaseURL string `json:"baseUrl"`
	Online  bool   `json:"online"`
}

type ComputeInstanceView struct {
	ID           string `json:"id"`
	Kind         string `json:"kind"`
	Name         string `json:"name"`
	BaseURL      string `json:"baseUrl"`
	Active       bool   `json:"active"`
	Online       bool   `json:"online"`
	GpuName      string `json:"gpuName,omitempty"`
	VramUsedMiB  int    `json:"vramUsedMib,omitempty"`
	VramTotalMiB int    `json:"vramTotalMib,omitempty"`
	StageProfile string `json:"stageProfile,omitempty"`
	TunnelState  string `json:"tunnelState,omitempty"`
}

type PreflightReport struct {
	LocalGpuAvailable bool   `json:"localGpuAvailable"`
	DriverRelease     string `json:"driverRelease,omitempty"`
	PythonReady       bool   `json:"pythonReady"`
	VisionModelsReady bool   `json:"visionModelsReady"`
	ColabAuthed       bool   `json:"colabAuthed"`
	SummaryCode       string `json:"summaryCode"`
}

// --- LoRA / LoCon Training Contracts ---

type QuickTagGroup struct {
	Name string   `json:"name"`
	Tags []string `json:"tags"`
}

type LoraProjectConfig struct {
	TargetSteps           int             `json:"targetSteps"`
	EffectiveBatch        int             `json:"effectiveBatch"`
	NetworkDim            *int            `json:"networkDim,omitempty"`
	NetworkAlpha          *int            `json:"networkAlpha,omitempty"`
	ConvDim               *int            `json:"convDim,omitempty"`
	ConvAlpha             *int            `json:"convAlpha,omitempty"`
	UnetLR                *float64        `json:"unetLr,omitempty"`
	MaxTrainStepsOverride *int            `json:"maxTrainStepsOverride,omitempty"`
	ExtraBlacklist        []string        `json:"extraBlacklist,omitempty"`
	KeepTags              []string        `json:"keepTags,omitempty"`
	QuickTagGroups        []QuickTagGroup `json:"quickTagGroups,omitempty"`
}

type LoraProjectSummary struct {
	Name           string    `json:"name"`
	Preset         string    `json:"preset"` // "lora" | "locon"
	BaseModel      string    `json:"baseModel"`
	PredictionType string    `json:"predictionType"` // "eps" | "vpred"
	TriggerWord    string    `json:"triggerWord"`
	Revision       string    `json:"revision"`
	ItemCount      int       `json:"itemCount"`
	ExcludedCount  int       `json:"excludedCount"`
	CreatedAt      time.Time `json:"createdAt"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

type LoraProjectItemView struct {
	SHA256          string          `json:"sha256"`
	GroupFolder     string          `json:"groupFolder"`
	Width           int             `json:"width"`
	Height          int             `json:"height"`
	CaptionOverride string          `json:"captionOverride,omitempty"`
	EffectiveTags   []string        `json:"effectiveTags"`
	Excluded        bool            `json:"excluded"`
	MaskRects       []WatermarkRect `json:"maskRects,omitempty"`
	Safety          SafetyView      `json:"safety"`
}

type LoraProjectDetail struct {
	Summary             LoraProjectSummary    `json:"summary"`
	Config              LoraProjectConfig     `json:"config"`
	CalibrationOverride map[string]any        `json:"calibrationOverride,omitempty"`
	RemoteCheckpoints   []string              `json:"remoteCheckpoints,omitempty"`
	Items               []LoraProjectItemView `json:"items"`
}

type AuditFinding struct {
	Code     string         `json:"code"`
	Severity LintSeverity   `json:"severity"`
	SHA256   string         `json:"sha256,omitempty"`
	Params   map[string]any `json:"params,omitempty"`
}

type DatasetAuditReport struct {
	ProjectName   string          `json:"projectName"`
	ActiveItems   int             `json:"activeItems"`
	ExcludedItems int             `json:"excludedItems"`
	MaskedItems   int             `json:"maskedItems"`
	TopTags       []AssetTagScore `json:"topTags"`
	BucketCounts  map[string]int  `json:"bucketCounts"`
	Findings      []AuditFinding  `json:"findings"`
}

type ColorCalibrationReport struct {
	ProjectName  string         `json:"projectName"`
	MeanL        float64        `json:"meanL"`
	MeanA        float64        `json:"meanA"`
	MeanB        float64        `json:"meanB"`
	RegimeCounts map[string]int `json:"regimeCounts"`
	Override     map[string]any `json:"override,omitempty"`
	Findings     []AuditFinding `json:"findings"`
}

type TrainingPlanView struct {
	ProjectName                 string  `json:"projectName"`
	Preset                      string  `json:"preset"`
	BaseModel                   string  `json:"baseModel"`
	PredictionType              string  `json:"predictionType"`
	VramTier                    string  `json:"vramTier"`
	ImageCount                  int     `json:"imageCount"`
	BatchSize                   int     `json:"batchSize"`
	GradAccum                   int     `json:"gradAccum"`
	StepsPerEpoch               int     `json:"stepsPerEpoch"`
	Epochs                      int     `json:"epochs"`
	TotalSteps                  int     `json:"totalSteps"`
	LrWarmupSteps               int     `json:"lrWarmupSteps"`
	SaveEveryNEpochs            int     `json:"saveEveryNEpochs"`
	NetworkDim                  int     `json:"networkDim"`
	NetworkAlpha                int     `json:"networkAlpha"`
	ConvDim                     *int    `json:"convDim,omitempty"`
	ConvAlpha                   *int    `json:"convAlpha,omitempty"`
	UnetLR                      float64 `json:"unetLr"`
	TextEncoderLR               float64 `json:"textEncoderLr"`
	Optimizer                   string  `json:"optimizer"`
	GradientCheckpointing       bool    `json:"gradientCheckpointing"`
	MaskedLoss                  bool    `json:"maskedLoss"`
	VParameterization           bool    `json:"vParameterization"`
	ZeroTerminalSNR             bool    `json:"zeroTerminalSnr"`
	ScaleVPredLossLikeNoisePred bool    `json:"scaleVPredLossLikeNoisePred"`
}

type ColabReadinessView struct {
	ProjectName       string   `json:"projectName"`
	Authenticated     bool     `json:"authenticated"`
	SessionAvailable  bool     `json:"sessionAvailable"`
	SessionName       string   `json:"sessionName,omitempty"`
	DriveMounted      bool     `json:"driveMounted"`
	VenvReady         bool     `json:"venvReady"`
	SdScriptsReady    bool     `json:"sdScriptsReady"`
	BaseModelReady    bool     `json:"baseModelReady"`
	GpuName           string   `json:"gpuName,omitempty"`
	VramFreeMiB       int      `json:"vramFreeMib"`
	VramTotalMiB      int      `json:"vramTotalMib"`
	TrainRunning      bool     `json:"trainRunning"`
	TrainPID          *int     `json:"trainPid,omitempty"`
	RemoteCheckpoints []string `json:"remoteCheckpoints"`
}
