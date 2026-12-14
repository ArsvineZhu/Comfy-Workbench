package contract

type ConfigKind string

const (
	KindBool     ConfigKind = "bool"
	KindInt      ConfigKind = "int"
	KindFloat    ConfigKind = "float"
	KindString   ConfigKind = "string"
	KindEnum     ConfigKind = "enum"
	KindPath     ConfigKind = "path"
	KindDuration ConfigKind = "duration"
	KindBytes    ConfigKind = "bytes"
	KindList     ConfigKind = "list"
)

type ConfigCarrier string

const (
	CarrierPreferences ConfigCarrier = "preferences"
	CarrierTuning      ConfigCarrier = "tuning"
)

type ConfigAudience string

const (
	AudienceOwner    ConfigAudience = "owner"
	AudienceToken    ConfigAudience = "token"
	AudienceInternal ConfigAudience = "internal"
)

type ConfigEffect string

const (
	EffectImmediate     ConfigEffect = "immediate"
	EffectNextOperation ConfigEffect = "nextOperation"
	EffectRestart       ConfigEffect = "restart"
)

type ConfigDescriptor struct {
	Key       string         `json:"key"`
	Kind      ConfigKind     `json:"kind"`
	Default   any            `json:"default"`
	Min       *float64       `json:"min,omitempty"`
	Max       *float64       `json:"max,omitempty"`
	Step      *float64       `json:"step,omitempty"`
	Choices   []string       `json:"choices,omitempty"`
	Pattern   string         `json:"pattern,omitempty"`
	Carrier   ConfigCarrier  `json:"carrier"`
	Audience  ConfigAudience `json:"audience"`
	Effect    ConfigEffect   `json:"effect"`
	Surface   string         `json:"surface,omitempty"`
	DependsOn []string       `json:"dependsOn,omitempty"`
	Impact    string         `json:"impact"`
}

type ConfigEntryView struct {
	Descriptor     ConfigDescriptor `json:"descriptor"`
	Value          any              `json:"value"`
	IsDefault      bool             `json:"isDefault"`
	PendingRestart bool             `json:"pendingRestart"`
}

type SetConfigOutcome struct {
	Key            string       `json:"key"`
	Value          any          `json:"value"`
	Effect         ConfigEffect `json:"effect"`
	PendingRestart bool         `json:"pendingRestart"`
}
