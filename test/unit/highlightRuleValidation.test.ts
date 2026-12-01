import { describe, expect, it } from "vitest";
import { validateAndSanitizeHighlightRulesWithError } from "../../src/utils/highlightRuleValidation";

describe("validateAndSanitizeHighlightRulesWithError", () => {
  it("returns rule-specific safety errors", () => {
    const result = validateAndSanitizeHighlightRulesWithError([
      { pattern: "OK", color: "green", flags: "g" },
      { pattern: "^(a{1,})+$", color: "red", flags: "g" }
    ]);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("Rule #2");
      expect(result.message).toContain("nested quantifiers");
    }
  });

  it("round-trips label, description, and enabled (both true and false)", () => {
    const result = validateAndSanitizeHighlightRulesWithError([
      { pattern: "OK", color: "green", flags: "g", label: "Success", description: "OK keyword", enabled: true },
      { pattern: "FAIL", color: "red", flags: "g", label: "Failure", description: "FAIL keyword", enabled: false }
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rules[0]).toMatchObject({ label: "Success", description: "OK keyword", enabled: true });
    expect(result.rules[1]).toMatchObject({ label: "Failure", description: "FAIL keyword", enabled: false });
  });

  it("omits an empty-string label and description instead of keeping the empty string", () => {
    const result = validateAndSanitizeHighlightRulesWithError([
      { pattern: "OK", color: "green", flags: "g", label: "", description: "" }
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rules[0].label).toBeUndefined();
    expect(result.rules[0].description).toBeUndefined();
  });

  it("truncates an over-length label to the cap instead of failing the whole array", () => {
    // Label/description are cosmetic (editor display only) — an over-length
    // value from a hand-edited settings.json must not blank the whole rule
    // list. A validator that still hard-fails here would return ok:false and
    // this assertion would catch it.
    const result = validateAndSanitizeHighlightRulesWithError([
      { pattern: "OK", color: "green", flags: "g" },
      { pattern: "FAIL", color: "red", flags: "g", label: "x".repeat(150) }
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rules).toHaveLength(2);
    expect(result.rules[1].label).toBe("x".repeat(100));
    expect(result.rules[1].label!.length).toBe(100);
  });

  it("truncates an over-length description to the cap instead of failing the whole array", () => {
    const result = validateAndSanitizeHighlightRulesWithError([
      { pattern: "OK", color: "green", flags: "g" },
      { pattern: "FAIL", color: "red", flags: "g", description: "x".repeat(600) }
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rules).toHaveLength(2);
    expect(result.rules[1].description).toBe("x".repeat(500));
    expect(result.rules[1].description!.length).toBe(500);
  });

  it("silently drops a non-string label while the rule survives", () => {
    const result = validateAndSanitizeHighlightRulesWithError([
      { pattern: "OK", color: "green", flags: "g", label: 123 }
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rules).toHaveLength(1);
    expect(result.rules[0].label).toBeUndefined();
    expect(result.rules[0].pattern).toBe("OK");
  });

  it("treats a non-boolean enabled value as disabled (fails closed) rather than dropping it", () => {
    // Unlike label/flags/bold, `enabled` gates whether an expensive pattern
    // actually runs. A validator that drops the malformed value (leaving the
    // rule at its absent-means-enabled default) would silently re-enable a
    // rule the user explicitly turned off — this must never happen.
    const result = validateAndSanitizeHighlightRulesWithError([
      { pattern: "OK", color: "green", flags: "g", enabled: "false" }
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rules).toHaveLength(1);
    expect(result.rules[0].enabled).toBe(false);
  });

  it("leaves enabled undefined (default-enabled) when the field is simply absent", () => {
    const result = validateAndSanitizeHighlightRulesWithError([
      { pattern: "OK", color: "green", flags: "g" }
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rules[0].enabled).toBeUndefined();
  });

  it("accepts 256-colour and 24-bit foreground colours alongside names and basic codes", () => {
    const colors = ["brightCyan", "31", "97", "38;5;208", "38;5;0", "38;2;255;135;0"];
    const result = validateAndSanitizeHighlightRulesWithError(colors.map((color) => ({ pattern: "OK", color })));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rules.map((rule) => rule.color)).toEqual(colors);
  });

  // The highlighter closes a match with 39 only, so anything that is not a
  // plain foreground would leak past the match; and Number() coercion used to
  // accept spellings of 31 the editor and highlighter grammar do not.
  it.each(["48;5;1", "7", "38;5;256", "38;2;0;0", "031", " 31", "0x1F", "31.0", "RED", "1;31"])(
    "rejects %j and names the accepted forms",
    (color) => {
      const result = validateAndSanitizeHighlightRulesWithError([{ pattern: "OK", color: "green" }, { pattern: "X", color }]);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain("Rule #2");
      expect(result.message).toContain("38;5;N");
      expect(result.message).toContain("38;2;R;G;B");
      expect(result.message).toContain("30–37");
    }
  );
});
