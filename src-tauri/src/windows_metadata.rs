//! Prepare an atomic Windows replacement with the original discretionary
//! access, ordinary file flags and named streams. A failure here must leave
//! the target untouched. Publication remains in windows_publish.rs.

use super::{existing_error, WriteError};
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::Path;
use std::ptr::null_mut;
use tempfile::NamedTempFile;
use windows_sys::Win32::Foundation::{
    ERROR_HANDLE_EOF, ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED, GENERIC_READ, GENERIC_WRITE,
    HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::{
    GetKernelObjectSecurity, GetSecurityDescriptorControl, SetKernelObjectSecurity,
    SetSecurityDescriptorControl, DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION,
    OWNER_SECURITY_INFORMATION, SECURITY_ATTRIBUTES, SE_DACL_AUTO_INHERITED,
    SE_DACL_AUTO_INHERIT_REQ,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FileBasicInfo, FindClose, FindFirstStreamW, FindNextStreamW,
    FindStreamInfoStandard, GetFileInformationByHandle, GetVolumeInformationByHandleW,
    SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, CREATE_NEW, FILE_ATTRIBUTE_ARCHIVE,
    FILE_ATTRIBUTE_ENCRYPTED, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NOT_CONTENT_INDEXED,
    FILE_ATTRIBUTE_SYSTEM, FILE_BASIC_INFO, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    FILE_SHARE_DELETE, READ_CONTROL, WIN32_FIND_STREAM_DATA, WRITE_DAC,
};
use windows_sys::Win32::System::SystemServices::{FILE_NAMED_STREAMS, FILE_PERSISTENT_ACLS};

pub(super) fn volume_flags(file: &File) -> Option<u32> {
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

pub(super) fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

pub(super) fn identity(file: &File) -> io::Result<(u32, u64)> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: both the file handle and output buffer live throughout the call.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((
        info.dwVolumeSerialNumber,
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

pub(super) fn verify_sibling(path: &Path, staged: &File) -> Result<(), WriteError> {
    let at_path = File::options()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if identity(&at_path)? != identity(staged)? {
        return Err(WriteError::Conflict);
    }
    Ok(())
}

// Request only the self-relative owner, group and discretionary ACL. The
// kernel returns an aligned byte buffer, including the inheritance controls.
fn security(file: &File) -> io::Result<Vec<u32>> {
    let mask = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    let mut size = 0;
    // SAFETY: first query the required buffer size, then supply that many
    // bytes in a DWORD-aligned allocation. Fail on a concurrent size change.
    unsafe {
        GetKernelObjectSecurity(file.as_raw_handle(), mask, null_mut(), 0, &mut size);
        if size == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut descriptor = vec![0u32; (size as usize).div_ceil(4)];
        if GetKernelObjectSecurity(
            file.as_raw_handle(),
            mask,
            descriptor.as_mut_ptr().cast(),
            size,
            &mut size,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(descriptor)
    }
}

// A permissive parent must not silently broaden access to a protected
// document. Only write to a sibling whose discretionary access matches.
pub(super) fn replacement_sibling(target: &Path, dir: &Path) -> Result<NamedTempFile, WriteError> {
    if let Some(temp) = super::wsl_metadata::private_sibling(target, dir)? {
        return Ok(temp);
    }
    let source = File::options()
        .access_mode(READ_CONTROL | FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(target)
        .map_err(existing_error)?;
    // A TempPath unlinks on drop before the file handle closes. Keep
    // FILE_SHARE_DELETE for rollback, but exclude draft readers and writers.
    let ordinary = tempfile::Builder::new().make_in(dir, |path| {
        File::options()
            .create_new(true)
            .read(true)
            .write(true)
            .share_mode(FILE_SHARE_DELETE)
            .open(path)
    })?;
    if source.metadata()?.file_attributes() & FILE_ATTRIBUTE_ENCRYPTED != 0 {
        return Err(io::Error::other("Cannot guarantee encrypted replacement").into());
    }
    if !volume_flags(&source).is_some_and(|flags| flags & FILE_PERSISTENT_ACLS != 0) {
        return Ok(ordinary);
    }
    let descriptor = security(&source)?;
    if security(ordinary.as_file())? == descriptor {
        return Ok(ordinary);
    }
    // Discard the empty sibling. Supplying the security descriptor at
    // CREATE_NEW time avoids granting readers even a brief window of access.
    drop(ordinary);
    let mut creation = descriptor.clone();
    let mut control = 0;
    let mut revision = 0;
    // SAFETY: this copy of a kernel descriptor and the outputs are live.
    if unsafe {
        GetSecurityDescriptorControl(creation.as_mut_ptr().cast(), &mut control, &mut revision)
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    // Reproduce the auto-inheritance state as well as the access entries.
    // CreateFile alone may discard SE_DACL_AUTO_INHERITED.
    if control & SE_DACL_AUTO_INHERITED != 0 {
        // SAFETY: a private copy of the descriptor returned by the kernel.
        if unsafe {
            SetSecurityDescriptorControl(
                creation.as_mut_ptr().cast(),
                SE_DACL_AUTO_INHERIT_REQ,
                SE_DACL_AUTO_INHERIT_REQ,
            )
        } == 0
        {
            return Err(io::Error::last_os_error().into());
        }
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: creation.as_mut_ptr().cast(),
        bInheritHandle: 0,
    };
    let temp = tempfile::Builder::new().make_in(dir, |path| {
        // SAFETY: both the path and security descriptor are live for this
        // call. Only a successful call transfers a handle to File.
        unsafe {
            let file = CreateFileW(
                wide(path).as_ptr(),
                GENERIC_READ | GENERIC_WRITE | WRITE_DAC,
                FILE_SHARE_DELETE,
                &attributes,
                CREATE_NEW,
                FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
            );
            if file == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error());
            }
            Ok(File::from_raw_handle(file))
        }
    })?;
    // SAFETY: only the newly-created sibling and a live descriptor.
    if unsafe {
        SetKernelObjectSecurity(
            temp.as_file().as_raw_handle(),
            DACL_SECURITY_INFORMATION,
            creation.as_mut_ptr().cast(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    if security(temp.as_file())? != descriptor {
        return Err(io::Error::other("Cannot preserve discretionary access").into());
    }
    Ok(temp)
}

// tempfile's Windows persist resets all attributes to NORMAL. Instead, set
// the ordinary user flags on the sibling handle and publish it directly.
// Never clear or modify attributes on the original file.
pub(super) fn preserve_metadata(
    target: &Path,
    file: &File,
    path: &Path,
    staged: &File,
) -> io::Result<()> {
    let flags = file.metadata()?.file_attributes();
    if volume_flags(file).is_some_and(|flags| flags & FILE_PERSISTENT_ACLS != 0)
        && security(file)? != security(staged)?
    {
        return Err(io::Error::other("Access changed during save"));
    }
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
