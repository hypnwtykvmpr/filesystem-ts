import { describe, it, expect } from "vitest";
import {
  ERROR_CODES,
  SUPPORTED_ENCODINGS,
  FUZZY_MATCH_THRESHOLD,
  CASE_INSENSITIVE_FS,
  type SupportedEncoding,
} from "./constants.js";

describe("constants", () => {
  describe("ERROR_CODES", () => {
    it("should contain all expected error codes", () => {
      const expectedCodes = [
        "INVALID_ARGS",
        "INVALID_ENCODING",
        "ACCESS_DENIED",
        "PERMISSION_DENIED",
        "PATH_NOT_FOUND",
        "DESTINATION_EXISTS",
        "EDIT_MATCH_UNCERTAIN",
        "EDIT_MATCH_NOT_FOUND",
        "ENCODING_ERROR",
        "FILESYSTEM_ERROR",
      ];
      for (const code of expectedCodes) {
        expect(ERROR_CODES).toHaveProperty(code);
        expect((ERROR_CODES as Record<string, string>)[code]).toBe(code);
      }
    });

    it("should have string values matching their keys", () => {
      for (const [key, value] of Object.entries(ERROR_CODES)) {
        expect(key).toBe(value);
      }
    });
  });

  describe("SUPPORTED_ENCODINGS", () => {
    it("should include utf-8 and utf8", () => {
      expect(SUPPORTED_ENCODINGS).toContain("utf8");
      expect(SUPPORTED_ENCODINGS).toContain("utf-8");
    });

    it("should include all expected encodings", () => {
      const expected = ["utf8", "utf-8", "ascii", "latin1", "base64", "hex", "ucs2", "utf16le"];
      for (const enc of expected) {
        expect(SUPPORTED_ENCODINGS).toContain(enc);
      }
    });

    it("should be a readonly tuple", () => {
      expect(Array.isArray(SUPPORTED_ENCODINGS)).toBe(true);
      expect(SUPPORTED_ENCODINGS.length).toBe(8);
    });
  });

  describe("FUZZY_MATCH_THRESHOLD", () => {
    it("should be 0.8 (80%)", () => {
      expect(FUZZY_MATCH_THRESHOLD).toBe(0.8);
    });

    it("should be between 0 and 1", () => {
      expect(FUZZY_MATCH_THRESHOLD).toBeGreaterThan(0);
      expect(FUZZY_MATCH_THRESHOLD).toBeLessThanOrEqual(1);
    });
  });

  describe("CASE_INSENSITIVE_FS", () => {
    it("should be a boolean", () => {
      expect(typeof CASE_INSENSITIVE_FS).toBe("boolean");
    });

    it("should be true on macOS (darwin) and false on Linux", () => {
      if (process.platform === "darwin") {
        expect(CASE_INSENSITIVE_FS).toBe(true);
      } else if (process.platform === "linux") {
        expect(CASE_INSENSITIVE_FS).toBe(false);
      }
      // win32 would also be true but we don't assert it since tests may not run there
    });
  });

  describe("SupportedEncoding type", () => {
    it("should accept valid encodings at runtime", () => {
      const valid: SupportedEncoding[] = ["utf8", "utf-8", "ascii", "latin1", "base64", "hex", "ucs2", "utf16le"];
      expect(valid.length).toBe(8);
    });
  });
});
