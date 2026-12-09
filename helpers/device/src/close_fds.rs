//! Closes file descriptors above standard I/O (`fd > 2`) inherited from the parent process.
//!
//! On Linux and macOS, Electron/Chromium leaves sockets and profile files without `FD_CLOEXEC`
//! and `libuv`'s `uv_spawn` does not close them. Calling [`close_inherited`] at the start of
//! `main`, before the helper opens any descriptor of its own, drops every inherited descriptor
//! so the helper holds only its stdio pipes and what it opens itself.
//!
//! On Windows, `libuv` spawns with an explicit handle list (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`),
//! so no unrelated handles are inherited.

/// Closes every open file descriptor above standard I/O (`fd > 2`) on Unix; no-op on Windows.
#[cfg(unix)]
pub fn close_inherited() {
    for fd in list_open_fds() {
        if fd > 2 {
            let _ = nix::unistd::close(fd);
        }
    }
}

/// Closes every open file descriptor above standard I/O (`fd > 2`) on Unix; no-op on Windows.
#[cfg(not(unix))]
pub fn close_inherited() {}

#[cfg(unix)]
const MAX_FALLBACK_FD: i32 = 65_536;

#[cfg(unix)]
fn list_open_fds() -> Vec<i32> {
    for dir in ["/proc/self/fd", "/dev/fd"] {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        let mut fds = Vec::new();
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str()
                && let Ok(fd) = name.parse::<i32>()
                && fd > 2
            {
                fds.push(fd);
            }
        }
        // `entries` drops here, closing the directory's own descriptor before any descriptor in
        // `fds` is closed.
        return fds;
    }
    let limit = nix::sys::resource::getrlimit(nix::sys::resource::Resource::RLIMIT_NOFILE)
        .ok()
        .and_then(|(soft, _)| i32::try_from(soft).ok())
        .map_or(MAX_FALLBACK_FD, |soft| soft.min(MAX_FALLBACK_FD));
    (3..limit).collect()
}

#[cfg(all(test, unix))]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::process::{Command, Stdio};

    use nix::fcntl::{FcntlArg, FdFlag, fcntl};

    use super::close_inherited;

    const CHILD_ENV: &str = "LAZURIO_DEVICE_TEST_CLOSE_INHERITED_FDS";
    const READY_MARKER: &str = "LAZURIO_CLOSE_FDS_READY";

    #[test]
    #[ignore = "child process for close_fds::tests::drops_inherited_listening_socket"]
    fn child_closes_inherited_fds() {
        if std::env::var(CHILD_ENV).as_deref() != Ok("1") {
            return;
        }
        close_inherited();
        let mut stdout = std::io::stdout();
        writeln!(stdout, "\n{READY_MARKER}").expect("write ready");
        stdout.flush().expect("flush ready");
        let mut rest = Vec::new();
        let _ = std::io::stdin().read_to_end(&mut rest);
    }

    #[test]
    fn drops_inherited_listening_socket() {
        let _forks = crate::testkit::spawning();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test listener");
        let address = listener.local_addr().expect("listener address");
        // Clear FD_CLOEXEC so the child inherits the listening socket across execve, reproducing
        // Electron/Chromium's non-CLOEXEC sockets.
        fcntl(&listener, FcntlArg::F_SETFD(FdFlag::empty())).expect("clear FD_CLOEXEC");

        let mut child = Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "close_fds::tests::child_closes_inherited_fds",
                "--ignored",
                "--nocapture",
            ])
            .env(CHILD_ENV, "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn child");

        // Drop the parent's copy immediately; if the live child still held its inherited copy,
        // re-binding `address` below would fail with EADDRINUSE.
        drop(listener);

        let stdout = child.stdout.take().expect("child stdout");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            let read = reader.read_line(&mut line).expect("read child stdout");
            assert!(read > 0, "child exited before signaling readiness");
            if line.trim() == READY_MARKER {
                break;
            }
        }

        let rebound = TcpListener::bind(address);
        drop(child.stdin.take());
        let status = child.wait().expect("wait child");
        assert!(status.success(), "child exited with {status}");
        assert!(
            rebound.is_ok(),
            "port {address} was still held while child was alive: {rebound:?}"
        );
    }
}
