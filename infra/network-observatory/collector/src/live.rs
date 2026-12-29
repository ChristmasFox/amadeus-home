use std::{collections::BTreeMap, sync::LazyLock};

static GAMES: LazyLock<BTreeMap<String, u16>> = LazyLock::new(|| {
    let entries: BTreeMap<u16, serde_json::Value> =
        serde_json::from_str(include_str!("../../ibm5100/games.json"))
            .expect("embedded game catalog");
    let mut names = BTreeMap::new();
    for (id, entry) in entries {
        assert!(id > 0);
        for file in entry["files"].as_array().expect("catalog file names") {
            let name = file.as_str().expect("file name").to_ascii_lowercase();
            assert!(names.insert(name, id).is_none());
        }
    }
    names
});

#[derive(Clone, Copy, PartialEq, Eq)]
struct Game {
    pid: u32,
    id: u16,
}

fn identify(pid: u32, exe: &str) -> Option<Game> {
    let id = *GAMES.get(&exe.to_ascii_lowercase())?;
    Some(Game { pid, id })
}

#[cfg(windows)]
pub use desktop::Capture;

#[cfg(windows)]
mod desktop {
    use super::{Game, identify};
    use crate::{Metrics, frames};
    use std::{
        io::{self, Error},
        os::windows::{
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::CommandExt,
        },
        process::{Child, Command, Stdio},
        ptr::null,
        sync::{Arc, Mutex},
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::{INVALID_HANDLE_VALUE, WAIT_OBJECT_0},
        System::{
            Diagnostics::{Etw::*, ToolHelp::*},
            JobObjects::*,
            RemoteDesktop::ProcessIdToSessionId,
            Threading::{CREATE_NO_WINDOW, WaitForSingleObject},
        },
        UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId},
    };

    fn foreground() -> Option<Game> {
        let hwnd = unsafe { GetForegroundWindow() };
        let mut pid = 0;
        if hwnd.is_null()
            || unsafe { GetWindowThreadProcessId(hwnd, &mut pid) } == 0
            || pid < 8
            || pid == std::process::id()
        {
            return None;
        }
        let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if raw == INVALID_HANDLE_VALUE {
            return None;
        }
        let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
        while found != 0 {
            if entry.th32ProcessID == pid {
                let length = entry.szExeFile.iter().position(|&n| n == 0)?;
                return identify(pid, &String::from_utf16_lossy(&entry.szExeFile[..length]));
            }
            found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
        }
        None
    }

    fn kill_on_close() -> io::Result<OwnedHandle> {
        let raw = unsafe { CreateJobObjectW(null(), null()) };
        if raw.is_null() {
            return Err(Error::last_os_error());
        }
        let job = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                size_of_val(&limits) as u32,
            )
        } == 0
        {
            return Err(Error::last_os_error());
        }
        Ok(job)
    }

    fn stop_trace(session: &str) {
        #[repr(C)]
        struct Properties {
            header: EVENT_TRACE_PROPERTIES,
            names: [u16; 2048],
        }
        let mut props = Properties {
            header: Default::default(),
            names: [0; 2048],
        };
        props.header.Wnode.BufferSize = size_of::<Properties>() as u32;
        props.header.LoggerNameOffset = size_of::<EVENT_TRACE_PROPERTIES>() as u32;
        props.header.LogFileNameOffset = props.header.LoggerNameOffset + 2048;
        let name: Vec<_> = session.encode_utf16().chain([0]).collect();
        unsafe {
            ControlTraceW(
                CONTROLTRACE_HANDLE::default(),
                name.as_ptr(),
                &mut props.header,
                EVENT_TRACE_CONTROL_STOP,
            );
        }
    }

    struct Monitor {
        session: String,
        child: Child,
        _job: OwnedHandle,
        reader: Option<JoinHandle<()>>,
        data: Arc<Mutex<(frames::Window, Instant)>>,
    }
    impl Monitor {
        fn start(pid: u32) -> io::Result<Self> {
            let mut login = 0;
            if unsafe { ProcessIdToSessionId(std::process::id(), &mut login) } == 0 || login == 0 {
                return Err(Error::other("no desktop session"));
            }
            let session = format!("AmadeusCollector_Rust_Frames_{login}");
            let path = std::env::current_exe()?.with_file_name("PresentMon.exe");
            let job = kill_on_close()?;
            let child = Command::new(&path)
                .current_dir(
                    path.parent()
                        .ok_or_else(|| Error::other("missing directory"))?,
                )
                .args([
                    "--session_name",
                    &session,
                    "--process_id",
                    &pid.to_string(),
                    "--v1_metrics",
                    "--output_stdout",
                    "--no_console_stats",
                    "--no_track_input",
                    "--no_track_gpu",
                    "--no_track_display",
                    "--stop_existing_session",
                    "--terminate_on_proc_exit",
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .stdout(Stdio::piped())
                .spawn()?;
            let mut monitor = Self {
                session,
                child,
                _job: job,
                reader: None,
                data: Arc::new(Mutex::new((frames::Window::default(), Instant::now()))),
            };
            if unsafe {
                AssignProcessToJobObject(
                    monitor._job.as_raw_handle(),
                    monitor.child.as_raw_handle(),
                )
            } == 0
            {
                return Err(Error::last_os_error());
            }
            let stdout = monitor
                .child
                .stdout
                .take()
                .ok_or_else(|| Error::other("missing pipe"))?;
            let data = Arc::clone(&monitor.data);
            monitor.reader = Some(thread::Builder::new().spawn(move || {
                let _ = frames::read_frames(stdout, pid, |chain, time, ms| {
                    if let Ok(mut state) = data.lock()
                        && state.0.push(chain, time, ms)
                    {
                        state.1 = Instant::now();
                    }
                });
            })?);
            Ok(monitor)
        }
    }
    impl Drop for Monitor {
        fn drop(&mut self) {
            stop_trace(&self.session);
            if unsafe { WaitForSingleObject(self.child.as_raw_handle(), 500) } != WAIT_OBJECT_0 {
                let _ = self.child.kill();
            }
            let _ = self.child.wait();
            if let Some(reader) = self.reader.take() {
                let _ = reader.join();
            }
        }
    }

    pub struct Capture {
        focus: Option<Game>,
        monitor: Option<Monitor>,
        retry: Instant,
    }
    impl Capture {
        pub fn new() -> Self {
            Self {
                focus: None,
                monitor: None,
                retry: Instant::now(),
            }
        }
        pub fn sample(&mut self, out: &mut Metrics) {
            let current = foreground();
            if let Some(game) = current {
                out.insert("game_id", game.id.into());
            }
            if current != self.focus {
                self.focus = current;
                self.monitor = None;
                self.retry = Instant::now();
                return;
            }
            let Some(game) = current else { return };
            if let Some(monitor) = self.monitor.as_mut() {
                if monitor
                    .reader
                    .as_ref()
                    .is_some_and(|reader| !reader.is_finished())
                    && matches!(monitor.child.try_wait(), Ok(None))
                {
                    if let Ok(data) = monitor.data.lock() {
                        out.extend(data.0.report(data.1.elapsed().as_secs_f64()));
                    }
                    return;
                }
                self.monitor = None;
                self.retry = Instant::now() + Duration::from_secs(15);
            } else if Instant::now() >= self.retry {
                self.monitor = Monitor::start(game.pid).ok();
                self.retry = Instant::now() + Duration::from_secs(15);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catalog_is_exact_and_pid_scoped() {
        let a = identify(44, "TslGame.EXE").unwrap();
        assert_eq!(a.id, 1);
        assert!(Some(a) != identify(45, "tslgame.exe"));
        assert_eq!(
            identify(46, "r5apex_dx12.exe").unwrap().id,
            identify(47, "r5apex.exe").unwrap().id
        );
        assert!(identify(44, "nottslgame.exe").is_none());
        assert!(identify(45, "browser.exe").is_none());
    }
}
