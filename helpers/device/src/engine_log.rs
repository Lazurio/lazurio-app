//! The engine's diagnostics on its stderr, passed to the helper's own stderr, which the app writes
//! into its log. The engine (`agent-desktop mcp` from `Lazurio/agent-desktop` `v1.3.1-lazurio.3`
//! on, `src/mcp/diagnostics.rs`) writes, for a tool call that left something on stderr, lines that
//! already hold nothing of the person: the tool's catalog path, a tracing level, a module of the
//! engine, engine error codes, the engine source file of a panic, and how many lines it left out.
//! This reader trusts none of it and passes a line only when every word has exactly that form.
//! Anything else is dropped whole: an engine before `.3` writes its tracing, which may hold paths
//! and window titles, and a line of a message over several lines can look like anything.

use std::io::{self, BufRead, BufReader, Read, Write};

/// The start of every line the engine writes for a tool call.
const PREFIX: &str = "agent-desktop mcp: ";

/// A longer line is never one of the engine's: it is read to its end and dropped.
const MAX_LINE: usize = 512;

const LEVELS: [&str; 5] = ["ERROR", "WARN", "INFO", "DEBUG", "TRACE"];

/// The engine's error codes (`agent_desktop_core::ErrorCode::as_str`).
const CODES: [&str; 17] = [
    "PERM_DENIED",
    "ELEMENT_NOT_FOUND",
    "APP_NOT_FOUND",
    "ACTION_FAILED",
    "ACTION_NOT_SUPPORTED",
    "STALE_REF",
    "AMBIGUOUS_TARGET",
    "WINDOW_NOT_FOUND",
    "PLATFORM_NOT_SUPPORTED",
    "TIMEOUT",
    "INVALID_ARGS",
    "NOTIFICATION_NOT_FOUND",
    "SNAPSHOT_NOT_FOUND",
    "SANDBOX_NOT_FOUND",
    "POLICY_DENIED",
    "APP_UNRESPONSIVE",
    "INTERNAL",
];

/// The engine's line, unchanged, when every word of it has the form the engine writes; otherwise
/// nothing.
#[must_use]
pub fn safe_line(line: &str) -> Option<&str> {
    let line = line.strip_suffix('\r').unwrap_or(line);
    if line.len() > MAX_LINE {
        return None;
    }
    let words: Vec<&str> = line.strip_prefix(PREFIX)?.split(' ').collect();
    let first = words.first()?.strip_prefix("tool=")?;
    // The engine writes the tool's catalog path with its words joined by spaces (`skills get`):
    // the path runs up to the first word of the record.
    let record_at = words.iter().position(|word| starts_record(word))?;
    let tool: Vec<&str> = std::iter::once(first)
        .chain(words[1..record_at].iter().copied())
        .collect();
    if tool.len() > MAX_TOOL_WORDS || !tool.iter().all(|word| is_tool_word(word)) {
        return None;
    }
    let fits = match &words[record_at..] {
        [more] => more.strip_prefix("more=").is_some_and(is_count),
        ["panic", at] => at.strip_prefix("at=").is_some_and(is_source_place),
        [level, module] => is_level(level) && is_module(module),
        [level, module, codes] => is_level(level) && is_module(module) && is_codes(codes),
        _ => false,
    };
    fits.then_some(line)
}

/// A catalog path has at most this many words (`sandbox exec`, `skills get`).
const MAX_TOOL_WORDS: usize = 4;

/// Where the record after the tool's path begins.
fn starts_record(word: &str) -> bool {
    word == "panic" || word.starts_with("level=") || word.starts_with("more=")
}

/// One word of a catalog path: a command's name, in lower-case letters, digits and hyphens
/// (`set-value`, `clipboard-set`). Nothing that could be a path, a file name or a title.
fn is_tool_word(word: &str) -> bool {
    let mut bytes = word.bytes();
    bytes
        .next()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && word.len() <= 32
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_count(count: &str) -> bool {
    !count.is_empty() && count.len() <= 6 && count.bytes().all(|b| b.is_ascii_digit())
}

fn is_level(word: &str) -> bool {
    word.strip_prefix("level=")
        .is_some_and(|level| LEVELS.contains(&level))
}

/// `other`, or a Rust module path of the engine (`agent_desktop_...`).
fn is_module(word: &str) -> bool {
    let Some(module) = word.strip_prefix("module=") else {
        return false;
    };
    if module == "other" {
        return true;
    }
    module.len() <= 128
        && module.starts_with("agent_desktop")
        && module.split("::").all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        })
}

