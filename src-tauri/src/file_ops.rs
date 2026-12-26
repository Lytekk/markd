use std::fs;
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use tempfile::NamedTempFile;

#[cfg(windows)]
#[path = "windows_metadata.rs"]
mod windows_metadata;
#[cfg(windows)]
#[path = "windows_publish.rs"]
mod windows_publish;
#[cfg(windows)]
#[path = "wsl_metadata.rs"]
mod wsl_metadata;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DirectoryEntry {
    pub(crate) name: String,
    pub(crate) path: PathBuf,
    pub(crate) is_directory: bool,
}

fn invalid_path_error(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

/// Reject symbolic links and parent traversal in the existing part of an
/// absolute path. This keeps a lexically allowed new child from escaping
/// through an intermediate symlink before the caller opens it.
fn reject_symlink_components(path: &Path) -> io::Result<()> {
    if !path.is_absolute() {
        return Err(invalid_path_error("filesystem paths must be absolute"));
    }

    let mut current = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => current.push(prefix.as_os_str()),
            Component::RootDir => current.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(invalid_path_error("parent traversal is not allowed"));
            }
            Component::Normal(segment) => {
                current.push(segment);
                match fs::symlink_metadata(&current) {
                    Ok(metadata) if metadata.file_type().is_symlink() => {
                        return Err(invalid_path_error("symbolic links are not allowed"));
                    }
                    Ok(_) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => break,
                    Err(error) => return Err(error),
                }
            }
        }
    }

    Ok(())
}

/// Return an existing, canonical path only after rejecting every symlink in
/// its traversal. The canonical result is safe to compare against a scope.
pub(crate) fn canonical_existing_path(path: &Path) -> io::Result<PathBuf> {
    reject_symlink_components(path)?;
    fs::canonicalize(path)
}

/// Canonicalize the existing parent of a new leaf and rebuild that leaf below
/// it. This prevents an authorized lexical path such as `root/link/new.md`
/// from escaping when `link` points outside `root`.
pub(crate) fn canonical_new_child_path(path: &Path) -> io::Result<PathBuf> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| invalid_path_error("new paths require an existing parent"))?;
    let file_name = path
        .file_name()
        .filter(|file_name| !file_name.is_empty())
        .ok_or_else(|| invalid_path_error("new paths require a file or folder name"))?;

    Ok(canonical_existing_path(parent)?.join(file_name))
}

/// Characters Windows forbids in a normalized path component. A verbatim path
/// may legally carry them; a plain path may not, so their presence means the
/// two spellings are not interchangeable.
const WINDOWS_RESERVED_CHARS: &[char] = &['<', '>', ':', '"', '|', '?', '*'];

/// Longest plain Windows path that is guaranteed to resolve without the
/// extended-length prefix.
const WINDOWS_MAX_PLAIN_PATH: usize = 260;

/// Rewrite `\\?\UNC\server\share\...` as `\\server\share\...`, or return None
/// when that rewrite would change meaning.
///
/// The verbatim prefix suppresses Windows path normalization, so stripping it is
/// only safe when the remainder would survive normalization untouched: no `.` or
/// `..` segments, no empty segments, no trailing dots or spaces, no characters
/// that are illegal in a plain path, and a length the plain form supports.
/// Written against `&str` rather than `Path` so it is exercised on every host,
/// not only on Windows where `Path` parses the prefix.
fn simplify_verbatim_unc(path: &str) -> Option<String> {
    const PREFIX: &str = r"\\?\UNC\";
    let remainder = path.strip_prefix(PREFIX)?;
    if remainder.is_empty() {
        return None;
    }

    for segment in remainder.split('\\') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return None;
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return None;
        }
        if segment
            .chars()
            .any(|c| c.is_control() || c == '/' || WINDOWS_RESERVED_CHARS.contains(&c))
        {
            return None;
        }
    }

    let simplified = format!(r"\\{remainder}");
    if simplified.chars().count() > WINDOWS_MAX_PLAIN_PATH {
        return None;
    }
    Some(simplified)
}

/// Resolve a launch argument — a CLI argument or a single-instance forward — to
/// an absolute path, anchoring a relative argument to the launching process's
/// working directory. Parent traversal is refused outright rather than resolved,
/// so a launch argument can never reach outside the directory it was issued from.
pub(crate) fn resolve_launch_path(arg: &str, cwd: &Path) -> Option<PathBuf> {
    if arg.is_empty() {
        return None;
    }
    let path = Path::new(arg);
    if path.is_absolute() {
        return Some(path.to_path_buf());
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return None;
    }
    Some(cwd.join(path))
}

