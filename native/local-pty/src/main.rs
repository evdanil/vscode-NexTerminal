use std::collections::HashMap;
use std::io::{self, BufRead, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum InputFrame {
    Spawn {
        #[serde(rename = "shellPath")]
        shell_path: String,
        #[serde(rename = "shellArgs")]
        #[serde(default)]
        shell_args: Vec<String>,
        cwd: Option<String>,
        env: Option<HashMap<String, Option<String>>>,
        rows: Option<u16>,
        cols: Option<u16>,
    },
    Input {
        data: String,
    },
    Resize {
        rows: u16,
        cols: u16,
    },
    Kill,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum OutputFrame<'a> {
    Ready,
    Data { data: &'a str },
    Exit { code: u32 },
    Error { message: String },
}

fn main() {
    if let Err(error) = run() {
        let _ = emit_error(&error.to_string());
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();
    let spawn = read_spawn_frame(&mut lines)?;
    let mut cmd = CommandBuilder::new(&spawn.shell_path);
    cmd.args(&spawn.shell_args);
    if let Some(cwd) = spawn.cwd.as_deref().filter(|cwd| !cwd.trim().is_empty()) {
        cmd.cwd(cwd);
    }
    if let Some(env) = spawn.env {
        for (key, value) in env {
            match value {
                Some(value) => cmd.env(key, value),
                None => cmd.env_remove(key),
            }
        }
    }

    let pty_system = native_pty_system();
    let pair = pty_system.openpty(PtySize {
        rows: spawn.rows.unwrap_or(24),
        cols: spawn.cols.unwrap_or(80),
        pixel_width: 0,
        pixel_height: 0,
    })?;
    let mut child = pair
        .slave
        .spawn_command(cmd)
        .with_context(|| format!("failed to spawn shell {}", spawn.shell_path))?;
    let mut killer = child.clone_killer();
    drop(pair.slave);

    let reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let reader_progress = spawn_pty_reader(reader, Arc::clone(&stdout));

    emit_frame(&stdout, &OutputFrame::Ready)?;

    let wait_thread = spawn_exit_watcher(
        move || child.wait().map(|status| status.exit_code()).unwrap_or(1),
        reader_progress,
        Arc::clone(&stdout),
        EXIT_OUTPUT_DRAIN,
    );

    for line in lines {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<InputFrame>(&line)? {
            InputFrame::Input { data } => {
                let bytes = BASE64.decode(data.as_bytes())?;
                writer.write_all(&bytes)?;
                writer.flush()?;
            }
            InputFrame::Resize { rows, cols } => {
                pair.master.resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })?;
            }
            InputFrame::Kill => {
                let _ = killer.kill();
                break;
            }
            InputFrame::Spawn { .. } => {
                return Err(anyhow!("unexpected duplicate spawn frame"));
            }
        }
    }

    let _ = killer.kill();
    // The watcher's drain wait never exceeds EXIT_OUTPUT_DRAIN.limit, so a PTY
    // held open by a background process (or a pseudoconsole that reports EOF
    // only once it is closed) cannot keep this process alive after a kill.
    // It then writes `exit` once any frame being written is done (ExitGate);
    // a stdout nobody drains blocks that write, as it blocks every frame.
    let _ = wait_thread.join();
    Ok(())
}

/// How long the `exit` frame waits, after the shell has exited, for the PTY
/// reader to finish forwarding the shell's output. See wait_for_output_drain
/// for exactly how each is applied.
#[derive(Clone, Copy, Debug)]
struct OutputDrain {
    /// The wait ends after a whole window this long in which no frame was
    /// forwarded and none is being written when it ends.
    idle: Duration,
    /// Time spent forwarding output that keeps coming is charged against this,
    /// one window at a time; the wait ends once it is used up. A window in
    /// which the reader stays blocked writing a frame is not charged.
    budget: Duration,
    /// The wait never lasts longer than this, however it is spent.
    limit: Duration,
}

// WHY the exit frame waits: the reader and the exit watcher are separate
// threads, and `child.wait()` can return while the shell's last output is still
// in the PTY, still being written to stdout by the reader, or (on Windows) still
// being rendered by the pseudoconsole. An `exit` sent first makes the extension
// close the tab, or print its error banner, before that output arrives: it then
// misses scripts, auto-trigger macros and Copy All, or lands below the banner.
//
// WHY it is bounded: the wait normally ends at the reader's EOF, which on Linux
// and macOS comes as soon as the last holder of the PTY slave closes it. In the
// normal case that is the shell itself, so the exit gains no latency. But a
// background process the shell started can hold the slave open for as long as
// it runs, and on Windows the ConPTY output pipe reaches EOF only when the
// pseudoconsole is closed, which happens when this process exits, after the
// `exit` frame. Unbounded, the first would report no exit until the background
// process ended and the second would report none at all.
//
// WHY these values:
// `idle` 200 ms. On Unix, what the shell wrote before exiting is already in the
// kernel's PTY buffer (its write could not complete before that), and the
// reader picks it up almost at once, so the window only has to cover thread
// scheduling. On Windows conhost renders the console to the output pipe
// asynchronously, so the tail can follow the process's exit; there, where EOF
// never comes first, 200 ms is what every exit now costs (the tab closes that
// much later). node-pty, behind VS Code's own terminals, waits for 1 s of quiet
// after a ConPTY process exits; a shorter window keeps the tab prompt, and
// output later than it reaches the extension just after `exit`, as all late
// output did before this wait existed. The Windows timing is not measured here:
// raise `idle` if tails are seen arriving after `exit` there.
// `budget` 800 ms: output that never stops (a background process that keeps
// writing to the PTY) would otherwise hold the exit back for as long as it ran.
// While every window ends with a frame forwarded (output arriving more often
// than `idle` and written promptly), the last charged window can overrun the
// budget by up to `idle`, so the wait ends within 1 s.
// `limit` 5 s: a window that ends with a frame still being written is not
// charged. Usually that frame is blocked on a full stdout pipe, and the write
// holds the stdout lock, so `exit` could not be written before it completes
// anyway; ending the wait then would only let `exit` take the lock ahead of
// output still in the PTY behind the stuck frame. That reasoning covers one
// stuck frame, not output that never stops while each frame takes about a
// window or more to write (or happens to be mid-write whenever a window ends),
// where little or nothing is charged. The limit bounds every such case: 5 s
// rides out a stalled extension host (its single thread busy with any
// extension's work) without keeping an exited shell's tab open long after it.
// However the wait ends, `exit` is written once the frame in progress, if any,
// is done (see ExitGate); past the limit it may precede output still queued in
// the PTY.
const EXIT_OUTPUT_DRAIN: OutputDrain = OutputDrain {
    idle: Duration::from_millis(200),
    budget: Duration::from_millis(800),
    limit: Duration::from_secs(5),
};

/// What the exit watcher can see of the PTY reader.
struct ReaderProgress {
    /// Signalled after each forwarded frame. Disconnects once the reader has
    /// written its last frame: that is how the watcher learns the output is
    /// complete.
    activity: Receiver<()>,
    /// True while a frame is being written: set once the reader has read the
    /// output and passed the exit gate, cleared after the frame's signal is
    /// sent. A reader blocked on a full stdout pipe (the extension host is busy
    /// and not draining it) sends no activity, but it is not idle. A reader
    /// parked at the exit gate is holding output with the flag clear, which is
    /// harmless: the gate is closed only after the drain wait, the one reader
    /// of this flag, has ended.
    forwarding: Arc<AtomicBool>,
    /// Lets the watcher write `exit` past a reader that keeps forwarding.
    exit_gate: Arc<ExitGate>,
    /// Test-only: runs between a window's timeout and the check of
    /// `forwarding`, to widen the race that check has to survive.
    #[cfg(test)]
    before_idle_check: Option<Box<dyn Fn() + Send>>,
}

/// Gives the `exit` frame its turn at the stdout lock. std's Mutex is not
/// fair: a reader with output always waiting takes the lock back within
/// microseconds of releasing it, so a watcher parked on it could wait as long
/// as the output lasts, after the drain wait has already ended. Once `exit` is
/// pending, the reader holds back each frame it has not yet started writing
/// until `exit` is written (one that started just before can still go first).
#[derive(Default)]
struct ExitGate {
    closed: AtomicBool,
}

impl ExitGate {
    /// Closes the gate until the returned guard is dropped. A guard rather than
    /// a second call, so the gate reopens even if writing `exit` panics: a gate
    /// left closed would park the reader for good.
    fn close_for_exit(&self) -> ExitGateGuard<'_> {
        self.closed.store(true, Ordering::SeqCst);
        ExitGateGuard(self)
    }

    fn wait_while_closed(&self) {
        while self.closed.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(1));
        }
    }
}

