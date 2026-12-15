package catalog

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"reflect"
)

type RiskLevel string

const (
	RiskRead      RiskLevel = "read"
	RiskNormal    RiskLevel = "normal"
	RiskProtected RiskLevel = "protected"
)

type ProposableSpec struct {
	Title, Summary func(in any) string
}

type Descriptor struct {
	Name, Summary         string
	Req                   auth.Requirement
	Risk                  RiskLevel
	Positional            []string
	Resource              func(in any) *contract.ResourceRef
	Proposable            *ProposableSpec
	JobKind               string
	InputType, OutputType reflect.Type
}