/// The spelling of `path` to hand back to the renderer.
///
/// Canonicalization is required for the scope grant, but on Windows it yields an
/// extended-length (`\\?\`) path. That form is a correct filesystem identity and
/// a poor application identity: the dialog plugin gives the renderer the plain
/// spelling, so one file arrives under two names and becomes two tabs and two
/// Recent Files rows. Hand back the plain spelling whenever it is unambiguous.
/// This grants no authority — every renderer path is canonicalized and
/// re-checked against the scope on each use.
pub(crate) fn display_path(path: &Path) -> PathBuf {
    let simplified = dunce::simplified(path);
    match simplified.to_str().and_then(simplify_verbatim_unc) {
        Some(unc) => PathBuf::from(unc),
        None => simplified.to_path_buf(),
    }
}

#[derive(Debug, serde::Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum ExpectedDisk {
    Existing { content: String },
    Missing {},
}

#[derive(Debug)]
pub(crate) enum WriteError {
    Conflict,
    #[cfg(windows)]
    WslPermissions,
    Io(io::Error),
}

impl From<io::Error> for WriteError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

// One lock also covers aliases, case variants and local renames/removals.
// Staging and syncing a private sibling need no exclusion.
pub(crate) fn lock_mutations() -> io::Result<MutexGuard<'static, ()>> {
    static MUTATIONS: Mutex<()> = Mutex::new(());
    MUTATIONS
        .lock()
        .map_err(|_| io::Error::other("file operation interrupted"))
}

fn existing_error(error: io::Error) -> WriteError {
    match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::UnexpectedEof => WriteError::Conflict,
        _ => WriteError::Io(error),
    }
}

fn existing_metadata(target: &Path) -> Result<fs::Metadata, WriteError> {
    let metadata = fs::symlink_metadata(target).map_err(existing_error)?;
    if !metadata.is_file() {
        return Err(WriteError::Conflict);
    }
    Ok(metadata)
}

fn open_document(target: &Path, writable: bool) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true).write(writable);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        // Deny writers AND rename/delete for the entire comparison. A busy
        // file fails closed. Never retry with more permissive sharing.
        options
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(target)
}

/// Snapshot an authorized picker destination. Only a missing leaf permits
/// creation. A failed read (including invalid UTF-8) cannot grant overwrite.
pub(crate) fn read_expected(target: &Path) -> io::Result<ExpectedDisk> {
    match fs::symlink_metadata(target) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(ExpectedDisk::Missing {})
        }
        Err(error) => return Err(error),
        Ok(metadata) if !metadata.is_file() => return Err(invalid_path_error("expected a file")),
        Ok(_) => {}
    }
    let mut content = String::new();
    open_document(target, false)?.read_to_string(&mut content)?;
    Ok(ExpectedDisk::Existing { content })
}

/// Check the actual file after staging. An unchanged save needs only read
/// access. For replacement, also require write access without truncating it.
fn verify_existing(
    target: &Path,
    expected: &[u8],
    staged_permissions: Option<&fs::Permissions>,
) -> Result<(), WriteError> {
    existing_metadata(target)?;
    let file = open_document(target, staged_permissions.is_some()).map_err(existing_error)?;
    verify_handle(&file, target, expected, staged_permissions)
}

fn verify_handle(
    mut file: &fs::File,
    _target: &Path,
    expected: &[u8],
    staged_permissions: Option<&fs::Permissions>,
) -> Result<(), WriteError> {
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.len() != expected.len() as u64
        || staged_permissions.is_some_and(|permissions| *permissions != metadata.permissions())
    {
        return Err(WriteError::Conflict);
    }
    // Compare raw bytes, including any BOM, line endings and final newline.
    // Bound memory even if an external process substituted a very large file.
    let mut buffer = [0; 32 * 1024];
    for chunk in expected.chunks(buffer.len()) {
        let actual = &mut buffer[..chunk.len()];
        file.read_exact(actual).map_err(existing_error)?;
        if actual != chunk {
            return Err(WriteError::Conflict);
        }
    }
    if file.read(&mut buffer[..1])? != 0 {
        return Err(WriteError::Conflict);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // An open descriptor alone can still point at a displaced inode.
        let version = |m: &fs::Metadata| (m.dev(), m.ino(), m.len(), m.ctime(), m.ctime_nsec());
        if version(&metadata) != version(&existing_metadata(_target)?) {
            return Err(WriteError::Conflict);
        }
    }
    Ok(())
}

enum PendingWrite<'a> {
    Unchanged(&'a [u8]),
    Create(NamedTempFile),
    Replace {
        temp: NamedTempFile,
        expected: &'a [u8],
        permissions: fs::Permissions,
    },
}

