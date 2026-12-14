package domains_core_test

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/domain/dictionary"
)

func TestDictionaryRealCSVSearchSpellCustomOverlayAndLint(t *testing.T) {
	env := newTestEnv(t, nil)
	owner, ctx := auth.OwnerCaller(), context.Background()

	cacheFile := filepath.Join(env.dir, "cache", "dictionary.wbdict.zst")
	if st, err := os.Stat(cacheFile); err != nil || st.Size() == 0 {
		t.Fatalf("expected non-empty dictionary zstd cache at %s, err=%v", cacheFile, err)
	}
	warmDict, err := dictionary.New(env.db, env.work, env.cfg, env.dir, "")
	must(t, err)
	looked, err := warmDict.LookupTags(ctx, []string{"(1girl:1.2)", "sole_female", "absurdres"})
	must(t, err)
	if looked["1girl"].Tag != "1girl" || looked["1girl"].Count < 1000000 || looked["1girl"].Zh == "" || looked["sole_female"].Tag != "1girl" {
		t.Fatalf("unexpected lookup results from real CSV: %+v", looked)
	}

	prefOut := callOp[dictionary.SearchOutput](t, env.cat, owner, "dictionary.search", dictionary.SearchInput{Query: "1gir", Limit: 5})
	if len(prefOut.Items) == 0 || prefOut.Items[0].Tag != "1girl" {
		t.Fatalf("expected prefix search '1gir' top hit '1girl', got %+v", prefOut.Items)
	}
	zhOut := callOp[dictionary.SearchOutput](t, env.cat, owner, "dictionary.search", dictionary.SearchInput{Query: "呆毛", Limit: 5})
	if !slices.ContainsFunc(zhOut.Items, func(e contract.TagEntry) bool { return e.Tag == "ahoge" }) {
		t.Fatalf("expected Chinese search '呆毛' to find 'ahoge', got %+v", zhOut.Items)
	}

	if !env.dict.IsRedactedTag("nude") || env.dict.IsRedactedTag("1girl") {
		t.Fatalf("unexpected IsRedactedTag classification")
	}
	hiddenOut := callOp[dictionary.SearchOutput](t, env.cat, owner, "dictionary.search", dictionary.SearchInput{Query: "nude", HideNSFW: true, Limit: 10})
	if slices.ContainsFunc(hiddenOut.Items, func(e contract.TagEntry) bool { return env.dict.IsRedactedTag(e.Tag) }) {
		t.Fatalf("expected NSFW tags filtered when HideNSFW=true")
	}

	upserted := callOp[contract.CustomTagEntry](t, env.cat, owner, "dictionary.customTags.upsert", dictionary.CustomTagUpsertInput{
		Tag: "arsvine_trigger", Category: 4, Count: 500, Zh: "自定义触发词", Aliases: []string{"ars_trig"},
	})
	_ = callOp[contract.CustomTagEntry](t, env.cat, owner, "dictionary.whitelistTag", dictionary.WhitelistTagInput{Tag: "custom_artist_xyz", Category: 1})
	customList := callOp[dictionary.CustomTagsListOutput](t, env.cat, owner, "dictionary.customTags.list", dictionary.CustomTagsListInput{})
	if upserted.Tag != "arsvine_trigger" || len(customList.Items) != 2 {
		t.Fatalf("unexpected custom tags state: %+v", customList.Items)
	}

	sugOut := callOp[dictionary.SuggestOutput](t, env.cat, owner, "dictionary.suggest", dictionary.SuggestInput{Tags: []string{"long_hiar"}, Limit: 5})
	if len(sugOut.Items) != 1 || !slices.Contains(sugOut.Items[0].Suggestions, "long_hair") {
		t.Fatalf("expected spell suggestion 'long_hair' for 'long_hiar', got %+v", sugOut.Items)
	}

	pos := []contract.TagToken{
		{ID: "p1", Raw: "day", Enabled: true},
		{ID: "p2", Raw: "night", Enabled: true},
		{ID: "p3", Raw: "solo", Enabled: true},
		{ID: "p4", Raw: "multiple_girls", Enabled: true},
		{ID: "p5", Raw: "smile", Enabled: true},
		{ID: "p6", Raw: "(smile:1.1)", Enabled: true},
		{ID: "p7", Raw: "long_hiar", Enabled: true},
		{ID: "p8", Raw: "<lora:my_style:0.8>", Enabled: true},
		{ID: "p9", Raw: "custom_artist_xyz", Enabled: true},
		{ID: "p10", Raw: "(broken_weight:abc)", Enabled: true},
	}
	diags, err := env.dict.LintPrompt(ctx, pos, []contract.TagToken{{ID: "n1", Raw: "smile", Enabled: true}})
	must(t, err)
	kinds, codes, sawSpell := map[string]bool{}, map[string]bool{}, false
	for _, d := range diags {
		kinds[d.Kind], codes[d.Code] = true, true
		if slices.Contains(d.Tags, "<lora:my_style:0.8>") || slices.Contains(d.Tags, "custom_artist_xyz") {
			t.Fatalf("exempt or whitelisted tag should not trigger diagnostic: %+v", d)
		}
		if d.Kind == "unknownTag" && slices.Contains(d.Tags, "long_hiar") && slices.Contains(d.Suggestions, "long_hair") {
			sawSpell = true
		}
	}
	for _, k := range []string{"conflict", "duplicate", "crossPolarity", "unknownTag", "syntax"} {
		if !kinds[k] {
			t.Fatalf("missing lint kind %q in %+v", k, diags)
		}
	}
	if !codes["MUTUALLY_EXCLUSIVE"] || !codes["CONTRADICTION"] || !sawSpell {
		t.Fatalf("missing expected conflict codes or spell suggestion: %+v", diags)
	}

	rulesDoc := callOp[contract.LintRulesDocument](t, env.cat, owner, "dictionary.lintRules.get", nil)
	rulesDoc.ExemptPatterns = append(rulesDoc.ExemptPatterns, `^studio_fx_`)
	_ = callOp[contract.LintRulesDocument](t, env.cat, owner, "dictionary.lintRules.update", rulesDoc)
	rawRulesBytes, err := os.ReadFile(filepath.Join(env.dir, "lint_rules.json"))
	must(t, err)
	if strings.Contains(strings.ToLower(string(rawRulesBytes)), "version") {
		t.Fatalf("lint_rules.json must not contain version fields: %s", string(rawRulesBytes))
	}
}
