import { serializeForInlineScript } from "../ui/shared/inlineScriptData";

/**
 * The one grammar for a highlight rule's `color`, shared by settings
 * validation, the terminal highlighter and (through
 * {@link highlightColorWebviewJs}) the Highlighting Rules editor webview.
 *
 * Only FOREGROUND colours are accepted, never arbitrary SGR: the highlighter
 * closes every match with 39 (plus 22 / 24 for its own bold / underline), so a
 * background (48), reverse (7), blink (5) or any other attribute let in here
 * would leak past the end of the match into the rest of the line.
 *
 * Accepted:
 *  - the 16 colour names below (case-sensitive, as stored by the editor);
 *  - basic codes 30–37 and bright codes 90–97 (the same 16 colours by number);
 *  - `38;5;N` — 256-colour palette index, N 0–255;
 *  - `38;2;R;G;B` — 24-bit colour, each 0–255.
 * Decimal integers only, no leading zeros (except `0` itself), `;` separators,
 * no whitespace. Callers that take typed input trim it before validating.
 *
 * Imports nothing from Node or `vscode`: it is reachable from the web bundle.
 */

/** In SGR order: index i is code 30+i for i < 8 and 90+(i-8) above. */
export const HIGHLIGHT_COLOR_NAMES = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"
] as const;

/**
 * Preview colours for the 16 names (VS Code's default terminal palette). They
 * double as xterm 256-colour indexes 0–15, which are the same 16 colours.
 */
export const HIGHLIGHT_COLOR_CSS: Readonly<Record<string, string>> = {
  black: "#000", red: "#cd3131", green: "#0dbc79", yellow: "#e5e510",
  blue: "#2472c8", magenta: "#bc3fbc", cyan: "#11a8cd", white: "#e5e5e5",
  brightBlack: "#666", brightRed: "#f14c4c", brightGreen: "#23d18b", brightYellow: "#f5f543",
  brightBlue: "#3b8eea", brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#fff"
};

/** 0–255 in decimal without leading zeros. */
const BYTE_SOURCE = "(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";

/** The numeric forms only (no names), anchored. */
export const HIGHLIGHT_COLOR_CODE_SOURCE =
  `^(?:3[0-7]|9[0-7]|38;5;${BYTE_SOURCE}|38;2;${BYTE_SOURCE};${BYTE_SOURCE};${BYTE_SOURCE})$`;

/**
 * Every accepted value, anchored — names and numeric forms. This exact string
 * is also the `pattern` on the `color` property in package.json (pinned by
 * packageContributions.test.ts), so Settings JSON flags what this rejects.
 */
export const HIGHLIGHT_COLOR_SOURCE =
  `^(?:${HIGHLIGHT_COLOR_NAMES.join("|")}|3[0-7]|9[0-7]|38;5;${BYTE_SOURCE}|38;2;${BYTE_SOURCE};${BYTE_SOURCE};${BYTE_SOURCE})$`;

/** What to tell a user whose value was rejected: every accepted form, by name. */
export const HIGHLIGHT_COLOR_FORMAT_HINT =
  "Use a colour name (red, brightCyan, …), a basic code 30–37 or 90–97, 38;5;N for a 256-colour index (N 0–255), or 38;2;R;G;B for a 24-bit colour (each 0–255).";

const HIGHLIGHT_COLOR_RE = new RegExp(HIGHLIGHT_COLOR_SOURCE);
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

export function isValidHighlightColor(value: unknown): value is string {
  return typeof value === "string" && HIGHLIGHT_COLOR_RE.test(value);
}

/** True for the 16 names, false for every numeric form (including 30–37 / 90–97). */
export function isHighlightColorName(value: unknown): boolean {
  return typeof value === "string" && (HIGHLIGHT_COLOR_NAMES as readonly string[]).includes(value);
}

/**
 * The SGR parameters that select `value` as the foreground — `[31]`,
 * `[38, 5, 208]`, `[38, 2, 255, 135, 0]` — or undefined when `value` is not
 * an accepted colour.
 */