fn stage_write<'a>(
    target: &Path,
    bytes: &[u8],
    expected: &'a ExpectedDisk,
) -> Result<PendingWrite<'a>, WriteError> {
    let dir = target
        .parent()
        .ok_or_else(|| invalid_path_error("missing parent"))?;
    let stage = |permissions: Option<&fs::Permissions>| -> Result<NamedTempFile, WriteError> {
        #[cfg(windows)]
        let mut temp = if permissions.is_some() {
            windows_metadata::replacement_sibling(target, dir)?
        } else {
            NamedTempFile::new_in(dir)?
        };
        #[cfg(not(windows))]
        let mut temp = NamedTempFile::new_in(dir)?;
        #[cfg(not(windows))]
        if let Some(permissions) = permissions {
            temp.as_file().set_permissions(permissions.clone())?;
        }
        temp.write_all(bytes)?;
        temp.as_file().sync_all()?;
        Ok(temp)
    };
    match expected {
        ExpectedDisk::Existing { content } if content.as_bytes() == bytes => {
            Ok(PendingWrite::Unchanged(content.as_bytes()))
        }
        ExpectedDisk::Existing { content } => {
            let permissions = existing_metadata(target)?.permissions();
            if permissions.readonly() {
                // A stale baseline is still a conflict on a readable protected
                // file. Never make the disposable sibling read-only on Windows.
                verify_existing(target, content.as_bytes(), None)?;
                return Err(io::Error::from(io::ErrorKind::PermissionDenied).into());
            }
            Ok(PendingWrite::Replace {
                temp: stage(Some(&permissions))?,
                expected: content.as_bytes(),
                permissions,
            })
        }
        ExpectedDisk::Missing {} => {
            match fs::symlink_metadata(target) {
                Ok(_) => return Err(WriteError::Conflict),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            Ok(PendingWrite::Create(stage(None)?))
        }
    }
}

fn publish_write(target: &Path, pending: PendingWrite<'_>) -> Result<(), WriteError> {
    let guard = lock_mutations()?;
    reject_symlink_components(target)?;
    match pending {
        PendingWrite::Unchanged(expected) => return verify_existing(target, expected, None),
        PendingWrite::Create(temp) => {
            // The atomic no-clobber operation decides a race with another creator.
            temp.persist_noclobber(target).map_err(|error| {
                // Windows may also report access denied for a directory or
                // protected file which arrived while the sibling was syncing.
                if error.error.kind() == io::ErrorKind::AlreadyExists
                    || fs::symlink_metadata(target).is_ok()
                {
                    WriteError::Conflict
                } else {
                    WriteError::Io(error.error)
                }
            })?;
        }
        PendingWrite::Replace {
            temp,
            expected,
            permissions,
        } => {
            #[cfg(windows)]
            {
                if let Some(api) = windows_publish::supported(&temp, target) {
                    return api.replace(target, temp, expected, &permissions, || {});
                }
                windows_publish::replace_without_transaction(target, temp, expected, &permissions)?;
            }
            // Portable fallback for shares and volumes without transactions.
            // Keep these adjacent: an external process can still race the
            // final interval on filesystems without a conditional rename.
            #[cfg(not(windows))]
            {
                verify_existing(target, expected, Some(&permissions))?;
                temp.persist(target).map_err(|error| error.error)?;
            }
        }
    }
    drop(guard);

    // The rename has already happened: the new contents are visible to every
    // reader from here on. Syncing the directory only makes that rename durable
    // across a power loss, so a failure is a weaker-durability warning, not a
    // failed save. Propagating it told the user their document "could not be
    // saved" and left the buffer dirty for a write that had in fact landed.
    #[cfg(unix)]
    if let Some(handle) = target.parent().and_then(|dir| fs::File::open(dir).ok()) {
        let _ = handle.sync_all();
    }

    Ok(())
}

/// The caller supplies the authorized canonical path and the exact disk
/// version that the user edited or agreed to replace.
pub(crate) fn write_atomic(
    target: &Path,
    bytes: &[u8],
    expected: &ExpectedDisk,
) -> Result<(), WriteError> {
    publish_write(target, stage_write(target, bytes, expected)?)
}

/// List immediate directory children without following or exposing symlinks for
/// renderer recursion.
pub(crate) fn read_directory(path: &Path) -> io::Result<Vec<DirectoryEntry>> {
    let mut entries = Vec::new();
    for item in fs::read_dir(path)? {
        let item = item?;
        let file_type = item.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        entries.push(DirectoryEntry {
            name: item.file_name().to_string_lossy().to_string(),
            path: item.path(),
            is_directory: file_type.is_dir(),
        });
    }
    Ok(entries)
}

/// Atomically create one new file. Existing files and dangling symlinks fail.
pub(crate) fn create_file(path: &Path) -> io::Result<()> {
    let _guard = lock_mutations()?;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map(|_| ())
}

/// Create exactly one directory; callers must already hold a directory grant.
pub(crate) fn create_folder(path: &Path) -> io::Result<()> {
    let _guard = lock_mutations()?;
    fs::create_dir(path)
}

