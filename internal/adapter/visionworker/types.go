package visionworker

import "time"

// Options configures the warm vision_worker resident process and single-flight cv_worker launcher.
type Options struct {
	PythonPath    string
	VisionArgs    []string
	CVArgs        []string
	WorkDir       string
	Env           []string
	IdleTimeout   time.Duration
	CVTimeout     time.Duration
	ShutdownGrace time.Duration
	StderrLimit   int
	RPCTimeout    time.Duration
}

type TagRequest struct {
	ImagePath        string  `json:"imagePath"`
	ModelPath        string  `json:"modelPath"`
	ConfigPath       string  `json:"configPath"`
	RawThreshold     float64 `json:"rawThreshold"`
	GeneralThreshold float64 `json:"generalThreshold"`
	InputSide        *int    `json:"inputSide,omitempty"`
	NumClasses       *int    `json:"numClasses,omitempty"`
	PreferGPU        bool    `json:"preferGpu"`
	AllowDirectML    bool    `json:"allowDirectml"`
}

type TagResult struct {
	Categories    map[string]map[string]float64 `json:"categories"`
	ProvidersUsed []string                      `json:"providersUsed"`
}

type SubjectMaskRequest struct {
	ImagePath      string `json:"imagePath"`
	ModelPath      string `json:"modelPath"`
	OutputMaskPath string `json:"outputMaskPath"`
	InputSide      *int   `json:"inputSide,omitempty"`
}

type SubjectMaskResult struct {
	OutputMaskPath string `json:"outputMaskPath"`
	Width          int    `json:"width"`
	Height         int    `json:"height"`
}

type DetectWatermarksRequest struct {
	ImagePath     string   `json:"imagePath"`
	ModelPath     string   `json:"modelPath"`
	ConfidenceMin float64  `json:"confidenceMin"`
	MaxRegions    int      `json:"maxRegions"`
	FullSide      *int     `json:"fullSide,omitempty"`
	CropSide      *int     `json:"cropSide,omitempty"`
	NmsIOU        *float64 `json:"nmsIou,omitempty"`
	PreferGPU     bool     `json:"preferGpu"`
	AllowDirectML bool     `json:"allowDirectml"`
}

type WatermarkBox struct {
	X          float64 `json:"x"`
	Y          float64 `json:"y"`
	W          float64 `json:"w"`
	H          float64 `json:"h"`
	Confidence float64 `json:"confidence"`
}

type DetectWatermarksResult struct {
	Boxes         []WatermarkBox `json:"boxes"`
	ProvidersUsed []string       `json:"providersUsed"`
}

type OklabRequest struct {
	ImagePath  string  `json:"imagePath"`
	MaskPath   *string `json:"maskPath,omitempty"`
	Threshold  float64 `json:"threshold"`
	ColorCount int     `json:"colorCount"`
}

type OklabSwatch struct {
	Hex      string  `json:"hex"`
	R        int     `json:"r"`
	G        int     `json:"g"`
	B        int     `json:"b"`
	Fraction float64 `json:"fraction"`
}

type OklabResult struct {
	IsSubject          bool          `json:"isSubject"`
	Coverage           float64       `json:"coverage"`
	Width              int           `json:"width"`
	Height             int           `json:"height"`
	AverageHex         string        `json:"averageHex"`
	SelectedAverageHex string        `json:"selectedAverageHex"`
	Swatches           []OklabSwatch `json:"swatches"`
}

type CharacterColorsRequest struct {
	ImagePath       string  `json:"imagePath"`
	MaxColors       int     `json:"maxColors"`
	FamilyThreshold float64 `json:"familyThreshold"`
	JND             float64 `json:"jnd"`
}
