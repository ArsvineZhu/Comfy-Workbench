package cli

import (
	"cmp"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"reflect"
	"strconv"
	"strings"
	"unicode"

	"github.com/spf13/cobra"
)

func camelToKebab(s string) string {
	var b strings.Builder
	runes := []rune(s)
	for i, r := range runes {
		if unicode.IsUpper(r) {
			if i > 0 && (unicode.IsLower(runes[i-1]) || (i+1 < len(runes) && unicode.IsLower(runes[i+1]))) {
				b.WriteByte('-')
			}
			b.WriteRune(unicode.ToLower(r))
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

type fieldBinding struct {
	jsonName, flagName string
	kind               reflect.Kind
	rawVal             *string
	boolVal            *bool
}

func readRawInputFlag(raw string, stdin io.Reader) (json.RawMessage, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "-" {
		if stdin == nil {
			return json.RawMessage(`{}`), nil
		}
		b, err := io.ReadAll(stdin)
		return json.RawMessage(b), wrapIfErr(err, "failed to read --input from stdin")
	}
	if path, ok := strings.CutPrefix(trimmed, "@"); ok && path != "" {
		b, err := os.ReadFile(path)
		return json.RawMessage(b), wrapIfErr(err, "failed to read --input file")
	}
	return json.RawMessage(trimmed), nil
}

func wrapIfErr(err error, msg string) error {
	if err == nil {
		return nil
	}
	return diag.Wrap(err, contract.ErrValidation, msg, nil)
}

func synthesizeCatalogCommands(root *cobra.Command, descs []catalog.Descriptor, env *cliEnv) {
	groups := map[string]*cobra.Command{}
	ensureParent := func(parts []string) *cobra.Command {
		cur := root
		var pathParts []string
		for _, p := range parts {
			pathParts = append(pathParts, p)
			key := strings.Join(pathParts, ".")
			if existing, ok := groups[key]; ok {
				cur = existing
				continue
			}
			for _, sub := range cur.Commands() {
				if sub.Name() == p {
					groups[key], cur = sub, sub
					break
				}
			}
			if groups[key] == nil {
				grp := &cobra.Command{Use: p, Short: fmt.Sprintf("Manage %s operations", p)}
				cur.AddCommand(grp)
				groups[key], cur = grp, grp
			}
		}
		return cur
	}
	for _, d := range descs {
		desc := d
		parts := strings.Split(desc.Name, ".")
		if len(parts) == 3 && parts[0] == "auth" && parts[1] == "login" {
			parts = []string{"auth", "device", parts[2]}
		}
		parent := root
		leafName := parts[0]
		if len(parts) > 1 {
			parent = ensureParent(parts[:len(parts)-1])
			leafName = parts[len(parts)-1]
		}
		useLine := leafName
		for _, pos := range desc.Positional {
			useLine += fmt.Sprintf(" [%s]", pos)
		}
		var bindings []fieldBinding
		var rawInputJSON string
		cmd := &cobra.Command{
			Use: useLine, Short: desc.Summary, SilenceUsage: true, SilenceErrors: true,
			RunE: func(cmd *cobra.Command, args []string) error {
				if env.outOpts.JSONFields == listJSONFieldsSentinel {
					return FormatOutput(env.stdout, nil, desc.OutputType, env.outOpts)
				}
				var payload json.RawMessage
				var err error
				if strings.TrimSpace(rawInputJSON) != "" {
					payload, err = readRawInputFlag(rawInputJSON, env.stdin)
				} else {
					var m map[string]any
					if m, err = buildInputPayload(cmd, bindings, desc.Positional, args); err == nil {
						payload, err = json.Marshal(m)
					}
				}
				if err != nil {
					return err
				}
				client, err := env.connect(cmd.Context())
				if err != nil {
					return err
				}
				defer func() { _ = client.Close() }()
				out, err := client.Call(cmd.Context(), desc.Name, payload)
				if err != nil {
					return err
				}
				if err := FormatOutput(env.stdout, out, desc.OutputType, env.outOpts); err != nil {
					return err
				}
				var probe struct {
					Status contract.JobStatus `json:"status"`
				}
				if json.Unmarshal(out, &probe) == nil && probe.Status == contract.JobAwaitingApproval {
					return &cliExitError{code: ExitAwaitingApproval}
				}
				return nil
			},
		}
		cmd.Flags().StringVar(&rawInputJSON, "input", "", "Raw JSON input object (or '-' for stdin, '@file' for file)")
		bindings = attachStructFlags(cmd, desc.InputType)
		parent.AddCommand(cmd)
	}
	attachWatchCommands(root, groups, env)
}

func attachStructFlags(cmd *cobra.Command, rt reflect.Type) []fieldBinding {
	for rt != nil && rt.Kind() == reflect.Pointer {
		rt = rt.Elem()
	}
	if rt == nil || rt.Kind() != reflect.Struct {
		return nil
	}
	var bindings []fieldBinding
	for i := range rt.NumField() {
		f := rt.Field(i)
		tag := f.Tag.Get("json")
		if !f.IsExported() || tag == "-" {
			continue
		}
		head, _, _ := strings.Cut(tag, ",")
		jsonName := cmp.Or(head, f.Name)
		flagName := camelToKebab(jsonName)
		if cmd.Flags().Lookup(flagName) != nil {
			continue
		}
		ft := f.Type
		for ft.Kind() == reflect.Pointer {
			ft = ft.Elem()
		}
		if ft.Kind() == reflect.Bool {
			bv := new(bool)
			cmd.Flags().BoolVar(bv, flagName, false, jsonName)
			bindings = append(bindings, fieldBinding{jsonName: jsonName, flagName: flagName, kind: reflect.Bool, boolVal: bv})
		} else {
			sv := new(string)
			cmd.Flags().StringVar(sv, flagName, "", jsonName)
			bindings = append(bindings, fieldBinding{jsonName: jsonName, flagName: flagName, kind: ft.Kind(), rawVal: sv})
		}
	}
	return bindings
}

func parseTypedFlagValue(kind reflect.Kind, raw string) (any, error) {
	switch kind {
	case reflect.String:
		return raw, nil
	case reflect.Bool:
		b, err := strconv.ParseBool(raw)
		return b, wrapIfErr(err, fmt.Sprintf("expected boolean value, got %q", raw))
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		n, err := strconv.ParseInt(raw, 10, 64)
		return n, wrapIfErr(err, fmt.Sprintf("expected integer value, got %q", raw))
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		n, err := strconv.ParseUint(raw, 10, 64)
		return n, wrapIfErr(err, fmt.Sprintf("expected unsigned integer value, got %q", raw))
	case reflect.Float32, reflect.Float64:
		f, err := strconv.ParseFloat(raw, 64)
		return f, wrapIfErr(err, fmt.Sprintf("expected numeric value, got %q", raw))
	case reflect.Interface:
		var parsed any
		if json.Unmarshal([]byte(raw), &parsed) == nil {
			return parsed, nil
		}
		return raw, nil
	default:
		var parsed any
		return parsed, wrapIfErr(json.Unmarshal([]byte(raw), &parsed), fmt.Sprintf("expected JSON value for flag, got %q", raw))
	}
}

func buildInputPayload(cmd *cobra.Command, bindings []fieldBinding, positional, args []string) (map[string]any, error) {
	out := map[string]any{}
	byJSON := map[string]fieldBinding{}
	for _, b := range bindings {
		byJSON[b.jsonName] = b
		if !cmd.Flags().Changed(b.flagName) {
			continue
		}
		if b.kind == reflect.Bool && b.boolVal != nil {
			out[b.jsonName] = *b.boolVal
		} else {
			val, err := parseTypedFlagValue(b.kind, *b.rawVal)
			if err != nil {
				return nil, err
			}
			out[b.jsonName] = val
		}
	}
	argIdx := 0
	for _, posName := range positional {
		if argIdx >= len(args) {
			break
		}
		if _, alreadySet := out[posName]; alreadySet {
			continue
		}
		if b, exists := byJSON[posName]; exists {
			val, err := parseTypedFlagValue(b.kind, args[argIdx])
			if err != nil {
				return nil, err
			}
			out[posName] = val
		} else {
			out[posName] = args[argIdx]
		}
		argIdx++
	}
	if argIdx < len(args) {
		return nil, diag.NewFault(contract.ErrValidation, fmt.Sprintf("unexpected extra positional argument %q", args[argIdx]), nil)
	}
	return out, nil
}

var errStopWatch = errors.New("stop watch")

func attachWatchCommands(root *cobra.Command, groups map[string]*cobra.Command, env *cliEnv) {
	if jobGrp := groups["job"]; jobGrp != nil {
		var fromSeq uint64
		jobWatch := &cobra.Command{
			Use: "watch [id]", Short: "Stream live NDJSON job events until completion or host shutdown",
			SilenceUsage: true, SilenceErrors: true, Args: cobra.MaximumNArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				var targetID contract.JobID
				if len(args) == 1 {
					targetID = contract.JobID(args[0])
				}
				client, err := env.connect(cmd.Context())
				if err != nil {
					return err
				}
				defer func() { _ = client.Close() }()
				emitJSON := func(e contract.TaggedEvent) error {
					b, err := json.Marshal(e)
					if err == nil {
						_, _ = fmt.Fprintln(env.stdout, string(b))
					}
					return err
				}
				err = client.Subscribe(cmd.Context(), fromSeq, func(ev contract.TaggedEvent) error {
					switch typed := ev.Event.(type) {
					case contract.EventJobUpdated:
						if targetID != "" && typed.Job.ID != targetID {
							return nil
						}
						if err := emitJSON(ev); err != nil {
							return err
						}
						if targetID != "" && typed.Job.Status.IsTerminal() {
							return errStopWatch
						}
					case contract.EventJobOutput:
						if targetID == "" || typed.Output.JobID == targetID {
							return emitJSON(ev)
						}
					case contract.EventJobPrompt:
						if targetID == "" || typed.JobID == targetID {
							return emitJSON(ev)
						}
					case contract.EventLagged:
						return emitJSON(ev)
					}
					return nil
				})
				if errors.Is(err, errStopWatch) {
					return nil
				}
				return err
			},
		}
		jobWatch.Flags().Uint64Var(&fromSeq, "from-seq", 0, "Replay job events starting from sequence number")
		jobGrp.AddCommand(jobWatch)
	}
	var mediaVariant string
	mediaCmd := &cobra.Command{
		Use: "media <sha256>", Short: "Stream a content-addressed media blob to stdout",
		SilenceUsage: true, SilenceErrors: true, Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, err := env.connect(cmd.Context())
			if err != nil {
				return err
			}
			defer func() { _ = client.Close() }()
			_, err = client.ReadMedia(cmd.Context(), contract.MediaVariant(mediaVariant), args[0], env.stdout)
			return err
		},
	}
	mediaCmd.Flags().StringVar(&mediaVariant, "variant", string(contract.MediaBlob), "Media variant (blob|thumb|mask)")
	root.AddCommand(mediaCmd)
}
