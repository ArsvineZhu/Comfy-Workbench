use std::collections::BTreeSet;
use std::env;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

static INSTALLED_FONTS_CACHE: OnceLock<Vec<String>> = OnceLock::new();

pub fn configure_no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

#[must_use]
pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

#[must_use]
pub fn shorten_windows_junction(candidate: PathBuf) -> PathBuf {
    #[cfg(windows)]
    if let (Some(parent), Some(name)) = (candidate.parent(), candidate.file_name())
        && let Ok(canon) = std::fs::canonicalize(parent)
    {
        let cleaned = strip_verbatim_prefix(&canon).join(name);
        if cleaned.as_os_str().len() <= candidate.as_os_str().len() {
            return cleaned;
        }
    }
    candidate
}

#[must_use]
pub fn fs_path(path: impl AsRef<Path>) -> PathBuf {
    let p = path.as_ref();
    #[cfg(windows)]
    {
        let abs = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
        let raw = abs.to_string_lossy();
        if !raw.starts_with(r"\\?\") && raw.len() >= 240 {
            let norm = raw.replace('/', "\\");
            let mapped = norm
                .strip_prefix(r"\\")
                .map_or_else(|| format!(r"\\?\{norm}"), |u| format!(r"\\?\UNC\{u}"));
            return PathBuf::from(mapped);
        }
    }
    p.to_path_buf()
}

pub fn replace_file_atomic(source: &Path, target: &Path) -> io::Result<()> {
    let (src, dst) = (fs_path(source), fs_path(target));
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(fs_path(parent))?;
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        };
        let wide = |p: &Path| {
            p.as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect::<Vec<u16>>()
        };
        let (sw, dw) = (wide(&src), wide(&dst));
        // SAFETY: Both buffers are NUL-terminated UTF-16 strings alive for the call duration.
        let ok = unsafe {
            MoveFileExW(
                sw.as_ptr(),
                dw.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    std::fs::rename(src, dst)
}

#[must_use]
pub fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

#[must_use]
pub fn platform_default_data_dir() -> PathBuf {
    #[cfg(windows)]
    if let Some(dir) = env::var_os("LOCALAPPDATA") {
        return PathBuf::from(dir)
            .join("Comfy Workbench")
            .join("studio_data");
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = home_dir() {
        return home.join("Library/Application Support/Comfy Workbench/studio_data");
    }
    if let Some(xdg) = env::var_os("XDG_DATA_HOME") {
        return PathBuf::from(xdg).join("comfy-workbench/studio_data");
    }
    home_dir().map_or_else(
        || PathBuf::from("studio_data"),
        |h| h.join(".local/share/comfy-workbench/studio_data"),
    )
}

#[must_use]
pub fn find_executable_on_path(program: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    #[cfg(windows)]
    let names = [format!("{program}.exe"), program.to_owned()];
    #[cfg(not(windows))]
    let names = [program.to_owned()];
    env::split_paths(&path_var)
        .find_map(|dir| names.iter().map(|n| dir.join(n)).find(|p| p.is_file()))
}

#[must_use]
pub fn installed_fonts_cached() -> &'static [String] {
    INSTALLED_FONTS_CACHE
        .get_or_init(|| {
            let mut families = BTreeSet::new();
            #[cfg(windows)]
            {
                collect_win_fonts(&mut families);
                if families.is_empty()
                    && let Some(windir) = env::var_os("WINDIR")
                {
                    collect_font_stems(&Path::new(&windir).join("Fonts"), &mut families);
                }
            }
            #[cfg(not(windows))]
            {
                for dir in [
                    "/System/Library/Fonts",
                    "/Library/Fonts",
                    "/usr/share/fonts",
                    "/usr/local/share/fonts",
                ] {
                    collect_font_stems(Path::new(dir), &mut families);
                }
                if let Some(home) = env::var_os("HOME") {
                    for sub in ["Library/Fonts", ".local/share/fonts"] {
                        collect_font_stems(&Path::new(&home).join(sub), &mut families);
                    }
                }
            }
            families.into_iter().collect()
        })
        .as_slice()
}

#[cfg(windows)]
fn collect_win_fonts(out: &mut BTreeSet<String>) {
    const FMT: &[&str] = &["(TrueType)", "(OpenType)", "(All res)", "(VGA res)"];
    const STYLE: &[&str] = &[
        "Bold Italic",
        "Bold Oblique",
        "SemiBold Italic",
        "Light Italic",
        "Semilight Italic",
        "Regular",
        "Bold",
        "Italic",
        "Light",
        "Medium",
        "Semibold",
        "SemiBold",
        "Semilight",
        "Black",
        "ExtraLight",
        "Thin",
    ];
    for sub in ["HKLM", "HKCU"] {
        let mut cmd = Command::new("reg");
        cmd.args([
            "query",
            &format!(r"{sub}\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"),
        ]);
        configure_no_window(&mut cmd);
        let Ok(output) = cmd.output() else { continue };
        if !output.status.success() {
            continue;
        }
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let Some((raw_name, _)) = line.trim().split_once("REG_SZ") else {
                continue;
            };
            let cleaned = FMT
                .iter()
                .find_map(|s| raw_name.trim().strip_suffix(s))
                .unwrap_or(raw_name)
                .trim();
            for part in cleaned.split('&') {
                let mut fam = part.trim();
                for s in STYLE {
                    if let Some(rest) = fam.strip_suffix(s).map(str::trim).filter(|c| !c.is_empty())
                    {
                        fam = rest;
                    }
                }
                if !fam.is_empty() {
                    out.insert(fam.to_owned());
                }
            }
        }
    }
}

fn collect_font_stems(dir: &Path, out: &mut BTreeSet<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for p in entries.flatten().map(|e| e.path()) {
        if p.is_dir() {
            collect_font_stems(&p, out);
            continue;
        }
        if p.extension().and_then(|e| e.to_str()).is_some_and(|e| {
            matches!(
                e.to_ascii_lowercase().as_str(),
                "ttf" | "otf" | "ttc" | "woff2"
            )
        }) && let Some(stem) = p
            .file_stem()
            .and_then(|s| s.to_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.insert(stem.to_owned());
        }
    }
}
