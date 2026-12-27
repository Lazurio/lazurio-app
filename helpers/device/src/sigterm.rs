//! SIGTERM ends the helper as the end of its input does (ADR 0006 point 8): the channels close,
//! the engine's process group ends and `DeviceStopped` goes out, within two seconds. The main
//! process sends SIGTERM when the helper has not ended after `Shutdown` and its closed input, and
//! SIGKILL only two seconds later; the system sends it at a log-out or shutdown.
//!
//! The signal is blocked from the start and taken by a thread of its own, which then closes a
//! pipe. The helper reads its input only once the input or that pipe is ready, so a read after
//! SIGTERM finds the end of the input, also while the app keeps its side open. No signal handler
//! runs, so the crate stays without `unsafe`, and no byte of the input is copied on the way.

use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsFd, OwnedFd};
use std::thread::{self, JoinHandle};

use nix::fcntl::{FcntlArg, FdFlag, fcntl};
use nix::poll::{PollFd, PollFlags, PollTimeout, poll};
use nix::sys::signal::{SigSet, Signal};

/// The helper's input, which ends once `stop` is ready to read or closed.
pub struct Interruptible {
    input: File,
    stop: OwnedFd,
}

impl Interruptible {
    /// Reads `input` until it ends or `stop`, the read end of a pipe, is closed by its writer.
    #[must_use]
    pub fn new(input: File, stop: OwnedFd) -> Self {
        Self { input, stop }
    }
}

impl Read for Interruptible {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        loop {
            let mut ready = [
                PollFd::new(self.stop.as_fd(), PollFlags::POLLIN),
                PollFd::new(self.input.as_fd(), PollFlags::POLLIN),
            ];
            match poll(&mut ready, PollTimeout::NONE) {
                Err(nix::errno::Errno::EINTR) => continue,
                Err(error) => return Err(io::Error::from(error)),
                Ok(_) => {}
            }
            // The stop comes first: after SIGTERM nothing more of the input is read.
            if ready[0].revents().is_some_and(|events| !events.is_empty()) {
                return Ok(0);
            }
            if ready[1].revents().is_some_and(|events| !events.is_empty()) {
                return self.input.read(buffer);
            }
        }
    }
}

/// Blocks SIGTERM for this thread and every thread it starts later, and returns `input` so that
/// it ends at the first SIGTERM. Call it before any other thread starts, since a thread started
/// before keeps SIGTERM's default, which ends the process at once. Children the helper starts get
/// an empty signal mask from the standard library, so the engine still ends on SIGTERM itself.
///
/// # Errors
///
/// Fails when the signal cannot be blocked, or the pipe or its thread cannot be made.
pub fn input_ending_at_sigterm(input: File) -> io::Result<Interruptible> {
    Ok(ending_at_sigterm(input)?.0)
}

/// As [`input_ending_at_sigterm`], with the thread that waits for SIGTERM, so a test inside a test
/// runner, whose own threads do not block the signal, can send it to that thread alone.
pub(crate) fn ending_at_sigterm(input: File) -> io::Result<(Interruptible, JoinHandle<()>)> {
    let mut terminate = SigSet::empty();
    terminate.add(Signal::SIGTERM);
    terminate.thread_block().map_err(io::Error::from)?;
    let (stop, stopping) = stop_pipe()?;
    let waiting = thread::Builder::new()
        .name("sigterm".to_owned())
        .spawn(move || {
            // Waits for SIGTERM only; then the pipe's writer closes and the input ends.
            while terminate.wait() != Ok(Signal::SIGTERM) {}
            drop(stopping);
        })?;
    Ok((Interruptible::new(input, stop), waiting))
}

/// A pipe whose two ends no child inherits: the engine must not keep the writer open, or closing
/// it would never end the input. `pipe2` with `O_CLOEXEC` is not on macOS, so the flag is set
/// right after, before any other thread could start a child in between.
fn stop_pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    let (stop, stopping) = nix::unistd::pipe().map_err(io::Error::from)?;
    for end in [&stop, &stopping] {
        fcntl(end, FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC)).map_err(io::Error::from)?;
    }
    Ok((stop, stopping))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::io::Write;

    fn pipe() -> (File, File) {
        let (read, write) = nix::unistd::pipe().expect("pipe");
        (File::from(read), File::from(write))
    }

    #[test]
    fn no_child_inherits_the_stop_pipe() {
        let (stop, stopping) = stop_pipe().expect("a pipe");
        for end in [&stop, &stopping] {
            let flags = fcntl(end, FcntlArg::F_GETFD).expect("its flags");
            assert!(
                FdFlag::from_bits_truncate(flags).contains(FdFlag::FD_CLOEXEC),
                "closed at exec"
            );
        }
    }

    #[test]
    fn the_input_is_read_while_the_stop_stays_open() {
        let (input, mut app) = pipe();
        let (stop, _stopping) = nix::unistd::pipe().expect("pipe");
        let mut reader = Interruptible::new(input, stop);
        app.write_all(b"frame").expect("writes");
        let mut buffer = [0_u8; 5];
        reader.read_exact(&mut buffer).expect("reads");
        assert_eq!(&buffer, b"frame");
    }

    #[test]
    fn the_input_ends_once_the_stop_closes_although_the_app_keeps_it_open() {
        let (input, mut app) = pipe();
        let (stop, stopping) = nix::unistd::pipe().expect("pipe");
        let mut reader = Interruptible::new(input, stop);
        app.write_all(b"unread").expect("writes");
        drop(stopping);
        let mut buffer = [0_u8; 6];
        assert_eq!(
            reader.read(&mut buffer).expect("reads"),
            0,
            "the input ended"
        );
        drop(app);
    }

    // The engine is started from a thread that blocks SIGTERM; it must not inherit the block.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_child_started_with_sigterm_blocked_does_not_block_it() {
        let blocked = thread::spawn(|| {
            let mut terminate = SigSet::empty();
            terminate.add(Signal::SIGTERM);
            terminate.thread_block().expect("blocks");
            let own = std::fs::read_to_string("/proc/thread-self/status").expect("own status");
            let child = std::process::Command::new("sh")
                .args(["-c", "cat /proc/self/status"])
                .output()
                .expect("the child runs");
            (own, String::from_utf8(child.stdout).expect("text"))
        })
        .join()
        .expect("the thread ends");
        let mask = |status: &str| {
            let line = status
                .lines()
                .find(|line| line.starts_with("SigBlk:"))
                .expect("a mask");
            u64::from_str_radix(line.trim_start_matches("SigBlk:").trim(), 16).expect("hex")
        };
        let sigterm = 1_u64 << (Signal::SIGTERM as u64 - 1);
        assert_ne!(mask(&blocked.0) & sigterm, 0, "the thread blocks SIGTERM");
        assert_eq!(mask(&blocked.1) & sigterm, 0, "its child does not");
    }

    #[test]
    fn a_read_that_waits_ends_when_the_stop_closes_meanwhile() {
        let (input, _app) = pipe();
        let (stop, stopping) = nix::unistd::pipe().expect("pipe");
        let mut reader = Interruptible::new(input, stop);
        let closer = thread::spawn(move || drop(stopping));
        let mut buffer = [0_u8; 1];
        assert_eq!(
            reader.read(&mut buffer).expect("reads"),
            0,
            "the input ended"
        );
        closer.join().expect("closes");
    }
}
