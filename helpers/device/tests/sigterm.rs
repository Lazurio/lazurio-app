//! The helper's own binary at SIGTERM, while the app keeps its input open: it ends as at the end
//! of its input, with `DeviceStopped` as its last message, cleanly and within two seconds (ADR 0006
//! point 8).
#![cfg(unix)]
#![allow(clippy::expect_used, clippy::panic)]

use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use lazurio_device::lazurio::app::device::v1::DeviceStopped;
use lazurio_device::lazurio::app::helper::v1::{HelperMessage, helper_message};
use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;
use prost::Message;

/// Reads one length-delimited message from the helper's output.
fn next_message(output: &mut impl Read) -> HelperMessage {
    let mut length = 0_usize;
    let mut shift = 0;
    loop {
        let mut byte = [0_u8; 1];
        output
            .read_exact(&mut byte)
            .expect("the helper writes a frame's length");
        length |= usize::from(byte[0] & 0x7f) << shift;
        if byte[0] & 0x80 == 0 {
            break;
        }
        shift += 7;
    }
    let mut frame = vec![0_u8; length];
    output
        .read_exact(&mut frame)
        .expect("the helper writes the frame");
    HelperMessage::decode(frame.as_slice()).expect("a helper message")
}

#[test]
fn sigterm_ends_the_helper_as_the_end_of_its_input_does() {
    let mut helper = Command::new(env!("CARGO_BIN_EXE_lazurio-device"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("the helper starts");
    // The app's side of the input stays open throughout.
    let _input = helper.stdin.take().expect("its input");
    let mut output = helper.stdout.take().expect("its output");
    assert!(
        matches!(
            next_message(&mut output).kind,
            Some(helper_message::Kind::Hello(_))
        ),
        "Hello first"
    );

    let pid = Pid::from_raw(i32::try_from(helper.id()).expect("a pid"));
    let sent = Instant::now();
    kill(pid, Signal::SIGTERM).expect("SIGTERM is sent");
    let last = next_message(&mut output);
    let status = helper.wait().expect("the helper ends");
    assert!(
        sent.elapsed() < Duration::from_secs(2),
        "the helper ended within two seconds, took {:?}",
        sent.elapsed()
    );
    assert_eq!(
        last.kind,
        Some(helper_message::Kind::DeviceStopped(DeviceStopped {
            all_engines_ended: true
        }))
    );
    assert!(
        status.success(),
        "a clean end, not the signal's: {status:?}"
    );
    let mut rest = Vec::new();
    output.read_to_end(&mut rest).expect("the output closes");
    assert!(
        rest.is_empty(),
        "DeviceStopped is the last message: {rest:?}"
    );
}