export function highlightColorSgrParams(value: string): number[] | undefined {
  if (!isValidHighlightColor(value)) return undefined;
  const nameIndex = (HIGHLIGHT_COLOR_NAMES as readonly string[]).indexOf(value);
  if (nameIndex >= 0) return [nameIndex < 8 ? 30 + nameIndex : 90 + nameIndex - 8];
  return value.split(";").map(Number);
}

function paletteCss(index: number): string {
  return HIGHLIGHT_COLOR_CSS[HIGHLIGHT_COLOR_NAMES[index]];
}

/** xterm's 256-colour palette: 0–15 the named colours, then the 6×6×6 cube, then 24 greys. */
function xterm256Css(index: number): string {
  if (index < 16) return paletteCss(index);
  if (index < 232) {
    const cube = index - 16;
    return `rgb(${CUBE_LEVELS[Math.floor(cube / 36)]}, ${CUBE_LEVELS[Math.floor(cube / 6) % 6]}, ${CUBE_LEVELS[cube % 6]})`;
  }
  const grey = 8 + 10 * (index - 232);
  return `rgb(${grey}, ${grey}, ${grey})`;
}

/** A CSS colour approximating how a terminal renders `value`, or undefined when it is not accepted. */
export function highlightColorCss(value: string): string | undefined {
  const params = highlightColorSgrParams(value);
  if (!params) return undefined;
  if (params.length === 1) {
    const code = params[0];
    return paletteCss(code >= 90 ? code - 90 + 8 : code - 30);
  }
  if (params[1] === 5) return xterm256Css(params[2]);
  return `rgb(${params[2]}, ${params[3]}, ${params[4]})`;
}

/**
 * Webview twin of {@link isValidHighlightColor} and {@link highlightColorCss},
 * following the `regexSafetyWebviewJs()` precedent: inlined into the editor's
 * script with the grammar and palette embedded from the constants above, so
 * the editor cannot accept or render a value differently from what the
 * settings validator and highlighter do. Behavioural parity is executed in
 * highlightColor.test.ts.
 *
 * No leading newline: the call site is indented, so one would leave a
 * whitespace-only line in the rendered HTML.
 */
export function highlightColorWebviewJs(): string {
  return `var HIGHLIGHT_COLOR_NAMES = ${serializeForInlineScript(HIGHLIGHT_COLOR_NAMES)};
      var HIGHLIGHT_COLOR_CSS = ${serializeForInlineScript(HIGHLIGHT_COLOR_CSS)};
      var HIGHLIGHT_COLOR_FORMAT_HINT = ${serializeForInlineScript(HIGHLIGHT_COLOR_FORMAT_HINT)};
      var highlightColorPattern = new RegExp(${serializeForInlineScript(HIGHLIGHT_COLOR_SOURCE)});
      function isValidHighlightColor(value) {
        return typeof value === "string" && highlightColorPattern.test(value);
      }
      function isHighlightColorName(value) {
        return typeof value === "string" && HIGHLIGHT_COLOR_NAMES.indexOf(value) !== -1;
      }
      function highlightColorCss(value) {
        if (!isValidHighlightColor(value)) return undefined;
        var nameIndex = HIGHLIGHT_COLOR_NAMES.indexOf(value);
        if (nameIndex !== -1) return HIGHLIGHT_COLOR_CSS[value];
        var p = value.split(";").map(Number);
        if (p.length === 1) return HIGHLIGHT_COLOR_CSS[HIGHLIGHT_COLOR_NAMES[p[0] >= 90 ? p[0] - 90 + 8 : p[0] - 30]];
        if (p[1] === 2) return "rgb(" + p[2] + ", " + p[3] + ", " + p[4] + ")";
        var n = p[2];
        if (n < 16) return HIGHLIGHT_COLOR_CSS[HIGHLIGHT_COLOR_NAMES[n]];
        if (n < 232) {
          var levels = ${serializeForInlineScript(CUBE_LEVELS)};
          var c = n - 16;
          return "rgb(" + levels[Math.floor(c / 36)] + ", " + levels[Math.floor(c / 6) % 6] + ", " + levels[c % 6] + ")";
        }
        var g = 8 + 10 * (n - 232);
        return "rgb(" + g + ", " + g + ", " + g + ")";
      }`;
}
