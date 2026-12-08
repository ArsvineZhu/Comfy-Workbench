use std::io;
use std::path::Path;

/// Content-change fingerprint used for SHA-256 caching.
/// On Windows NTFS/ReFS volumes, `change_ns` reads `FILE_BASIC_INFO.ChangeTime`
/// because `st_ctime` on Windows is creation time rather than metadata change time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileFingerprint {
    pub size_bytes: u64,
    pub modified_ns: i128,
    pub change_ns: Option<i128>,
}

pub fn file_fingerprint(path: impl AsRef<Path>) -> Result<FileFingerprint, io::Error> {
    let path_ref = path.as_ref();
    let meta = std::fs::metadata(path_ref)?;
    let modified_ns = meta
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |dur| dur.as_nanos() as i128);

    let change_ns = platform_change_time_ns(path_ref, &meta)?;
    Ok(FileFingerprint {
        size_bytes: meta.len(),
        modified_ns,
        change_ns,
    })
}

#[cfg(windows)]
fn platform_change_time_ns(
    path: &Path,
    _meta: &std::fs::Metadata,
) -> Result<Option<i128>, io::Error> {
    use std::fs::File;
    use std::mem::size_of;
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_BASIC_INFO, FileBasicInfo, GetFileInformationByHandleEx, GetVolumeInformationByHandleW,
    };

    const WINDOWS_TO_UNIX_EPOCH_100NS: i128 = 116_444_736_000_000_000;

    let file = File::open(path)?;
    let handle = file.as_raw_handle() as HANDLE;

    let mut fs_name_buf = [0_u16; 32];
    // SAFETY: `handle` is an open, valid Win32 file handle owned by `file` for the duration of
    // this call. Optional output pointers are null, and `fs_name_buf` is a valid writable UTF-16
    // buffer with length `fs_name_buf.len()`.
    let vol_ok = unsafe {
        GetVolumeInformationByHandleW(
            handle,
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            fs_name_buf.as_mut_ptr(),
            fs_name_buf.len() as u32,
        )
    };
    if vol_ok == 0 {
        return Ok(None);
    }
    let nul_pos = fs_name_buf
        .iter()
        .position(|&ch| ch == 0)
        .unwrap_or(fs_name_buf.len());
    let fs_name = String::from_utf16_lossy(&fs_name_buf[..nul_pos]);
    if !fs_name.eq_ignore_ascii_case("NTFS") && !fs_name.eq_ignore_ascii_case("ReFS") {
        return Ok(None);
    }

    let mut info = FILE_BASIC_INFO {
        CreationTime: 0,
        LastAccessTime: 0,
        LastWriteTime: 0,
        ChangeTime: 0,
        FileAttributes: 0,
    };
    // SAFETY: `handle` is valid, `info` is properly aligned and sized for `FILE_BASIC_INFO`
    // matching `FileBasicInfo`, and we pass `size_of::<FILE_BASIC_INFO>() as u32`.
    let info_ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&raw mut info).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        )
    };
    if info_ok == 0 || info.ChangeTime <= 0 {
        return Ok(None);
    }
    let change_100ns = i128::from(info.ChangeTime);
    let unix_ns = (change_100ns - WINDOWS_TO_UNIX_EPOCH_100NS) * 100;
    Ok(Some(unix_ns))
}

#[cfg(unix)]
fn platform_change_time_ns(
    _path: &Path,
    meta: &std::fs::Metadata,
) -> Result<Option<i128>, io::Error> {
    use std::os::unix::fs::MetadataExt;
    let secs = i128::from(meta.ctime());
    let nsecs = i128::from(meta.ctime_nsec());
    Ok(Some(secs * 1_000_000_000 + nsecs))
}

#[cfg(not(any(windows, unix)))]
fn platform_change_time_ns(
    _path: &Path,
    _meta: &std::fs::Metadata,
) -> Result<Option<i128>, io::Error> {
    Ok(None)
}
