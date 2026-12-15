package dictionary

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"context"
)

type SearchInput struct {
	Query    string `json:"query"`
	Category *int   `json:"category,omitempty"`
	Limit    int    `json:"limit,omitempty"`
	HideNSFW bool   `json:"hideNsfw,omitempty"`
}

type SearchOutput struct {
	Items []contract.TagEntry `json:"items"`
}

type LookupInput struct {
	Tags []string `json:"tags"`
}

type LookupOutput struct {
	Entries map[string]contract.TagEntry `json:"entries"`
}

type SuggestInput struct {
	Tags  []string `json:"tags"`
	Limit int      `json:"limit,omitempty"`
}

type SuggestOutput struct {
	Items []contract.SpellSuggestion `json:"items"`
}

type CustomTagsListInput struct {
	Query string `json:"query,omitempty"`
	Limit int    `json:"limit,omitempty"`
}

type CustomTagsListOutput struct {
	Items []contract.CustomTagEntry `json:"items"`
}

type CustomTagDeleteInput struct {
	Tag string `json:"tag"`
}

type WhitelistTagInput struct {
	Tag      string `json:"tag"`
	Category int    `json:"category,omitempty"`
	Zh       string `json:"zh,omitempty"`
}

type LintOutput struct {
	Diagnostics []contract.LintDiagnostic `json:"diagnostics"`
}

type CustomTagUpsertInput struct {
	Tag         string   `json:"tag"`
	Category    int      `json:"category,omitempty"`
	Count       int      `json:"count,omitempty"`
	Zh          string   `json:"zh,omitempty"`
	Aliases     []string `json:"aliases,omitempty"`
	Whitelisted bool     `json:"whitelisted,omitempty"`
}

type LintInput struct {
	Positive       []contract.TagToken `json:"positive,omitempty"`
	Negative       []contract.TagToken `json:"negative,omitempty"`
	PositivePrompt string              `json:"positivePrompt,omitempty"`
	NegativePrompt string              `json:"negativePrompt,omitempty"`
}

// Register binds all dictionary capabilities onto the host Catalog with explicit Access and Risk levels.
func (s *Service) Register(cat *catalog.Catalog) error {
	callerHidesNSFW := func(x *catalog.CallCtx) bool {
		return (x != nil && x.Access.Images().Rank() < contract.ImgAllImages.Rank()) || s.prefsHideNSFW()
	}
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:       "dictionary.search",
			Summary:    "Search bilingual Danbooru and custom tags",
			Req:        auth.Metadata(),
			Risk:       catalog.RiskRead,
			Positional: []string{"query"},
		},
		func(ctx context.Context, x *catalog.CallCtx, in SearchInput) (SearchOutput, error) {
			restricted := x != nil && x.Access.Images().Rank() < contract.ImgAllImages.Rank()
			items := s.SearchTags(ctx, SearchOptions{
				Query:      in.Query,
				Category:   in.Category,
				Limit:      in.Limit,
				HideNSFW:   in.HideNSFW || restricted || s.prefsHideNSFW(),
				IncludeZh:  s.showTranslations(),
				RedactOnly: restricted,
			})
			return SearchOutput{Items: items}, nil
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "dictionary.lookup",
			Summary: "Batch resolve exact tags and aliases",
			Req:     auth.Metadata(),
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, x *catalog.CallCtx, in LookupInput) (LookupOutput, error) {
			entries, err := s.lookupTagsWithPolicy(ctx, in.Tags, s.showTranslations(), callerHidesNSFW(x))
			return LookupOutput{Entries: entries}, err
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "dictionary.suggest",
			Summary: "Suggest closest canonical tags within edit distance 2",
			Req:     auth.Metadata(),
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, x *catalog.CallCtx, in SuggestInput) (SuggestOutput, error) {
			return SuggestOutput{Items: s.SuggestTags(ctx, in.Tags, in.Limit, callerHidesNSFW(x))}, nil
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "dictionary.customTags.list",
			Summary: "List custom tags and whitelisted entries",
			Req:     auth.Metadata(),
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in CustomTagsListInput) (CustomTagsListOutput, error) {
			items, err := s.ListCustomTags(ctx, in.Query, in.Limit)
			return CustomTagsListOutput{Items: items}, err
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:       "dictionary.customTags.upsert",
			Summary:    "Create or update a custom tag entry",
			Req:        auth.Area(contract.AreaStudio, contract.PermWrite),
			Risk:       catalog.RiskNormal,
			Positional: []string{"tag"},
		},
		func(ctx context.Context, _ *catalog.CallCtx, in CustomTagUpsertInput) (contract.CustomTagEntry, error) {
			return s.UpsertCustomTag(ctx, contract.CustomTagEntry{
				Tag:         in.Tag,
				Category:    in.Category,
				Count:       in.Count,
				Zh:          in.Zh,
				Aliases:     in.Aliases,
				Whitelisted: in.Whitelisted,
			})
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:       "dictionary.customTags.delete",
			Summary:    "Delete a custom tag entry",
			Req:        auth.Area(contract.AreaStudio, contract.PermWrite),
			Risk:       catalog.RiskNormal,
			Positional: []string{"tag"},
		},
		func(ctx context.Context, _ *catalog.CallCtx, in CustomTagDeleteInput) (catalog.AckOutput, error) {
			return catalog.AckOutput{OK: true}, s.DeleteCustomTag(ctx, in.Tag)
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:       "dictionary.whitelistTag",
			Summary:    "Whitelist a custom trigger word or artist tag",
			Req:        auth.Area(contract.AreaStudio, contract.PermWrite),
			Risk:       catalog.RiskNormal,
			Positional: []string{"tag"},
		},
		func(ctx context.Context, _ *catalog.CallCtx, in WhitelistTagInput) (contract.CustomTagEntry, error) {
			return s.WhitelistTag(ctx, in.Tag, in.Category, in.Zh)
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "dictionary.lint",
			Summary: "Run prompt syntax, conflict, and unknown-tag lint diagnostics",
			Req:     auth.Metadata(),
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, x *catalog.CallCtx, in LintInput) (LintOutput, error) {
			pos := in.Positive
			neg := in.Negative
			if len(pos) == 0 && in.PositivePrompt != "" {
				pos = ParseRawPromptTokens(in.PositivePrompt, "pos")
			}
			if len(neg) == 0 && in.NegativePrompt != "" {
				neg = ParseRawPromptTokens(in.NegativePrompt, "neg")
			}
			diags, err := s.lintPromptWithPolicy(ctx, pos, neg, callerHidesNSFW(x))
			return LintOutput{Diagnostics: diags}, err
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "dictionary.lintRules.get",
			Summary: "Read active prompt lint rules",
			Req:     auth.Area(contract.AreaStudio, contract.PermRead),
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (contract.LintRulesDocument, error) {
			return s.GetLintRules(ctx)
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "dictionary.lintRules.update",
			Summary: "Validate and save prompt lint rules",
			Req:     auth.Area(contract.AreaStudio, contract.PermWrite),
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in contract.LintRulesDocument) (contract.LintRulesDocument, error) {
			return s.UpdateLintRules(ctx, in)
		},
	)
	return nil
}
