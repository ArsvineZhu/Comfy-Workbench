//go:build !windows

package external_test

import (
	"fmt"
	"os"
	"strings"
	"syscall"
)

func isProcessGoneOrZombie(pid int) bool {
	if err := syscall.Kill(pid, 0); err != nil {
		return true
	}
	if statRaw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid)); err == nil {
		s := string(statRaw)
		if idx := strings.LastIndex(s, ") "); idx != -1 && len(s) > idx+2 {
			state := s[idx+2]
			if state == 'Z' || state == 'X' {
				return true
			}
		}
	}
	return false
}

func forceKillPID(pid int) {
	_ = syscall.Kill(pid, syscall.SIGKILL)
}