/// Use the platform's atomic no-replace rename primitive. Unsupported filesystems
/// return an error instead of reintroducing a check-then-rename race.
pub(crate) fn rename_without_overwrite(from: &Path, to: &Path) -> io::Result<()> {
    let _guard = lock_mutations()?;
    renamore::rename_exclusive(from, to)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::error::Error;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use tempfile::tempdir;

    fn make_read_only(path: &Path) -> io::Result<Option<fs::Permissions>> {
        let original = fs::metadata(path)?.permissions();
        let mut protected = original.clone();
        protected.set_readonly(true);
        fs::set_permissions(path, protected)?;
        // The WSL redirector can acknowledge SetFileAttributes without
        // changing permissions. Never claim to have tested a read-only file
        // if that precondition could not be established.
        #[cfg(windows)]
        if matches!(path.components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), std::path::Prefix::UNC(..) | std::path::Prefix::VerbatimUNC(..)))
            && !fs::metadata(path)?.permissions().readonly()
        {
            eprintln!("Skipped read-only attribute test on an unsupported share");
            return Ok(None);
        }
        assert!(fs::metadata(path)?.permissions().readonly());
        Ok(Some(original))
    }

    #[test]
    fn simplifies_a_plain_verbatim_unc_path() {
        assert_eq!(
            simplify_verbatim_unc(r"\\?\UNC\wsl.localhost\Ubuntu\home\me\notes.md").as_deref(),
            Some(r"\\wsl.localhost\Ubuntu\home\me\notes.md"),
        );
    }

    #[test]
    fn leaves_non_verbatim_unc_input_alone() {
        for input in [
            r"\\server\share\notes.md",
            r"\\?\C:\notes.md",
            "/home/me/notes.md",
            r"\\?\UNC\",
            "",
        ] {
            assert_eq!(simplify_verbatim_unc(input), None, "{input}");
        }
    }

    #[test]
    fn refuses_to_simplify_when_the_plain_form_would_be_reinterpreted() {
        // The verbatim prefix suppresses Windows path normalization. Stripping it
        // is only safe when the remainder survives normalization untouched.
        for input in [
            r"\\?\UNC\server\share\..\escape.md",
            r"\\?\UNC\server\share\.\here.md",
            r"\\?\UNC\server\share\trailing.",
            r"\\?\UNC\server\share\trailing ",
            r"\\?\UNC\server\share\wild*card.md",
            r#"\\?\UNC\server\share\quo"te.md"#,
            r"\\?\UNC\server\\share\empty.md",
        ] {
            assert_eq!(simplify_verbatim_unc(input), None, "{input}");
        }
    }

    #[test]
    fn refuses_to_simplify_a_path_that_needs_the_extended_length_prefix() {
        let long = format!(r"\\?\UNC\server\share\{}.md", "a".repeat(300));
        assert_eq!(simplify_verbatim_unc(&long), None);
    }

    #[test]
    fn display_path_is_identity_for_an_ordinary_absolute_path() {
        let dir = tempdir().expect("tempdir");
        let target = dir.path().join("notes.md");
        assert_eq!(display_path(&target), target);
    }

    #[cfg(windows)]
    #[test]
    fn display_path_returns_the_plain_windows_spelling() {
        // Both extended-length forms canonicalize() can produce must collapse to
        // the spelling a file dialog would hand the renderer, or the same file
        // opens as two tabs.
        assert_eq!(
            display_path(Path::new(r"\\?\C:\notes\a.md")),
            PathBuf::from(r"C:\notes\a.md"),
        );
        assert_eq!(
            display_path(Path::new(r"\\?\UNC\wsl.localhost\Ubuntu\home\me\a.md")),
            PathBuf::from(r"\\wsl.localhost\Ubuntu\home\me\a.md"),
        );
    }

    #[test]
    fn resolve_launch_path_keeps_an_absolute_argument() {
        let dir = tempdir().expect("tempdir");
        let absolute = dir.path().join("notes.md");
        let cwd = Path::new("/definitely/not/used");
        assert_eq!(
            resolve_launch_path(&absolute.to_string_lossy(), cwd).as_deref(),
            Some(absolute.as_path()),
        );
    }

    #[test]
    fn resolve_launch_path_anchors_a_relative_argument_to_the_launching_directory() {
        // A shell can hand either entry point a relative argument; the caller's
        // working directory is the only correct anchor for it.
        let cwd = tempdir().expect("tempdir");
        assert_eq!(
            resolve_launch_path("notes.md", cwd.path()).as_deref(),
            Some(cwd.path().join("notes.md").as_path()),
        );
    }

    #[test]
    fn resolve_launch_path_refuses_parent_traversal_and_empty_arguments() {
        let cwd = tempdir().expect("tempdir");
        assert_eq!(resolve_launch_path("../escape.md", cwd.path()), None);
        assert_eq!(resolve_launch_path("a/../../escape.md", cwd.path()), None);
        assert_eq!(resolve_launch_path("", cwd.path()), None);
    }

    #[cfg(windows)]
    #[test]
    fn display_path_keeps_a_path_that_needs_the_extended_length_prefix() {
        let long = format!(r"\\?\C:\{}\a.md", "d".repeat(300));
        assert_eq!(display_path(Path::new(&long)), PathBuf::from(&long));
    }

    fn existing(content: &str) -> ExpectedDisk {
        ExpectedDisk::Existing {
            content: content.into(),
        }
    }

    #[test]
    fn atomic_write_replaces_existing_contents() -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        fs::write(&target, "old document")?;

        write_atomic(&target, b"new document", &existing("old document"))?;

        assert_eq!(fs::read_to_string(&target)?, "new document");
        Ok(())
    }

    #[test]
    fn long_unicode_destination_reopens_exact_bytes_after_create_and_replace(
    ) -> Result<(), WriteError> {
        let dir = tempdir()?;
        let mut folder = dir.path().to_owned();
        for n in 0..8 {
            folder.push(format!("chapter {n} - 文書 - {}", "abc".repeat(6)));
        }
        fs::create_dir_all(&folder)?;
        let target = canonical_new_child_path(&folder.join("notes e\u{301} 🚦.md"))?;
        let original = "\u{feff}café 👩🏽‍💻\r\n".repeat(40_000);
        write_atomic(&target, original.as_bytes(), &read_expected(&target)?)?;
        let canonical = canonical_existing_path(&target)?;
        assert_eq!(fs::read(&canonical)?, original.as_bytes());
        let expected = read_expected(&canonical)?;
        let edited = original + "last line";
        write_atomic(&canonical, edited.as_bytes(), &expected)?;
        assert_eq!(fs::read_to_string(&canonical)?, edited);
        assert!(matches!(
            write_atomic(&canonical, b"stale", &expected),
            Err(WriteError::Conflict)
        ));
        assert_eq!(fs::read_to_string(display_path(&canonical))?, edited);
        assert_eq!(fs::read_dir(folder)?.count(), 1);
        Ok(())
    }

    #[test]
    fn a_late_read_only_change_stops_a_staged_replacement() -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        fs::write(&target, "old")?;
        let expected = existing("old");
        let staged = stage_write(&target, b"new", &expected)?;
        let Some(original) = make_read_only(&target)? else {
            return Ok(());
        };
        let result = publish_write(&target, staged);
        let read_only = fs::metadata(&target)?.permissions().readonly();
        fs::set_permissions(&target, original)?;
        assert!(result.is_err());
        assert!(read_only);
        assert_eq!(fs::read(&target)?, b"old");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[test]
    fn picker_baseline_distinguishes_missing_empty_and_unreadable() -> io::Result<()> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        assert!(matches!(read_expected(&target)?, ExpectedDisk::Missing {}));
        for value in ["", "\u{feff}one\r\ntwo\n\0"] {
            fs::write(&target, value)?;
            assert!(
                matches!(read_expected(&target)?, ExpectedDisk::Existing { content } if content == value)
            );
        }
        fs::write(&target, [0xff])?;
        assert_eq!(
            read_expected(&target).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        assert!(matches!(
            write_atomic(&target, b"new", &existing("x")),
            Err(WriteError::Conflict)
        ));
        assert_eq!(fs::read(&target)?, [0xff]);
        assert!(read_expected(dir.path()).is_err());
        Ok(())
    }

    #[test]
    fn stale_or_deleted_disk_never_accepts_a_save_even_for_unchanged_content() -> io::Result<()> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        let expected = existing("original");
        fs::write(&target, "outside")?;
        for content in ["original!", "original", "outside"] {
            assert!(matches!(
                write_atomic(&target, content.as_bytes(), &expected),
                Err(WriteError::Conflict)
            ));
            assert_eq!(fs::read(&target)?, b"outside");
        }
        fs::remove_file(&target)?;
        for content in ["original!", "original"] {
            assert!(matches!(
                write_atomic(&target, content.as_bytes(), &expected),
                Err(WriteError::Conflict)
            ));
        }
        assert_eq!(fs::read_dir(dir.path())?.count(), 0);
        Ok(())
    }

    #[test]
    fn unchanged_bytes_keep_file_identity_and_require_exact_disk_bytes() -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        let bytes = "\u{feff}a\r\nb\n".repeat(5000);
        fs::write(&target, &bytes)?;
        // Observe the original file through a held reader. This works on
        // shares without hard-link support too. A rename would leave this
        // reader pointing at a different file from the next in-place edit.
        let mut reader = fs::File::open(&target)?;
        let expected = read_expected(&target)?;
        write_atomic(&target, bytes.as_bytes(), &expected)?;
        let changed = bytes.strip_suffix('\n').unwrap().to_owned() + "\r";
        fs::write(&target, &changed)?;
        let mut observed = Vec::new();
        reader.read_to_end(&mut observed)?;
        assert_eq!(observed, changed.as_bytes());
        assert!(matches!(
            write_atomic(&target, b"new", &expected),
            Err(WriteError::Conflict)
        ));
        assert_eq!(fs::read(&target)?, changed.as_bytes());
        Ok(())
    }

    #[test]
    fn external_change_or_deletion_after_sync_aborts_publication() -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        let expected = existing("old");
        fs::write(&target, "old")?;
        let staged = stage_write(&target, b"mine", &expected)?;
        fs::write(&target, "new")?;
        assert!(matches!(
            publish_write(&target, staged),
            Err(WriteError::Conflict)
        ));
        assert_eq!(fs::read(&target)?, b"new");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);

        let expected = read_expected(&target)?;
        let staged = stage_write(&target, b"mine", &expected)?;
        fs::remove_file(&target)?;
        assert!(matches!(
            publish_write(&target, staged),
            Err(WriteError::Conflict)
        ));
        assert_eq!(fs::read_dir(dir.path())?.count(), 0);
        Ok(())
    }

    #[test]
    fn missing_publishes_once_and_never_overwrites_a_new_arrival() -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        let missing = ExpectedDisk::Missing {};
        let staged = stage_write(&target, b"mine", &missing)?;
        assert!(!target.exists());
        write_atomic(&target, b"", &missing)?;
        assert!(matches!(
            publish_write(&target, staged),
            Err(WriteError::Conflict)
        ));
        assert!(matches!(
            write_atomic(&target, b"", &missing),
            Err(WriteError::Conflict)
        ));
        assert_eq!(fs::read(&target)?, b"");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[test]
    fn overlapping_writers_with_one_baseline_have_one_winner() -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        fs::write(&target, "old")?;
        let expected = existing("old");
        let first = stage_write(&target, b"first", &expected)?;
        let second = stage_write(&target, b"second", &expected)?;
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let writer = scope.spawn(|| {
                barrier.wait();
                publish_write(&target, first)
            });
            barrier.wait();
            let other = publish_write(&target, second);
            (writer.join().unwrap(), other)
        });
        let winner = match results {
            (Ok(()), Err(WriteError::Conflict)) => "first",
            (Err(WriteError::Conflict), Ok(())) => "second",
            _ => panic!("expected exactly one conflict, got {results:?}"),
        };
        assert_eq!(fs::read_to_string(&target)?, winner);
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[test]
    fn read_only_file_allows_a_clean_noop_but_no_replacement() -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        fs::write(&target, "old")?;
        let Some(original) = make_read_only(&target)? else {
            return Ok(());
        };
        let clean = write_atomic(&target, b"old", &existing("old"));
        let changed = write_atomic(&target, b"new", &existing("old"));
        let still_protected = fs::metadata(&target)?.permissions().readonly();
        fs::set_permissions(&target, original)?;
        clean?;
        assert!(
            matches!(changed, Err(WriteError::Io(e)) if e.kind() == io::ErrorKind::PermissionDenied)
        );
        assert!(still_protected);
        assert_eq!(fs::read(&target)?, b"old");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn staged_save_rejects_a_substituted_symlink_even_with_matching_content(
    ) -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        let other = dir.path().join("other.md");
        fs::write(&target, "old")?;
        fs::write(&other, "old")?;
        let expected = existing("old");
        let staged = stage_write(&target, b"new", &expected)?;
        fs::remove_file(&target)?;
        symlink(&other, &target)?;
        assert!(publish_write(&target, staged).is_err());
        assert!(read_expected(&target).is_err());
        assert!(target.is_symlink());
        assert_eq!(fs::read(&other)?, b"old");
        assert_eq!(fs::read_dir(dir.path())?.count(), 2);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn failed_rename_never_falls_back_to_a_direct_write() -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        fs::write(&target, "old")?;
        let expected = existing("old");
        let staged = stage_write(&target, b"new", &expected)?;
        let PendingWrite::Replace { temp, .. } = &staged else {
            panic!()
        };
        fs::remove_file(temp.path())?;
        assert!(matches!(
            publish_write(&target, staged),
            Err(WriteError::Io(_))
        ));
        assert_eq!(fs::read(&target)?, b"old");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn changed_save_keeps_windows_attributes_and_named_streams() -> Result<(), WriteError> {
        use std::os::windows::{ffi::OsStrExt, fs::MetadataExt};
        use windows_sys::Win32::Storage::FileSystem::{
            SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NOT_CONTENT_INDEXED,
        };

        let dir = tempdir()?;
        let target = dir.path().join("metadata.md");
        let name: Vec<u16> = target.as_os_str().encode_wide().chain([0]).collect();
        let stream = target.with_extension("md:zone-test");
        let empty = target.with_extension("md:空");
        let binary = [0, 253, 254, 255].repeat(16385);
        fs::write(&target, "before")?;
        fs::write(&stream, &binary)?;
        fs::write(&empty, b"")?;
        let mask = FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED;
        // SAFETY: a live, NUL-terminated path inside the disposable directory.
        assert_ne!(unsafe { SetFileAttributesW(name.as_ptr(), mask) }, 0);
        let check = |text: &str| {
            assert_eq!(fs::read_to_string(&target).unwrap(), text);
            assert_eq!(
                fs::metadata(&target).unwrap().file_attributes() & mask,
                mask
            );
            assert_eq!(fs::read(&stream).unwrap(), binary);
            assert!(fs::read(&empty).unwrap().is_empty());
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        };
        check("before");
        write_atomic(&target, b"before", &existing("before"))?;
        check("before");
        write_atomic(&target, b"edited", &existing("before"))?;
        check("edited");
        assert!(matches!(
            write_atomic(&target, b"stale", &existing("before")),
            Err(WriteError::Conflict)
        ));
        check("edited");
        write_atomic(&target, b"", &existing("edited"))?;
        check("");
        // Also force the non-transactional branch on this same NTFS volume.
        let baseline = existing("");
        let PendingWrite::Replace {
            temp,
            expected,
            permissions,
        } = stage_write(&target, b"fallback", &baseline)?
        else {
            panic!()
        };
        windows_publish::replace_without_transaction(&target, temp, expected, &permissions)?;
        check("fallback");
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn unreadable_named_stream_aborts_without_losing_the_document() -> Result<(), WriteError> {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempdir()?;
        let target = dir.path().join("locked.md");
        let stream = target.with_extension("md:locked");
        fs::write(&target, "old")?;
        fs::write(&stream, "protected")?;
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&stream)?;
        assert!(write_atomic(&target, b"new", &existing("old")).is_err());
        drop(locked);
        assert_eq!(fs::read(&target)?, b"old");
        assert_eq!(fs::read(&stream)?, b"protected");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn transaction_excludes_writers_after_comparison_and_keeps_other_links(
    ) -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        let incoming = dir.path().join("outside.md");
        let other = dir.path().join("another-name.md");
        fs::write(&target, b"old")?;
        fs::write(&incoming, b"outside")?;
        let expected = existing("old");
        let PendingWrite::Replace {
            temp,
            expected,
            permissions,
        } = stage_write(&target, b"new", &expected)?
        else {
            panic!()
        };
        let Some(api) = windows_publish::supported(&temp, &target) else {
            eprintln!("Skipped transaction isolation on an unsupported temporary volume");
            return Ok(());
        };
        fs::hard_link(&target, &other)?;
        let mut checked = false;
        api.replace(&target, temp, expected, &permissions, || {
            // This window intentionally starts AFTER the deny-delete handle
            // has closed. A plain check + MoveFileEx loses this exact race.
            assert_eq!(fs::read(&target).unwrap(), b"old");
            assert!(fs::write(&target, b"outside").is_err());
            assert!(fs::rename(&incoming, &target).is_err());
            assert!(fs::remove_file(&target).is_err());
            assert_eq!(fs::read(&target).unwrap(), b"old");
            checked = true;
        })?;
        assert!(checked);
        assert_eq!(fs::read(&target)?, b"new");
        assert_eq!(fs::read(&other)?, b"old");
        assert_eq!(fs::read(&incoming)?, b"outside");
        assert_eq!(fs::read_dir(dir.path())?.count(), 3);
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn failed_transaction_rolls_back_and_releases_the_target() -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        fs::write(&target, b"old")?;
        let expected = existing("old");
        let PendingWrite::Replace {
            temp,
            expected,
            permissions,
        } = stage_write(&target, b"new", &expected)?
        else {
            panic!()
        };
        let Some(api) = windows_publish::supported(&temp, &target) else {
            eprintln!("Skipped transaction rollback on an unsupported temporary volume");
            return Ok(());
        };
        let staged = temp.path().to_owned();
        let result = api.replace(&target, temp, expected, &permissions, || {
            fs::remove_file(staged).unwrap();
        });
        assert!(matches!(result, Err(WriteError::Io(_))));
        assert_eq!(fs::read(&target)?, b"old");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        fs::write(&target, b"later")?;
        assert_eq!(fs::read(&target)?, b"later");
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn comparison_excludes_writers_and_removal_and_honors_share_denial() -> Result<(), WriteError> {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        fs::write(&target, "old")?;
        let guard = open_document(&target, true)?;
        assert!(fs::write(&target, "outside").is_err());
        assert!(fs::remove_file(&target).is_err());
        drop(guard);

        let expected = existing("old");
        let writer = fs::OpenOptions::new().write(true).open(&target)?;
        assert!(read_expected(&target).is_err());
        assert!(write_atomic(&target, b"new", &expected).is_err());
        drop(writer);
        let deny_delete = fs::OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(&target)?;
        assert!(write_atomic(&target, b"new", &expected).is_err());
        drop(deny_delete);
        assert_eq!(fs::read(&target)?, b"old");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        write_atomic(&target, b"new", &expected)?;
        assert_eq!(fs::read(&target)?, b"new");
        Ok(())
    }

    #[test]
    fn create_file_refuses_an_existing_destination() -> Result<(), Box<dyn Error>> {
        let dir = tempdir()?;
        let target = dir.path().join("existing.md");
        fs::write(&target, "keep")?;

        assert!(create_file(&target).is_err());
        assert_eq!(fs::read_to_string(&target)?, "keep");
        Ok(())
    }

    #[test]
    fn canonical_new_child_path_uses_the_existing_parent() -> Result<(), Box<dyn Error>> {
        let dir = tempdir()?;
        let target = dir.path().join("new.md");

        assert_eq!(
            canonical_new_child_path(&target)?,
            fs::canonicalize(dir.path())?.join("new.md"),
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_does_not_follow_a_predictable_temp_symlink() -> Result<(), WriteError> {
        let dir = tempdir()?;
        let target = dir.path().join("document.md");
        let predictable_temp = dir.path().join(".document.md.markd-tmp");
        let victim = dir.path().join("victim.md");
        fs::write(&victim, "keep this content")?;
        symlink(&victim, &predictable_temp)?;

        write_atomic(&target, b"new document", &ExpectedDisk::Missing {})?;

        assert_eq!(fs::read_to_string(&victim)?, "keep this content");
        assert_eq!(fs::read_to_string(&target)?, "new document");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn read_directory_does_not_expose_a_symlinked_directory_for_recursion(
    ) -> Result<(), Box<dyn Error>> {
        let dir = tempdir()?;
        let outside = tempdir()?;
        let symlinked_dir = dir.path().join("linked-outside");
        symlink(outside.path(), &symlinked_dir)?;

        let entries = read_directory(dir.path())?;

        assert!(entries.iter().all(|entry| entry.name != "linked-outside"));
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn create_file_does_not_follow_a_dangling_symlink() -> Result<(), Box<dyn Error>> {
        let dir = tempdir()?;
        let target = dir.path().join("new.md");
        let outside = dir.path().join("outside.md");
        symlink(&outside, &target)?;

        assert!(create_file(&target).is_err());
        assert!(!outside.exists());
        Ok(())
    }

    #[test]
    fn create_folder_requires_an_existing_authorized_parent() -> Result<(), Box<dyn Error>> {
        let dir = tempdir()?;
        let target = dir.path().join("unapproved-parent").join("child");

        assert!(create_folder(&target).is_err());
        assert!(!target.parent().is_some_and(Path::exists));
        Ok(())
    }

    #[test]
    fn rename_does_not_replace_an_existing_destination() -> Result<(), Box<dyn Error>> {
        let dir = tempdir()?;
        let source = dir.path().join("source.md");
        let destination = dir.path().join("destination.md");
        fs::write(&source, "source")?;
        fs::write(&destination, "destination")?;

        assert!(rename_without_overwrite(&source, &destination).is_err());
        assert_eq!(fs::read_to_string(&source)?, "source");
        assert_eq!(fs::read_to_string(&destination)?, "destination");
        Ok(())
    }

    #[test]
    fn rename_moves_to_a_missing_destination() -> Result<(), Box<dyn Error>> {
        let dir = tempdir()?;
        let source = dir.path().join("source.md");
        let destination = dir.path().join("destination.md");
        fs::write(&source, "source")?;

        rename_without_overwrite(&source, &destination)?;

        assert!(!source.exists());
        assert_eq!(fs::read_to_string(&destination)?, "source");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn canonical_new_child_path_rejects_an_intermediate_symlink() -> Result<(), Box<dyn Error>> {
        let dir = tempdir()?;
        let outside = tempdir()?;
        let linked_parent = dir.path().join("linked-outside");
        symlink(outside.path(), &linked_parent)?;

        let target = linked_parent.join("new.md");

        assert!(canonical_new_child_path(&target).is_err());
        assert!(!outside.path().join("new.md").exists());
        Ok(())
    }
}