/// One or more engine error codes, each once.
fn is_codes(word: &str) -> bool {
    let Some(codes) = word.strip_prefix("codes=") else {
        return false;
    };
    let listed: Vec<&str> = codes.split(',').collect();
    listed.iter().all(|code| CODES.contains(code))
        && listed
            .iter()
            .enumerate()
            .all(|(at, code)| !listed[..at].contains(code))
}

/// `<elsewhere>`, or an engine source file relative to its workspace (`crates/...rs`, `src/...rs`).
fn is_source_place(place: &str) -> bool {
    if place == "<elsewhere>" {
        return true;
    }
    let relative = place.starts_with("crates/") || place.starts_with("src/");
    relative
        && place.len() <= 200
        && std::path::Path::new(place)
            .extension()
            .is_some_and(|extension| extension == "rs")
        && place.split('/').all(|part| {
            !part.is_empty()
                && part != ".."
                && part != "."
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
        })
}

/// Reads the engine's stderr to its end and writes each of its safe lines to `out` as
/// `engine: <line>`. It always reads on, so the engine never blocks on a full pipe; a line longer
/// than [`MAX_LINE`] is read to its end and dropped.
///
/// # Errors
///
/// Fails only when `out` cannot be written; the engine's stderr closing ends the loop.
pub fn forward(stderr: impl Read, out: &mut impl Write) -> io::Result<()> {
    let mut reader = BufReader::new(stderr);
    let mut line = Vec::with_capacity(MAX_LINE + 1);
    loop {
        line.clear();
        let Ok(read) = reader
            .by_ref()
            .take(MAX_LINE as u64 + 1)
            .read_until(b'\n', &mut line)
        else {
            return Ok(());
        };
        if read == 0 {
            return Ok(());
        }
        if line.last() != Some(&b'\n') && line.len() > MAX_LINE {
            if skip_to_line_end(&mut reader).is_err() {
                return Ok(());
            }
            continue;
        }
        let text = String::from_utf8_lossy(&line);
        if let Some(safe) = safe_line(text.trim_end_matches('\n')) {
            writeln!(out, "engine: {safe}")?;
        }
    }
}

