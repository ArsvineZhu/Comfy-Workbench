package contract

import (
	"encoding/json"
	"time"
)

type Sensitivity string

const (
	SensPublic         Sensitivity = "public"
	SensMetadata       Sensitivity = "metadata"
	SensSafeImage      Sensitivity = "safeImage"
	SensSensitiveImage Sensitivity = "sensitiveImage"
	SensOwnerOnly      Sensitivity = "ownerOnly"
)

type DomainEvent interface {
	EventKind() string
	isDomainEvent()
}

type EventLagged struct {
	OldestSeq uint64 `json:"oldestSeq"`
}

func (EventLagged) EventKind() string { return "lagged" }
func (EventLagged) isDomainEvent()    {}

type EventConfigChanged struct {
	Key            string       `json:"key"`
	Effect         ConfigEffect `json:"effect"`
	PendingRestart bool         `json:"pendingRestart"`
}

func (EventConfigChanged) EventKind() string { return "configChanged" }
func (EventConfigChanged) isDomainEvent()    {}

type EventJobUpdated struct {
	Job JobView `json:"job"`
}

func (EventJobUpdated) EventKind() string { return "jobUpdated" }
func (EventJobUpdated) isDomainEvent()    {}

type EventJobOutput struct {
	Output JobOutputLine `json:"output"`
}

func (EventJobOutput) EventKind() string { return "jobOutput" }
func (EventJobOutput) isDomainEvent()    {}

type EventJobPrompt struct {
	JobID  JobID             `json:"jobId"`
	Prompt InteractivePrompt `json:"prompt"`
}

func (EventJobPrompt) EventKind() string { return "jobPrompt" }
func (EventJobPrompt) isDomainEvent()    {}

type EventLoginRequested struct {
	Request PendingLoginRequest `json:"request"`
}

func (EventLoginRequested) EventKind() string { return "loginRequested" }
func (EventLoginRequested) isDomainEvent()    {}

type EventProposalUpdated struct {
	Proposal ProposalView `json:"proposal"`
}

func (EventProposalUpdated) EventKind() string { return "proposalUpdated" }
func (EventProposalUpdated) isDomainEvent()    {}

type EventResourceChanged struct {
	Resource ResourceRef `json:"resource"`
	Action   string      `json:"action"` // "created" | "updated"
}

func (EventResourceChanged) EventKind() string { return "resourceChanged" }
func (EventResourceChanged) isDomainEvent()    {}

type EventResourceDeleted struct {
	Resource ResourceRef `json:"resource"`
}

func (EventResourceDeleted) EventKind() string { return "resourceDeleted" }
func (EventResourceDeleted) isDomainEvent()    {}

type EventComputeUpdated struct {
	ActiveTarget string `json:"activeTarget"`
	State        string `json:"state"`
}

func (EventComputeUpdated) EventKind() string { return "computeUpdated" }
func (EventComputeUpdated) isDomainEvent()    {}

func init() {
	RegisterUnion[DomainEvent]("DomainEvent", "kind", map[string]DomainEvent{
		"lagged":          EventLagged{},
		"configChanged":   EventConfigChanged{},
		"jobUpdated":      EventJobUpdated{},
		"jobOutput":       EventJobOutput{},
		"jobPrompt":       EventJobPrompt{},
		"loginRequested":  EventLoginRequested{},
		"proposalUpdated": EventProposalUpdated{},
		"resourceChanged": EventResourceChanged{},
		"resourceDeleted": EventResourceDeleted{},
		"computeUpdated":  EventComputeUpdated{},
	})
}

type StagedEvent struct {
	Event       DomainEvent  `json:"event"`
	Domains     []string     `json:"domains"`
	Resource    *ResourceRef `json:"resource,omitempty"`
	Sensitivity Sensitivity  `json:"sensitivity"`
}

type TaggedEvent struct {
	Seq         uint64       `json:"seq"`
	At          time.Time    `json:"at"`
	TraceID     string       `json:"traceId"`
	Domains     []string     `json:"domains"`
	Resource    *ResourceRef `json:"resource,omitempty"`
	Sensitivity Sensitivity  `json:"sensitivity"`
	Event       DomainEvent  `json:"event"`
}

type taggedEventWire struct {
	Seq         uint64          `json:"seq"`
	At          time.Time       `json:"at"`
	TraceID     string          `json:"traceId"`
	Domains     []string        `json:"domains"`
	Resource    *ResourceRef    `json:"resource,omitempty"`
	Sensitivity Sensitivity     `json:"sensitivity"`
	Event       json.RawMessage `json:"event"`
}

func (e TaggedEvent) MarshalJSON() ([]byte, error) {
	var rawEv json.RawMessage
	if e.Event != nil {
		b, err := MarshalUnionValue("DomainEvent", e.Event.EventKind(), e.Event)
		if err != nil {
			return nil, err
		}
		rawEv = b
	}
	return json.Marshal(taggedEventWire{
		Seq:         e.Seq,
		At:          e.At,
		TraceID:     e.TraceID,
		Domains:     e.Domains,
		Resource:    e.Resource,
		Sensitivity: e.Sensitivity,
		Event:       rawEv,
	})
}

func (e *TaggedEvent) UnmarshalJSON(data []byte) error {
	var w taggedEventWire
	if err := json.Unmarshal(data, &w); err != nil {
		return err
	}
	ev, err := UnmarshalUnionValue[DomainEvent]("DomainEvent", w.Event)
	if err != nil {
		return err
	}
	e.Seq = w.Seq
	e.At = w.At
	e.TraceID = w.TraceID
	e.Domains = w.Domains
	e.Resource = w.Resource
	e.Sensitivity = w.Sensitivity
	e.Event = ev
	return nil
}
