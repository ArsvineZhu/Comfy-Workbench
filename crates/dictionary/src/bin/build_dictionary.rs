use std::env;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use workbench_dictionary::builder::{BuildStats, check_snapshot, write_snapshot};

struct CliArgs {
    source: PathBuf,
    output: PathBuf,
    check: bool,
}

fn default_repo_root() -> PathBuf {
    if let Ok(cwd) = env::current_dir()
        && cwd
            .join("data")
            .join("tags")
            .join("keyword-lock.json")
            .is_file()
    {
        return cwd;
    }
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map_or_else(|| PathBuf::from("."), Path::to_path_buf)
}

fn parse_args() -> Result<CliArgs, String> {
    let root = default_repo_root();
    let mut source = root.join("data").join("tags");
    let mut output = source.join("dictionary.wbdict.zst");
    let mut check = false;

    let mut args = env::args_os().skip(1);
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--check") => check = true,
            Some("--source") => {
                let value = args
                    .next()
                    .ok_or_else(|| "--source requires a directory path".to_owned())?;
                source = PathBuf::from(value);
            }
            Some("--output") => {
                let value = args
                    .next()
                    .ok_or_else(|| "--output requires a file path".to_owned())?;
                output = PathBuf::from(value);
            }
            Some(other) => return Err(format!("unknown argument: {other}")),
            None => return Err("non-UTF-8 argument".to_owned()),
        }
    }
    Ok(CliArgs {
        source,
        output,
        check,
    })
}

fn print_stats(stats: &BuildStats) {
    let pct = if stats.total_tags > 0 {
        (stats.total_translated as f64 / stats.total_tags as f64) * 100.0
    } else {
        0.0
    };
    let size_mb = stats.encoded_bytes as f64 / (1024.0 * 1024.0);
    println!(
        "{} tags, {} translated ({pct:.1}%), snapshot {size_mb:.2} MiB ({} bytes)",
        stats.total_tags, stats.total_translated, stats.encoded_bytes
    );
    for (category, cat) in &stats.by_category {
        let cat_pct = if cat.total > 0 {
            (cat.translated as f64 / cat.total as f64) * 100.0
        } else {
            0.0
        };
        println!(
            "  {}: {} / {} ({cat_pct:.1}%)",
            category.as_str(),
            cat.translated,
            cat.total
        );
    }
}

fn main() -> ExitCode {
    let args = match parse_args() {
        Ok(parsed) => parsed,
        Err(message) => {
            eprintln!("error: {message}");
            return ExitCode::FAILURE;
        }
    };

    let result = if args.check {
        check_snapshot(&args.source, &args.output)
    } else {
        write_snapshot(&args.source, &args.output)
    };

    match result {
        Ok(stats) => {
            print_stats(&stats);
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}