struct ExitGateGuard<'a>(&'a ExitGate);

impl Drop for ExitGateGuard<'_> {
    fn drop(&mut self) {
        self.0.closed.store(false, Ordering::SeqCst);
    }
}

/// Forwards PTY output as `data` frames until EOF or a read error.
fn spawn_pty_reader<R, W>(mut reader: R, out: Arc<Mutex<W>>) -> ReaderProgress
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    // Capacity 1 with try_send: the watcher only needs to know that something
    // arrived since it last looked, and an unbounded channel would queue one
    // message per read for the whole session, unread until the shell exits.
    let (activity, activity_rx) = mpsc::sync_channel::<()>(1);
    let forwarding = Arc::new(AtomicBool::new(false));
    let reader_forwarding = Arc::clone(&forwarding);
    let exit_gate = Arc::new(ExitGate::default());
    let reader_exit_gate = Arc::clone(&exit_gate);
    thread::spawn(move || {
        let mut buffer = [0_u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    reader_exit_gate.wait_while_closed();
                    reader_forwarding.store(true, Ordering::SeqCst);
                    let data = BASE64.encode(&buffer[..count]);
                    let _ = emit_frame(&out, &OutputFrame::Data { data: &data });
                    // Signal before clearing the flag: a watcher that finds
                    // the flag clear after its window timed out then finds
                    // this signal in the channel (wait_for_output_drain).
                    let _ = activity.try_send(());
                    reader_forwarding.store(false, Ordering::SeqCst);
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        // `activity` is dropped only here, after the last frame is written.
        drop(activity);
    });
    ReaderProgress {
        activity: activity_rx,
        forwarding,
        exit_gate,
        #[cfg(test)]
        before_idle_check: None,
    }
}

