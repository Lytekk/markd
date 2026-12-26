//! On local Windows volumes supporting transactions, enlist the original
//! file for writing before comparing it. Isolation lasts past handle close
//! through atomic rename and commit. An ordinary deny-delete handle has to
//! close before rename, admitting a last-instant competing writer.
//!
//! TxF is deprecated. Never link it at startup or assume its availability.
//! Unsupported filesystems use the portable guarded rename. Once selected,
//! any failure aborts this save, never a retry with weaker protection.

use super::windows_metadata::{identity, preserve_metadata, verify_sibling, volume_flags, wide};
use super::{existing_error, open_document, verify_handle, WriteError};
use std::ffi::c_void;
use std::fs::{File, Permissions};
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Component, Path, Prefix};
use std::ptr::{null, null_mut};
use std::sync::OnceLock;
use tempfile::NamedTempFile;
use windows_sys::core::{s, w, GUID};
use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::{
    MoveFileExW, DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, LPPROGRESS_ROUTINE,
    MOVEFILE_REPLACE_EXISTING, OPEN_EXISTING, TXFS_MINIVERSION,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleHandleW, GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use windows_sys::Win32::System::SystemServices::FILE_SUPPORTS_TRANSACTIONS;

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

pub(super) fn replace_without_transaction(
    target: &Path,
    temp: NamedTempFile,
    expected: &[u8],
    permissions: &Permissions,
) -> Result<(), WriteError> {
    let from = wide(temp.path());
    let to = wide(target);
    let file = open_document(target, true).map_err(existing_error)?;
    // Reject stale bytes before copying any metadata or widening WSL
    // permissions. Check the path again after that work just before rename.
    verify_handle(&file, target, expected, Some(permissions))?;
    preserve_metadata(target, &file, temp.path(), temp.as_file())?;
    super::wsl_metadata::inherit(target, &file, &temp)?;
    let original_id = identity(&file)?;
    // Complete all metadata work before the final content comparison. Keep
    // the existing fallback's minimal interval between close and rename.
    // A Linux process can displace the original inode under a live 9P
    // handle. Re-open the path after metadata work for the comparison.
    drop(file);
    let final_file = open_document(target, true).map_err(existing_error)?;
    if identity(&final_file)? != original_id {
        return Err(WriteError::Conflict);
    }
    verify_handle(&final_file, target, expected, Some(permissions))?;
    // Keep draft readers and writers excluded for the second comparison,
    // including a potentially slow network read. Recheck the staging name
    // while both handles are still open.
    verify_sibling(temp.path(), temp.as_file())?;
    let mut staged = temp.into_temp_path();
    drop(final_file);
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
            verify_sibling(&staged, &staged_file)?;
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
