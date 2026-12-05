export type TagCategory = "General" | "Artist" | "Copyright" | "Character" | "Meta" | "Unknown";

type LintRuleSeverity = "warning" | "error";

interface LintMutuallyExclusiveRule {
  id: string;
  label: string;
  kind: "mutually-exclusive";
  severity: LintRuleSeverity;
  tags: string[];
  message?: string;
  enabled: boolean;
}

interface LintContradictionRule {
  id: string;
  label: string;
  kind: "contradiction";
  severity: LintRuleSeverity;
  left: string[];
  right: string[];
  message?: string;
  enabled: boolean;
}

export type LintRule = LintMutuallyExclusiveRule | LintContradictionRule;

export interface LintRulesDocument {
  version: 1;
  exemptPatterns: string[];
  rules: LintRule[];
}

export interface CustomTagEntry {
  canonical: string;
  translation?: string;
  category?: TagCategory;
  count?: number;
  aliases?: string[];
  wiki?: string;
}

export interface CustomTagsResponse {
  directory: string;
  revision: string;
  files: Array<{ filename: string; entries: number; skipped: number; bytes: number; error?: string }>;
  entries: CustomTagEntry[];
}

export interface LlmSettingsPublic {
  enabled: boolean;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
}

export interface LlmSettingsPatch {
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

export interface LlmTestResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  message: string;
}

interface SceneToTagsMatch {
  id: string;
  canonical: string;
  displayText: string;
  category: TagCategory;
  score: number;
  sourceQuery: string;
  matchKind: "exact" | "fuzzy" | string;
  translation?: string;
  count?: number;
  alternatives: string[];
}

interface SceneToTagsGroup {
  groupKey: string;
  groupTitle: string;
  items: SceneToTagsMatch[];
}

export interface SceneToTagsResponse {
  engine: "llm+lexicon" | "offline" | string;
  groups: SceneToTagsGroup[];
  negative: SceneToTagsMatch[];
  fallbackReason?: string;
}