/// Waits for the shell, then for its output to drain (see EXIT_OUTPUT_DRAIN),
/// then sends the `exit` frame.
fn spawn_exit_watcher<F, W>(
    wait_for_child: F,
    reader: ReaderProgress,
    out: Arc<Mutex<W>>,
    drain: OutputDrain,
) -> thread::JoinHandle<()>
where
    F: FnOnce() -> u32 + Send + 'static,
    W: Write + Send + 'static,
{
    thread::spawn(move || {
        let code = wait_for_child();
        wait_for_output_drain(&reader, drain);
        let _gate = reader.exit_gate.close_for_exit();
        let _ = emit_frame(&out, &OutputFrame::Exit { code });
    })
}

/// Returns at the reader's EOF; after a full `idle` window with no frame
/// forwarded and none being written; once windows that ended with a frame
/// forwarded add up to `budget`; or at `limit`, whichever comes first.
fn wait_for_output_drain(reader: &ReaderProgress, drain: OutputDrain) {
    let started = Instant::now();
    let mut budget = drain.budget;
    loop {
        let waited = started.elapsed();
        if waited >= drain.limit {
            return;
        }
        // Always a full window, except the last one before the limit: a
        // window cut short could end while a frame is merely in flight and
        // be mistaken for a blocked write.
        let window_start = Instant::now();
        match reader.activity.recv_timeout(drain.idle.min(drain.limit - waited)) {
            // More output: charge the time it took and wait again.
            Ok(()) => {
                budget = budget.saturating_sub(window_start.elapsed());
                if budget.is_zero() {
                    return;
                }
            }
            // The reader reached EOF and has written everything.
            Err(RecvTimeoutError::Disconnected) => return,
            // A whole window without a forwarded frame: done, unless a frame is
            // still being written, i.e. blocked on stdout. That window is not
            // charged (see EXIT_OUTPUT_DRAIN on `limit`).
            Err(RecvTimeoutError::Timeout) => {
                #[cfg(test)]
                if let Some(hook) = &reader.before_idle_check {
                    hook();
                }
                if reader.forwarding.load(Ordering::SeqCst) {
                    continue;
                }
                // The flag is clear, but a frame stuck all window may have
                // finished between the timeout and the load. The reader
                // signals before it clears the flag, and the channel was
                // empty at the timeout, so such a frame's signal is in the
                // channel now: count it as output, not as quiet.
                match reader.activity.try_recv() {
                    Ok(()) => {
                        budget = budget.saturating_sub(window_start.elapsed());
                        if budget.is_zero() {
                            return;
                        }
                    }
                    Err(_) => return,
                }
            }
        }
    }
}

