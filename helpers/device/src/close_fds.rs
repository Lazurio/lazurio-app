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
    close_inherited_from(&["/proc/self/fd", "/dev/fd"]);
}

/// Closes every open file descriptor above standard I/O (`fd > 2`) on Unix; no-op on Windows.
#[cfg(not(unix))]
pub fn close_inherited() {}

#[cfg(unix)]
const DEFAULT_FALLBACK_FD: i32 = 65_536;

#[cfg(unix)]
fn close_inherited_from(fd_dirs: &[&str]) {
    if let Some(fds) = read_open_fds(fd_dirs) {
        for fd in fds {
            if fd > 2 {
                let _ = nix::unistd::close(fd);
            }
        }
        return;
    }
    let limit = fallback_fd_limit();
    for fd in 3..limit {
        let _ = nix::unistd::close(fd);
    }
}

#[cfg(unix)]
fn read_open_fds(fd_dirs: &[&str]) -> Option<Vec<i32>> {
    for dir in fd_dirs {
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
        return Some(fds);
    }
    None
}

#[cfg(unix)]
fn fallback_fd_limit() -> i32 {
    let mut limit: i32 = 0;
    if let Ok((soft, hard)) =
        nix::sys::resource::getrlimit(nix::sys::resource::Resource::RLIMIT_NOFILE)
    {
        if soft != nix::sys::resource::RLIM_INFINITY && soft > 0 {
            limit = limit.max(i32::try_from(soft).unwrap_or(i32::MAX));
        }
        if hard != nix::sys::resource::RLIM_INFINITY && hard > 0 {
            limit = limit.max(i32::try_from(hard).unwrap_or(i32::MAX));
        }
    }
    if let Ok(Some(open_max)) = nix::unistd::sysconf(nix::unistd::SysconfVar::OPEN_MAX)
        && open_max > 0
    {
        limit = limit.max(i32::try_from(open_max).unwrap_or(i32::MAX));
    }
    if limit > 0 {
        limit
    } else {
        DEFAULT_FALLBACK_FD
    }
}

#[cfg(all(test, unix))]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::process::{Command, Stdio};

    use nix::errno::Errno;
    use nix::fcntl::{FcntlArg, FdFlag, fcntl};
    use nix::sys::resource::{RLIM_INFINITY, Resource, getrlimit, setrlimit};

    use super::{close_inherited, close_inherited_from, fallback_fd_limit};

    const CHILD_ENV: &str = "LAZURIO_DEVICE_TEST_CLOSE_INHERITED_FDS";
    const READY_MARKER: &str = "LAZURIO_CLOSE_FDS_READY";
    const HIGH_FALLBACK_TARGET_FD: i32 = 65_540;
    const MIN_FALLBACK_HEADROOM_FD: i32 = 16;

    #[test]
    #[ignore = "child process for close_fds::tests"]
    fn child_closes_inherited_fds() {
        match std::env::var(CHILD_ENV).as_deref() {
            Ok("1") => close_inherited(),
            Ok("fallback") => close_inherited_from(&[]),
            _ => return,
        }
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

        let mut child = spawn_helper_child("1");
        // Drop the parent's copy immediately; if the live child still held its inherited copy,
        // re-binding `address` below would fail with EADDRINUSE.
        drop(listener);

        assert_child_releases_port(&mut child, address);
    }

    #[test]
    fn fallback_drops_high_inherited_listening_socket() {
        let _forks = crate::testkit::spawning();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test listener");
        let address = listener.local_addr().expect("listener address");

        let original_rlimit = getrlimit(Resource::RLIMIT_NOFILE).ok();
        let mut target = HIGH_FALLBACK_TARGET_FD;
        let mut raised_limit = false;
        if let Some((soft, hard)) = original_rlimit
            && soft != RLIM_INFINITY
        {
            let wanted = u64::try_from(HIGH_FALLBACK_TARGET_FD + MIN_FALLBACK_HEADROOM_FD)
                .expect("positive wanted fd limit");
            let mut effective_soft = soft;
            if effective_soft < wanted
                && (hard == RLIM_INFINITY || hard >= wanted)
                && setrlimit(Resource::RLIMIT_NOFILE, wanted, hard).is_ok()
            {
                effective_soft = wanted;
                raised_limit = true;
            }
            if effective_soft <= u64::try_from(target).expect("positive target") {
                let effective_i32 = i32::try_from(effective_soft).expect("soft limit fits in i32");
                assert!(
                    effective_i32 > MIN_FALLBACK_HEADROOM_FD + 10,
                    "RLIMIT_NOFILE too low for fallback test: {effective_i32}"
                );
                target = effective_i32 - MIN_FALLBACK_HEADROOM_FD;
            }
        } else {
            let cap = fallback_fd_limit();
            if cap <= target {
                assert!(
                    cap > MIN_FALLBACK_HEADROOM_FD + 10,
                    "fallback fd limit too low for test: {cap}"
                );
                target = cap - MIN_FALLBACK_HEADROOM_FD;
            }
        }

        // F_DUPFD duplicates to the lowest free descriptor >= target with FD_CLOEXEC cleared.
        // On macOS, XNU enforces kern.maxfilesperproc even when RLIMIT_NOFILE is higher or
        // unlimited, returning EINVAL for targets above the kernel cap; step down until accepted.
        let mut high_fd = None;
        let mut candidate = target;
        while candidate >= 32 {
            match fcntl(&listener, FcntlArg::F_DUPFD(candidate)) {
                Ok(fd) => {
                    high_fd = Some(fd);
                    target = candidate;
                    break;
                }
                Err(Errno::EINVAL | Errno::EMFILE) => {
                    candidate /= 2;
                }
                Err(err) => panic!("dup listener to high fd {candidate}: {err}"),
            }
        }
        let high_fd = high_fd.expect("dup listener to high fd failed down to fd 32");
        assert!(
            high_fd >= target,
            "expected dup fd >= {target}, got {high_fd}"
        );
        drop(listener);

        let spawn_result = Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "close_fds::tests::child_closes_inherited_fds",
                "--ignored",
                "--nocapture",
            ])
            .env(CHILD_ENV, "fallback")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();

        // Always close the parent's high descriptor and restore RLIMIT_NOFILE before asserting.
        let _ = nix::unistd::close(high_fd);
        if raised_limit && let Some((soft, hard)) = original_rlimit {
            let _ = setrlimit(Resource::RLIMIT_NOFILE, soft, hard);
        }

        let mut child = spawn_result.expect("spawn fallback child");
        assert_child_releases_port(&mut child, address);
    }

    fn spawn_helper_child(mode: &str) -> std::process::Child {
        Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "close_fds::tests::child_closes_inherited_fds",
                "--ignored",
                "--nocapture",
            ])
            .env(CHILD_ENV, mode)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn child")
    }

    fn assert_child_releases_port(child: &mut std::process::Child, address: std::net::SocketAddr) {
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
