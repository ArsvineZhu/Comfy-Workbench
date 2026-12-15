package dictionary

import "comfy-workbench/internal/store"

const dictionaryDDL = `
CREATE TABLE dictionary_custom_tags (
	tag TEXT PRIMARY KEY,
	category INTEGER NOT NULL,
	count INTEGER NOT NULL,
	zh TEXT NOT NULL,
	aliases_json TEXT NOT NULL,
	whitelisted INTEGER NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX idx_dictionary_custom_tags_count ON dictionary_custom_tags (count DESC);
`

// Schema returns the relational DDL fragment owned by the dictionary domain.
func Schema() store.Fragment {
	return store.Fragment{
		Owner:  "dictionary",
		DDL:    dictionaryDDL,
		Tables: map[string]store.DataClass{"dictionary_custom_tags": store.ClassUser},
	}
}

// Schema returns the relational DDL fragment owned by this service.
func (s *Service) Schema() store.Fragment {
	return Schema()
}
