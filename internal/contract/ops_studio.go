package contract

// Generation persistent job kind identifiers.
const (
	JobGenerationRun       = "generation.run"
	JobGenerationRunRemote = "generation.run.remote"
	JobGenerationBatch     = "generation.batch"
)

type ComfyNodeErrorDetail struct {
	PromptID         string   `json:"promptId,omitempty"`
	NodeID           string   `json:"nodeId,omitempty"`
	NodeType         string   `json:"nodeType,omitempty"`
	ExceptionType    string   `json:"exceptionType,omitempty"`
	ExceptionMessage string   `json:"exceptionMessage,omitempty"`
	Traceback        []string `json:"traceback,omitempty"`
}

type ComfyImageRef struct {
	NodeID     string `json:"nodeId"`
	Filename   string `json:"filename"`
	Subfolder  string `json:"subfolder"`
	FolderType string `json:"folderType"`
}

type ComfyDeviceStat struct {
	Name       string `json:"name"`
	Kind       string `json:"kind"`
	Index      int    `json:"index"`
	VramTotal  int64  `json:"vramTotal"`
	VramFree   int64  `json:"vramFree"`
	TorchTotal int64  `json:"torchTotal,omitempty"`
	TorchFree  int64  `json:"torchFree,omitempty"`
}

type ComfySystemStats struct {
	OS            string            `json:"os"`
	PythonRuntime string            `json:"pythonRuntime,omitempty"`
	ServerRelease string            `json:"serverRelease,omitempty"`
	RamTotal      int64             `json:"ramTotal,omitempty"`
	RamFree       int64             `json:"ramFree,omitempty"`
	Devices       []ComfyDeviceStat `json:"devices"`
}

type SceneTagGroups struct {
	Triggers    []string `json:"triggers"`
	Style       []string `json:"style"`
	Character   []string `json:"character"`
	Wardrobe    []string `json:"wardrobe"`
	Pose        []string `json:"pose"`
	Environment []string `json:"environment"`
	Lighting    []string `json:"lighting"`
	Composition []string `json:"composition"`
	Negative    []string `json:"negative"`
}

type LLMSettingsView struct {
	Enabled        bool    `json:"enabled"`
	Endpoint       string  `json:"endpoint"`
	Model          string  `json:"model"`
	TimeoutSeconds float64 `json:"timeoutSeconds"`
	Temperature    float64 `json:"temperature"`
	HasAPIKey      bool    `json:"hasApiKey"`
}

type WorkflowSummary struct {
	Name          string   `json:"name"`
	WorkflowID    string   `json:"workflowId,omitempty"`
	HasModes      bool     `json:"hasModes"`
	SubgraphCount int      `json:"subgraphCount"`
	ControlCount  int      `json:"controlCount"`
	ModeInputs    []string `json:"modeInputs"`
	OutputNodes   []string `json:"outputNodes"`
}

type CompiledInputUpload struct {
	BindingKey  string `json:"bindingKey"`
	NodeID      string `json:"nodeId"`
	InputName   string `json:"inputName"`
	AssetSHA256 string `json:"assetSha256"`
	Filename    string `json:"filename"`
}

type WorkflowCompileRequest struct {
	WorkflowName string            `json:"workflowName,omitempty"`
	CollectionID string            `json:"collectionId,omitempty"`
	SceneID      string            `json:"sceneId,omitempty"`
	Collection   *PromptCollection `json:"collection,omitempty"`
	Scene        *PromptScene      `json:"scene,omitempty"`
	Preset       *PromptBasePreset `json:"preset,omitempty"`
	Title        string            `json:"title,omitempty"`
	Positive     string            `json:"positive,omitempty"`
	Negative     string            `json:"negative,omitempty"`
	Overrides    map[string]any    `json:"overrides,omitempty"`
	InputAssets  map[string]string `json:"inputAssets,omitempty"`
	Seed         *int64            `json:"seed,omitempty"`
	ObjectInfo   map[string]any    `json:"objectInfo,omitempty"`
}

type CompiledWorkflowPlan struct {
	WorkflowName      string                `json:"workflowName"`
	WorkflowID        string                `json:"workflowId"`
	Title             string                `json:"title"`
	Positive          string                `json:"positive"`
	Negative          string                `json:"negative"`
	Seed              int64                 `json:"seed"`
	PromptGraph       map[string]any        `json:"promptGraph"`
	EffectiveControls map[string]any        `json:"effectiveControls"`
	ControlProvenance map[string]string     `json:"controlProvenance"`
	Uploads           []CompiledInputUpload `json:"uploads,omitempty"`
	OutputStages      map[string]string     `json:"outputStages,omitempty"`
	Diagnostics       []LintDiagnostic      `json:"diagnostics"`
}

type RunInputItem struct {
	Position     int    `json:"position"`
	BindingKey   string `json:"bindingKey"`
	NodeID       string `json:"nodeId"`
	InputName    string `json:"inputName"`
	Filename     string `json:"filename"`
	UploadedName string `json:"uploadedName,omitempty"`
	AssetSHA256  string `json:"assetSha256"`
}

type RunSubmitRequest struct {
	WorkflowName string            `json:"workflowName,omitempty"`
	CollectionID string            `json:"collectionId,omitempty"`
	SceneID      string            `json:"sceneId,omitempty"`
	Collection   *PromptCollection `json:"collection,omitempty"`
	Scene        *PromptScene      `json:"scene,omitempty"`
	Preset       *PromptBasePreset `json:"preset,omitempty"`
	Title        string            `json:"title,omitempty"`
	Positive     string            `json:"positive,omitempty"`
	Negative     string            `json:"negative,omitempty"`
	Overrides    map[string]any    `json:"overrides,omitempty"`
	InputAssets  map[string]string `json:"inputAssets,omitempty"`
	Seed         *int64            `json:"seed,omitempty"`
}

type BatchSubmitRequest struct {
	Kind          string            `json:"kind"`
	Title         string            `json:"title,omitempty"`
	CollectionID  string            `json:"collectionId,omitempty"`
	SceneID       string            `json:"sceneId,omitempty"`
	SceneIDs      []string          `json:"sceneIds,omitempty"`
	WorkflowName  string            `json:"workflowName,omitempty"`
	Collection    *PromptCollection `json:"collection,omitempty"`
	Scene         *PromptScene      `json:"scene,omitempty"`
	Preset        *PromptBasePreset `json:"preset,omitempty"`
	Positive      string            `json:"positive,omitempty"`
	Negative      string            `json:"negative,omitempty"`
	Overrides     map[string]any    `json:"overrides,omitempty"`
	InputAssets   map[string]string `json:"inputAssets,omitempty"`
	Seeds         []int64           `json:"seeds,omitempty"`
	Count         int               `json:"count,omitempty"`
	ControlSweeps map[string][]any  `json:"controlSweeps,omitempty"`
}
