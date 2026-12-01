import { describe, expect, it } from "vitest";
import {
  HIGHLIGHT_COLOR_CSS,
  HIGHLIGHT_COLOR_FORMAT_HINT,
  HIGHLIGHT_COLOR_NAMES,
  HIGHLIGHT_COLOR_SOURCE,
  highlightColorCss,
  highlightColorSgrParams,
  highlightColorWebviewJs,
  isHighlightColorName,
  isValidHighlightColor
} from "../../src/utils/highlightColor";
import { serializeForInlineScript } from "../../src/ui/shared/inlineScriptData";

const VALID = [
  ...HIGHLIGHT_COLOR_NAMES,
  "30", "31", "37", "90", "91", "97",
  "38;5;0", "38;5;9", "38;5;10", "38;5;99", "38;5;100", "38;5;199", "38;5;208", "38;5;249", "38;5;250", "38;5;255",
  "38;2;0;0;0", "38;2;255;135;0", "38;2;255;255;255", "38;2;1;20;200"
];

const INVALID: unknown[] = [
  // Not a colour at all, or not a string.
  "", " ", "red ", " red", "RED", "Red", "brightred", "default", "__custom__", 31, null, undefined, {},
  // Basic codes outside 30–37 / 90–97: other attributes, and the resets the highlighter itself emits.
  "0", "1", "4", "5", "7", "8", "22", "29", "38", "39", "40", "47", "48", "89", "98", "100", "107",
  // Number() coercion used to let these through as 31.
  "031", "31.0", "0x1F", "3.1e1", "+31", " 31", "31 ",
  // Malformed extended forms.
  "38;5", "38;5;", "38;5;256", "38;5;-1", "38;5;08", "38;5;008", "38;5;1.5", "38;5; 1", "38 ;5;1", "38;5;1;", ";38;5;1",
  "38;2;1;2", "38;2;1;2;3;4", "38;2;256;0;0", "38;2;0;0;256", "38;2;01;0;0", "38;2;0;0;0;", "38;3;1;2;3",
  // ITU T.416 colon form: valid SGR, but not the one form we store.
  "38:5:208", "38:2::255:135:0",
  // Backgrounds / underline colour: closing with 39 would leave them on past the match.
  "48;5;1", "48;2;0;0;0", "58;5;1", "41", "101",
  // More than one attribute.
  "1;31", "31;1", "1;4;35", "38;5;208;1"
];

describe("isValidHighlightColor", () => {
  it.each(VALID)("accepts %j", (value) => {
    expect(isValidHighlightColor(value)).toBe(true);
  });

  it.each(INVALID.map((value) => [value]))("rejects %j", (value) => {
    expect(isValidHighlightColor(value)).toBe(false);
  });

  it("names every accepted form in the hint shown on rejection", () => {
    for (const form of ["red", "30–37", "90–97", "38;5;N", "0–255", "38;2;R;G;B"]) {
      expect(HIGHLIGHT_COLOR_FORMAT_HINT).toContain(form);
    }
  });

  it("is anchored, so a valid value embedded in a longer one is still rejected", () => {
    expect(HIGHLIGHT_COLOR_SOURCE.startsWith("^")).toBe(true);
    expect(HIGHLIGHT_COLOR_SOURCE.endsWith("$")).toBe(true);
    expect(isValidHighlightColor("x31")).toBe(false);
    expect(isValidHighlightColor("38;5;2088")).toBe(false);
  });
});

describe("isHighlightColorName", () => {
  it("is true for the 16 names only, never for their numeric codes", () => {
    for (const name of HIGHLIGHT_COLOR_NAMES) expect(isHighlightColorName(name)).toBe(true);
    for (const code of ["31", "91", "38;5;1"]) expect(isHighlightColorName(code)).toBe(false);
  });
});

