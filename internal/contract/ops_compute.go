package contract

// --- Vision & Content Safety Operation Contracts ---

type MediaPolicyMode string

const (
	MediaPolicyShow MediaPolicyMode = "show"
	MediaPolicyBlur MediaPolicyMode = "blur"
	MediaPolicyHide MediaPolicyMode = "hide"
)

type MediaPolicyDecision struct {
	SHA256   string          `json:"sha256"`
	Policy   MediaPolicyMode `json:"policy"`
	Safety   SafetyView      `json:"safety"`
	Blocked  bool            `json:"blocked"`
	Blurred  bool            `json:"blurred"`
	Enqueued bool            `json:"enqueued"`
}

type VisionAnalyzeInput struct {
	SHA256     string `json:"sha256"`
	PreferGPU  bool   `json:"preferGpu"`
	Force      bool   `json:"force,omitempty"`
	TargetMode string `json:"targetMode,omitempty"`
}

type VisionAnalyzeOutput struct {
	SHA256              string           `json:"sha256"`
	Provider            string           `json:"provider"`
	AutoTags            []AssetTagScore  `json:"autoTags"`
	Palettes            []AssetPalette   `json:"palettes"`
	HasMask             bool             `json:"hasMask"`
	MaskSHA256          string           `json:"maskSha256,omitempty"`
	Safety              SafetyView       `json:"safety"`
	WatermarkCandidates []WatermarkRect  `json:"watermarkCandidates,omitempty"`
	CharacterColors     []CharacterColor `json:"characterColors,omitempty"`
	SkippedSteps        []string         `json:"skippedSteps,omitempty"`
}

type VisionNsfwCheckInput struct {
	SHA256 string          `json:"sha256"`
	Policy MediaPolicyMode `json:"policy,omitempty"`
}

type VisionNsfwScanInput struct {
	SHA256s   []string `json:"sha256s"`
	PreferGPU bool     `json:"preferGpu"`
	UsePixAI  bool     `json:"usePixai"`
}

type VisionNsfwScanOutput struct {
	Results map[string]SafetyView `json:"results"`
	Queued  int                   `json:"queued"`
}

type VisionNsfwOverrideInput struct {
	SHA256 string      `json:"sha256"`
	Level  SafetyLevel `json:"level,omitempty"`
	Note   string      `json:"note,omitempty"`
}

type VisionNsfwEvaluateInput struct {
	CSVPath string `json:"csvPath"`
}

type VisionWatermarkDetectInput struct {
	SHA256    string `json:"sha256"`
	PreferGPU bool   `json:"preferGpu"`
}

type VisionWatermarkView struct {
	SHA256     string          `json:"sha256"`
	Confirmed  []WatermarkRect `json:"confirmed"`
	Candidates []WatermarkRect `json:"candidates"`
}

type VisionWatermarkUpdateInput struct {
	SHA256    string          `json:"sha256"`
	Confirmed []WatermarkRect `json:"confirmed"`
}

type VisionCharacterColorsInput struct {
	SHA256 string `json:"sha256"`
}

type VisionCharacterColorsOutput struct {
	SHA256 string           `json:"sha256"`
	Colors []CharacterColor `json:"colors"`
}

type VisionPaletteRecomputeInput struct {
	SHA256         string  `json:"sha256"`
	MaskThreshold  float64 `json:"maskThreshold,omitempty"`
	ColorCount     int     `json:"colorCount,omitempty"`
	UseSubjectMask bool    `json:"useSubjectMask"`
}

type VisionPaletteRecomputeOutput struct {
	SHA256   string         `json:"sha256"`
	Palettes []AssetPalette `json:"palettes"`
}

type VisionUnloadInput struct {
	ModelKind string `json:"modelKind,omitempty"`
}

type VisionUnloadOutput struct {
	Unloaded []string `json:"unloaded"`
}

type CloudVisionBatchItem struct {
	ID        string `json:"id"`
	ImagePath string `json:"imagePath"`
}

type CloudVisionBatchRequest struct {
	SessionName      string                 `json:"sessionName,omitempty"`
	Items            []CloudVisionBatchItem `json:"items"`
	ModelSpecs       map[string][]string    `json:"modelSpecs"`
	RawThreshold     float64                `json:"rawThreshold"`
	GeneralThreshold float64                `json:"generalThreshold"`
	InputSide        int                    `json:"inputSide,omitempty"`
	NumClasses       int                    `json:"numClasses,omitempty"`
	U2NetInputSide   int                    `json:"u2netInputSide,omitempty"`
	WithPalette      bool                   `json:"withPalette"`
	MaskThreshold    float64                `json:"maskThreshold,omitempty"`
	ColorCount       int                    `json:"colorCount,omitempty"`
	OutputMaskDir    string                 `json:"outputMaskDir,omitempty"`
}

