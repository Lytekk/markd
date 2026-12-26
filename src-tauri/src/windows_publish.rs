//! On local Windows volumes supporting transactions, enlist the original
//! file for writing before comparing it. Isolation lasts past handle close
//! through atomic rename and commit. An ordinary deny-delete handle has to
//! close before rename, admitting a last-instant competing writer.
//!
//! TxF is deprecated. Never link it at startup or assume its availability.
//! Unsupported filesystems use the portable guarded rename. Once selected,
//! any failure aborts this save, never a retry with weaker protection.

use super::{existing_error, open_document, verify_handle, WriteError};
use std::ffi::{c_void, OsStr, OsString};
use std::fs::{File, Permissions};
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Component, Path, Prefix};
use std::ptr::{null, null_mut};
use std::sync::OnceLock;
use tempfile::NamedTempFile;
use windows_sys::core::{s, w, GUID};
use windows_sys::Win32::Foundation::{
    ERROR_HANDLE_EOF, ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED, GENERIC_READ, GENERIC_WRITE,
    HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::{
    FileBasicInfo, FindClose, FindFirstStreamW, FindNextStreamW, FindStreamInfoStandard,
    GetVolumeInformationByHandleW, MoveFileExW, SetFileInformationByHandle, DELETE,
    FILE_ATTRIBUTE_ARCHIVE, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NOT_CONTENT_INDEXED,
    FILE_ATTRIBUTE_SYSTEM, FILE_BASIC_INFO, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
    LPPROGRESS_ROUTINE, MOVEFILE_REPLACE_EXISTING, OPEN_EXISTING, TXFS_MINIVERSION,
    WIN32_FIND_STREAM_DATA,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleHandleW, GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use windows_sys::Win32::System::SystemServices::{FILE_NAMED_STREAMS, FILE_SUPPORTS_TRANSACTIONS};

type Proc = unsafe extern "system" fn() -> isize;
type Begin = unsafe extern "system" fn(
    *mut SECURITY_ATTRIBUTES,
    *mut GUID,
    u32,
    u32,
    u32,
    u32,
    *const u16,
) -> HANDLE;
type Open = unsafe extern "system" fn(
    *const u16,
    u32,
    u32,
    *const SECURITY_ATTRIBUTES,
    u32,
    u32,
    HANDLE,
    HANDLE,
    *const TXFS_MINIVERSION,
    *const c_void,
) -> HANDLE;
type Move = unsafe extern "system" fn(
    *const u16,
    *const u16,
    LPPROGRESS_ROUTINE,
    *const c_void,
    u32,
    HANDLE,
) -> i32;
type Finish = unsafe extern "system" fn(HANDLE) -> i32;

pub(super) struct Transactions {
    begin: Begin,
    open: Open,
    rename: Move,
    commit: Finish,
    rollback: Finish,
}

fn load() -> Option<Transactions> {
    // SAFETY: Resolve the documented Win32 signatures above from OS modules
    // only. Keep the DLL loaded for the process lifetime of these pointers.
    unsafe {
        let kernel = GetModuleHandleW(w!("kernel32.dll"));
        let ktm = LoadLibraryExW(w!("ktmw32.dll"), null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32);
        if kernel.is_null() || ktm.is_null() {
            return None;
        }
        Some(Transactions {
            begin: std::mem::transmute::<Proc, Begin>(GetProcAddress(
                ktm,
                s!("CreateTransaction"),
            )?),
            open: std::mem::transmute::<Proc, Open>(GetProcAddress(
                kernel,
                s!("CreateFileTransactedW"),
            )?),
            rename: std::mem::transmute::<Proc, Move>(GetProcAddress(
                kernel,
                s!("MoveFileTransactedW"),
            )?),
            commit: std::mem::transmute::<Proc, Finish>(GetProcAddress(
                ktm,
                s!("CommitTransaction"),
            )?),
            rollback: std::mem::transmute::<Proc, Finish>(GetProcAddress(
                ktm,
                s!("RollbackTransaction"),
            )?),
        })
    }
}

pub(super) fn supported(temp: &NamedTempFile, target: &Path) -> Option<&'static Transactions> {
    let Some(Component::Prefix(prefix)) = target.components().next() else {
        return None;
    };
    if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) {
        return None;
    }
    if volume_flags(temp.as_file())? & FILE_SUPPORTS_TRANSACTIONS == 0 {
        return None;
    }
    static API: OnceLock<Option<Transactions>> = OnceLock::new();
    API.get_or_init(load).as_ref()
}