describe("highlightColorSgrParams", () => {
  it("maps names to their basic and bright codes in SGR order", () => {
    expect(HIGHLIGHT_COLOR_NAMES.map((name) => highlightColorSgrParams(name))).toEqual([
      [30], [31], [32], [33], [34], [35], [36], [37], [90], [91], [92], [93], [94], [95], [96], [97]
    ]);
  });

  it("returns every parameter of the numeric forms", () => {
    expect(highlightColorSgrParams("91")).toEqual([91]);
    expect(highlightColorSgrParams("38;5;208")).toEqual([38, 5, 208]);
    expect(highlightColorSgrParams("38;2;255;135;0")).toEqual([38, 2, 255, 135, 0]);
  });

  it("returns undefined for anything the grammar rejects", () => {
    for (const value of ["48;5;1", "7", "031", "RED", "38;5;256"]) {
      expect(highlightColorSgrParams(value)).toBeUndefined();
    }
  });
});

describe("highlightColorCss", () => {
  it("uses the named palette for names and for the codes that mean the same colour", () => {
    expect(highlightColorCss("red")).toBe("#cd3131");
    expect(highlightColorCss("31")).toBe("#cd3131");
    expect(highlightColorCss("91")).toBe(HIGHLIGHT_COLOR_CSS.brightRed);
    expect(highlightColorCss("97")).toBe(HIGHLIGHT_COLOR_CSS.brightWhite);
    expect(highlightColorCss("38;5;1")).toBe("#cd3131");
    expect(highlightColorCss("38;5;15")).toBe(HIGHLIGHT_COLOR_CSS.brightWhite);
  });

  it("follows the xterm 6×6×6 cube and grey ramp for 16–255", () => {
    expect(highlightColorCss("38;5;16")).toBe("rgb(0, 0, 0)");
    expect(highlightColorCss("38;5;17")).toBe("rgb(0, 0, 95)");
    expect(highlightColorCss("38;5;52")).toBe("rgb(95, 0, 0)");
    expect(highlightColorCss("38;5;208")).toBe("rgb(255, 135, 0)");
    expect(highlightColorCss("38;5;231")).toBe("rgb(255, 255, 255)");
    expect(highlightColorCss("38;5;232")).toBe("rgb(8, 8, 8)");
    expect(highlightColorCss("38;5;255")).toBe("rgb(238, 238, 238)");
  });

  it("renders 24-bit colour as written", () => {
    expect(highlightColorCss("38;2;255;135;0")).toBe("rgb(255, 135, 0)");
    expect(highlightColorCss("38;2;1;2;3")).toBe("rgb(1, 2, 3)");
  });

  it("returns undefined for a rejected value", () => {
    expect(highlightColorCss("48;5;1")).toBeUndefined();
    expect(highlightColorCss("")).toBeUndefined();
  });
});

describe("highlightColorWebviewJs", () => {
  const js = highlightColorWebviewJs();

  it("does not start with a newline and has no whitespace-only line (the call site is indented)", () => {
    expect(js.startsWith("\n")).toBe(false);
    expect(js.split("\n").filter((line) => line.length > 0 && /^\s+$/.test(line))).toEqual([]);
  });

  it("embeds the exact grammar source the TypeScript validator uses", () => {
    expect(js).toContain(serializeForInlineScript(HIGHLIGHT_COLOR_SOURCE));
  });

  // Embedding the same source is not enough: the CSS mapping lives in the
  // surrounding logic. Execute the twin and diff it against the TypeScript.
  describe("behavioural parity with the TypeScript implementation", () => {
    const twin = new Function(
      `${js}\nreturn { isValidHighlightColor: isValidHighlightColor, isHighlightColorName: isHighlightColorName, highlightColorCss: highlightColorCss };`
    )() as {
      isValidHighlightColor(value: unknown): boolean;
      isHighlightColorName(value: unknown): boolean;
      highlightColorCss(value: unknown): string | undefined;
    };

    it.each([...VALID, ...INVALID].map((value) => [value]))("agrees on %j", (value) => {
      expect(twin.isValidHighlightColor(value)).toBe(isValidHighlightColor(value));
      expect(twin.isHighlightColorName(value)).toBe(isHighlightColorName(value));
      if (typeof value === "string") {
        expect(twin.highlightColorCss(value)).toBe(highlightColorCss(value));
      }
    });

    it("agrees on the CSS of every 256-colour index", () => {
      for (let n = 0; n < 256; n++) {
        expect(twin.highlightColorCss(`38;5;${n}`)).toBe(highlightColorCss(`38;5;${n}`));
      }
    });
  });
});
