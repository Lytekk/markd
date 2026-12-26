//! The WSL 9P redirector creates siblings using the distro umask (often
//! 0644) and does not expose the Linux mode via Win32 permissions. Only for
//! an authorized WSL UNC replacement, create a private sibling before
//! writing any draft bytes, then copy the current mode before final compare.
//! Never chmod the original or an already-published path.

use super::WriteError;
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::{ffi::OsStringExt, process::CommandExt};
use std::path::{Component, Path, PathBuf, Prefix};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tempfile::NamedTempFile;
use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_DELETE;
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

fn distribution(path: &Path) -> Option<&str> {
    let Component::Prefix(prefix) = path.components().next()? else {
        return None;
    };
    let (Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share)) = prefix.kind() else {
        return None;
    };
    let server = server.to_str()?;
    if server.eq_ignore_ascii_case("wsl$") || server.eq_ignore_ascii_case("wsl.localhost") {
        Some(share.to_str().unwrap_or_default())
    } else {
        None
    }
}

fn file_id(file: &File) -> Result<u64, WriteError> {
    super::windows_metadata::identity(file)
        .map(|(_, id)| id)
        .map_err(|_| WriteError::WslPermissions)
}

// No shell, environment imports, user site or working-directory imports.
// Open each component without following links and match the Linux inodes
// against the actual open Windows handles. Unsupported ownership, ACLs or
// special bits fail closed instead of silently changing access.
const SET_MODE: &str = r#"
import os, stat, sys
def require(ok):
    if not ok:
        sys.exit(1)
require(os.getuid() == os.geteuid() != 0)
stage, stage_id, source, source_id = sys.argv[1:]
directory = os.open('/', os.O_DIRECTORY | os.O_PATH)
parts = source.split('/')
for part in parts[:-1]:
    directory = os.open(part, os.O_DIRECTORY | os.O_PATH | os.O_NOFOLLOW, dir_fd=directory)
def regular(name, expected):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    s = os.fstat(fd)
    require(stat.S_ISREG(s.st_mode) and s.st_ino == int(expected))
    require('system.posix_acl_access' not in os.listxattr(fd))
    return fd, s
if stage_id == '-':
    fd = os.open(stage, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        dst = os.fstat(fd)
        require(stat.S_IMODE(dst.st_mode) == 0o600 and 'system.posix_acl_access' not in os.listxattr(fd))
    except BaseException:
        os.unlink(stage, dir_fd=directory)
        raise
else:
    fd, dst = regular(stage, stage_id)
    require(dst.st_nlink == 1 and dst.st_uid == os.geteuid() and stat.S_IMODE(dst.st_mode) == 0o600)
    _, src = regular(parts[-1], source_id)
    require((src.st_dev, src.st_uid, src.st_gid) == (dst.st_dev, dst.st_uid, dst.st_gid))
    mode = stat.S_IMODE(src.st_mode)
    require(mode <= 0o777 and mode & 0o200)
    os.fchmod(fd, mode)
    os.fsync(fd)
    require(stat.S_IMODE(os.fstat(fd).st_mode) == mode)
print(dst.st_ino)
"#;

fn set_mode(
    distro: &str,
    target: &Path,
    path: &Path,
    ids: Option<(u64, u64)>,
) -> Result<u64, WriteError> {
    let fail = WriteError::WslPermissions;
    if distro.is_empty() || distro.starts_with('-') || target.parent() != path.parent() {
        return Err(fail);
    }
    let mut parts = Vec::new();
    for part in target.components().skip(2) {
        let Component::Normal(name) = part else {
            return Err(fail);
        };
        parts.push(name.to_str().ok_or(WriteError::WslPermissions)?);
    }
    let mut dir = [0u16; 260];
    // SAFETY: the buffer length is passed in UTF-16 code units. Do not
    // search the user's PATH or current directory for this executable.
    let len = unsafe { GetSystemDirectoryW(dir.as_mut_ptr(), dir.len() as u32) } as usize;
    if len == 0 || len >= dir.len() {
        return Err(fail);
    }
    let system = PathBuf::from(OsString::from_wide(&dir[..len]));
    let mut child = Command::new(system.join("wsl.exe"))
        .current_dir(system)
        .args([
            "--distribution",
            distro,
            "--cd",
            "/",
            "--exec",
            "/usr/bin/python3",
            "-I",
            "-S",
            "-B",
            "-c",
            SET_MODE,
        ])
        .arg(path.file_name().ok_or(WriteError::WslPermissions)?)
        .arg(ids.map_or_else(|| "-".into(), |(stage, _)| stage.to_string()))
        .arg(parts.join("/"))
        .arg(ids.map_or_else(|| "-".into(), |(_, source)| source.to_string()))
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| WriteError::WslPermissions)?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return Err(fail),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(fail);
            }
        }
    }
    // Require a positive reply tied to the Windows staging handle. A
    // successful launcher exit on its own is insufficient.
    let mut reply = String::new();
    child
        .stdout
        .take()
        .ok_or(WriteError::WslPermissions)?
        .take(32)
        .read_to_string(&mut reply)
        .map_err(|_| WriteError::WslPermissions)?;
    reply.trim().parse().map_err(|_| fail)
}

pub(super) fn private_sibling(
    target: &Path,
    dir: &Path,
) -> Result<Option<NamedTempFile>, WriteError> {
    let Some(distro) = distribution(target) else {
        return Ok(None);
    };
    // Start private at creation. Chmod on a normal 0644 temporary would
    // leave any earlier readers able to observe later writes through an fd.
    let temp = tempfile::Builder::new()
        .make_in(dir, |path| {
            let expected = set_mode(distro, target, path, None)
                .map_err(|_| io::Error::other("Cannot create private WSL sibling"))?;
            let file = File::options()
                .read(true)
                .write(true)
                .share_mode(FILE_SHARE_DELETE)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(path)?;
            if file_id(&file).ok() != Some(expected) || !file.metadata()?.is_file() {
                return Err(io::Error::other("WSL sibling identity changed"));
            }
            Ok(file)
        })
        .map_err(|_| WriteError::WslPermissions)?;
    Ok(Some(temp))
}

pub(super) fn inherit(
    target: &Path,
    source: &File,
    temp: &NamedTempFile,
) -> Result<(), WriteError> {
    let Some(distro) = distribution(target) else {
        return Ok(());
    };
    let stage = file_id(temp.as_file())?;
    if set_mode(distro, target, temp.path(), Some((stage, file_id(source)?)))? != stage {
        return Err(WriteError::WslPermissions);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_only_wsl_unc_shares() {
        for path in [
            r"\\wsl$\Ubuntu\file.md",
            r"\\?\UNC\WSL.LOCALHOST\Ubuntu\sub\file.md",
        ] {
            assert_eq!(distribution(Path::new(path)), Some("Ubuntu"));
        }
        for path in [
            r"C:\wsl$\Ubuntu\file.md",
            r"\\host\wsl$\file.md",
            r"\\wsl.localhost.other\share\a.md",
        ] {
            assert_eq!(distribution(Path::new(path)), None);
        }
    }
}
