use std::error::Error;
use std::path::{Path, PathBuf};
use std::time::Instant;

use tempfile::TempDir;
use workbench_contracts::LintSeverity;
use workbench_dictionary::{
    DictionaryEntry, DictionaryIndex, DictionarySnapshot, LintRule, LintRulesDocument,
    SNAPSHOT_FORMAT_VERSION, SearchOptions, TagCategory, TagGroup, append_whitelist_tag,
    build_snapshot, check_snapshot, classify_tag_group, decode_snapshot, default_lint_rules,
    encode_snapshot_with_level, has_explicit_prompt_tags, is_nsfw_tag, lint_prompt,
    load_custom_tags, load_lint_rules, save_lint_rules, write_snapshot,
};
use workbench_platform::store::StudioStore;

type TestResult = Result<(), Box<dyn Error>>;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map_or_else(|| PathBuf::from("."), Path::to_path_buf)
}

fn data_tags_dir() -> PathBuf {
    repo_root().join("data").join("tags")
}

#[test]
fn nsfw_and_group_classification_parity_with_tags_py() {
    let nsfw_cases = [
        ("nude", true),
        ("completely_nude", true),
        ("rating:explicit", true),
        ("rating:q", true),
        ("rating:e", true),
        ("naked apron", true),
        ("panty_peek", true),
        ("cum_in_pussy", true),
        ("nipple_slip", true),
        ("bondage", true),
        ("breast_grab", true),
        ("micro_bikini", true),
        ("ahegao", true),
        ("r-18", true),
        ("1girl", false),
        ("long_hair", false),
        ("blue_eyes", false),
        ("school_uniform", false),
        ("cherry_blossoms", false),
        ("sunlight", false),
        ("portrait", false),
        ("masterpiece", false),
    ];
    for (tag, expected) in nsfw_cases {
        assert_eq!(
            is_nsfw_tag(tag, ""),
            expected,
            "NSFW parity failed for tag '{tag}'"
        );
    }

    assert!(has_explicit_prompt_tags("1girl, (nude:1.2), long hair"));
    assert!(has_explicit_prompt_tags(
        "masterpiece, rating:explicit, solo"
    ));
    assert!(!has_explicit_prompt_tags(
        "1girl, solo, blue_eyes, school_uniform"
    ));

    assert_eq!(
        classify_tag_group("nude", true, TagCategory::General, "裸体"),
        TagGroup::Nsfw
    );
    assert_eq!(
        classify_tag_group("1girl", false, TagCategory::General, "1女孩"),
        TagGroup::Subject
    );
    assert_eq!(
        classify_tag_group("hatsune_miku", false, TagCategory::Character, "初音未来"),
        TagGroup::Subject
    );
    assert_eq!(
        classify_tag_group("pleated_skirt", false, TagCategory::General, "百褶裙"),
        TagGroup::Wardrobe
    );
    assert_eq!(
        classify_tag_group("looking_at_viewer", false, TagCategory::General, "看镜头"),
        TagGroup::Pose
    );
    assert_eq!(
        classify_tag_group("cowboy_shot", false, TagCategory::General, "七分身"),
        TagGroup::Composition
    );
    assert_eq!(
        classify_tag_group("long_hair", false, TagCategory::General, "长发"),
        TagGroup::Appearance
    );
    assert_eq!(
        classify_tag_group("cherry_blossoms", false, TagCategory::General, "樱花"),
        TagGroup::Scene
    );
    assert_eq!(
        classify_tag_group("custom_style_xyz", false, TagCategory::General, "特写镜头"),
        TagGroup::Composition
    );
}

#[test]
fn spellcheck_whitelist_overlay_and_artist_prefix_search() -> TestResult {
    let base = DictionarySnapshot {
        version: SNAPSHOT_FORMAT_VERSION,
        revision: "test-base".to_owned(),
        sources: Vec::new(),
        entries: vec![
            DictionaryEntry {
                canonical: "twintails".to_owned(),
                category: TagCategory::General,
                post_count: 500_000,
                aliases: vec!["twin_tails".to_owned()],
                translation: "双马尾".to_owned(),
                wiki: "Two pigtails".to_owned(),
            },
            DictionaryEntry {
                canonical: "long_hair".to_owned(),
                category: TagCategory::General,
                post_count: 1_200_000,
                aliases: Vec::new(),
                translation: "长发".to_owned(),
                wiki: String::new(),
            },
            DictionaryEntry {
                canonical: "mika_pikazo".to_owned(),
                category: TagCategory::Artist,
                post_count: 10_000,
                aliases: Vec::new(),
                translation: String::new(),
                wiki: String::new(),
            },
        ],
    };

    let tmp = TempDir::new()?;
    let tags_dir = tmp.path().join("tags");
    let overlay = append_whitelist_tag(
        &tags_dir,
        "stellar_ribbon",
        Some(TagCategory::General),
        Some("星辰丝带"),
    )?;
    assert_eq!(overlay.entries.len(), 1);
    assert_eq!(load_custom_tags(&tags_dir)?.entries.len(), 1);

    let index = DictionaryIndex::from_snapshot_with_overlay(base, Some(&overlay));
    assert_eq!(index.wiki_note("twintails"), Some("Two pigtails"));

    let lookup = index.lookup(&[
        "stellar_ribbon".to_owned(),
        "twintails".to_owned(),
        "twintials".to_owned(),
    ]);
    assert_eq!(lookup.items.len(), 3);
    assert!(lookup.items[0].found);
    assert_eq!(lookup.items[0].zh, "星辰丝带");
    assert!(lookup.items[1].found);
    assert_eq!(lookup.items[1].zh, "双马尾");
    assert!(!lookup.items[2].found);

    let suggestions = index.suggest_spelling("twintials", 3);
    assert_eq!(suggestions.first().map(String::as_str), Some("twintails"));

    let zh_hits = index.search("星辰", 10);
    assert_eq!(
        zh_hits.entries.first().map(|e| e.tag.as_str()),
        Some("stellar_ribbon")
    );

    let artist_hits = index.search("@mika", 10);
    assert_eq!(
        artist_hits.entries.first().map(|e| e.tag.as_str()),
        Some("mika_pikazo")
    );

    let cat_filtered = index.search_with_options(
        "hair",
        &SearchOptions {
            limit: 10,
            categories: Some(vec![TagCategory::Artist]),
        },
    );
    assert!(cat_filtered.entries.is_empty());
    Ok(())
}