/// Reads past the rest of an over-long line.
fn skip_to_line_end(reader: &mut impl BufRead) -> io::Result<()> {
    loop {
        let (done, used) = {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                return Ok(());
            }
            match available.iter().position(|&b| b == b'\n') {
                Some(at) => (true, at + 1),
                None => (false, available.len()),
            }
        };
        reader.consume(used);
        if done {
            return Ok(());
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::{forward, safe_line};

    /// Lines as the engine writes them (`Lazurio/agent-desktop` `src/mcp/diagnostics_tests.rs`).
    const ENGINE_LINES: [&str; 6] = [
        "agent-desktop mcp: tool=screenshot level=WARN module=agent_desktop_macos::system::screenshot codes=TIMEOUT",
        "agent-desktop mcp: tool=screenshot level=ERROR module=agent_desktop_core::snapshot codes=PERM_DENIED,STALE_REF",
        "agent-desktop mcp: tool=screenshot level=WARN module=agent_desktop_macos::input",
        "agent-desktop mcp: tool=screenshot panic at=crates/macos/src/system/screenshot.rs",
        "agent-desktop mcp: tool=screenshot panic at=<elsewhere>",
        "agent-desktop mcp: tool=screenshot more=5",
    ];

    #[test]
    fn passes_every_line_the_engine_writes_unchanged() {
        for line in ENGINE_LINES {
            assert_eq!(safe_line(line), Some(line), "{line}");
        }
        // Catalog paths of the pinned engine: nested commands, joined by spaces, and hyphenated ones.
        for line in [
            "agent-desktop mcp: tool=skills get level=WARN module=agent_desktop_core::commands::skills",
            "agent-desktop mcp: tool=sandbox exec panic at=crates/core/src/commands/sandbox.rs",
            "agent-desktop mcp: tool=set-value level=ERROR module=agent_desktop_core::actions codes=STALE_REF",
            "agent-desktop mcp: tool=clipboard-set more=3",
            "agent-desktop mcp: tool=click level=INFO module=other",
        ] {
            assert_eq!(safe_line(line), Some(line), "{line}");
        }
        assert_eq!(
            safe_line("agent-desktop mcp: tool=screenshot more=5\r"),
            Some("agent-desktop mcp: tool=screenshot more=5")
        );
    }

    #[test]
    fn drops_what_could_hold_the_persons_text() {
        for line in [
            // The tracing of an engine before `.3`, with a path and a window title.
            "2026-12-04T04:00:00Z  WARN agent_desktop_macos::system::screenshot: /Users/jana/Taxes.pdf - Preview",
            // A message after the fields, or a field the engine never writes.
            "agent-desktop mcp: tool=screenshot level=WARN module=agent_desktop_core::snapshot Taxes.pdf",
            "agent-desktop mcp: tool=screenshot level=WARN module=agent_desktop_core::snapshot app=Mail",
            // A level, module, code or place that is not the engine's form.
            "agent-desktop mcp: tool=screenshot level=NOTICE module=agent_desktop_core",
            "agent-desktop mcp: tool=screenshot level=WARN module=Users::jana",
            "agent-desktop mcp: tool=screenshot level=WARN module=agent_desktop_core codes=TIMEOUT,Jana",
            "agent-desktop mcp: tool=screenshot level=WARN module=agent_desktop_core codes=TIMEOUT,TIMEOUT",
            "agent-desktop mcp: tool=screenshot panic at=/Users/jana/src/main.rs",
            "agent-desktop mcp: tool=screenshot panic at=crates/../../Users/jana/x.rs",
            "agent-desktop mcp: tool=screenshot panic at=crates/macos/src/screenshot.rs:12:4",
            "agent-desktop mcp: tool=screenshot more=1234567",
            // A tool that is not a catalog path, or text before or after the record.
            "agent-desktop mcp: tool=Jana's level=WARN module=other",
            "agent-desktop mcp: tool=jana Novak level=WARN module=other",
            "agent-desktop mcp: tool=open /Users/jana/Taxes.pdf level=WARN module=other",
            "agent-desktop mcp: tool=open taxes.pdf level=WARN module=other",
            "agent-desktop mcp: tool=a b c d e level=WARN module=other",
            "agent-desktop mcp: tool=-click level=WARN module=other",
            "agent-desktop mcp: tool=skills get",
            "agent-desktop mcp: tool=skills  get level=WARN module=other",
            "agent-desktop mcp: tool= level=WARN module=other",
            "x agent-desktop mcp: tool=screenshot more=5",
            "agent-desktop mcp: tool=screenshot more=5 ",
            "agent-desktop mcp:  tool=screenshot more=5",
            "",
        ] {
            assert_eq!(safe_line(line), None, "{line}");
        }
        let long = format!(
            "agent-desktop mcp: tool=screenshot level=WARN module=agent_desktop_{}",
            "a".repeat(600)
        );
        assert_eq!(safe_line(&long), None);
    }

    #[test]
    fn forwards_only_safe_lines_and_reads_past_everything_else() {
        let mut stderr = Vec::new();
        stderr
            .extend_from_slice(b"2026-12-04T04:00:00Z  WARN agent_desktop_macos: Jana's window\n");
        stderr.extend_from_slice(ENGINE_LINES[0].as_bytes());
        stderr.push(b'\n');
        // A line far longer than any of the engine's, with something that looks like one after it.
        stderr.extend(std::iter::repeat_n(b'x', 10_000));
        stderr.extend_from_slice(b" agent-desktop mcp: tool=screenshot more=5\n");
        stderr.extend_from_slice(b"\xff\xfe not text\n");
        stderr.extend_from_slice(ENGINE_LINES[5].as_bytes());
        let mut out = Vec::new();
        forward(stderr.as_slice(), &mut out).expect("forwarded");
        assert_eq!(
            String::from_utf8(out).expect("text"),
            format!("engine: {}\nengine: {}\n", ENGINE_LINES[0], ENGINE_LINES[5])
        );
    }
}
