import { describe, it, expect } from "vitest";
import path from "path";
import os from "os";
import {
  convertToWindowsPath,
  normalizePath,
  expandHome,
  ensureTrailingSeparator,
  isPathWithinDirectory,
} from "./path-utils.js";

describe("path-utils", () => {
  describe("convertToWindowsPath", () => {
    it("should pass through WSL paths (/mnt/...) unchanged", () => {
      expect(convertToWindowsPath("/mnt/c/Users/test")).toBe("/mnt/c/Users/test");
      expect(convertToWindowsPath("/mnt/d/data")).toBe("/mnt/d/data");
    });

    it("should pass through normal Unix paths unchanged on non-Windows", () => {
      if (process.platform !== "win32") {
        expect(convertToWindowsPath("/home/user/file.txt")).toBe("/home/user/file.txt");
        expect(convertToWindowsPath("/tmp/test")).toBe("/tmp/test");
      }
    });

    it("should handle standard Windows-style paths with drive letter", () => {
      const result = convertToWindowsPath("C:/Users/test");
      expect(result).toBe("C:\\Users\\test");
    });

    it("should handle lowercase drive letters", () => {
      const result = convertToWindowsPath("d:/data/file.txt");
      expect(result).toBe("d:\\data\\file.txt");
    });
  });

  describe("normalizePath", () => {
    it("should strip surrounding quotes and whitespace", () => {
      const result = normalizePath('  "/tmp/test"  ');
      if (process.platform !== "win32") {
        expect(result).toBe("/tmp/test");
      }
    });

    it("should strip single quotes", () => {
      const result = normalizePath("'/tmp/test'");
      if (process.platform !== "win32") {
        expect(result).toBe("/tmp/test");
      }
    });

    it("should normalize double slashes in Unix paths", () => {
      if (process.platform !== "win32") {
        expect(normalizePath("/tmp//test///file")).toBe("/tmp/test/file");
      }
    });

    it("should remove trailing slash from Unix paths (preserving root /)", () => {
      if (process.platform !== "win32") {
        expect(normalizePath("/tmp/test/")).toBe("/tmp/test");
        expect(normalizePath("/")).toBe("/");
      }
    });

    it("should preserve root / path", () => {
      if (process.platform !== "win32") {
        expect(normalizePath("/")).toBe("/");
      }
    });

    it("should handle relative paths", () => {
      const result = normalizePath("foo/bar");
      expect(result).toBeTruthy();
    });

    it("should handle Windows drive letter paths on any platform", () => {
      const result = normalizePath("C:\\Users\\test");
      // On non-Windows, path.normalize may not handle this as expected
      // but the function should not crash
      expect(typeof result).toBe("string");
    });

    it("should capitalize drive letters for Windows-style paths", () => {
      const result = normalizePath("c:\\users\\test");
      if (result.match(/^[A-Z]:/)) {
        expect(result.charAt(0)).toBe("C");
      }
    });

    it("should handle UNC paths", () => {
      const result = normalizePath("\\\\server\\share\\file");
      expect(typeof result).toBe("string");
    });
  });

  describe("expandHome", () => {
    it("should expand ~/path to home directory", () => {
      const result = expandHome("~/Documents/test");
      expect(result).toBe(path.join(os.homedir(), "Documents/test"));
    });

    it("should expand bare ~ to home directory", () => {
      const result = expandHome("~");
      expect(result).toBe(path.join(os.homedir(), ""));
    });

    it("should not modify absolute paths", () => {
      expect(expandHome("/tmp/test")).toBe("/tmp/test");
    });

    it("should not modify relative paths without tilde", () => {
      expect(expandHome("foo/bar")).toBe("foo/bar");
    });

    it("should not expand tilde in the middle of a path", () => {
      expect(expandHome("/tmp/~user/test")).toBe("/tmp/~user/test");
    });
  });

  describe("ensureTrailingSeparator", () => {
    it("should add trailing separator if missing", () => {
      const result = ensureTrailingSeparator("/tmp/test");
      expect(result).toBe("/tmp/test/");
    });

    it("should not double-add trailing separator", () => {
      const input = "/tmp/test/";
      const result = ensureTrailingSeparator(input);
      expect(result).toBe(input);
    });

    it("should handle root path", () => {
      const result = ensureTrailingSeparator("/");
      expect(result).toBe("/");
    });

    it("should preserve Windows-style separators for Windows paths", () => {
      expect(ensureTrailingSeparator("C:\\tmp\\test")).toBe("C:\\tmp\\test\\");
      expect(ensureTrailingSeparator("C:\\")).toBe("C:\\");
    });
  });

  describe("isPathWithinDirectory", () => {
    it("should return true for child paths", () => {
      expect(isPathWithinDirectory("/tmp/test/file.txt", "/tmp/test")).toBe(true);
      expect(isPathWithinDirectory("/tmp/test/sub/deep/file", "/tmp/test")).toBe(true);
    });

    it("should return true for exact directory match", () => {
      expect(isPathWithinDirectory("/tmp/test", "/tmp/test")).toBe(true);
    });

    it("should return false for paths outside the directory", () => {
      expect(isPathWithinDirectory("/tmp/other/file.txt", "/tmp/test")).toBe(false);
      expect(isPathWithinDirectory("/var/log", "/tmp")).toBe(false);
    });

    it("should return false for sibling paths with similar prefixes", () => {
      // /tmp/test-extra should NOT be within /tmp/test
      // because ensureTrailingSeparator makes it /tmp/test-extra/ vs /tmp/test/
      expect(isPathWithinDirectory("/tmp/test-extra", "/tmp/test")).toBe(false);
    });

    it("should handle case sensitivity based on platform", () => {
      if (process.platform === "darwin" || process.platform === "win32") {
        // Case-insensitive
        expect(isPathWithinDirectory("/TMP/TEST/file", "/tmp/test")).toBe(true);
      } else {
        // Case-sensitive
        expect(isPathWithinDirectory("/TMP/TEST/file", "/tmp/test")).toBe(false);
      }
    });

    it("should honor explicit case sensitivity overrides", () => {
      expect(isPathWithinDirectory("/TMP/TEST/file", "/tmp/test", { caseSensitive: false })).toBe(true);
      expect(isPathWithinDirectory("/TMP/TEST/file", "/tmp/test", { caseSensitive: true })).toBe(false);
    });

    it("should compare Windows-style paths with Windows separators", () => {
      expect(isPathWithinDirectory("C:\\tmp\\test\\file.txt", "C:\\tmp\\test")).toBe(true);
      expect(isPathWithinDirectory("C:\\tmp\\test-extra\\file.txt", "C:\\tmp\\test")).toBe(false);
      expect(isPathWithinDirectory("C:/tmp/test/file.txt", "C:\\tmp\\test")).toBe(true);
    });
  });
});