#[test]
fn lint_rules_sqlite_persistence_and_prompt_lint() -> TestResult {
    let store = StudioStore::open_in_memory()?;
    let initial = load_lint_rules(&store)?;
    assert_eq!(initial.rules.len(), default_lint_rules().rules.len());

    let mut custom = initial;
    custom.rules.push(LintRule::Contradiction {
        id: "custom-season".to_owned(),
        label: "Season conflict".to_owned(),
        severity: LintSeverity::Warning,
        left: vec!["snow".to_owned()],
        right: vec!["swimsuit".to_owned()],
        message: Some("Snow conflicts with swimsuit".to_owned()),
        enabled: true,
    });
    save_lint_rules(&store, &custom)?;
    let reloaded = load_lint_rules(&store)?;
    assert_eq!(reloaded.rules.len(), custom.rules.len());

    let invalid = LintRulesDocument {
        version: 1,
        exempt_patterns: Vec::new(),
        rules: vec![LintRule::MutuallyExclusive {
            id: "too-short".to_owned(),
            label: "Invalid".to_owned(),
            severity: LintSeverity::Warning,
            tags: vec!["only_one".to_owned()],
            message: None,
            enabled: true,
        }],
    };
    assert!(save_lint_rules(&store, &invalid).is_err());

    let positives = vec![
        "1girl".to_owned(),
        "2girls".to_owned(),
        "solo".to_owned(),
        "snow".to_owned(),
        "swimsuit".to_owned(),
        "(long_hair:1.2".to_owned(),
        "1girl".to_owned(),
        "<lora:my_style:0.8>".to_owned(),
    ];
    let negatives = vec!["snow".to_owned()];

    let diagnostics = lint_prompt(&positives, &negatives, &reloaded, None);
    let rule_ids: Vec<&str> = diagnostics.iter().map(|d| d.rule_id.as_str()).collect();
    assert!(rule_ids.contains(&"syntax:unbalanced-delimiters"));
    assert!(rule_ids.contains(&"duplicate:positive"));
    assert!(rule_ids.contains(&"cross-polarity"));
    assert!(rule_ids.contains(&"girl-count"));
    assert!(rule_ids.contains(&"solo-vs-multi"));
    assert!(rule_ids.contains(&"custom-season"));
    Ok(())
}

#[test]
fn real_155k_snapshot_roundtrip_and_fast_search_latency() -> TestResult {
    let source_dir = data_tags_dir();
    let snapshot_path = source_dir.join("dictionary.wbdict.zst");

    let (built, stats) = build_snapshot(&source_dir)?;
    assert!(
        stats.total_tags > 150_000,
        "expected >150k tags, got {}",
        stats.total_tags
    );

    let encoded = encode_snapshot_with_level(&built, 3)?;
    let size_mb = encoded.len() as f64 / (1024.0 * 1024.0);
    assert!(
        size_mb > 1.0 && size_mb < 6.5,
        "expected compressed snapshot between 1 and 6.5 MiB, got {size_mb:.2} MiB"
    );
    let decoded = decode_snapshot(&encoded)?;
    assert_eq!(decoded.entries.len(), built.entries.len());

    if snapshot_path.is_file() {
        check_snapshot(&source_dir, &snapshot_path)?;
    } else {
        let tmp = TempDir::new()?;
        let tmp_out = tmp.path().join("dictionary.wbdict.zst");
        write_snapshot(&source_dir, &tmp_out)?;
        check_snapshot(&source_dir, &tmp_out)?;
    }

    let index = DictionaryIndex::from_snapshot(decoded);
    assert!(index.len() > 150_000);

    let _ = index.search("twintails", 20);
    let queries = [
        "twintails",
        "long hair",
        "双马尾",
        "school uniform",
        "blue eyes",
    ];
    for query in queries {
        let started = Instant::now();
        let res = index.search(query, 20);
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
        assert!(
            !res.entries.is_empty(),
            "expected results for query '{query}'"
        );
        let budget_ms = if cfg!(debug_assertions) { 25.0 } else { 5.0 };
        assert!(
            elapsed_ms < budget_ms,
            "query '{query}' took {elapsed_ms:.2}ms (budget {budget_ms:.1}ms)"
        );
    }

    let spell_start = Instant::now();
    let suggestions = index.suggest_spelling("twintials", 4);
    let spell_ms = spell_start.elapsed().as_secs_f64() * 1000.0;
    assert!(
        suggestions.iter().any(|s| s == "twintails"),
        "expected 'twintails' in suggestions: {suggestions:?}"
    );
    let spell_budget_ms = if cfg!(debug_assertions) { 25.0 } else { 2.0 };
    assert!(
        spell_ms < spell_budget_ms,
        "spellcheck took {spell_ms:.2}ms (budget {spell_budget_ms:.1}ms)"
    );
    Ok(())
}
