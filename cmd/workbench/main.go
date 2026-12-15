package main

import (
	"comfy-workbench/internal/cli"
	"context"
	"os"
)

func main() {
	os.Exit(cli.Execute(context.Background(), os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}
