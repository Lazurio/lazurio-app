//! One line in the app's log for a tool call that failed, so a log a person sends after "the agent
//! could not click" names the engine's error code without starting the app in a special way.
//!
//! The line holds exactly three things: the tool's name, the error code of the engine's envelope and
//! its delivery, as `tool=… error=… delivery=…`. The code goes under `error`, because the app's log
//! hides the value of every `code=` (a sign-in's code) and every run of 40 base64url characters, and a
//! test of the log (`LogFile.test.ts`) checks that these lines pass it whole. Never the error's message, a ref, a window title, a path or an argument: each value
//! comes from a closed list, and anything else is written as `other`. The channel passes a tool's name
//! only when the engine itself listed it (`Tap::engine_lists`), since the name in a request is the
//! agent's text; the shape check here is a second fence. A call that succeeded writes nothing. At most [`MAX_PER_MINUTE`] lines a minute: a loop of
//! failing calls writes one more line with how many were left out once the next minute's first
//! failure comes.

use std::io::Write;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde_json::Value;

/// At most this many lines in one minute.
pub const MAX_PER_MINUTE: usize = 10;

const WINDOW: Duration = Duration::from_secs(60);

/// Every error code of the engine (`agent_desktop_core::ErrorCode`, v1.3.1-lazurio.3).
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

/// Every delivery of the engine (`agent_desktop_core::DeliveryDisposition`).
const DELIVERIES: [&str; 5] = [
    "unknown",
    "not_delivered",
    "delivery_uncertain",
    "delivered_unverified",
    "delivered_verified",
];

/// The three values of a failed call's line, or `None` for a call that succeeded.
#[must_use]
pub fn summary(tool: &str, answer: &str) -> Option<String> {
    let Ok(Value::Object(answer)) = serde_json::from_str::<Value>(answer) else {
        return Some(line(tool, None, None));
    };
    if answer.contains_key("error") {
        return Some(line(tool, None, None));
    }
    let result = answer.get("result")?;
    if result.get("isError").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let error = result
        .get("structuredContent")
        .and_then(|envelope| envelope.get("error"));
    let code = error
        .and_then(|error| error.get("code"))
        .and_then(Value::as_str);
    let delivery = error
        .and_then(|error| error.get("disposition"))
        .and_then(|disposition| disposition.get("delivery"))
        .and_then(Value::as_str);
    Some(line(tool, code, delivery))
}

fn line(tool: &str, code: Option<&str>, delivery: Option<&str>) -> String {
    let tool = if is_engine_tool(tool) { tool } else { "other" };
    let code = code.filter(|code| CODES.contains(code)).unwrap_or("other");
    let delivery = match delivery {
        None => "unknown",
        Some(delivery) if DELIVERIES.contains(&delivery) => delivery,
        Some(_) => "other",
    };
    format!("engine: tool call failed: tool={tool} error={code} delivery={delivery}")
}

/// The shape of the engine's tool names (`desktop_click`, `desktop_skills_get`): the name comes from
/// the agent's request, so anything else never reaches the log.
fn is_engine_tool(tool: &str) -> bool {
    tool.strip_prefix("desktop_").is_some_and(|rest| {
        !rest.is_empty()
            && rest.len() <= 48
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    })
}

/// The cap: lines written in the current minute, and failures left out since.
#[derive(Debug, Default)]
pub struct Limiter {
    began: Option<Instant>,
    written: usize,
    left_out: usize,
}

impl Limiter {
    /// The lines to write for one failure at `now`: none while the minute's cap is reached, else the
    /// count left out in the minute before, if any, and then the failure's own line.
    pub fn admit(&mut self, now: Instant, failure: String) -> Vec<String> {
        let mut lines = Vec::new();
        let fresh = self
            .began
            .is_none_or(|began| now.saturating_duration_since(began) >= WINDOW);
        if fresh {
            if self.left_out > 0 {
                lines.push(format!(
                    "engine: {} more failed tool calls were not written",
                    self.left_out
                ));
            }
            self.began = Some(now);
            self.written = 0;
            self.left_out = 0;
        }
        if self.written >= MAX_PER_MINUTE {
            self.left_out += 1;
            return lines;
        }
        self.written += 1;
        lines.push(failure);
        lines
    }
}

static LIMITER: Mutex<Limiter> = Mutex::new(Limiter {
    began: None,
    written: 0,
    left_out: 0,
});

