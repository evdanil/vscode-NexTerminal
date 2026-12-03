//! Drives the built helper through a real PTY: the `exit` frame must come
//! after every `data` frame of the shell's output, and must still come when a
//! background process keeps the PTY open after the shell has exited.
//!
//! Unix only: these run a POSIX shell. CI runs them on Linux. The Windows
//! ConPTY case (a reader that sees no EOF until the pseudoconsole closes) is
//! only modelled, with fake readers, by the unit tests in `src/main.rs`.
#![cfg(unix)]

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};

#[derive(Debug)]
enum Frame {
    Ready,
    Data(Vec<u8>),
    Exit(u32),
    Error(String),
}

struct Helper {
    child: Child,
    stdin: Option<ChildStdin>,
    frames: Receiver<Frame>,
}

impl Helper {
    /// Starts the helper running `script` in `/bin/sh`. Its stdout is read one
    /// frame per `pace`, standing in for an extension host slow to drain the
    /// pipe.
    fn spawn_shell(script: &str, pace: Duration) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_nexus-local-pty"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("failed to start nexus-local-pty");
        let mut stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, frames) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let value: Value = serde_json::from_str(&line).expect("helper wrote malformed JSON");
                let frame = match value["type"].as_str() {
                    Some("ready") => Frame::Ready,
                    Some("data") => Frame::Data(BASE64.decode(value["data"].as_str().unwrap()).unwrap()),
                    Some("exit") => Frame::Exit(value["code"].as_u64().unwrap() as u32),
                    Some("error") => Frame::Error(value["message"].as_str().unwrap_or("").to_owned()),
                    other => panic!("unexpected frame type {other:?}"),
                };
                if tx.send(frame).is_err() {
                    break;
                }
                if !pace.is_zero() {
                    thread::sleep(pace);
                }
            }
        });
        let spawn = json!({
            "type": "spawn",
            "shellPath": "/bin/sh",
            "shellArgs": ["-c", script],
            "rows": 24,
            "cols": 80
        });
        writeln!(stdin, "{spawn}").unwrap();
        Self {
            child,
            stdin: Some(stdin),
            frames,
        }
    }

    /// Collects frames until `exit`, or until `limit` passes without one.
    /// Returns the frames and how long `exit` took (None if it never came).
    fn frames_until_exit(&self, limit: Duration) -> (Vec<Frame>, Option<Duration>) {
        let started = Instant::now();
        let mut seen = Vec::new();
        loop {
            let remaining = limit.saturating_sub(started.elapsed());
            match self.frames.recv_timeout(remaining) {
                Ok(Frame::Error(message)) => panic!("helper reported an error: {message}"),
                Ok(frame) => {
                    let is_exit = matches!(frame, Frame::Exit(_));
                    seen.push(frame);
                    if is_exit {
                        return (seen, Some(started.elapsed()));
                    }
                }
                Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => {
                    return (seen, None)
                }
            }
        }
    }

    /// Closes the helper's stdin (which makes it shut down) and returns every
    /// frame it wrote after the ones already collected.
    fn finish(mut self) -> Vec<Frame> {
        drop(self.stdin.take());
        let mut rest = Vec::new();
        while let Ok(frame) = self.frames.recv_timeout(Duration::from_secs(5)) {
            rest.push(frame);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        rest
    }
}

fn data_text(frames: &[Frame]) -> String {
    frames
        .iter()
        .filter_map(|frame| match frame {
            Frame::Data(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
            _ => None,
        })
        .collect()
}

#[test]
fn every_data_frame_precedes_exit() {
    // A burst larger than the stdout pipe, read slowly, keeps the helper's
    // reader behind the shell: when the shell exits, its last lines are still
    // in the PTY or mid-write, which is when an unordered exit frame overtakes
    // them. Repeated because whether it does is timing-dependent; the fixed
    // helper must win every attempt.
    const ATTEMPTS: usize = 10;
    let script = r#"i=0; while [ $i -lt 3000 ]; do echo "line $i ..........................................................."; i=$((i+1)); done; printf 'LAST-WORDS\n'; exit 7"#;
    let mut failures = Vec::new();
    for attempt in 0..ATTEMPTS {
        let helper = Helper::spawn_shell(script, Duration::from_micros(500));
        let (frames, exit_after) = helper.frames_until_exit(Duration::from_secs(20));
        // Give any frame the helper would send late time to arrive before its
        // stdin closes.
        thread::sleep(Duration::from_millis(200));
        let after_exit = helper.finish();
        let text = data_text(&frames);
        let problem = if exit_after.is_none() {
            Some("no exit frame".to_owned())
        } else if !matches!(frames.last(), Some(Frame::Exit(7))) {
            Some(format!("last frame before exit is {:?}", frames.last()))
        } else if !after_exit.is_empty() {
            Some(format!(
                "{} frame(s) after exit, ending {:?}",
                after_exit.len(),
                data_text(&after_exit).chars().rev().take(40).collect::<String>().chars().rev().collect::<String>()
            ))
        } else if !text.contains("line 2999") || !text.contains("LAST-WORDS") {
            Some("output before exit is incomplete".to_owned())
        } else {
            None
        };
        if let Some(problem) = problem {
            failures.push(format!("attempt {attempt}: {problem}"));
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {ATTEMPTS} attempts had output after the exit frame or missing:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn exit_is_sent_while_a_background_process_holds_the_pty_open() {
    // The background job keeps the PTY slave open (its stdout and stderr) for
    // 30 s, so the reader sees no EOF. The exit frame must come after the
    // bounded wait, not when the job ends. The shell ignores SIGHUP before
    // starting the job so the job inherits that: the SIGHUP the shell's exit
    // sends would otherwise kill it, and trapping inside the job would race
    // with the exit.
    let helper = Helper::spawn_shell(r#"trap '' HUP; sleep 30 & echo "bg=$!"; echo done; exit 0"#, Duration::ZERO);
    let (frames, exit_after) = helper.frames_until_exit(Duration::from_secs(10));
    let text = data_text(&frames);
    // Stop the job before asserting, so a failure does not leave it behind.
    if let Some(pid) = text
        .split("bg=")
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
    {
        let _ = Command::new("kill").arg(pid).status();
    }
    helper.finish();

    let exit_after = exit_after.expect("no exit frame while a background process held the PTY open");
    assert!(
        exit_after < Duration::from_secs(5),
        "exit took {exit_after:?} while a background process held the PTY open"
    );
    assert!(matches!(frames.last(), Some(Frame::Exit(0))), "{frames:?}");
    assert!(text.contains("done"), "output missing: {text:?}");
}