struct SpawnFrame {
    shell_path: String,
    shell_args: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, Option<String>>>,
    rows: Option<u16>,
    cols: Option<u16>,
}

fn read_spawn_frame<I>(lines: &mut I) -> Result<SpawnFrame>
where
    I: Iterator<Item = io::Result<String>>,
{
    for line in lines {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        return match serde_json::from_str::<InputFrame>(&line)? {
            InputFrame::Spawn {
                shell_path,
                shell_args,
                cwd,
                env,
                rows,
                cols,
            } => Ok(SpawnFrame {
                shell_path,
                shell_args,
                cwd,
                env,
                rows,
                cols,
            }),
            _ => Err(anyhow!("first frame must be spawn")),
        };
    }
    Err(anyhow!("missing spawn frame"))
}

fn emit_error(message: &str) -> Result<()> {
    let stdout = Arc::new(Mutex::new(io::stdout()));
    emit_frame(
        &stdout,
        &OutputFrame::Error {
            message: message.to_owned(),
        },
    )
}

/// Writes one frame under the shared lock, so frames from the reader and the
/// exit watcher never interleave.
fn emit_frame<W: Write>(out: &Mutex<W>, frame: &OutputFrame<'_>) -> Result<()> {
    let mut out = out.lock().map_err(|_| anyhow!("stdout lock poisoned"))?;
    serde_json::to_writer(&mut *out, frame)?;
    out.write_all(b"\n")?;
    out.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_typescript_spawn_frame_field_names() {
        let frame: InputFrame = serde_json::from_str(
            r#"{"type":"spawn","shellPath":"/bin/bash","shellArgs":["--login"],"rows":24,"cols":80}"#,
        )
        .expect("spawn frame should parse");

        match frame {
            InputFrame::Spawn {
                shell_path,
                shell_args,
                rows,
                cols,
                ..
            } => {
                assert_eq!(shell_path, "/bin/bash");
                assert_eq!(shell_args, vec!["--login".to_owned()]);
                assert_eq!(rows, Some(24));
                assert_eq!(cols, Some(80));
            }
            _ => panic!("expected spawn frame"),
        }
    }

    /// A reader whose output is scripted: each step waits, then returns its
    /// bytes; after the last step it reports EOF.
    struct ScriptedReader {
        steps: std::vec::IntoIter<(Duration, &'static [u8])>,
    }

    impl ScriptedReader {
        fn new(steps: Vec<(Duration, &'static [u8])>) -> Self {
            Self {
                steps: steps.into_iter(),
            }
        }
    }

    impl Read for ScriptedReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            match self.steps.next() {
                Some((delay, bytes)) => {
                    thread::sleep(delay);
                    buf[..bytes.len()].copy_from_slice(bytes);
                    Ok(bytes.len())
                }
                None => Ok(0),
            }
        }
    }

    /// A reader that never reaches EOF on its own, like a PTY whose slave a
    /// background process holds open, or a ConPTY pipe before the
    /// pseudoconsole is closed. Dropping the sender ends it, so a test can
    /// clean up.
    /// `first`, if set, is returned by the first read before it blocks.
    struct HeldOpenReader {
        first: Option<&'static [u8]>,
        release: mpsc::Receiver<()>,
    }

    impl Read for HeldOpenReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if let Some(bytes) = self.first.take() {
                buf[..bytes.len()].copy_from_slice(bytes);
                return Ok(bytes.len());
            }
            let _ = self.release.recv();
            Ok(0)
        }
    }

    /// A reader that produces output every `interval` until released.
    struct EndlessReader {
        interval: Duration,
        release: mpsc::Receiver<()>,
    }

    impl Read for EndlessReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            match self.release.recv_timeout(self.interval) {
                Err(RecvTimeoutError::Timeout) => {
                    buf[0] = b'.';
                    Ok(1)
                }
                _ => Ok(0),
            }
        }
    }

    #[derive(Debug, PartialEq)]
    enum Seen {
        Data(Vec<u8>),
        Exit(u32),
    }

    /// Collects what the helper writes. `stall_first_flush` makes the first
    /// frame's write block that long, like a full stdout pipe that the
    /// extension host is too busy to drain. `stall_every_flush` makes every
    /// frame's write block that long, like a host that drains it, but slowly.
    /// `exit_written` is told when the exit frame has been written, so a test
    /// can time it without contending for the lock the frames are written
    /// under.
    #[derive(Default)]
    struct Sink {
        bytes: Vec<u8>,
        flushed: usize,
        stall_first_flush: Option<Duration>,
        stall_every_flush: Option<Duration>,
        exit_written: Option<mpsc::Sender<Instant>>,
    }

    impl Write for Sink {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.bytes.extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            if let Some(stall) = self.stall_first_flush.take().or(self.stall_every_flush) {
                thread::sleep(stall);
            }
            let frame = &self.bytes[self.flushed..];
            if frame.starts_with(br#"{"type":"exit""#) {
                if let Some(tx) = &self.exit_written {
                    let _ = tx.send(Instant::now());
                }
            }
            self.flushed = self.bytes.len();
            Ok(())
        }
    }

    fn frames(out: &Mutex<Sink>) -> Vec<Seen> {
        let bytes = out.lock().unwrap().bytes.clone();
        String::from_utf8(bytes)
            .unwrap()
            .lines()
            .map(|line| {
                let value: serde_json::Value = serde_json::from_str(line).unwrap();
                match value["type"].as_str().unwrap() {
                    "data" => Seen::Data(BASE64.decode(value["data"].as_str().unwrap()).unwrap()),
                    "exit" => Seen::Exit(value["code"].as_u64().unwrap() as u32),
                    other => panic!("unexpected frame type {other}"),
                }
            })
            .collect()
    }

    /// Runs a reader and an exit watcher whose shell has already exited with
    /// `code`, and returns the sink plus how long the exit frame took to appear
    /// (None if it did not appear within `give_up_after`).
    fn run_session<R: Read + Send + 'static>(
        reader: R,
        code: u32,
        drain: OutputDrain,
        give_up_after: Duration,
    ) -> (Arc<Mutex<Sink>>, Option<Duration>) {
        run_session_into(reader, Sink::default(), code, drain, give_up_after)
    }

    fn run_session_into<R: Read + Send + 'static>(
        reader: R,
        sink: Sink,
        code: u32,
        drain: OutputDrain,
        give_up_after: Duration,
    ) -> (Arc<Mutex<Sink>>, Option<Duration>) {
        run_session_with_hook(reader, sink, code, drain, give_up_after, None)
    }

    fn run_session_with_hook<R: Read + Send + 'static>(
        reader: R,
        sink: Sink,
        code: u32,
        drain: OutputDrain,
        give_up_after: Duration,
        before_idle_check: Option<Box<dyn Fn() + Send>>,
    ) -> (Arc<Mutex<Sink>>, Option<Duration>) {
        let (exit_tx, exit_rx) = mpsc::channel();
        let out = Arc::new(Mutex::new(Sink {
            exit_written: Some(exit_tx),
            ..sink
        }));
        let started = Instant::now();
        let mut progress = spawn_pty_reader(reader, Arc::clone(&out));
        progress.before_idle_check = before_idle_check;
        let _watcher = spawn_exit_watcher(move || code, progress, Arc::clone(&out), drain);
        // A timed receive rather than a join, so a watcher that never sends
        // `exit` fails the test instead of hanging it.
        let exit_after = exit_rx
            .recv_timeout(give_up_after)
            .ok()
            .map(|at| at.duration_since(started));
        (out, exit_after)
    }

    /// Bounds long enough that only the behaviour under test can end the wait.
    fn drain(idle_ms: u64, budget_ms: u64, limit_ms: u64) -> OutputDrain {
        OutputDrain {
            idle: Duration::from_millis(idle_ms),
            budget: Duration::from_millis(budget_ms),
            limit: Duration::from_millis(limit_ms),
        }
    }

    #[test]
    fn exit_frame_follows_output_still_in_flight_when_the_shell_exits() {
        // The shell has exited (the wait returns at once) but its last words
        // reach the reader 100 ms later, then EOF. Only the EOF can end the
        // wait within the time allowed.
        let reader = ScriptedReader::new(vec![
            (Duration::ZERO, b"prompt$ exit\r\n"),
            (Duration::from_millis(100), b"last words\r\n"),
        ]);
        let (out, exit_after) = run_session(reader, 3, drain(2_000, 5_000, 10_000), Duration::from_secs(4));

        assert_eq!(
            frames(&out),
            vec![
                Seen::Data(b"prompt$ exit\r\n".to_vec()),
                Seen::Data(b"last words\r\n".to_vec()),
                Seen::Exit(3),
            ]
        );
        // EOF ends the wait at once: a normal exit pays no idle window.
        let exit_after = exit_after.expect("exit frame was never sent");
        assert!(
            exit_after < Duration::from_millis(1000),
            "exit took {exit_after:?} although the reader reached EOF after ~100 ms"
        );
    }

    #[test]
    fn exit_frame_waits_while_output_keeps_arriving_within_the_idle_window() {
        // Each chunk arrives inside the idle window opened by the one before,
        // so the wait has to extend past the first window to get them all.
        let gap = Duration::from_millis(300);
        let reader = ScriptedReader::new(vec![
            (gap, b"one"),
            (gap, b"two"),
            (gap, b"three"),
            (gap, b"four"),
        ]);
        let (out, exit_after) = run_session(reader, 0, drain(600, 5_000, 10_000), Duration::from_secs(4));

        assert!(exit_after.is_some(), "exit frame was never sent");
        assert_eq!(
            frames(&out),
            vec![
                Seen::Data(b"one".to_vec()),
                Seen::Data(b"two".to_vec()),
                Seen::Data(b"three".to_vec()),
                Seen::Data(b"four".to_vec()),
                Seen::Exit(0),
            ]
        );
    }

    #[test]
    fn exit_frame_waits_for_a_reader_blocked_writing_to_a_full_pipe() {
        // The first frame's write blocks for 750 ms, well past the 300 ms idle
        // window (and not on a window boundary), and the PTY still holds "two"
        // behind it. A reader stuck on stdout is not idle: `exit` must still
        // come after "two".
        let reader = ScriptedReader::new(vec![
            (Duration::ZERO, b"one"),
            (Duration::from_millis(50), b"two"),
        ]);
        let sink = Sink {
            stall_first_flush: Some(Duration::from_millis(750)),
            ..Sink::default()
        };
        let (out, exit_after) =
            run_session_into(reader, sink, 5, drain(300, 5_000, 10_000), Duration::from_secs(4));

        assert!(exit_after.is_some(), "exit frame was never sent");
        assert_eq!(
            frames(&out),
            vec![
                Seen::Data(b"one".to_vec()),
                Seen::Data(b"two".to_vec()),
                Seen::Exit(5),
            ]
        );
    }

    #[test]
    fn time_blocked_writing_a_frame_is_not_charged_to_the_budget() {
        // The first frame's write blocks for 1.5 s, three times the 500 ms
        // budget, with "two" still in the PTY behind it. `exit` cannot be
        // written while the stuck write holds the stdout lock, so ending the
        // wait on the budget would only let `exit` take the lock before "two".
        let reader = ScriptedReader::new(vec![
            (Duration::ZERO, b"one"),
            (Duration::from_millis(50), b"two"),
        ]);
        let sink = Sink {
            stall_first_flush: Some(Duration::from_millis(1500)),
            ..Sink::default()
        };
        let (out, exit_after) =
            run_session_into(reader, sink, 4, drain(200, 500, 10_000), Duration::from_secs(5));

        assert!(exit_after.is_some(), "exit frame was never sent");
        assert_eq!(
            frames(&out),
            vec![
                Seen::Data(b"one".to_vec()),
                Seen::Data(b"two".to_vec()),
                Seen::Exit(4),
            ]
        );
    }

    #[test]
    fn a_frame_finishing_between_the_timeout_and_the_flag_check_is_not_quiet() {
        // The hook delays every check of `forwarding` by 200 ms after a window
        // times out. Windows time out at 300 ms (flag set: "one" is stuck) and
        // at 800 ms; "one" finishes at 900 ms, inside the second delay, so the
        // check at 1000 ms finds the flag clear. Only the signal "one" left in
        // the channel shows it was not quiet. "two" is read at 1200 ms and
        // must still come before `exit`.
        let reader = ScriptedReader::new(vec![
            (Duration::ZERO, b"one"),
            (Duration::from_millis(300), b"two"),
        ]);
        let sink = Sink {
            stall_first_flush: Some(Duration::from_millis(900)),
            ..Sink::default()
        };
        let (out, exit_after) = run_session_with_hook(
            reader,
            sink,
            6,
            drain(300, 5_000, 10_000),
            Duration::from_secs(5),
            Some(Box::new(|| thread::sleep(Duration::from_millis(200)))),
        );

        assert!(exit_after.is_some(), "exit frame was never sent");
        assert_eq!(
            frames(&out),
            vec![
                Seen::Data(b"one".to_vec()),
                Seen::Data(b"two".to_vec()),
                Seen::Exit(6),
            ]
        );
    }

    #[test]
    fn output_after_the_exit_frame_still_flows() {
        // Output every 20 ms never stops, so the 500 ms budget ends the wait
        // and `exit` is written in the middle of it. Every write takes 30 ms,
        // so the reader reaches the exit gate while `exit` is being written
        // and is held there. It must then go on forwarding: late output still
        // reaches the extension, after `exit`.
        let (release, endless) = mpsc::channel();
        let sink = Sink {
            stall_every_flush: Some(Duration::from_millis(30)),
            ..Sink::default()
        };
        let (out, exit_after) = run_session_into(
            EndlessReader {
                interval: Duration::from_millis(20),
                release: endless,
            },
            sink,
            0,
            drain(200, 500, 10_000),
            Duration::from_secs(3),
        );
        assert!(exit_after.is_some(), "exit frame was never sent");
        thread::sleep(Duration::from_millis(500));
        drop(release);

        let seen = frames(&out);
        let exit_at = seen
            .iter()
            .position(|frame| *frame == Seen::Exit(0))
            .expect("exit frame missing");
        assert!(
            seen[exit_at + 1..].iter().any(|frame| matches!(frame, Seen::Data(_))),
            "no output followed the exit frame in 500 ms"
        );
    }

    #[test]
    fn exit_frame_is_sent_when_the_pty_never_reaches_eof() {
        let (release, held) = mpsc::channel();
        let (out, exit_after) = run_session(
            HeldOpenReader {
                first: None,
                release: held,
            },
            7,
            drain(100, 5_000, 10_000),
            Duration::from_secs(3),
        );
        drop(release);

        let exit_after = exit_after.expect("exit frame was never sent while the PTY stayed open");
        assert!(
            exit_after < Duration::from_millis(1500),
            "exit took {exit_after:?}; the idle window is 100 ms"
        );
        assert_eq!(frames(&out), vec![Seen::Exit(7)]);
    }

    #[test]
    fn a_forwarded_frame_does_not_leave_the_reader_looking_busy() {
        // One chunk, then the PTY stays open with nothing more. Once that chunk
        // is written the reader is idle in read(), and the idle window must
        // end the wait; a stale "still writing" mark would hold it to the limit.
        let (release, held) = mpsc::channel();
        let (out, exit_after) = run_session(
            HeldOpenReader {
                first: Some(b"bye\r\n"),
                release: held,
            },
            2,
            drain(100, 5_000, 10_000),
            Duration::from_secs(3),
        );
        drop(release);

        let exit_after = exit_after.expect("exit frame was not sent within 3 s");
        assert!(
            exit_after < Duration::from_millis(1500),
            "exit took {exit_after:?}; the idle window is 100 ms"
        );
        assert_eq!(frames(&out), vec![Seen::Data(b"bye\r\n".to_vec()), Seen::Exit(2)]);
    }

    #[test]
    fn exit_frame_is_sent_when_output_never_stops() {
        // Output every 20 ms never leaves a 200 ms window idle, as a
        // background process writing to the PTY would; only the budget can end
        // the wait.
        let (release, endless) = mpsc::channel();
        let (out, exit_after) = run_session(
            EndlessReader {
                interval: Duration::from_millis(20),
                release: endless,
            },
            0,
            drain(200, 500, 10_000),
            Duration::from_secs(3),
        );
        drop(release);

        let exit_after = exit_after.expect("exit frame was never sent while output kept arriving");
        assert!(
            exit_after < Duration::from_millis(2000),
            "exit took {exit_after:?}; the budget is 500 ms"
        );
        assert!(frames(&out).contains(&Seen::Exit(0)));
    }

    #[test]
    fn a_slow_host_with_endless_output_still_ends_the_wait_on_the_budget() {
        // Endless output and a host that takes 150 ms to accept each frame:
        // every window ends with a frame forwarded, so all of it is charged
        // and the 800 ms budget ends the wait within 1 s; `exit` is written
        // about 1.2 s in, after the frame in progress and its own 150 ms
        // write. Treating a window that ends while a frame is merely in flight
        // as a blocked write let this run past 2 s.
        let (release, endless) = mpsc::channel();
        let sink = Sink {
            stall_every_flush: Some(Duration::from_millis(150)),
            ..Sink::default()
        };
        let (out, exit_after) = run_session_into(
            EndlessReader {
                interval: Duration::ZERO,
                release: endless,
            },
            sink,
            0,
            drain(200, 800, 10_000),
            Duration::from_secs(5),
        );
        drop(release);

        let exit_after = exit_after.expect("exit frame was not sent within 5 s");
        assert!(
            exit_after < Duration::from_millis(1600),
            "exit took {exit_after:?}; budget 800 ms, idle 200 ms, 150 ms per frame"
        );
        assert!(frames(&out).contains(&Seen::Exit(0)));
    }

    #[test]
    fn the_limit_ends_the_wait_when_every_frame_outlasts_the_idle_window() {
        // Endless output and a host that needs 450 ms per frame, more than two
        // 200 ms windows: most windows end with a frame still being written
        // and are not charged, so the 5 s budget alone would hold the exit
        // back for about 45 s. The 1 s limit must end the wait; `exit` then
        // takes the lock once the frame in progress is written, and its own
        // write takes 450 ms too: about 1.9 s at most.
        let (release, endless) = mpsc::channel();
        let sink = Sink {
            stall_every_flush: Some(Duration::from_millis(450)),
            ..Sink::default()
        };
        let (out, exit_after) = run_session_into(
            EndlessReader {
                interval: Duration::ZERO,
                release: endless,
            },
            sink,
            9,
            drain(200, 5_000, 1_000),
            Duration::from_secs(5),
        );
        drop(release);

        let exit_after = exit_after.expect("exit frame was not sent within 5 s");
        assert!(
            exit_after < Duration::from_millis(3000),
            "exit took {exit_after:?}; the limit is 1 s, plus two 450 ms writes"
        );
        assert!(frames(&out).contains(&Seen::Exit(9)));
    }
}
