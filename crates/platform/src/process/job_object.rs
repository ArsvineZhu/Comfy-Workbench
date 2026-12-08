#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::io;
    use std::mem::{size_of, zeroed};

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };

    /// RAII wrapper around a Win32 Job Object configured with
    /// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so child process trees never leak on crash or drop.
    #[derive(Debug)]
    pub struct JobObject {
        handle: HANDLE,
    }

    // SAFETY: Win32 Job Object handles are kernel objects safe to send and share across threads;
    // termination/close operations are serialized by the kernel.
    unsafe impl Send for JobObject {}
    // SAFETY: Win32 Job Object handles are kernel-synchronized.
    unsafe impl Sync for JobObject {}

    impl JobObject {
        pub fn new_kill_on_close() -> Result<Self, io::Error> {
            // SAFETY: Passing null security attributes and null name creates an anonymous
            // Job Object owned by this process.
            let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }

            // SAFETY: `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` is a plain C struct where all-zero
            // is a valid initial state.
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            // SAFETY: `handle` is valid, `info` is properly initialized and aligned for
            // `JobObjectExtendedLimitInformation`, and `size_of` matches the struct size.
            let ok = unsafe {
                SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&raw const info).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok == 0 {
                let err = io::Error::last_os_error();
                // SAFETY: `handle` was just created and is not used again after closing.
                unsafe {
                    let _ = CloseHandle(handle);
                }
                return Err(err);
            }

            Ok(Self { handle })
        }

        pub fn assign_process(&self, process_handle: *mut c_void) -> Result<(), io::Error> {
            if process_handle.is_null() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "child process handle is null",
                ));
            }
            // SAFETY: `self.handle` is a live Job Object handle owned by `self`, and
            // `process_handle` is a live Win32 process handle owned by the spawned `Child`.
            let ok = unsafe { AssignProcessToJobObject(self.handle, process_handle as HANDLE) };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        pub fn terminate(&self, exit_code: u32) -> Result<(), io::Error> {
            // SAFETY: `self.handle` is a live Job Object handle owned by `self`.
            let ok = unsafe { TerminateJobObject(self.handle, exit_code) };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                // SAFETY: `self.handle` is owned exclusively by `self` and closed once on Drop.
                unsafe {
                    let _ = CloseHandle(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::io;

    #[derive(Debug)]
    pub struct JobObject;

    impl JobObject {
        pub fn new_kill_on_close() -> Result<Self, io::Error> {
            Ok(Self)
        }

        pub fn terminate(&self, _exit_code: u32) -> Result<(), io::Error> {
            Ok(())
        }
    }
}

pub use imp::JobObject;