/// Writes the line of a failed call of `tool` to `out` within the cap; a call that succeeded writes
/// nothing. A failed write is ignored: the log never stops the channel.
pub fn record(tool: &str, answer: &str, out: &mut impl Write) {
    let Some(failure) = summary(tool, answer) else {
        return;
    };
    let lines = LIMITER
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .admit(Instant::now(), failure);
    for line in lines {
        let _ = writeln!(out, "{line}");
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    fn failed(envelope: &Value) -> String {
        json!({"jsonrpc": "2.0", "id": 7, "result": {
            "content": [{"type": "text", "text": envelope.to_string()}],
            "structuredContent": envelope,
            "isError": true,
        }})
        .to_string()
    }

    #[test]
    fn a_failed_call_names_only_its_tool_code_and_delivery() {
        let secret = "C:\\Users\\Jana Nováková\\Documents\\Smlouva.docx";
        let envelope = json!({
            "version": "2.6", "ok": false, "command": "click",
            "error": {
                "code": "ACTION_FAILED",
                "message": format!("Target window did not become foreground before headed delivery: {secret} {}", "x".repeat(10_000)),
                "suggestion": "Bring the window 'Smlouva.docx - Word' to the front",
                "details": {"ref_id": "@e12", "title": "Smlouva.docx - Word"},
                "disposition": {"delivery": "not_delivered", "retry": "safe"},
            },
        });
        let written = summary("desktop_click", &failed(&envelope)).expect("a failed call");
        assert_eq!(
            written,
            "engine: tool call failed: tool=desktop_click error=ACTION_FAILED delivery=not_delivered"
        );
        for leaked in [
            "Jana",
            "Smlouva",
            "@e12",
            "Users",
            "foreground",
            "safe",
            "xxx",
        ] {
            assert!(!written.contains(leaked), "{leaked} reached the line");
        }
    }

    #[test]
    fn a_call_that_succeeded_writes_nothing() {
        let answer = json!({"jsonrpc": "2.0", "id": 1, "result": {
            "content": [{"type": "text", "text": "{}"}],
            "structuredContent": {"ok": true, "command": "find", "data": {"matches": []}},
            "isError": false,
        }});
        assert_eq!(summary("desktop_find", &answer.to_string()), None);
        let mut out = Vec::new();
        record("desktop_find", &answer.to_string(), &mut out);
        assert_eq!(out, Vec::<u8>::new());
    }

    #[test]
    fn anything_outside_the_closed_lists_is_other() {
        let envelope = json!({"ok": false, "error": {
            "code": "NEW_CODE /home/jana", "disposition": {"delivery": "half /tmp/x"}}});
        assert_eq!(
            summary("desktop_click", &failed(&envelope)).as_deref(),
            Some("engine: tool call failed: tool=desktop_click error=other delivery=other")
        );
        // The tool's name comes from the agent: only an engine tool's shape is written.
        for tool in [
            "Desktop_Click",
            "desktop_",
            "desktop_click /etc/passwd",
            "desktop_click\nengine: forged",
            "click",
            &format!("desktop_{}", "a".repeat(49)),
        ] {
            assert_eq!(
                summary(tool, &failed(&envelope)).as_deref(),
                Some("engine: tool call failed: tool=other error=other delivery=other"),
                "{tool:?}"
            );
        }
        assert_eq!(
            summary("desktop_skills_get", &failed(&json!({"ok": false}))).as_deref(),
            Some("engine: tool call failed: tool=desktop_skills_get error=other delivery=unknown")
        );
    }

    #[test]
    fn a_failure_without_an_envelope_keeps_its_message_out() {
        // The engine's own refusal of an argument is plain text, and a JSON-RPC error has a message.
        let plain = json!({"jsonrpc": "2.0", "id": 3, "result": {
            "content": [{"type": "text", "text": "Unknown argument 'path' for desktop_screenshot"}],
            "isError": true,
        }});
        let rpc = json!({"jsonrpc": "2.0", "id": 4,
            "error": {"code": -32602, "message": "Unknown tool: /home/jana/secret"}});
        for answer in [
            plain.to_string(),
            rpc.to_string(),
            "not json /home/jana".to_owned(),
        ] {
            let written = summary("desktop_screenshot", &answer).expect("a failed call");
            assert_eq!(
                written,
                "engine: tool call failed: tool=desktop_screenshot error=other delivery=unknown"
            );
        }
    }

    #[test]
    fn the_cap_holds_and_says_how_many_were_left_out() {
        let mut limiter = Limiter::default();
        let start = Instant::now();
        let mut written = Vec::new();
        for second in 0..50 {
            written.extend(limiter.admit(
                start + Duration::from_millis(second * 100),
                format!("f{second}"),
            ));
        }
        assert_eq!(written.len(), MAX_PER_MINUTE);
        assert_eq!(written.first().map(String::as_str), Some("f0"));
        // The next minute's first failure says how many the minute before left out.
        let next = limiter.admit(start + WINDOW, "g".to_owned());
        assert_eq!(
            next,
            vec![
                format!(
                    "engine: {} more failed tool calls were not written",
                    50 - MAX_PER_MINUTE
                ),
                "g".to_owned()
            ]
        );
        // A quiet minute writes nothing about left-out calls.
        let later = limiter.admit(start + WINDOW * 3, "h".to_owned());
        assert_eq!(later, vec!["h".to_owned()]);
    }

    #[test]
    fn the_line_has_the_shape_the_logs_test_checks() {
        // LogFile.test.ts writes exactly these lines through the app's log; keep both in step.
        assert_eq!(
            line(
                "desktop_click",
                Some("SNAPSHOT_NOT_FOUND"),
                Some("not_delivered")
            ),
            "engine: tool call failed: tool=desktop_click error=SNAPSHOT_NOT_FOUND delivery=not_delivered"
        );
        let mut limiter = Limiter::default();
        let start = Instant::now();
        for _ in 0..=MAX_PER_MINUTE {
            limiter.admit(start, String::new());
        }
        assert_eq!(
            limiter
                .admit(start + WINDOW, String::new())
                .first()
                .map(String::as_str),
            Some("engine: 1 more failed tool calls were not written")
        );
    }
}
