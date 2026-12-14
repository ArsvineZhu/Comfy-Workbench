package cli_test

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/work"
)

func hostTokenReq() auth.CreateTokenReq {
	return auth.CreateTokenReq{
		Name:  "cli-test-owner",
		Grant: contract.GrantSpec{OwnerLevel: true},
	}
}

func hostAwaitingJobReq() work.EnqueueReq {
	return work.EnqueueReq{
		Kind:            "catalog.protected",
		Label:           "awaiting-test",
		RequireApproval: true,
	}
}
