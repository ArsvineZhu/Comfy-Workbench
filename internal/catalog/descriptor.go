package catalog

import (
	"reflect"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
)

type RiskLevel string

const (
	RiskRead      RiskLevel = "read"
	RiskNormal    RiskLevel = "normal"
	RiskProtected RiskLevel = "protected"
)

type ProposableSpec struct {
	Title   func(in any) string
	Summary func(in any) string
}

type Descriptor struct {
	Name       string
	Summary    string
	Req        auth.Requirement
	Risk       RiskLevel
	Positional []string
	Resource   func(in any) *contract.ResourceRef
	Proposable *ProposableSpec
	JobKind    string

	InputType  reflect.Type
	OutputType reflect.Type
}