type CloudVisionItemResult struct {
	AutoTags []AssetTagScore `json:"autoTags"`
	Palettes []AssetPalette  `json:"palettes,omitempty"`
	MaskPath string          `json:"maskPath,omitempty"`
}

type CloudVisionBatchOutput struct {
	SessionName string                           `json:"sessionName"`
	Results     map[string]CloudVisionItemResult `json:"results"`
}

// --- Compute & Colab Session Operation Contracts ---

type ComputeStatusOutput struct {
	ActiveID  string                `json:"activeId"`
	Instances []ComputeInstanceView `json:"instances"`
}

type ComputeSetActiveInput struct {
	ID      string `json:"id"`
	Kind    string `json:"kind,omitempty"`
	Name    string `json:"name,omitempty"`
	BaseURL string `json:"baseUrl,omitempty"`
}

type ComputeLocalStartInput struct {
	PythonPath string   `json:"pythonPath,omitempty"`
	MainPath   string   `json:"mainPath,omitempty"`
	WorkDir    string   `json:"workDir,omitempty"`
	Host       string   `json:"host,omitempty"`
	Port       int      `json:"port,omitempty"`
	ExtraArgs  []string `json:"extraArgs,omitempty"`
	Env        []string `json:"env,omitempty"`
}

type ComputeColabAuthStartOutput struct {
	FlowID  string `json:"flowId"`
	AuthURL string `json:"authUrl"`
}

type ComputeColabAuthCompleteInput struct {
	FlowID string `json:"flowId"`
	Code   string `json:"code"`
}

type ComputeSshKeyInput struct {
	KeyName   string `json:"keyName,omitempty"`
	Overwrite bool   `json:"overwrite,omitempty"`
}

type ComputeSshKeyView struct {
	PrivateKeyPath string `json:"privateKeyPath"`
	PublicKeyPath  string `json:"publicKeyPath"`
	AuthorizedKey  string `json:"authorizedKey"`
	Fingerprint    string `json:"fingerprint"`
}

type ComputeColabUpInput struct {
	SessionName     string   `json:"sessionName,omitempty"`
	GPU             string   `json:"gpu,omitempty"`
	StageProfile    string   `json:"stageProfile,omitempty"`
	Tiers           []string `json:"tiers,omitempty"`
	Include         []string `json:"include,omitempty"`
	IncludeDriveLoR bool     `json:"includeDriveLoras,omitempty"`
	MountDrive      bool     `json:"mountDrive"`
	OpenTunnel      bool     `json:"openTunnel"`
	LocalPort       int      `json:"localPort,omitempty"`
	RemotePort      int      `json:"remotePort,omitempty"`
}

type ComputeColabStageInput struct {
	SessionName     string   `json:"sessionName,omitempty"`
	StageProfile    string   `json:"stageProfile"`
	Tiers           []string `json:"tiers,omitempty"`
	Include         []string `json:"include,omitempty"`
	IncludeDriveLoR bool     `json:"includeDriveLoras"`
}

type ComputeColabTunnelInput struct {
	SessionName string `json:"sessionName,omitempty"`
	LocalPort   int    `json:"localPort,omitempty"`
	RemoteAddr  string `json:"remoteAddr,omitempty"`
	SshKeyPath  string `json:"sshKeyPath,omitempty"`
}

type ComputeColabTunnelView struct {
	SessionName string `json:"sessionName"`
	LocalPort   int    `json:"localPort"`
	BaseURL     string `json:"baseUrl"`
	State       string `json:"state"`
	Recoveries  int    `json:"recoveries"`
}

type ComputeColabShareInput struct {
	SessionName string `json:"sessionName,omitempty"`
	ShareURL    string `json:"shareUrl"`
}

type ComputeColabStopInput struct {
	SessionName string `json:"sessionName,omitempty"`
}

type RemoteSessionState struct {
	Authenticated    bool   `json:"authenticated"`
	Account          string `json:"account,omitempty"`
	SessionAvailable bool   `json:"sessionAvailable"`
	SessionName      string `json:"sessionName,omitempty"`
	Hardware         string `json:"hardware,omitempty"`
	DriveMounted     bool   `json:"driveMounted"`
	TunnelPort       int    `json:"tunnelPort,omitempty"`
}

type RemoteExecRequest struct {
	SessionName    string            `json:"sessionName"`
	Script         string            `json:"script"`
	Env            map[string]string `json:"env,omitempty"`
	TimeoutSeconds float64           `json:"timeoutSeconds,omitempty"`
	Stream         bool              `json:"stream"`
}

type RemoteExecOutput struct {
	ExitCode int    `json:"exitCode"`
	Output   string `json:"output"`
}

type RemoteChunkUploadRequest struct {
	SessionName   string   `json:"sessionName"`
	LocalPath     string   `json:"localPath"`
	RemoteTmpPath string   `json:"remoteTmpPath"`
	PartPrefix    string   `json:"partPrefix"`
	ExistingParts []string `json:"existingParts,omitempty"`
	SshKeyPath    string   `json:"sshKeyPath,omitempty"`
}

