import { readFileSync } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let mockConfig: Record<string, unknown> = {};

vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn((key: string, defaultValue?: unknown) =>
        key in mockConfig ? mockConfig[key] : defaultValue
      )
    }))
  }
}));

import { TerminalHighlighter, TerminalHighlighterStream } from "../../src/services/terminalHighlighter";
import { FORMER_DEFAULT_PATTERNS } from "../../src/utils/highlightRuleUpgrade";
import { PtyObserverHub } from "../../src/services/terminal/ptyObserverHub";

function setConfig(enabled: boolean, rules: Array<Record<string, unknown>>): void {
  mockConfig = { enabled, rules };
}

describe("TerminalHighlighter", () => {
  beforeEach(() => {
    mockConfig = {};
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders an explicit profile's rule exactly as supplied", () => {
    const pattern = Object.keys(FORMER_DEFAULT_PATTERNS)[0];
    const h = new TerminalHighlighter({ enabled: true, rules: [{ pattern, color: "red" }] });
    expect(h.apply("fe80::b3ff:fe1e:8329")).toBe("\x1b[31mfe80::b3ff\x1b[39m:fe1e:8329");
  });

  it("uses an explicit ruleset instead of the global setting", () => {
    setConfig(true, [{ pattern: "OTHER", color: "blue" }]);
    const h = new TerminalHighlighter({ enabled: true, rules: [{ pattern: "ERROR", color: "red" }] });
    expect(h.apply("ERROR OTHER")).toBe("\x1b[31mERROR\x1b[39m OTHER");
  });

  it("highlights ERROR in plain text with red bold", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    const result = h.apply("something ERROR happened");
    expect(result).toBe("something \x1b[31;1mERROR\x1b[39;22m happened");
  });

  it("returns input unchanged when disabled", () => {
    setConfig(false, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    const input = "ERROR in logs";
    expect(h.apply(input)).toBe(input);
  });

  it("returns input unchanged when rules are empty", () => {
    setConfig(true, []);
    const h = new TerminalHighlighter();
    const input = "ERROR in logs";
    expect(h.apply(input)).toBe(input);
  });

  it("preserves existing ANSI sequences in output", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    // Plain ERROR followed by an existing ANSI bold sequence
    const input = "ERROR \x1b[1mBOLD\x1b[0m";
    const result = h.apply(input);
    // ERROR should be highlighted, ANSI sequences preserved as-is
    expect(result).toContain("\x1b[31;1mERROR\x1b[39;22m");
    expect(result).toContain("\x1b[1m");
    expect(result).toContain("BOLD");
    expect(result).toContain("\x1b[0m");
  });

  it("buffers split chunks until a line boundary so cross-chunk matches still highlight", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    stream.push("ER");
    expect(emitted).toEqual([]);

    stream.push("ROR happened\r\n");
    expect(emitted).toEqual(["\x1b[31mERROR\x1b[39m happened\r\n"]);
  });

  it("flushes partial no-newline output on a ceiling without extending it forever", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    // Chunks 15 ms apart against a 20 ms flush delay: the idle timer is
    // restarted by every one of them and so can never fire. Nothing here is a
    // line boundary, and the whole run is two orders of magnitude short of the
    // 16 KiB pending cap — so the ceiling (6 flush periods = 120 ms) is the
    // only thing that can get these bytes onto the screen. Eight chunks are in
    // by the time it fires.
    for (let elapsed = 0; elapsed < 115; elapsed += 15) {
      stream.push("x".repeat(64));
      vi.advanceTimersByTime(15);
    }

    // One emission, at the ceiling, holding back nothing. The ceiling used to
    // retain the 256-byte margin here; it cannot, because retention is allowed
    // to emit nothing at all (whenever the buffer is smaller than the margin)
    // and a deadline that can emit nothing bounds nothing. See the trickle test
    // below, which is that same path with a buffer under the margin.
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toBe("x".repeat(64 * 8));
  });

  it("renders a trickle below the idle delay within the ceiling period", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const flushDelay = 20;
    const ceiling = flushDelay * 6;
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), flushDelay);

    // One character every 15 ms against a 20 ms idle delay: the idle timer is
    // restarted before it can ever fire, no character is a line boundary, and
    // the whole run stays two orders of magnitude under both the 16 KiB cap and
    // — this is the part that used to break the ceiling — the 256-character
    // retention margin. Emitting "everything except the last 256 characters" of
    // a 40-character buffer emits nothing, and the ceiling cleared itself
    // anyway, so the next push started a fresh ceiling period from a new anchor.
    // Repeat forever: the first character stayed invisible until the buffer
    // crossed 256 characters, ~3.6 s at this rate.
    const text = Array.from({ length: 40 }, (_, index) =>
      String.fromCharCode(97 + (index % 26))
    ).join("");

    const arrivedAt: number[] = [];
    let now = 0;
    for (const character of text) {
      stream.push(character);
      arrivedAt.push(now);
      vi.advanceTimersByTime(15);
      now += 15;

      const rendered = emitted.join("");
      // The guarantee, asserted continuously rather than at one instant: every
      // character that arrived a full ceiling period ago is on the screen.
      const due = arrivedAt.filter((at) => at + ceiling <= now).length;
      expect(rendered.length).toBeGreaterThanOrEqual(due);
      // ...and nothing is reordered, duplicated or invented on the way there.
      expect(text.startsWith(rendered)).toBe(true);
    }

    // Non-vacuous: the run really did exercise the ceiling (the deadline came
    // up while data was still arriving) and really did stay under the margin.
    expect(now).toBeGreaterThan(ceiling);
    expect(text.length).toBeLessThan(256);
    expect(emitted.length).toBeGreaterThan(0);
  });

  it("does not split a token whose fragments straddle the flush deadline", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    // Fragments 15 ms apart — each well inside one flush period, but the run
    // spans longer than a period, so a deadline anchored to the *first* push
    // expires while the token is still arriving. There is no line boundary and
    // the total is far below the 16 KiB cap, so the flush timer is the only
    // thing that can cut it.
    stream.push("boot: ERR");
    vi.advanceTimersByTime(15);
    stream.push("O");
    vi.advanceTimersByTime(5); // t=20 — where a first-push anchor would expire
    expect(emitted).toEqual([]);

    stream.push("R at 03:00");
    vi.advanceTimersByTime(19); // t=39 — the deadline runs from the last push
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(emitted).toEqual(["boot: \x1b[31mERROR\x1b[39m at 03:00"]);
  });

  it("keeps the pending buffer bounded by the hard cap when the stream never goes quiet", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    // 1 KiB every 5 ms with no line boundary: the idle timer is restarted
    // before it can ever fire. Restarting it must not turn the pending buffer
    // into an unbounded one — the 16 KiB cap is what stands behind it.
    const chunk = "x".repeat(1024);
    let pushed = 0;
    for (let index = 0; index < 40; index += 1) {
      stream.push(chunk);
      pushed += chunk.length;
      vi.advanceTimersByTime(5);
      expect(pushed - emitted.join("").length).toBeLessThanOrEqual(16384);
    }
    expect(emitted.length).toBeGreaterThan(0);
  });

  it("starts a fresh flush deadline for a new trailing fragment after a completed line", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    stream.push("ER");
    vi.advanceTimersByTime(19);
    stream.push("ROR\r\nPR");
    expect(emitted).toEqual(["\x1b[31mERROR\x1b[39m\r\n"]);

    vi.advanceTimersByTime(19);
    expect(emitted).toEqual(["\x1b[31mERROR\x1b[39m\r\n"]);

    vi.advanceTimersByTime(1);
    expect(emitted).toEqual(["\x1b[31mERROR\x1b[39m\r\n", "PR"]);
  });

  it("flushes incomplete buffered text after a short delay", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    stream.push("ERROR");
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(20);
    expect(emitted).toEqual(["\x1b[31mERROR\x1b[39m"]);
  });

  it("flushes large partial output with margin retention once the pending buffer cap is reached", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "A+", color: "red", flags: "g" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);
    // Exceed the 16384-byte pending cap so the hard-cap flush path triggers
    const payload = "A".repeat(17000);

    stream.push(payload);

    // Hard-cap flush emits everything except the trailing 256-byte retention margin
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toBe(`\x1b[31m${"A".repeat(17000 - 256)}\x1b[39m`);

    // Idle timer then flushes the retained tail
    vi.advanceTimersByTime(20);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toBe(`\x1b[31m${"A".repeat(256)}\x1b[39m`);
  });

  it("keeps a cross-chunk match intact when both chunks land inside one flush window", () => {
    vi.useFakeTimers();
    setConfig(true, [
      { pattern: "\\b\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\b", color: "magenta", flags: "g" }
    ]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    // TCP segmentation splits a token across chunks that arrive microseconds
    // apart — well inside one flush window. Both are still pending when the
    // deadline expires, so the match resolves against the joined text. The
    // deadline runs from the *last* chunk, so the quiet period is measured from
    // there.
    const padding = "x".repeat(300);
    stream.push(padding + " 110.");
    vi.advanceTimersByTime(5);
    stream.push("231.10.231");
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(20);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toContain("\x1b[35m110.231.10.231\x1b[39m");
  });

  it("emits the whole pending tail on the idle flush, in one tick", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    // A prompt tail longer than the 256-byte retention margin, no newline.
    // The idle flush used to hold that margin back for one more flush period,
    // so the tail of every quiet-ending burst arrived in two stages.
    const tail = `${"x".repeat(300)}prompt$ `;
    stream.push(tail);

    vi.advanceTimersByTime(20);
    expect(emitted).toEqual([tail]);

    // Nothing is left over to arrive a period later.
    vi.advanceTimersByTime(1000);
    expect(emitted).toEqual([tail]);
  });

  it("preserves match context across hard-cap flush for cross-chunk matches", () => {
    vi.useFakeTimers();
    setConfig(true, [
      { pattern: "\\b\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\b", color: "magenta", flags: "g" }
    ]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    // Force the hard-cap flush path by pushing past STREAM_MAX_PENDING_LENGTH
    const padding = "x".repeat(17000);
    stream.push(padding + " 110.");

    expect(emitted).toHaveLength(1);
    // " 110." must sit in the retention margin, not in the hard-cap emission
    expect(emitted[0]).not.toContain("110.");

    stream.push("231.10.231\r\n");

    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toContain("\x1b[35m110.231.10.231\x1b[39m");
  });

  it("skips highlighting inside color-active regions", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    // ERROR inside a green foreground region — should NOT be highlighted
    const input = "\x1b[32mERROR\x1b[0m";
    const result = h.apply(input);
    expect(result).toBe("\x1b[32mERROR\x1b[0m");
  });

  it("highlights after color reset", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    // ERROR inside colored region (no highlight), then ERROR after reset (should highlight)
    const input = "\x1b[32mERROR\x1b[0m ERROR";
    const result = h.apply(input);
    // First ERROR untouched, second highlighted
    expect(result).toBe("\x1b[32mERROR\x1b[0m \x1b[31;1mERROR\x1b[39;22m");
  });

  it("applies multiple rules", () => {
    setConfig(true, [
      { pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true },
      { pattern: "\\bINFO\\b", color: "cyan", flags: "gi" }
    ]);
    const h = new TerminalHighlighter();
    const result = h.apply("INFO: something ERROR");
    expect(result).toContain("\x1b[36mINFO\x1b[39m");
    expect(result).toContain("\x1b[31;1mERROR\x1b[39;22m");
  });

  it("applies bold SGR code", () => {
    setConfig(true, [{ pattern: "test", color: "green", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    const result = h.apply("test");
    expect(result).toBe("\x1b[32;1mtest\x1b[39;22m");
  });

  it("applies underline SGR code", () => {
    setConfig(true, [{ pattern: "link", color: "blue", flags: "gi", underline: true }]);
    const h = new TerminalHighlighter();
    const result = h.apply("link");
    expect(result).toBe("\x1b[34;4mlink\x1b[39;24m");
  });

  it("applies bold and underline together", () => {
    setConfig(true, [{ pattern: "both", color: "red", flags: "gi", bold: true, underline: true }]);
    const h = new TerminalHighlighter();
    const result = h.apply("both");
    expect(result).toBe("\x1b[31;1;4mboth\x1b[39;22;24m");
  });

  it("supports named colors", () => {
    const colors: Array<[string, number]> = [
      ["red", 31], ["green", 32], ["yellow", 33], ["blue", 34],
      ["magenta", 35], ["cyan", 36], ["white", 37],
      ["brightRed", 91], ["brightCyan", 96]
    ];
    for (const [name, code] of colors) {
      setConfig(true, [{ pattern: "x", color: name, flags: "g" }]);
      const h = new TerminalHighlighter();
      const result = h.apply("x");
      expect(result).toBe(`\x1b[${code}mx\x1b[39m`);
    }
  });

  it("supports raw SGR number as color", () => {
    setConfig(true, [{ pattern: "x", color: "91", flags: "g" }]);
    const h = new TerminalHighlighter();
    const result = h.apply("x");
    expect(result).toBe("\x1b[91mx\x1b[39m");
  });

  it("emits a 256-colour foreground and closes it with 39", () => {
    setConfig(true, [{ pattern: "x", color: "38;5;208", flags: "g" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("x")).toBe("\x1b[38;5;208mx\x1b[39m");
  });

  it("emits a 24-bit foreground with bold and underline and closes only what it opened", () => {
    setConfig(true, [{ pattern: "x", color: "38;2;255;135;0", flags: "g", bold: true, underline: true }]);
    const h = new TerminalHighlighter();
    expect(h.apply("x")).toBe("\x1b[38;2;255;135;0;1;4mx\x1b[39;22;24m");
  });

  it("drops a rule whose colour is not a foreground colour instead of emitting it", () => {
    setConfig(true, [
      { pattern: "x", color: "48;5;1", flags: "g" },
      { pattern: "y", color: "38;5;256", flags: "g" },
      { pattern: "z", color: "031", flags: "g" }
    ]);
    const h = new TerminalHighlighter();
    expect(h.apply("x y z")).toBe("x y z");
  });

  // Each of the highlighter's own open codes is an ordinary SGR foreground set
  // for the classifier: running its output through again (a nested Nexus
  // session, or output replayed into another highlighted terminal) must leave
  // the highlighted span alone and resume after the 39 — never read the 0s in
  // 38;2;0;0;0 as resets and wrap the span a second time.
  it.each(["38;2;0;0;0", "38;5;0", "38;2;0;135;0", "black", "31"])(
    "re-applying output highlighted with %j changes nothing",
    (color) => {
      setConfig(true, [{ pattern: "\\bERR\\b", color, flags: "g" }]);
      const h = new TerminalHighlighter();
      const once = h.apply("ERR and ERR");
      expect(once).not.toBe("ERR and ERR");
      expect(h.apply(once)).toBe(once);
    }
  );

  it("silently skips invalid regex patterns", () => {
    setConfig(true, [
      { pattern: "[invalid", color: "red", flags: "g" },
      { pattern: "OK", color: "green", flags: "g" }
    ]);
    const h = new TerminalHighlighter();
    const result = h.apply("OK");
    expect(result).toBe("\x1b[32mOK\x1b[39m");
  });

  it("skips rules with missing color", () => {
    setConfig(true, [{ pattern: "test", color: "" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("test")).toBe("test");
  });

  it("default flags are case-insensitive", () => {
    setConfig(true, [{ pattern: "error", color: "red" }]);
    const h = new TerminalHighlighter();
    const result = h.apply("Error ERROR error");
    expect(result).toContain("\x1b[31mError\x1b[39m");
    expect(result).toContain("\x1b[31mERROR\x1b[39m");
    expect(result).toContain("\x1b[31merror\x1b[39m");
  });

  it("applies non-global rules only to the first match without hanging", () => {
    setConfig(true, [{ pattern: "\\b0\\b", color: "red", flags: "i" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("0 0 0")).toBe("\x1b[31m0\x1b[39m 0 0");
  });

  it("does not highlight inside extended foreground color (38;5;N)", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    // 256-color foreground: \x1b[38;5;208m (orange)
    const input = "\x1b[38;5;208mERROR\x1b[0m";
    const result = h.apply(input);
    expect(result).toBe(input);
  });

  it("handles text with no ANSI sequences", () => {
    setConfig(true, [{ pattern: "hello", color: "green", flags: "gi" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("hello world")).toBe("\x1b[32mhello\x1b[39m world");
  });

  it("handles text that is only ANSI sequences", () => {
    setConfig(true, [{ pattern: "hello", color: "green", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const input = "\x1b[31m\x1b[0m";
    expect(h.apply(input)).toBe(input);
  });

  it("reload updates rules from config", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("ERROR")).toContain("\x1b[31m");

    // Change config and reload
    setConfig(true, [{ pattern: "\\bWARN\\b", color: "yellow", flags: "gi" }]);
    h.reload();
    expect(h.apply("ERROR")).toBe("ERROR"); // no longer matched
    expect(h.apply("WARN")).toContain("\x1b[33m");
  });

  it("a rule with enabled: false is never applied, even though its pattern would match", () => {
    // Fails against a reload() that ignores `enabled` — the rule would compile
    // and ERROR would highlight, changing the assertion below.
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", enabled: false }]);
    const h = new TerminalHighlighter();
    expect(h.apply("something ERROR happened")).toBe("something ERROR happened");
  });

  it("isEnabled() is false when every rule is disabled, even though the global setting is on", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", enabled: false }]);
    const h = new TerminalHighlighter();
    expect(h.isEnabled()).toBe(false);
  });

  it("a mixed set of enabled and disabled rules applies only the enabled rule", () => {
    setConfig(true, [
      { pattern: "\\bERROR\\b", color: "red", flags: "gi", enabled: false },
      { pattern: "\\bWARN\\b", color: "yellow", flags: "gi" }
    ]);
    const h = new TerminalHighlighter();
    expect(h.apply("ERROR")).toBe("ERROR");
    expect(h.apply("WARN")).toContain("\x1b[33m");
  });

  it("a malformed (non-boolean) enabled value fails closed — the rule is not applied", () => {
    // A settings.json corrupted so `enabled` is the string "false" (not the
    // boolean) must still leave an expensive/disabled rule off. A sanitizer
    // that drops the malformed value instead of failing closed would leave
    // `enabled` absent (the default-enabled case) and this rule would highlight.
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", enabled: "false" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("something ERROR happened")).toBe("something ERROR happened");
  });

  it("non-SGR ANSI sequences (CSI cursor moves) do not affect color tracking", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    // Cursor move CSI sequence followed by plain ERROR
    const input = "\x1b[2AERROR";
    const result = h.apply(input);
    expect(result).toBe("\x1b[2A\x1b[31;1mERROR\x1b[39;22m");
  });

  it("bold-only SGR (no foreground) does not block highlighting", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    // Bold without foreground color
    const input = "\x1b[1mERROR\x1b[0m";
    const result = h.apply(input);
    // Bold is not a foreground color, so ERROR should still be highlighted
    expect(result).toBe("\x1b[1m\x1b[31;1mERROR\x1b[39;22m\x1b[0m");
  });

  it("highlights MAC addresses", () => {
    setConfig(true, [{ pattern: "(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}", color: "magenta", flags: "g" }]);
    const h = new TerminalHighlighter();
    const result = h.apply("ether aa:bb:cc:dd:ee:ff");
    expect(result).toContain("\x1b[35maa:bb:cc:dd:ee:ff\x1b[39m");
  });

  it("highlights MAC addresses with dash separator", () => {
    setConfig(true, [{ pattern: "(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}", color: "magenta", flags: "g" }]);
    const h = new TerminalHighlighter();
    const result = h.apply("AA-BB-CC-DD-EE-FF");
    expect(result).toContain("\x1b[35mAA-BB-CC-DD-EE-FF\x1b[39m");
  });

  it("highlights IPv4 with CIDR notation", () => {
    setConfig(true, [{ pattern: "\\b\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}(?:/\\d{1,2})?\\b", color: "magenta", flags: "g" }]);
    const h = new TerminalHighlighter();
    const result = h.apply("route 192.168.1.0/24 via 10.0.0.1");
    expect(result).toContain("\x1b[35m192.168.1.0/24\x1b[39m");
    expect(result).toContain("\x1b[35m10.0.0.1\x1b[39m");
  });

  it("highlights IPv6 addresses", () => {
    const ipv6Rule = { pattern: "[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){7}|(?:[0-9a-fA-F]{1,4}:){1,7}:[0-9a-fA-F]{1,4}|::(?:[0-9a-fA-F]{1,4}:)*[0-9a-fA-F]{1,4}", color: "magenta", flags: "g" };
    setConfig(true, [ipv6Rule]);
    const h = new TerminalHighlighter();
    expect(h.apply("addr fe80::1")).toContain("\x1b[35mfe80::1\x1b[39m");
    expect(h.apply("addr 2001:db8::1")).toContain("\x1b[35m2001:db8::1\x1b[39m");
    expect(h.apply("addr ::1")).toContain("\x1b[35m::1\x1b[39m");
    expect(h.apply("addr 2001:0db8:85a3:0000:0000:8a2e:0370:7334")).toContain("\x1b[35m2001:0db8:85a3:0000:0000:8a2e:0370:7334\x1b[39m");
  });

  it("highlights UUIDs", () => {
    setConfig(true, [{ pattern: "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", color: "brightBlue", flags: "g" }]);
    const h = new TerminalHighlighter();
    const result = h.apply("id: 550e8400-e29b-41d4-a716-446655440000");
    expect(result).toContain("\x1b[94m550e8400-e29b-41d4-a716-446655440000\x1b[39m");
  });

  it("highlights network error counter labels", () => {
    setConfig(true, [{ pattern: "\\b(?:errors|dropped|overruns|collisions|discards|retransmits|failures|loss):", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const result = h.apply("RX errors: 0  dropped: 5  overruns: 0");
    expect(result).toContain("\x1b[31merrors:\x1b[39m");
    expect(result).toContain("\x1b[31mdropped:\x1b[39m");
    expect(result).toContain("\x1b[31moverruns:\x1b[39m");
  });

  it("highlights CRITICAL/FATAL with brightRed bold", () => {
    setConfig(true, [
      { pattern: "\\bCRITICAL\\b|\\bFATAL\\b|\\bPANIC\\b|\\bEMERG(?:ENCY)?\\b", color: "brightRed", flags: "gi", bold: true }
    ]);
    const h = new TerminalHighlighter();
    expect(h.apply("CRITICAL failure")).toContain("\x1b[91;1mCRITICAL\x1b[39;22m");
    expect(h.apply("FATAL error")).toContain("\x1b[91;1mFATAL\x1b[39;22m");
    expect(h.apply("kernel PANIC")).toContain("\x1b[91;1mPANIC\x1b[39;22m");
  });

  it("highlights state keywords: UP/DOWN/ACTIVE/INACTIVE", () => {
    setConfig(true, [
      { pattern: "\\bDOWN\\b|\\bINACTIVE\\b|\\bDISABLED\\b|\\bOFFLINE\\b", color: "red", flags: "gi" },
      { pattern: "\\bUP\\b|\\bACTIVE\\b|\\bENABLED\\b|\\bRUNNING\\b|\\bESTABLISHED\\b", color: "green", flags: "gi" }
    ]);
    const h = new TerminalHighlighter();
    expect(h.apply("eth0: DOWN")).toContain("\x1b[31mDOWN\x1b[39m");
    expect(h.apply("eth0: UP")).toContain("\x1b[32mUP\x1b[39m");
    expect(h.apply("state ESTABLISHED")).toContain("\x1b[32mESTABLISHED\x1b[39m");
  });

  it("highlights DENIED/REFUSED/TIMEOUT keywords", () => {
    setConfig(true, [
      { pattern: "\\bDENIED\\b|\\bREJECT(?:ED)?\\b|\\bREFUSED\\b|\\bFORBIDDEN\\b|\\bBLOCKED\\b", color: "red", flags: "gi" },
      { pattern: "\\bTIMEOUT\\b|\\bTIMED OUT\\b|\\bUNREACHABLE\\b", color: "red", flags: "gi" }
    ]);
    const h = new TerminalHighlighter();
    expect(h.apply("Connection REFUSED")).toContain("\x1b[31mREFUSED\x1b[39m");
    expect(h.apply("Permission DENIED")).toContain("\x1b[31mDENIED\x1b[39m");
    expect(h.apply("request TIMEOUT")).toContain("\x1b[31mTIMEOUT\x1b[39m");
  });

  it("highlights DEPRECATED with yellow underline", () => {
    setConfig(true, [{ pattern: "\\bDEPRECATED\\b", color: "yellow", flags: "gi", underline: true }]);
    const h = new TerminalHighlighter();
    const result = h.apply("this API is DEPRECATED");
    expect(result).toContain("\x1b[33;4mDEPRECATED\x1b[39;24m");
  });

  it("highlights DEBUG/TRACE with dim gray", () => {
    setConfig(true, [{ pattern: "\\bDEBUG\\b|\\bTRACE\\b", color: "brightBlack", flags: "gi" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("[DEBUG] msg")).toContain("\x1b[90mDEBUG\x1b[39m");
    expect(h.apply("[TRACE] msg")).toContain("\x1b[90mTRACE\x1b[39m");
  });

  it("highlights PENDING/LISTENING keywords", () => {
    setConfig(true, [{ pattern: "\\bPENDING\\b|\\bWAITING\\b|\\bLISTENING\\b", color: "yellow", flags: "gi" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("tcp LISTENING 0.0.0.0:22")).toContain("\x1b[33mLISTENING\x1b[39m");
    expect(h.apply("job PENDING")).toContain("\x1b[33mPENDING\x1b[39m");
  });

  // --- Security-focused tests ---

  it("SGR 39 (default foreground reset) resets colorActive", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    // \x1b[32m sets fg green, \x1b[39m resets fg — ERROR after should be highlighted
    const input = "\x1b[32mtext\x1b[39m ERROR";
    const result = h.apply(input);
    expect(result).toContain("\x1b[31;1mERROR\x1b[39;22m");
  });

  it("invisible fg set/reset pair does NOT suppress highlighting", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    // A hostile server sends \x1b[32m\x1b[39m — visually invisible but previously left colorActive=true
    const input = "\x1b[32m\x1b[39mERROR";
    const result = h.apply(input);
    expect(result).toContain("\x1b[31;1mERROR\x1b[39;22m");
  });

  it("input longer than 65536 chars passes through unchanged", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    const longInput = "ERROR " + "x".repeat(65540);
    expect(h.apply(longInput)).toBe(longInput);
  });

  it("empty-match pattern is rejected (produces no highlighting)", () => {
    // \\b matches the empty string at word boundaries
    setConfig(true, [{ pattern: "\\b", color: "red", flags: "g" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("hello")).toBe("hello");
  });

  it("rejects unsafe nested-quantifier highlight patterns", () => {
    setConfig(true, [
      { pattern: "(a+)+$", color: "red", flags: "g" },
      { pattern: "OK", color: "green", flags: "g" }
    ]);
    const h = new TerminalHighlighter();
    expect(h.apply("OK")).toBe("\x1b[32mOK\x1b[39m");
    expect(h.apply("aaaa")).toBe("aaaa");
  });

  it("ignores malformed persisted rule arrays without throwing", () => {
    mockConfig = { enabled: true, rules: [null, { pattern: "OK", color: "green", flags: "g" }] };
    const h = new TerminalHighlighter();
    expect(() => h.reload()).not.toThrow();
    expect(h.apply("OK")).toBe("\x1b[32mOK\x1b[39m");
  });

  it("raw SGR code outside foreground range is rejected", () => {
    // Code 8 = hidden text, should be rejected
    setConfig(true, [{ pattern: "secret", color: "8", flags: "g" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("secret")).toBe("secret");
  });

  it("IPv6 pattern does NOT hang on backtracking input", () => {
    const ipv6Rule = { pattern: "[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){7}|(?:[0-9a-fA-F]{1,4}:){1,7}:[0-9a-fA-F]{1,4}|::(?:[0-9a-fA-F]{1,4}:)*[0-9a-fA-F]{1,4}", color: "magenta", flags: "g" };
    setConfig(true, [ipv6Rule]);
    const h = new TerminalHighlighter();
    // This input caused O(N^2) backtracking with the old pattern
    const hostile = "a:b:c:d:e:f:1:2:3:4:5:!";
    const start = performance.now();
    h.apply(hostile);
    const elapsed = performance.now() - start;
    // Should complete in well under 100ms; the old pattern could take seconds
    expect(elapsed).toBeLessThan(100);
  });

  it("invalid flags fall back to gi", () => {
    // 's' flag (dotAll) is not allowed
    setConfig(true, [{ pattern: "test", color: "red", flags: "gis" }]);
    const h = new TerminalHighlighter();
    const result = h.apply("TEST");
    // Should still match case-insensitively (fell back to "gi")
    expect(result).toContain("\x1b[31mTEST\x1b[39m");
  });

  it("private-prefix and intermediate CSI ending in m are not read as SGR", () => {
    setConfig(true, [{ pattern: "\\d+", color: "red", flags: "g" }]);
    const h = new TerminalHighlighter();
    // ESC[>4;m (modifyOtherKeys reset) is not an SGR reset: foo is still coloured,
    // so 123 must not be recoloured by the rule.
    expect(h.apply("\x1b[31mfoo\x1b[>4;m123 bar")).toBe("\x1b[31mfoo\x1b[>4;m123 bar");
    expect(h.apply("\x1b[31mfoo\x1b[0 m123")).toBe("\x1b[31mfoo\x1b[0 m123");
    // A real SGR reset still re-enables highlighting.
    expect(h.apply("\x1b[31mfoo\x1b[0m123")).toContain("\x1b[31m123\x1b[39m");
  });

  describe("extended-colour SGR from the remote program", () => {
    // The parameters after 38/48/58 select a colour; they are not attributes
    // of their own. Read flat, a 0 among them looks like a full reset and a
    // 31 among them like a red foreground.
    const rule = [{ pattern: "\\d+", color: "red", flags: "g" }];

    it.each([
      ["256-colour index 0", "\x1b[38;5;0m"],
      ["24-bit black", "\x1b[38;2;0;0;0m"],
      ["24-bit with a zero channel", "\x1b[38;2;255;0;10m"],
      ["colon form", "\x1b[38:5:208m"],
      ["colon 24-bit form", "\x1b[38:2::255:135:0m"]
    ])("%s is a foreground set, so its digits are not recoloured", (_name, seq) => {
      setConfig(true, rule);
      const h = new TerminalHighlighter();
      expect(h.apply(`${seq}123`)).toBe(`${seq}123`);
    });

    it.each([
      ["256-colour background 31", "\x1b[48;5;31m"],
      ["24-bit background", "\x1b[48;2;31;32;33m"],
      ["underline colour 31", "\x1b[58;5;31m"],
      ["colon background", "\x1b[48:5:31m"]
    ])("%s does not set the foreground, so plain digits after it are still highlighted", (_name, seq) => {
      setConfig(true, rule);
      const h = new TerminalHighlighter();
      expect(h.apply(`${seq}123`)).toBe(`${seq}\x1b[31m123\x1b[39m`);
    });

    it.each([
      ["24-bit black background", "\x1b[48;2;0;0;0m"],
      ["256-colour background 0", "\x1b[48;5;0m"],
      ["colon 24-bit background with a colour-space id", "\x1b[48:2::1:2:0m"]
    ])("%s is not a reset: text the program already coloured stays untouched", (_name, seq) => {
      setConfig(true, rule);
      const h = new TerminalHighlighter();
      expect(h.apply(`\x1b[32mup${seq}123`)).toBe(`\x1b[32mup${seq}123`);
    });

    it("still honours attributes after the colour's parameters", () => {
      setConfig(true, rule);
      const h = new TerminalHighlighter();
      // 39 after a background's channels is a real foreground reset.
      expect(h.apply("\x1b[32mup\x1b[48;5;0;39m123")).toBe("\x1b[32mup\x1b[48;5;0;39m\x1b[31m123\x1b[39m");
      // A foreground set after a background's channels still counts.
      expect(h.apply("\x1b[48;2;1;2;3;32m123")).toBe("\x1b[48;2;1;2;3;32m123");
    });
  });

  it("CSI sequence with tilde final byte is recognized as ANSI, not plain text", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi", bold: true }]);
    const h = new TerminalHighlighter();
    // \x1b[15~ is F5 key — should be consumed as ANSI, not leave ~ as plain text
    const input = "\x1b[15~ERROR";
    const result = h.apply(input);
    // The CSI sequence should be preserved, ERROR should be highlighted
    expect(result).toBe("\x1b[15~\x1b[31;1mERROR\x1b[39;22m");
  });

  // ─── safeCutIndex / escape-safe stream cuts ──────────────────────────────

  it("stream never emits a slice that cuts inside a CSI sequence at the retention boundary", () => {
    // Use a rule that highlights digits so the highlighter could corrupt CSI params
    setConfig(true, [{ pattern: "\\d+", color: "red", flags: "g" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    // STREAM_MAX_PENDING_LENGTH = 16384, STREAM_RETAIN_MARGIN = 256.
    // When pending.length >= 16384, emitWithRetention fires with cut = pending.length - 256.
    // To guarantee the cut lands INSIDE a CSI, make payload exactly 16384 bytes:
    //   cut = 16384 - 256 = 16128
    //   CSI "\x1b[31m" (5 bytes) starts at 16126 → cut at offset 2 inside CSI
    //   tail = 16384 - 16126 - 5 = 253 bytes
    const TOTAL = 16384;
    const RETAIN = 256;
    const cutPos = TOTAL - RETAIN;   // 16128
    const csi = "\x1b[31m";          // 5 bytes
    const csiStart = cutPos - 2;     // 16126 — cut lands 2 bytes into CSI
    const tailLen = TOTAL - csiStart - csi.length; // 253
    const padding = ".".repeat(csiStart);
    const payload = padding + csi + ".".repeat(tailLen);

    // Sanity: payload is exactly TOTAL and cut straddles the CSI
    expect(payload.length).toBe(TOTAL);
    expect(csiStart < cutPos && csiStart + csi.length > cutPos).toBe(true);

    stream.push(payload);

    // emitWithRetention fires synchronously during push(); check what was emitted
    expect(emitted.length).toBeGreaterThan(0); // must have emitted something
    for (const chunk of emitted) {
      // A chunk that ends with a partial CSI is broken (\\x1b or \\x1b[ at tail)
      expect(chunk).not.toMatch(/\x1b$/);
      expect(chunk).not.toMatch(/\x1b\[$/);
      expect(chunk).not.toMatch(/\x1b\[[0-9;]*$/);
    }

    // Flush remaining output and collect everything
    stream.flush();
    const full = emitted.join("");

    // The original CSI must be present verbatim in the reassembled output
    expect(full).toContain(csi);
  });

  it("stream never emits a slice that cuts inside a private-prefix CSI at the retention boundary", () => {
    setConfig(true, [{ pattern: "\\d+", color: "red", flags: "g" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    // Same geometry as the SGR case above: cut = 16128 lands 4 bytes into
    // ESC[>4;2m, i.e. right after "ESC[>4;" whose "4" a digit rule would recolour.
    const seq = "\x1b[>4;2m";
    const seqStart = 16128 - 4;
    const payload = ".".repeat(seqStart) + seq + ".".repeat(16384 - seqStart - seq.length);
    expect(payload.length).toBe(16384);

    stream.push(payload);
    expect(emitted.length).toBeGreaterThan(0);
    for (const chunk of emitted) {
      expect(chunk).not.toMatch(/\x1b\[[\x30-\x3F]*[\x20-\x2F]*$/);
    }
    stream.flush();
    expect(emitted.join("")).toContain(seq);
  });

  it("stream never emits a slice that cuts inside an OSC sequence at the retention boundary", () => {
    // Use a rule that could match chars inside OSC payload
    setConfig(true, [{ pattern: "\\w+", color: "magenta", flags: "g" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    // OSC "\x1b]0;Title\x07" (13 bytes). Place it so the cut at (TOTAL - 256) lands inside it.
    const TOTAL = 16384;
    const RETAIN = 256;
    const cutPos = TOTAL - RETAIN; // 16128
    const osc = "\x1b]0;Title\x07"; // 13 bytes
    const oscStart = cutPos - 4;    // cut at byte 4 of osc
    const tailLen = TOTAL - oscStart - osc.length;
    const padding = ".".repeat(oscStart);
    const payload = padding + osc + ".".repeat(tailLen);

    expect(payload.length).toBe(TOTAL);
    expect(oscStart < cutPos && oscStart + osc.length > cutPos).toBe(true);

    stream.push(payload);

    expect(emitted.length).toBeGreaterThan(0);
    for (const chunk of emitted) {
      expect(chunk).not.toMatch(/\x1b$/);
      expect(chunk).not.toMatch(/\x1b\]$/);
      // An incomplete OSC (no BEL or ST yet) at end of chunk
      expect(chunk).not.toMatch(/\x1b\][^\x07\x1b]*$/);
    }

    stream.flush();
    const full = emitted.join("");
    expect(full).toContain(osc);
  });

  it("stream makes forward progress even when an unterminated escape starts near position 0", () => {
    setConfig(true, []);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = new TerminalHighlighterStream(h, (text) => emitted.push(text), 20);

    // An unterminated CSI opener "\x1b[" followed by a large payload shouldn't cause
    // infinite loop — the fallback in safeCutIndex must allow progress.
    const payload = "\x1b[" + ".".repeat(16400);
    stream.push(payload);

    // Must not hang; flush everything
    stream.flush();
    const full = emitted.join("");
    expect(full.length).toBeGreaterThan(0);
  });
});

/**
 * Typing latency. A keystroke echo carries neither \n nor \r, so it can only
 * leave the stream when the flush timer fires: the flush delay IS the terminal's
 * echo latency floor, and it applied even when highlighting was switched off.
 */
describe("TerminalHighlighter — output latency", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders a keystroke echo on the arriving tick when highlighting is disabled", () => {
    vi.useFakeTimers();
    setConfig(false, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = h.createStream((text) => emitted.push(text));
    const hub = new PtyObserverHub();

    hub.notifyOutput("a", stream, h, (rendered) => emitted.push(rendered));

    // No timer advanced: with highlighting off the byte must already be rendered.
    expect(emitted).toEqual(["a"]);
  });

  it("renders a keystroke echo on the arriving tick when highlighting is on but no rules compile", () => {
    vi.useFakeTimers();
    setConfig(true, []);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = h.createStream((text) => emitted.push(text));
    const hub = new PtyObserverHub();

    hub.notifyOutput("a", stream, h, (rendered) => emitted.push(rendered));

    expect(emitted).toEqual(["a"]);
  });

  it("reports whether highlighting can change output, and re-reads it on reload", () => {
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    expect(h.isEnabled()).toBe(true);

    setConfig(false, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    h.reload();
    expect(h.isEnabled()).toBe(false);

    setConfig(true, []);
    h.reload();
    expect(h.isEnabled()).toBe(false);
  });

  it("holds a no-newline fragment for the default flush delay of 15 ms, not longer", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    // No explicit delay — this asserts the shipped default.
    const stream = h.createStream((text) => emitted.push(text));

    stream.push("user@host:~$ ");
    vi.advanceTimersByTime(14);
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(emitted).toEqual(["user@host:~$ "]);
  });

  it("renders a quiet-ending burst tail on a single tick, at the default delay", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    let now = 0;
    const ticks: number[] = [];
    const stream = h.createStream(() => ticks.push(now));

    // Longer than the 256-byte retention margin, with no line boundary — the
    // shape a shell prompt arrives in at the end of a burst. The two-stage idle
    // flush rendered it at [0, 15, 30]; it must land on one tick, at 15.
    stream.push(`${"x".repeat(300)}user@host:~$ `);
    for (let step = 0; step < 500; step += 1) {
      now += 1;
      vi.advanceTimersByTime(1);
    }

    expect(ticks).toEqual([15]);
  });

  /**
   * The shipped ceiling, pinned from both sides. STREAM_MAX_PENDING_PERIODS
   * is bracketed: the first test fails if the ceiling rises above 90 ms (the
   * released v2.8.180 painted this pattern at 100 ms, and a latency fix must
   * not measure worse than the release it fixes); the second fails if it
   * drops below ~83 ms, the time a full 80-column line needs to arrive at
   * 9600 baud — a ceiling below that fires mid-line on every ordinary serial
   * console line and clips whatever highlight straddles the fire.
   */
  it("renders a sub-idle trickle within 90 ms — six flush periods — at the shipped defaults", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    // No explicit delay — this asserts the shipped ceiling: 15 ms × 6.
    const stream = h.createStream((text) => emitted.push(text));

    // One character every 10 ms: below the 15 ms idle delay, so the idle
    // timer is restarted before it can ever fire; no character is a boundary;
    // the run never nears the 16 KiB cap. Only the ceiling can render this.
    for (let index = 0; index < 9; index += 1) {
      stream.push("x");
      vi.advanceTimersByTime(index === 8 ? 9 : 10);
    }
    // t = 89 ms — one tick short of the ceiling, and nothing has rendered:
    // neither the idle timer nor an early ceiling fired on the way here.
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(1);
    // t = 90 ms — the ceiling fires and renders every byte pushed so far.
    expect(emitted.join("")).toBe("x".repeat(9));
  });

  it("lets a full 80-column 9600-baud console line reach its boundary unsplit", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = h.createStream((text) => emitted.push(text));

    // A full-width line on a 9600-baud serial console — the slowest console
    // rate in common use — arriving character by character at the rate the
    // wire actually delivers them: 8N1 is 10 bits per character, so 960
    // characters a second, 1.042 ms each, and the line's own \r\n is two more
    // characters on that wire rather than free. Eighty columns plus CR LF is
    // 85.4 ms, not 82, and the difference is the whole point of the fixture:
    // it is what a ceiling of 83, 84 or 85 ms would split and a 1 ms/char
    // fixture would call safe. The token straddles character 45, exactly where
    // a 45 ms (three-period) ceiling would cut.
    const line = `${"x".repeat(41)} ERROR ${"y".repeat(32)}`;
    expect(line).toHaveLength(80);
    let now = 0;
    const completesAt = (index: number): number => Math.round(((index + 1) * 1000) / 960);
    for (let index = 0; index < line.length; index += 1) {
      stream.push(line[index]);
      vi.advanceTimersByTime(completesAt(index) - now);
      now = completesAt(index);
    }
    // The CR LF is two more characters on the same wire: it completes at 85 ms,
    // not at 82. (One push, as a driver read delivers it — a lone CR is a
    // boundary in its own right and would cut the line one character early.)
    vi.advanceTimersByTime(completesAt(81) - now);
    now = completesAt(81);
    stream.push("\r\n");
    // Non-vacuous: the line really did take longer than 82 ms, and really did
    // fit inside the 90 ms ceiling — a bracket with 4.6 ms of headroom.
    expect(now).toBe(85);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toBe(`${"x".repeat(41)} \x1b[31mERROR\x1b[39m ${"y".repeat(32)}\r\n`);
  });

  /**
   * The ceiling's deadline belongs to the oldest byte that is STILL pending,
   * not to the oldest byte that ever was. These three pin that distinction:
   * an emit that renders everything the timer was armed for and leaves a fresh
   * tail behind must re-anchor it (the first two), and an emit that leaves
   * carried-over bytes behind must not (the third).
   */
  it("re-anchors the ceiling to the fragment a completed line leaves behind", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = h.createStream((text) => emitted.push(text));

    // Sub-idle output (10 ms apart against the 15 ms idle delay) arms the
    // ceiling at t=0 and keeps the idle timer from ever firing.
    for (let elapsed = 0; elapsed < 80; elapsed += 10) {
      stream.push("x");
      vi.advanceTimersByTime(10);
    }

    // t=80: one chunk ends the line and opens the next. Everything the ceiling
    // was armed for is now on the screen; "ER" arrived this instant.
    stream.push(" end-of-line\r\nER");
    expect(emitted).toEqual(["xxxxxxxx end-of-line\r\n"]);

    // t=93 — past the deadline the ceiling started with, and 13 ms into "ER"'s
    // own. Firing here would render a bare "ER" and leave the continuation
    // that is already on its way unmatchable.
    vi.advanceTimersByTime(13);
    stream.push("ROR happened");
    expect(emitted).toHaveLength(1);

    // The idle timer, restarted by that push, renders the line whole at t=108.
    vi.advanceTimersByTime(15);
    expect(emitted[1]).toBe("\x1b[31mERROR\x1b[39m happened");
  });

  it("never reaches the ceiling while line boundaries keep flowing through the buffer", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = h.createStream((text) => emitted.push(text));

    // Continuous scroll delivered in mid-line chunks — USB-batched serial at
    // 19200 baud and up, `tail -f` over a congested hop. Every chunk finishes
    // the previous line and opens the next, so `pending` is never empty; 10 ms
    // apart, so the idle timer never fires. An anchor that only moves when the
    // buffer empties therefore never moves at all here, and the ceiling cuts
    // the stream mid-line once per period for as long as the output runs —
    // one needless split every 90 ms, on a pattern v2.8.180's boundary-cleared
    // timer never split at all.
    const chunks = ["boot ERR"];
    for (let index = 0; index < 12; index += 1) {
      chunks.push(`OR on line ${index}\r\nlog ERR`);
    }
    stream.push(chunks[0]);
    for (const chunk of chunks.slice(1)) {
      vi.advanceTimersByTime(10);
      stream.push(chunk);
    }
    stream.flush();

    // Every cut but the closing flush fell on a line boundary...
    expect(emitted.slice(0, -1).filter((chunk) => !chunk.endsWith("\r\n"))).toEqual([]);
    // ...so every one of the twelve tokens survived, in order, whole.
    const raw = chunks.join("");
    expect(emitted.join("")).toBe(raw.replace(/ERROR/g, "\x1b[31mERROR\x1b[39m"));
    expect(emitted.join("").match(/\x1b\[31mERROR\x1b\[39m/g)).toHaveLength(12);
  });

  it("keeps the ceiling anchored when a cut backs off and carries older bytes over", () => {
    vi.useFakeTimers();
    setConfig(true, [{ pattern: "\\bERROR\\b", color: "red", flags: "gi" }]);
    const h = new TerminalHighlighter();
    const emitted: string[] = [];
    const stream = h.createStream((text) => emitted.push(text));

    // The one shape where the tail a boundary emit leaves behind is NOT a
    // suffix of the chunk that just arrived: an OSC opened at t=0 swallows the
    // \r\n that lands at t=10 (see the known gap on createAnsiRegex), so the
    // cut backs off ahead of it and bytes from the first push stay pending.
    // Their deadline is the older one, and it is the one that must be kept —
    // re-anchoring here would push a 90 ms-old byte past its ceiling.
    stream.push("xx\x1b]0;title");
    vi.advanceTimersByTime(10);
    stream.push(" more\r\nrest");
    expect(emitted).toEqual(["xx"]);

    // Sub-idle from t=10 to t=89, so nothing but the ceiling can fire.
    for (let index = 0; index < 8; index += 1) {
      stream.push("z");
      vi.advanceTimersByTime(index === 7 ? 9 : 10);
    }
    // t=89: the second cut landed (the OSC now starts at 0, so safeCutIndex
    // stops backing off), and "rest" — carried over from t=10 — is still
    // pending under the t=0 anchor.
    expect(emitted).toEqual(["xx", "\x1b]0;title more\r\n"]);

    vi.advanceTimersByTime(1);
    // t=90: the ceiling fires on the original anchor, on time.
    expect(emitted).toEqual(["xx", "\x1b]0;title more\r\n", "restzzzzzzzz"]);
  });
});

/**
 * The UUID rule ships DISABLED by default (it and IPv6 cost more than every
 * other rule combined), and its pattern has never changed — so nothing
 * upgrades it and this is a straight behavioural pin of the pattern published
 * in the CHANGELOG and the settings description.
 */
describe("TerminalHighlighter — the opt-in UUID rule", () => {
  const UUID_PATTERN =
    "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

  it("highlights UUIDs once the rule is enabled", () => {
    setConfig(true, [{ pattern: UUID_PATTERN, color: "brightBlue", flags: "g" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("id: 3f2504e0-4f89-11d3-9a0c-0305e82c3301")).toContain(
      "\x1b[94m3f2504e0-4f89-11d3-9a0c-0305e82c3301\x1b[39m"
    );
  });
});

/**
 * Read-time upgrade (v2.8.187). A user who saved highlighting rules from the
 * editor before v2.8.182 has a frozen, label-less snapshot in their global
 * settings that fully shadows the shipped defaults — VS Code does not merge
 * array settings. `reload()` therefore upgrades known-default patterns before
 * compiling, so the fixed IPv6 pattern actually RUNS even if the snapshot on
 * disk is never rewritten.
 *
 * NOTE ON EVERY IPv6 ASSERTION IN THIS FILE: a config carrying a historical
 * IPv6 default pattern no longer compiles that pattern — reload() rewrites it
 * to the canonical one first. There is deliberately no test left that claims
 * to pin a historical pattern's behaviour through the highlighter, because
 * such a test cannot: it would silently be testing the upgrade instead. The
 * historical patterns are pinned as string literals (here and in
 * highlightRuleUpgrade.test.ts), and the shipped pattern's behaviour is pinned
 * against package.json in highlightIpv6Default.test.ts.
 */
describe("TerminalHighlighter — known-default upgrade at reload()", () => {
  const IPV6_V1 =
    "\\b[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){7}\\b|\\b(?:[0-9a-fA-F]{1,4}:){1,7}:[0-9a-fA-F]{1,4}\\b|::(?:[0-9a-fA-F]{1,4}:)*[0-9a-fA-F]{1,4}\\b";
  const IPV6_V2 = `${IPV6_V1}|\\b(?:[0-9a-fA-F]{1,4}:){1,7}:(?!:)`;

  // The forms a v1 rule always handled correctly must keep working after the
  // rewrite — the upgrade is a strict widening, not a swap.
  it("keeps highlighting the forms the stale pattern already got right", () => {
    setConfig(true, [{ pattern: IPV6_V1, color: "magenta", flags: "g" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("addr fe80::1")).toContain("\x1b[35mfe80::1\x1b[39m");
    expect(h.apply("addr 2001:db8::1")).toContain("\x1b[35m2001:db8::1\x1b[39m");
    expect(h.apply("peer 2001:0db8:85a3:0000:0000:8a2e:0370:7334 up")).toContain(
      "\x1b[35m2001:0db8:85a3:0000:0000:8a2e:0370:7334\x1b[39m"
    );
  });

  // ⊘ Fails if reload() skips the upgrade: the stale pattern truncates the
  // address at the first hextet after "::", so only "fe80::b3ff" gets wrapped.
  it("compiles the FIXED IPv6 pattern from a stale v1 snapshot", () => {
    setConfig(true, [{ pattern: IPV6_V1, color: "magenta", flags: "g" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("link-local fe80::b3ff:fe1e:8329 up")).toBe(
      "link-local \x1b[35mfe80::b3ff:fe1e:8329\x1b[39m up"
    );
  });

  it("compiles the FIXED IPv6 pattern from a stale v2 snapshot", () => {
    setConfig(true, [{ pattern: IPV6_V2, color: "magenta", flags: "g" }]);
    const h = new TerminalHighlighter();
    expect(h.apply("peer 2001:db8::8a2e:370:7334 ok")).toBe(
      "peer \x1b[35m2001:db8::8a2e:370:7334\x1b[39m ok"
    );
  });

  it("still honours enabled:false on an upgraded stale rule", () => {
    setConfig(true, [{ pattern: IPV6_V1, color: "magenta", flags: "g", enabled: false }]);
    const h = new TerminalHighlighter();
    expect(h.isEnabled()).toBe(false);
    expect(h.apply("fe80::b3ff:fe1e:8329")).toBe("fe80::b3ff:fe1e:8329");
  });
});

/**
 * End-to-end check of the SHIPPED default set — the whole array out of
 * package.json, with only the IPv6 rule flipped on, exactly as a user who
 * enables it from the Highlighting Rules editor gets it.
 *
 * The unit matrix in highlightIpv6Default.test.ts tests the pattern in
 * isolation; this tests it in company. An IPv4-mapped address is the case
 * where that distinction bites: the IPv4 rule sits in the same array and
 * matches the dotted-quad tail, so a pattern that stops at `::ffff:` does not
 * merely under-highlight — it hands the tail to a different rule, and the
 * address renders as two differently-coloured halves.
 */
describe("TerminalHighlighter — shipped defaults with IPv6 enabled", () => {
  const shippedDefaults = (
    JSON.parse(readFileSync(path.resolve(__dirname, "..", "..", "package.json"), "utf8")).contributes
      .configuration.properties["nexus.terminal.highlighting.rules"].default ?? []
  ) as Array<Record<string, unknown>>;

  function withIpv6Enabled(): Array<Record<string, unknown>> {
    return shippedDefaults.map((rule) =>
      rule.label === "IPv6 addresses" ? { ...rule, enabled: true } : { ...rule }
    );
  }

  // ⊘ Fails against any pattern without a dotted-quad alternative: the match
  // stops at "::ffff:" and the IPv4 rule then colours "192.168.1.1" separately.
  it("wraps a whole IPv4-mapped address in the IPv6 rule's magenta", () => {
    setConfig(true, withIpv6Enabled());
    const h = new TerminalHighlighter();
    expect(h.apply("peer ::ffff:192.168.1.1 ESTABLISHED")).toContain(
      "\x1b[35m::ffff:192.168.1.1\x1b[39m"
    );
  });

  it("still leaves a plain IPv4 address to the IPv4 rule", () => {
    setConfig(true, withIpv6Enabled());
    const h = new TerminalHighlighter();
    expect(h.apply("gw 192.168.1.1 up")).toContain("\x1b[35m192.168.1.1\x1b[39m");
  });
});