fn volume_flags(file: &File) -> Option<u32> {
    let mut flags = 0;
    // SAFETY: the same-directory staging handle is live and only the flags
    // output is requested. A share may lack volume information altogether.
    let ok = unsafe {
        GetVolumeInformationByHandleW(
            file.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            &mut flags,
            null_mut(),
            0,
        )
    };
    (ok != 0).then_some(flags)
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

// tempfile's Windows persist resets all attributes to NORMAL. Instead, set
// the ordinary user flags on the sibling handle and publish it directly.
// Never clear or modify attributes on the original file.
fn preserve_metadata(target: &Path, file: &File, path: &Path, staged: &File) -> io::Result<()> {
    let flags = file.metadata()?.file_attributes();
    let info = FILE_BASIC_INFO {
        FileAttributes: FILE_ATTRIBUTE_ARCHIVE
            | (flags
                & (FILE_ATTRIBUTE_HIDDEN
                    | FILE_ATTRIBUTE_SYSTEM
                    | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED)),
        ..Default::default()
    };
    // SAFETY: the buffer and writable staging handle are live for the call.
    if unsafe {
        SetFileInformationByHandle(
            staged.as_raw_handle(),
            FileBasicInfo,
            std::ptr::from_ref(&info).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    copy_streams(target, path, staged)
}

/// Win32 returns a :name:$DATA suffix, including the unnamed ::$DATA
/// stream. Use the raw UTF-16 name and never interpret it as a child path.
fn stream_path(path: &Path, name: &OsStr) -> OsString {
    let mut path = path.as_os_str().to_owned();
    path.push(name);
    path
}

fn copy_streams(target: &Path, path: &Path, staged: &File) -> io::Result<()> {
    struct Search(HANDLE);
    impl Drop for Search {
        fn drop(&mut self) {
            // SAFETY: the sole owner of a successful FindFirstStreamW handle.
            unsafe {
                FindClose(self.0);
            }
        }
    }
    let mut data = WIN32_FIND_STREAM_DATA::default();
    // SAFETY: a NUL-terminated path and the output type for FindStreamInfoStandard.
    let raw = unsafe {
        FindFirstStreamW(
            wide(target).as_ptr(),
            FindStreamInfoStandard,
            std::ptr::from_mut(&mut data).cast(),
            0,
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        let error = io::Error::last_os_error();
        // Documented response for a filesystem without streams. Never
        // interpret enumeration failure on a stream-capable volume as empty.
        if matches!(
            error.raw_os_error().map(|e| e as u32),
            Some(ERROR_INVALID_PARAMETER | ERROR_NOT_SUPPORTED)
        ) && volume_flags(staged).is_some_and(|flags| flags & FILE_NAMED_STREAMS == 0)
        {
            return Ok(());
        }
        return Err(error);
    }
    let search = Search(raw);
    loop {
        let name = data.cStreamName.split(|&c| c == 0).next().unwrap();
        if !name.iter().copied().eq("::$DATA".encode_utf16()) {
            if name.first() != Some(&u16::from(b':'))
                || name
                    .iter()
                    .any(|&c| c == u16::from(b'/') || c == u16::from(b'\\'))
                || data.StreamSize < 0
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Invalid stream name",
                ));
            }
            let name = OsString::from_wide(name);
            // Rust's default sharing lets this read coexist with our own
            // transacted writer. The primary deny-write/delete handle stays
            // live. An inaccessible stream aborts the whole save.
            let input = File::options()
                .read(true)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(stream_path(target, &name))?;
            let mut output = File::options()
                .write(true)
                .create_new(true)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(stream_path(path, &name))?;
            if io::copy(
                &mut io::Read::take(input, data.StreamSize as u64 + 1),
                &mut output,
            )? != data.StreamSize as u64
            {
                return Err(io::Error::other("Stream changed while saving"));
            }
            output.sync_all()?;
        }
        // SAFETY: search and the output buffer remain live.
        if unsafe { FindNextStreamW(search.0, std::ptr::from_mut(&mut data).cast()) } == 0 {
            let error = io::Error::last_os_error();
            return if error.raw_os_error() == Some(ERROR_HANDLE_EOF as i32) {
                Ok(())
            } else {
                Err(error)
            };
        }
    }
}

pub(super) fn replace_without_transaction(
    target: &Path,
    temp: NamedTempFile,
    expected: &[u8],
    permissions: &Permissions,
) -> Result<(), WriteError> {
    let from = wide(temp.path());
    let to = wide(target);
    let file = open_document(target, true).map_err(existing_error)?;
    preserve_metadata(target, &file, temp.path(), temp.as_file())?;
    let mut staged = temp.into_temp_path();
    // Complete all metadata work before the final content comparison. Keep
    // the existing fallback's minimal interval between close and rename.
    verify_handle(&file, target, expected, Some(permissions))?;
    drop(file);
    // SAFETY: both absolute paths are NUL-terminated and live.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_REPLACE_EXISTING) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    staged.disable_cleanup(true);
    Ok(())
}

impl Transactions {
    pub(super) fn replace(
        &self,
        target: &Path,
        temp: NamedTempFile,
        expected: &[u8],
        permissions: &Permissions,
        after_verification: impl FnOnce(),
    ) -> Result<(), WriteError> {
        let to = wide(target);
        let from = wide(temp.path());
        let (staged_file, mut staged) = temp.into_parts();
        // SAFETY: both absolute paths are NUL-terminated and live throughout
        // these calls. The transaction and file each have one owning handle.
        let transaction = unsafe {
            let handle = (self.begin)(null_mut(), null_mut(), 0, 0, 0, 0, null());
            if handle == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error().into());
            }
            OwnedHandle::from_raw_handle(handle)
        };
        let handle = transaction.as_raw_handle();
        // SAFETY: optional parameters are null. The target is opened in
        // place without truncation or following a reparse point. The rename
        // replaces only that name, never writes through a hard link.
        let result = (|| unsafe {
            let file = (self.open)(
                to.as_ptr(),
                // Require delete sharing now too. A transacted move alone can
                // otherwise succeed despite an existing deny-delete reader.
                GENERIC_READ | GENERIC_WRITE | DELETE,
                FILE_SHARE_READ,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
                handle,
                null(),
                null(),
            );
            if file == INVALID_HANDLE_VALUE {
                return Err(existing_error(io::Error::last_os_error()));
            }
            let file = File::from_raw_handle(file);
            verify_handle(&file, target, expected, Some(permissions))?;
            preserve_metadata(target, &file, &staged, &staged_file)?;
            drop(file);
            drop(staged_file);
            after_verification();
            if (self.rename)(
                from.as_ptr(),
                to.as_ptr(),
                None,
                null(),
                MOVEFILE_REPLACE_EXISTING,
                handle,
            ) == 0
                || (self.commit)(handle) == 0
            {
                return Err(io::Error::last_os_error().into());
            }
            Ok(())
        })();
        if result.is_ok() {
            staged.disable_cleanup(true);
        } else {
            // SAFETY: this handle stays live until after rollback. Release
            // the transaction before TempPath attempts sibling cleanup.
            unsafe {
                (self.rollback)(handle);
            }
        }
        result
    }
}