type RemoteChunkUploadOutput struct {
	PartPaths       []string `json:"partPaths"`
	UsedSshFallback bool     `json:"usedSshFallback"`
}

// --- LoRA / LoCon Training Operation Contracts ---

type LoraCreateProjectInput struct {
	Name           string             `json:"name"`
	Preset         string             `json:"preset"`
	BaseModel      string             `json:"baseModel"`
	PredictionType string             `json:"predictionType"`
	TriggerWord    string             `json:"triggerWord,omitempty"`
	Config         *LoraProjectConfig `json:"config,omitempty"`
}

type LoraUpdateConfigInput struct {
	ProjectName    string            `json:"projectName"`
	Preset         string            `json:"preset,omitempty"`
	BaseModel      string            `json:"baseModel,omitempty"`
	PredictionType string            `json:"predictionType,omitempty"`
	TriggerWord    *string           `json:"triggerWord,omitempty"`
	Config         LoraProjectConfig `json:"config"`
}

type LoraProjectNameInput struct {
	ProjectName string `json:"projectName"`
}

type LoraItemSeed struct {
	SHA256          string          `json:"sha256"`
	GroupFolder     string          `json:"groupFolder,omitempty"`
	CaptionOverride string          `json:"captionOverride,omitempty"`
	Excluded        bool            `json:"excluded"`
	MaskRects       []WatermarkRect `json:"maskRects,omitempty"`
}

type LoraBatchUpsertItemsInput struct {
	ProjectName string         `json:"projectName"`
	Items       []LoraItemSeed `json:"items"`
}

type LoraUpdateItemInput struct {
	ProjectName     string          `json:"projectName"`
	SHA256          string          `json:"sha256"`
	GroupFolder     *string         `json:"groupFolder,omitempty"`
	CaptionOverride *string         `json:"captionOverride,omitempty"`
	Excluded        *bool           `json:"excluded,omitempty"`
	MaskRects       []WatermarkRect `json:"maskRects,omitempty"`
	ReplaceMasks    bool            `json:"replaceMasks,omitempty"`
}

type LoraDeleteItemsInput struct {
	ProjectName string   `json:"projectName"`
	SHA256s     []string `json:"sha256s"`
}

type LoraBatchTagInput struct {
	ProjectName string   `json:"projectName"`
	SHA256s     []string `json:"sha256s,omitempty"`
	AddTags     []string `json:"addTags,omitempty"`
	RemoveTags  []string `json:"removeTags,omitempty"`
	ReplaceFrom string   `json:"replaceFrom,omitempty"`
	ReplaceTo   string   `json:"replaceTo,omitempty"`
}

type LoraCalibrationOverrideInput struct {
	ProjectName string         `json:"projectName"`
	Override    map[string]any `json:"override"`
}

type LoraPlanInput struct {
	ProjectName string `json:"projectName"`
	VramMiB     int    `json:"vramMib,omitempty"`
}

type LoraPrepareInput struct {
	ProjectName string `json:"projectName"`
	OutputDir   string `json:"outputDir,omitempty"`
	VramMiB     int    `json:"vramMib,omitempty"`
}

type LoraPreparedDatasetView struct {
	ProjectName       string `json:"projectName"`
	OutputDir         string `json:"outputDir"`
	SubsetDir         string `json:"subsetDir"`
	DatasetConfigPath string `json:"datasetConfigPath"`
	TrainConfigPath   string `json:"trainConfigPath"`
	ActiveImages      int    `json:"activeImages"`
	MaskedImages      int    `json:"maskedImages"`
	AlphaMaskEnabled  bool   `json:"alphaMaskEnabled"`
	MaskedLossEnabled bool   `json:"maskedLossEnabled"`
}

type LoraColabTrainInput struct {
	ProjectName string `json:"projectName"`
	SessionName string `json:"sessionName,omitempty"`
	VramMiB     int    `json:"vramMib,omitempty"`
	Resume      bool   `json:"resume,omitempty"`
}

type LoraColabSyncInput struct {
	ProjectName string `json:"projectName"`
	SessionName string `json:"sessionName,omitempty"`
	Checkpoint  string `json:"checkpoint,omitempty"`
}

type LoraColabSyncOutput struct {
	ProjectName       string   `json:"projectName"`
	TrainRunning      bool     `json:"trainRunning"`
	ExitCode          *int     `json:"exitCode,omitempty"`
	RemoteCheckpoints []string `json:"remoteCheckpoints"`
	SyncedCheckpoint  string   `json:"syncedCheckpoint,omitempty"`
	TailLog           string   `json:"tailLog,omitempty"`
}

type LoraColabFetchModelsInput struct {
	ProjectName string   `json:"projectName"`
	SessionName string   `json:"sessionName,omitempty"`
	ModelNames  []string `json:"modelNames,omitempty"`
}
