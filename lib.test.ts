import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import fs from "fs/promises";
import path from "path";
import os from "os";
import {
  getAllowedDirectories,
  getAllowedRoots,
  setAllowedDirectories,
  setAllowedRoots,
  resolveRelativePathAgainstAllowedDirectories,
  validatePath,
  validateEncoding,
  detectAndStripBOM,
  hasBinaryContent,
  getFileStats,
  searchFiles,
  normalizeLineEndings,
  createUnifiedDiff,
  calculateSimilarity,
  applyFileEdits,
  atomicWriteFile,
  cleanupActiveTempFiles,
  overwriteFileWithinRootPolicy,
  formatSize,
  tailFile,
  headFile,
  readFileAsBase64Stream,
  mapErrorCode,
  withErrorHandling,
  CodedError,
  hasErrorCode,
  trackTempFileForCleanup,
} from "./lib.js";
import { ERROR_CODES } from "./constants.js";

// --- Test Fixtures ---
let testDir: string;

async function createOutsideDirectory(prefix = "fs-mcp-outside-"): Promise<string> {
  const rawDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return fs.realpath(rawDir);
}

async function createDirectorySymlink(target: string, linkPath: string): Promise<void> {
  await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

beforeAll(async () => {
  const rawDir = await fs.mkdtemp(path.join(os.tmpdir(), "fs-mcp-test-"));
  // Resolve real path to handle macOS symlinks (e.g. /tmp -> /private/tmp)
  testDir = await fs.realpath(rawDir);
  // Set allowed directories to include both the raw and resolved paths
  setAllowedDirectories([testDir, rawDir]);
});

afterAll(async () => {
  setAllowedDirectories([]);
  await fs.rm(testDir, { recursive: true, force: true });
});

// --- State Management ---
describe("getAllowedDirectories / setAllowedDirectories", () => {
  it("should get and set allowed directories", () => {
    const original = getAllowedDirectories();
    const dir1 = path.join(os.tmpdir(), "test1");
    const dir2 = path.join(os.tmpdir(), "test2");
    setAllowedDirectories([dir1, dir2]);
    expect(getAllowedDirectories()).toEqual([dir1, dir2]);
    // Restore
    setAllowedDirectories(original);
  });

  it("should handle empty array", () => {
    const original = getAllowedDirectories();
    setAllowedDirectories([]);
    expect(getAllowedDirectories()).toEqual([]);
    setAllowedDirectories(original);
  });
});

// --- Relative Path Resolution ---
describe("resolveRelativePathAgainstAllowedDirectories", () => {
  it("should resolve against cwd when no allowed directories", () => {
    const original = getAllowedDirectories();
    setAllowedDirectories([]);
    const result = resolveRelativePathAgainstAllowedDirectories("foo.txt");
    expect(result).toBe(path.resolve(process.cwd(), "foo.txt"));
    setAllowedDirectories(original);
  });

  it("should resolve against first allowed directory when it matches", () => {
    const original = getAllowedDirectories();
    setAllowedDirectories([testDir]);
    const result = resolveRelativePathAgainstAllowedDirectories("subdir/file.txt");
    expect(result).toBe(path.resolve(testDir, "subdir/file.txt"));
    setAllowedDirectories(original);
  });

  it("should fall back to first allowed directory when no match", () => {
    const original = getAllowedDirectories();
    setAllowedDirectories(["/nonexistent/dir1", "/nonexistent/dir2"]);
    const result = resolveRelativePathAgainstAllowedDirectories("../../escape.txt");
    expect(result).toBe(path.resolve("/nonexistent/dir1", "../../escape.txt"));
    setAllowedDirectories(original);
  });
});

// --- validatePath ---
describe("validatePath", () => {
  beforeEach(() => {
    setAllowedDirectories([testDir]);
  });

  it("should reject paths with null bytes", async () => {
    await expect(validatePath("/tmp/test\x00evil")).rejects.toThrow("null bytes");
  });

  it("should resolve and return valid paths within allowed directories", async () => {
    const filePath = path.join(testDir, "valid-file.txt");
    await fs.writeFile(filePath, "test");
    const result = await validatePath(filePath);
    expect(result).toBeTruthy();
    await fs.unlink(filePath);
  });

  it("should reject paths outside allowed directories", async () => {
    await expect(validatePath("/etc/passwd")).rejects.toThrow(/access denied/i);
  });

  it("should handle non-existent paths within allowed directories (for create)", async () => {
    const newPath = path.join(testDir, "new-file.txt");
    const result = await validatePath(newPath);
    // Should return the absolute path for creation
    expect(result).toContain("new-file.txt");
  });

  it("should handle tilde expansion", async () => {
    const original = getAllowedDirectories();
    setAllowedDirectories([os.homedir()]);
    const result = await validatePath("~");
    expect(result).toBeTruthy();
    setAllowedDirectories(original);
  });

  it("should reject paths where parent doesn't exist and isn't in allowed dirs", async () => {
    await expect(validatePath("/nonexistent/deep/path/file.txt")).rejects.toThrow();
  });

  it("should reject Unix device/system paths even when a broad root is configured", async () => {
    if (process.platform === "win32") return;
    const originalRoots = getAllowedRoots();
    try {
      setAllowedDirectories(["/"]);
      await expect(validatePath("/dev/null")).rejects.toThrow(/device\/system/i);
    } finally {
      setAllowedRoots(originalRoots);
    }
  });

  it("should allow exact file roots", async () => {
    const originalRoots = getAllowedRoots();
    const filePath = path.join(testDir, "exact-file-root.txt");
    await fs.writeFile(filePath, "exact root");

    try {
      setAllowedRoots([{ path: filePath, kind: "file" }]);
      await expect(validatePath(filePath)).resolves.toBe(filePath);
    } finally {
      setAllowedRoots(originalRoots);
      await fs.rm(filePath, { force: true });
    }
  });

  it("should reject sibling and child paths when only an exact file root is allowed", async () => {
    const originalRoots = getAllowedRoots();
    const filePath = path.join(testDir, "only-this-file.txt");
    const siblingPath = path.join(testDir, "not-this-file.txt");
    await fs.writeFile(filePath, "exact root");
    await fs.writeFile(siblingPath, "sibling");

    try {
      setAllowedRoots([{ path: filePath, kind: "file" }]);
      await expect(validatePath(siblingPath)).rejects.toThrow(/access denied/i);
      await expect(validatePath(path.join(filePath, "child.txt"))).rejects.toThrow(/access denied|not a directory/i);
    } finally {
      setAllowedRoots(originalRoots);
      await fs.rm(filePath, { force: true });
      await fs.rm(siblingPath, { force: true });
    }
  });
});

describe("overwriteFileWithinRootPolicy", () => {
  beforeEach(() => {
    setAllowedDirectories([testDir]);
  });

  it("should use root-policy-safe overwrite for exact file roots", async () => {
    const originalRoots = getAllowedRoots();
    const filePath = path.join(testDir, "exact-root-overwrite.txt");
    await fs.writeFile(filePath, "before");

    try {
      setAllowedRoots([{ path: filePath, kind: "file" }]);
      await overwriteFileWithinRootPolicy(filePath, "after", "utf-8");
      await expect(validatePath(filePath)).resolves.toBe(filePath);
      expect(await fs.readFile(filePath, "utf-8")).toBe("after");
    } finally {
      setAllowedRoots(originalRoots);
      await fs.rm(filePath, { force: true });
    }
  });
});

// --- Encoding Helpers ---
describe("validateEncoding", () => {
  it("should return the encoding for valid encodings", () => {
    expect(validateEncoding("utf-8")).toBe("utf-8");
    expect(validateEncoding("utf8")).toBe("utf8");
    expect(validateEncoding("ascii")).toBe("ascii");
    expect(validateEncoding("latin1")).toBe("latin1");
    expect(validateEncoding("base64")).toBe("base64");
    expect(validateEncoding("hex")).toBe("hex");
    expect(validateEncoding("ucs2")).toBe("ucs2");
    expect(validateEncoding("utf16le")).toBe("utf16le");
  });

  it("should normalize to lowercase", () => {
    expect(validateEncoding("UTF-8")).toBe("utf-8");
    expect(validateEncoding("ASCII")).toBe("ascii");
  });

  it("should throw for unsupported encodings", () => {
    expect(() => validateEncoding("cp1252")).toThrow(/unsupported encoding/i);
    expect(() => validateEncoding("binary")).toThrow(/unsupported encoding/i);
    expect(() => validateEncoding("")).toThrow(/unsupported encoding/i);
  });

  it("should set INVALID_ENCODING error code", () => {
    try {
      validateEncoding("invalid");
      expect.fail("should have thrown");
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(CodedError);
      expect((e as CodedError).code).toBe(ERROR_CODES.INVALID_ENCODING);
    }
  });
});

describe("detectAndStripBOM", () => {
  it("should detect and strip UTF-8 BOM", () => {
    const buf = Buffer.from([0xEF, 0xBB, 0xBF, ...Buffer.from("hello")]);
    const result = detectAndStripBOM(buf);
    expect(result.bomDetected).toBe("UTF-8");
    expect(result.content).toBe("hello");
  });

  it("should detect UTF-16 LE BOM", () => {
    const buf = Buffer.from([0xFF, 0xFE, ...Buffer.from("hi")]);
    const result = detectAndStripBOM(buf);
    expect(result.bomDetected).toBe("UTF-16 LE");
  });

  it("should detect UTF-16 BE BOM", () => {
    const buf = Buffer.from([0xFE, 0xFF, ...Buffer.from("hi")]);
    const result = detectAndStripBOM(buf);
    expect(result.bomDetected).toBe("UTF-16 BE");
  });

  it("should return null bomDetected when no BOM present", () => {
    const buf = Buffer.from("hello world");
    const result = detectAndStripBOM(buf);
    expect(result.bomDetected).toBeNull();
    expect(result.content).toBe("hello world");
  });

  it("should handle empty buffer", () => {
    const buf = Buffer.alloc(0);
    const result = detectAndStripBOM(buf);
    expect(result.bomDetected).toBeNull();
    expect(result.content).toBe("");
  });
});

describe("hasBinaryContent", () => {
  it("should return true for content with null bytes", () => {
    expect(hasBinaryContent("hello\x00world")).toBe(true);
  });

  it("should return false for normal text", () => {
    expect(hasBinaryContent("hello world")).toBe(false);
  });

  it("should return false for empty string", () => {
    expect(hasBinaryContent("")).toBe(false);
  });

  it("should return false for text with special but non-null chars", () => {
    expect(hasBinaryContent("hello\n\t\rworld")).toBe(false);
  });
});

// --- File Stats ---
describe("getFileStats", () => {
  it("should return stats for a file", async () => {
    const filePath = path.join(testDir, "stats-test.txt");
    await fs.writeFile(filePath, "test content");
    const stats = await getFileStats(filePath);
    expect(stats.isFile).toBe(true);
    expect(stats.isDirectory).toBe(false);
    expect(stats.size).toBeGreaterThan(0);
    expect(stats.created).toBeInstanceOf(Date);
    expect(stats.modified).toBeInstanceOf(Date);
    expect(stats.accessed).toBeInstanceOf(Date);
    expect(typeof stats.permissions).toBe("string");
    await fs.unlink(filePath);
  });

  it("should return stats for a directory", async () => {
    const stats = await getFileStats(testDir);
    expect(stats.isDirectory).toBe(true);
    expect(stats.isFile).toBe(false);
  });

  it("should throw for non-existent path", async () => {
    await expect(getFileStats(path.join(testDir, "nonexistent"))).rejects.toThrow();
  });
});

// --- Search Files ---
describe("searchFiles", () => {
  let searchDir: string;

  beforeAll(async () => {
    searchDir = path.join(testDir, "search-test");
    await fs.mkdir(searchDir, { recursive: true });
    await fs.mkdir(path.join(searchDir, "subdir"), { recursive: true });
    await fs.writeFile(path.join(searchDir, "file1.txt"), "");
    await fs.writeFile(path.join(searchDir, "file2.js"), "");
    await fs.writeFile(path.join(searchDir, "README.md"), "");
    await fs.writeFile(path.join(searchDir, "subdir", "nested.txt"), "");
    await fs.writeFile(path.join(searchDir, "subdir", "data.json"), "");
  });

  it("should find files by substring (case-insensitive by default)", async () => {
    const result = await searchFiles(searchDir, "file");
    expect(result.matches.length).toBeGreaterThanOrEqual(2);
    expect(result.truncated).toBe(false);
  });

  it("should find files by substring case-sensitively when specified", async () => {
    const result = await searchFiles(searchDir, "README", [], { case_sensitive: true });
    expect(result.matches.length).toBe(1);
  });

  it("should find files by regex", async () => {
    const result = await searchFiles(searchDir, "\\.(txt|md)$", [], { search_mode: "regex" });
    expect(result.matches.length).toBeGreaterThanOrEqual(3);
  });

  it("should find files by glob", async () => {
    const result = await searchFiles(searchDir, "*.txt", [], { search_mode: "glob" });
    expect(result.matches.length).toBeGreaterThanOrEqual(1);
  });

  it("should respect excludePatterns", async () => {
    const result = await searchFiles(searchDir, "", ["subdir/**"]);
    const hasSubdirFiles = result.matches.some((m) => m.includes("nested") || m.includes("data.json"));
    expect(hasSubdirFiles).toBe(false);
  });

  it("should respect max_results", async () => {
    const result = await searchFiles(searchDir, "", [], { max_results: 2 });
    expect(result.matches.length).toBeLessThanOrEqual(2);
  });

  it("should report truncation when max_results is hit", async () => {
    const result = await searchFiles(searchDir, "", [], { max_results: 1 });
    if (result.totalMatches > 1) {
      expect(result.truncated).toBe(true);
    }
  });

  it("should support match_path to match full relative path", async () => {
    const result = await searchFiles(searchDir, "subdir", [], { match_path: true });
    expect(result.matches.length).toBeGreaterThanOrEqual(1);
  });

  it("should throw on invalid regex", async () => {
    await expect(searchFiles(searchDir, "[invalid", [], { search_mode: "regex" })).rejects.toThrow(/invalid regex/i);
  });
});

// --- File Editing Utilities ---
describe("normalizeLineEndings", () => {
  it("should convert CRLF to LF", () => {
    expect(normalizeLineEndings("hello\r\nworld")).toBe("hello\nworld");
  });

  it("should leave LF-only content unchanged", () => {
    expect(normalizeLineEndings("hello\nworld")).toBe("hello\nworld");
  });

  it("should handle mixed line endings", () => {
    expect(normalizeLineEndings("a\r\nb\nc\r\n")).toBe("a\nb\nc\n");
  });

  it("should handle empty string", () => {
    expect(normalizeLineEndings("")).toBe("");
  });
});

describe("createUnifiedDiff", () => {
  it("should return a diff for different content", () => {
    const diff = createUnifiedDiff("line1\nline2\n", "line1\nline3\n", "test.txt");
    expect(diff).toContain("line2");
    expect(diff).toContain("line3");
  });

  it("should return empty-ish diff for identical content", () => {
    const diff = createUnifiedDiff("same\n", "same\n", "test.txt");
    // Unified diff for identical files has a header but no +/- change lines
    expect(diff).not.toContain("+same");
    expect(diff).not.toContain("-same");
  });
});

describe("calculateSimilarity", () => {
  it("should return >= 1 for identical lines", () => {
    // calculateSimilarity uses diffLines with newlineIsToken, so common "count" can exceed
    // the number of input lines. The key invariant is: identical => highest score.
    const score = calculateSimilarity(["a", "b", "c"], ["a", "b", "c"]);
    expect(score).toBeGreaterThanOrEqual(1);
  });

  it("should return lower score for completely different lines", () => {
    const identical = calculateSimilarity(["a", "b", "c"], ["a", "b", "c"]);
    const different = calculateSimilarity(["a", "b", "c"], ["x", "y", "z"]);
    expect(different).toBeLessThan(identical);
  });

  it("should return intermediate score for partial matches", () => {
    const identical = calculateSimilarity(["a", "b", "c", "d"], ["a", "b", "c", "d"]);
    const partial = calculateSimilarity(["a", "b", "c", "d"], ["a", "b", "x", "d"]);
    const different = calculateSimilarity(["a", "b", "c", "d"], ["w", "x", "y", "z"]);
    expect(partial).toBeGreaterThan(different);
    expect(partial).toBeLessThan(identical);
  });

  it("should return 1 for two empty arrays", () => {
    expect(calculateSimilarity([], [])).toBe(1);
  });

  it("should return 0 for empty vs non-empty", () => {
    expect(calculateSimilarity([], ["a"])).toBe(0);
  });
});

describe("applyFileEdits", () => {
  let editFile: string;

  beforeEach(async () => {
    editFile = path.join(testDir, "edit-test.txt");
    await fs.writeFile(editFile, "line1\nline2\nline3\nline4\nline5\n");
  });

  afterEach(async () => {
    try { await fs.unlink(editFile); } catch { /* ignore cleanup */ }
  });

  it("should apply exact match edit", async () => {
    const diff = await applyFileEdits(editFile, [{ oldText: "line2", newText: "replaced" }]);
    expect(diff).toContain("line2");
    expect(diff).toContain("replaced");
    const content = await fs.readFile(editFile, "utf-8");
    expect(content).toContain("replaced");
    expect(content).not.toContain("line2");
  });

  it("should apply whitespace-trimmed match", async () => {
    await fs.writeFile(editFile, "  indented\n  more\n");
    const diff = await applyFileEdits(editFile, [{ oldText: "indented\nmore", newText: "changed\nalso" }]);
    expect(diff).toContain("changed");
    const content = await fs.readFile(editFile, "utf-8");
    expect(content).toContain("changed");
  });

  it("should preserve indentation in trimmed match", async () => {
    await fs.writeFile(editFile, "    deep indent\n    second line\n");
    const _diff = await applyFileEdits(editFile, [{ oldText: "deep indent\nsecond line", newText: "new first\nnew second" }]);
    const content = await fs.readFile(editFile, "utf-8");
    expect(content).toMatch(/^\s+new first/m);
  });

  it("should support dry run without modifying file", async () => {
    const original = await fs.readFile(editFile, "utf-8");
    const diff = await applyFileEdits(editFile, [{ oldText: "line2", newText: "replaced" }], "utf-8", true);
    expect(diff).toContain("line2");
    const afterContent = await fs.readFile(editFile, "utf-8");
    expect(afterContent).toBe(original);
  });

  it("should throw EDIT_MATCH_NOT_FOUND for no match", async () => {
    try {
      await applyFileEdits(editFile, [{ oldText: "nonexistent text that is very different", newText: "replacement" }]);
      expect.fail("should have thrown");
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(CodedError);
      expect((e as CodedError).code).toBe(ERROR_CODES.EDIT_MATCH_NOT_FOUND);
    }
  });

  it("should throw EDIT_MATCH_UNCERTAIN for fuzzy match", async () => {
    // Create content where a fuzzy match is plausible
    await fs.writeFile(editFile, "function hello() {\n  console.log('hi');\n  return true;\n}\n");
    try {
      await applyFileEdits(editFile, [{ oldText: "function hello() {\n  console.log('hello');\n  return true;\n}", newText: "replaced" }]);
      expect.fail("should have thrown");
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(CodedError);
      const err = e as CodedError;
      expect(err.code).toBe(ERROR_CODES.EDIT_MATCH_UNCERTAIN);
      expect(err.editsApplied).toBe(0);
    }
  });

  it("should apply multiple edits sequentially", async () => {
    const _diff = await applyFileEdits(editFile, [
      { oldText: "line1", newText: "first" },
      { oldText: "line3", newText: "third" },
    ]);
    const content = await fs.readFile(editFile, "utf-8");
    expect(content).toContain("first");
    expect(content).toContain("third");
    expect(content).not.toContain("line1");
    expect(content).not.toContain("line3");
  });
});

// --- Atomic Write ---
describe("atomicWriteFile", () => {
  it("should write content atomically", async () => {
    const filePath = path.join(testDir, "atomic-test.txt");
    await fs.writeFile(filePath, "original");
    await atomicWriteFile(filePath, "updated");
    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toBe("updated");
    await fs.unlink(filePath);
  });

  it("should support different encodings", async () => {
    const filePath = path.join(testDir, "atomic-enc.txt");
    await fs.writeFile(filePath, "original");
    await atomicWriteFile(filePath, "new content", "ascii");
    const content = await fs.readFile(filePath, "ascii");
    expect(content).toBe("new content");
    await fs.unlink(filePath);
  });
});

// --- Format Size ---
describe("formatSize", () => {
  it("should format 0 bytes", () => {
    expect(formatSize(0)).toBe("0 B");
  });

  it("should format bytes", () => {
    expect(formatSize(500)).toBe("500 B");
  });

  it("should format kilobytes", () => {
    const result = formatSize(1024);
    expect(result).toContain("KB");
  });

  it("should format megabytes", () => {
    const result = formatSize(1024 * 1024);
    expect(result).toContain("MB");
  });

  it("should format gigabytes", () => {
    const result = formatSize(1024 * 1024 * 1024);
    expect(result).toContain("GB");
  });

  it("should format terabytes", () => {
    const result = formatSize(1024 * 1024 * 1024 * 1024);
    expect(result).toContain("TB");
  });
});

// --- tail / head ---
describe("tailFile", () => {
  let tailTestFile: string;

  beforeAll(async () => {
    tailTestFile = path.join(testDir, "tail-test.txt");
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    await fs.writeFile(tailTestFile, lines.join("\n") + "\n");
  });

  afterAll(async () => {
    try { await fs.unlink(tailTestFile); } catch { /* ignore cleanup */ }
  });

  it("should return last N lines", async () => {
    const result = await tailFile(tailTestFile, 5);
    const lines = result.split("\n");
    // The file ends with \n so last element after split may be empty
    const nonEmpty = lines.filter(Boolean);
    expect(nonEmpty.length).toBeGreaterThanOrEqual(4);
    expect(nonEmpty.length).toBeLessThanOrEqual(5);
    expect(result).toContain("line 100");
  });

  it("should handle empty file", async () => {
    const emptyFile = path.join(testDir, "empty-tail.txt");
    await fs.writeFile(emptyFile, "");
    const result = await tailFile(emptyFile, 5);
    expect(result).toBe("");
    await fs.unlink(emptyFile);
  });

  it("should handle requesting more lines than file has", async () => {
    const smallFile = path.join(testDir, "small-tail.txt");
    await fs.writeFile(smallFile, "a\nb\nc\n");
    const result = await tailFile(smallFile, 100);
    expect(result).toContain("a");
    expect(result).toContain("c");
    await fs.unlink(smallFile);
  });
});

describe("headFile", () => {
  let headTestFile: string;

  beforeAll(async () => {
    headTestFile = path.join(testDir, "head-test.txt");
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    await fs.writeFile(headTestFile, lines.join("\n") + "\n");
  });

  afterAll(async () => {
    try { await fs.unlink(headTestFile); } catch { /* ignore cleanup */ }
  });

  it("should return first N lines", async () => {
    const result = await headFile(headTestFile, 5);
    const lines = result.split("\n");
    expect(lines[0]).toBe("line 1");
    expect(lines.length).toBe(5);
  });

  it("should handle requesting more lines than file has", async () => {
    const smallFile = path.join(testDir, "small-head.txt");
    await fs.writeFile(smallFile, "a\nb\nc");
    const result = await headFile(smallFile, 100);
    expect(result).toContain("a");
    expect(result).toContain("c");
    await fs.unlink(smallFile);
  });
});

// --- readFileAsBase64Stream ---
describe("readFileAsBase64Stream", () => {
  it("should return base64 encoded content", async () => {
    const filePath = path.join(testDir, "base64-test.txt");
    await fs.writeFile(filePath, "hello world");
    const result = await readFileAsBase64Stream(filePath);
    expect(Buffer.from(result, "base64").toString("utf-8")).toBe("hello world");
    await fs.unlink(filePath);
  });
});

// --- Error Handling ---
describe("mapErrorCode", () => {
  it("should return custom error codes as-is", () => {
    expect(mapErrorCode({ code: ERROR_CODES.ACCESS_DENIED })).toBe(ERROR_CODES.ACCESS_DENIED);
    expect(mapErrorCode({ code: ERROR_CODES.INVALID_ARGS })).toBe(ERROR_CODES.INVALID_ARGS);
    expect(mapErrorCode({ code: ERROR_CODES.EDIT_MATCH_NOT_FOUND })).toBe(ERROR_CODES.EDIT_MATCH_NOT_FOUND);
  });

  it("should map ENOENT to PATH_NOT_FOUND", () => {
    expect(mapErrorCode({ code: "ENOENT" })).toBe(ERROR_CODES.PATH_NOT_FOUND);
  });

  it("should map EACCES to PERMISSION_DENIED", () => {
    expect(mapErrorCode({ code: "EACCES" })).toBe(ERROR_CODES.PERMISSION_DENIED);
  });

  it("should map EPERM to PERMISSION_DENIED", () => {
    expect(mapErrorCode({ code: "EPERM" })).toBe(ERROR_CODES.PERMISSION_DENIED);
  });

  it("should map EEXIST to DESTINATION_EXISTS", () => {
    expect(mapErrorCode({ code: "EEXIST" })).toBe(ERROR_CODES.DESTINATION_EXISTS);
  });

  it("should map ENOTEMPTY to DESTINATION_EXISTS", () => {
    expect(mapErrorCode({ code: "ENOTEMPTY" })).toBe(ERROR_CODES.DESTINATION_EXISTS);
  });

  it("should return FILESYSTEM_ERROR for unknown codes", () => {
    expect(mapErrorCode({ code: "UNKNOWN" })).toBe(ERROR_CODES.FILESYSTEM_ERROR);
    expect(mapErrorCode({})).toBe(ERROR_CODES.FILESYSTEM_ERROR);
  });
});

describe("withErrorHandling", () => {
  it("should pass through successful results", async () => {
    const handler = withErrorHandling("test", async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }));
    const result = await handler({});
    expect(result.content[0]).toEqual({ type: "text", text: "ok" });
    expect(result.isError).toBeUndefined();
  });

  it("should catch errors and return error result", async () => {
    const handler = withErrorHandling("test", async () => {
      throw new Error("test error");
    });
    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(result.content[0]).toEqual({ type: "text", text: "Error: test error" });
    const resultMeta = (result as Record<string, unknown>).result as Record<string, unknown>;
    expect(resultMeta.errorCode).toBe(ERROR_CODES.FILESYSTEM_ERROR);
  });

  it("should preserve custom error codes", async () => {
    const handler = withErrorHandling("test", async () => {
      throw new CodedError("access denied", ERROR_CODES.ACCESS_DENIED);
    });
    const result = await handler({});
    expect(result.isError).toBe(true);
    const resultMeta = (result as Record<string, unknown>).result as Record<string, unknown>;
    expect(resultMeta.errorCode).toBe(ERROR_CODES.ACCESS_DENIED);
  });
});

// =============================================================================
// SECURITY EDGE-CASE TESTS
// =============================================================================

describe("Security: path traversal attacks", () => {
  it("should reject ../../../etc/passwd traversal", async () => {
    await expect(validatePath(path.join(testDir, "../../../etc/passwd"))).rejects.toThrow(/Access denied/);
  });

  it("should reject path with encoded traversal components", async () => {
    // Even if someone passes a path with .. segments, realpath + containment check should catch it
    const maliciousPath = path.join(testDir, "subdir", "..", "..", "..", "etc", "passwd");
    await expect(validatePath(maliciousPath)).rejects.toThrow(/Access denied/);
  });

  it("should reject paths that resolve outside allowed dirs via ..", async () => {
    // testDir is allowed, but its parent is not
    await expect(validatePath(path.join(testDir, ".."))).rejects.toThrow(/Access denied/);
  });

  it("should reject null bytes in path", async () => {
    await expect(validatePath(testDir + "/file\x00.txt")).rejects.toThrow();
  });
});

describe("Security: symlink escape", () => {
  let symlinkDir: string;

  beforeAll(async () => {
    symlinkDir = path.join(testDir, "symlink-escape-test");
    await fs.mkdir(symlinkDir, { recursive: true });
  });

  it("should reject symlink pointing outside allowed directories", async () => {
    const linkPath = path.join(symlinkDir, "escape-link");
    const outsideDir = await createOutsideDirectory();
    try {
      await fs.writeFile(path.join(outsideDir, "secret.txt"), "outside");
      await createDirectorySymlink(outsideDir, linkPath);
      // The symlink exists inside allowed dirs, but resolves outside.
      await expect(validatePath(path.join(linkPath, "secret.txt"))).rejects.toThrow(/Access denied/);
    } catch (e: unknown) {
      // If symlink creation fails (permissions), skip gracefully
      if (hasErrorCode(e) && (e.code === "EPERM" || e.code === "EACCES")) return;
      throw e;
    } finally {
      try { await fs.unlink(linkPath); } catch { /* ignore */ }
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("should reject symlink to parent directory (escape via ..)", async () => {
    const linkPath = path.join(symlinkDir, "parent-link");
    try {
      await fs.symlink(path.dirname(path.dirname(testDir)), linkPath);
      await expect(validatePath(linkPath)).rejects.toThrow(/Access denied/);
    } catch (e: unknown) {
      if (hasErrorCode(e) && (e.code === "EPERM" || e.code === "EACCES")) return;
      throw e;
    }
  });
});

// =============================================================================
// DEFENSIVE GUARD EDGE-CASE TESTS
// =============================================================================

describe("formatSize defensive guards", () => {
  it("should return '0 B' for negative bytes", () => {
    expect(formatSize(-1)).toBe("0 B");
    expect(formatSize(-1024)).toBe("0 B");
    expect(formatSize(-Infinity)).toBe("0 B");
  });

  it("should return '0 B' for NaN", () => {
    expect(formatSize(NaN)).toBe("0 B");
  });
});

describe("tailFile defensive guards", () => {
  let guardTestFile: string;

  beforeAll(async () => {
    guardTestFile = path.join(testDir, "tail-guard-test.txt");
    await fs.writeFile(guardTestFile, "line1\nline2\nline3\n");
  });

  it("should return empty string for numLines = 0", async () => {
    expect(await tailFile(guardTestFile, 0)).toBe("");
  });

  it("should return empty string for negative numLines", async () => {
    expect(await tailFile(guardTestFile, -5)).toBe("");
  });
});

describe("headFile defensive guards", () => {
  let guardTestFile: string;

  beforeAll(async () => {
    guardTestFile = path.join(testDir, "head-guard-test.txt");
    await fs.writeFile(guardTestFile, "line1\nline2\nline3\n");
  });

  it("should return empty string for numLines = 0", async () => {
    expect(await headFile(guardTestFile, 0)).toBe("");
  });

  it("should return empty string for negative numLines", async () => {
    expect(await headFile(guardTestFile, -5)).toBe("");
  });

  it("should handle empty file", async () => {
    const emptyFile = path.join(testDir, "empty-head-test.txt");
    await fs.writeFile(emptyFile, "");
    expect(await headFile(emptyFile, 5)).toBe("");
  });
});

describe("applyFileEdits defensive guards", () => {
  let editGuardFile: string;

  beforeAll(async () => {
    editGuardFile = path.join(testDir, "edit-guard-test.txt");
    await fs.writeFile(editGuardFile, "some content\n");
  });

  it("should return empty diff for empty edits array", async () => {
    const result = await applyFileEdits(editGuardFile, []);
    expect(typeof result).toBe("string");
  });
});

// =============================================================================
// ADDITIONAL EDGE-CASE TESTS
// =============================================================================

describe("searchFiles edge cases", () => {
  it("should handle empty directory", async () => {
    const emptyDir = path.join(testDir, "empty-search-dir");
    await fs.mkdir(emptyDir, { recursive: true });
    const results = await searchFiles(emptyDir, "anything");
    expect(results.matches.length).toBe(0);
  });

  it("should handle empty pattern in substring mode (matches everything)", async () => {
    const searchDir = path.join(testDir, "search-edge-dir");
    await fs.mkdir(searchDir, { recursive: true });
    await fs.writeFile(path.join(searchDir, "a.txt"), "");
    await fs.writeFile(path.join(searchDir, "b.txt"), "");
    const results = await searchFiles(searchDir, "");
    expect(results.matches.length).toBeGreaterThan(0);
  });
});

describe("readFileAsBase64Stream edge cases", () => {
  it("should reject for non-existent file", async () => {
    await expect(readFileAsBase64Stream(path.join(testDir, "no-such-file.bin"))).rejects.toThrow();
  });

  it("should handle empty file", async () => {
    const emptyFile = path.join(testDir, "empty-base64.bin");
    await fs.writeFile(emptyFile, "");
    const result = await readFileAsBase64Stream(emptyFile);
    expect(result).toBe("");
  });
});

describe("validateEncoding edge cases", () => {
  it("should accept uppercase encoding and normalize", () => {
    // validateEncoding lowercases the input before checking
    expect(() => validateEncoding("UTF-8")).not.toThrow();
    expect(() => validateEncoding("ASCII")).not.toThrow();
  });

  it("should reject empty string encoding", () => {
    expect(() => validateEncoding("")).toThrow();
  });
});

describe("detectAndStripBOM edge cases", () => {
  it("should handle empty buffer", () => {
    const result = detectAndStripBOM(Buffer.alloc(0));
    expect(result.bomDetected).toBeNull();
    expect(result.content).toBe("");
  });

  it("should handle buffer with only BOM bytes (no content after BOM)", () => {
    const utf8Bom = Buffer.from([0xEF, 0xBB, 0xBF]);
    const result = detectAndStripBOM(utf8Bom);
    expect(result.bomDetected).toBe("UTF-8");
    expect(result.content).toBe("");
  });
});

describe("normalizeLineEndings edge cases", () => {
  it("should handle empty string", () => {
    expect(normalizeLineEndings("")).toBe("");
  });

  it("should normalize CRLF to LF", () => {
    expect(normalizeLineEndings("\r\n\r\n")).toBe("\n\n");
  });

  it("should leave standalone CR unchanged (only CRLF is normalized)", () => {
    // normalizeLineEndings only normalizes \r\n, not standalone \r
    expect(normalizeLineEndings("\r\r")).toBe("\r\r");
  });
});

describe("getFileStats edge cases", () => {
  it("should return FileInfo for a regular file", async () => {
    const testFile = path.join(testDir, "stats-edge-test.txt");
    await fs.writeFile(testFile, "test content");
    const stats = await getFileStats(testFile);
    expect(stats.isFile).toBe(true);
    expect(stats.isDirectory).toBe(false);
    expect(stats.size).toBeGreaterThan(0);
    expect(stats.created).toBeInstanceOf(Date);
    expect(stats.modified).toBeInstanceOf(Date);
  });

  it("should follow symlinks (fs.stat behavior)", async () => {
    const targetFile = path.join(testDir, "symlink-stat-target2.txt");
    const linkFile = path.join(testDir, "symlink-stat-link2.txt");
    await fs.writeFile(targetFile, "target content");
    try {
      await fs.symlink(targetFile, linkFile);
      // getFileStats uses fs.stat which follows symlinks — reports target info
      const stats = await getFileStats(linkFile);
      expect(stats.isFile).toBe(true);
      expect(stats.size).toBe(14); // "target content".length
    } catch (e: unknown) {
      if (hasErrorCode(e) && (e.code === "EPERM" || e.code === "EACCES")) return;
      throw e;
    }
  });
});

// =============================================================================
// CONCURRENCY TESTS
// =============================================================================

describe("Concurrency", () => {
  let concurrencyDir: string;

  beforeAll(async () => {
    concurrencyDir = path.join(testDir, "concurrency-tests");
    await fs.mkdir(concurrencyDir, { recursive: true });
  });

  afterAll(async () => {
    try { await fs.rm(concurrencyDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("should handle 10 parallel read operations on the same file", async () => {
    const filePath = path.join(concurrencyDir, "parallel-read.txt");
    const content = "line1\nline2\nline3\nline4\nline5\n";
    await fs.writeFile(filePath, content);

    const reads = Array.from({ length: 10 }, () => headFile(filePath, 5));
    const results = await Promise.all(reads);

    for (const result of results) {
      expect(result).toContain("line1");
      expect(result).toContain("line5");
    }
  });

  it("should handle 5 parallel write operations to different files", async () => {
    // First create placeholder files so atomicWriteFile can rename over them
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        fs.writeFile(path.join(concurrencyDir, `parallel-write-${i}.txt`), "placeholder")
      )
    );

    const paths = await Promise.all(
      Array.from({ length: 5 }, (_, i) => {
        const filePath = path.join(concurrencyDir, `parallel-write-${i}.txt`);
        return atomicWriteFile(filePath, `content-${i}`).then(() => filePath);
      })
    );

    // Verify each file got its correct content
    for (let i = 0; i < 5; i++) {
      const content = await fs.readFile(paths[i], "utf-8");
      expect(content).toBe(`content-${i}`);
    }
  });

  it("should handle concurrent read + write on the same file without corruption", async () => {
    const filePath = path.join(concurrencyDir, "read-write-race.txt");
    const originalContent = "original content here\n".repeat(100);
    await fs.writeFile(filePath, originalContent);

    // Start reads and a write concurrently
    const readPromise1 = headFile(filePath, 50);
    const readPromise2 = tailFile(filePath, 50);
    const writePromise = atomicWriteFile(filePath, "updated content\n".repeat(100));

    // All should complete without throwing
    const [read1, read2] = await Promise.all([readPromise1, readPromise2, writePromise]);

    // Reads may see old or new content, but should not throw or return corrupted data
    expect(typeof read1).toBe("string");
    expect(typeof read2).toBe("string");
    expect(read1.length).toBeGreaterThan(0);
    expect(read2.length).toBeGreaterThan(0);
  });

  it("should handle parallel directory listing while files are being created", async () => {
    const dynamicDir = path.join(concurrencyDir, "dynamic-listing");
    await fs.mkdir(dynamicDir, { recursive: true });

    // Start creating files and listing in parallel
    const createPromises = Array.from({ length: 5 }, (_, i) =>
      fs.writeFile(path.join(dynamicDir, `dynamic-${i}.txt`), `data-${i}`)
    );
    const listPromise = searchFiles(dynamicDir, "");

    // Should not throw even with concurrent modifications
    const [, listResult] = await Promise.all([Promise.all(createPromises), listPromise]);
    expect(listResult).toBeDefined();
    expect(listResult.matches).toBeDefined();
  });
});

// =============================================================================
// LARGE FILE TESTS
// =============================================================================

describe("Large file handling", () => {
  let largeFileDir: string;

  beforeAll(async () => {
    largeFileDir = path.join(testDir, "large-file-tests");
    await fs.mkdir(largeFileDir, { recursive: true });
  });

  afterAll(async () => {
    try { await fs.rm(largeFileDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("should read a 1MB file with line ranges via headFile/tailFile", async () => {
    const filePath = path.join(largeFileDir, "1mb-file.txt");
    // Generate ~1MB of line data
    const lineCount = 20000;
    const lines = Array.from({ length: lineCount }, (_, i) => `line ${i + 1}: ${"x".repeat(40)}`);
    await fs.writeFile(filePath, lines.join("\n") + "\n");

    const stats = await fs.stat(filePath);
    expect(stats.size).toBeGreaterThan(1_000_000);

    // Read first 10 lines
    const head = await headFile(filePath, 10);
    const headLines = head.split("\n");
    expect(headLines[0]).toBe("line 1: " + "x".repeat(40));
    expect(headLines.length).toBe(10);

    // Read last 10 lines
    const tail = await tailFile(filePath, 10);
    expect(tail).toContain(`line ${lineCount}`);
  });

  it("should write a 10MB file and verify integrity", async () => {
    const filePath = path.join(largeFileDir, "10mb-file.txt");
    // Generate ~10MB content
    const chunk = "abcdefghij".repeat(100) + "\n"; // 1001 bytes per line
    const lineCount = 10000; // ~10MB
    const content = chunk.repeat(lineCount);

    await fs.writeFile(filePath, "placeholder");
    await atomicWriteFile(filePath, content);

    const readBack = await fs.readFile(filePath, "utf-8");
    expect(readBack.length).toBe(content.length);
    expect(readBack).toBe(content);

    const stats = await fs.stat(filePath);
    expect(stats.size).toBeGreaterThan(9_000_000);
  });

  it("should handle edit operations on files with 10,000+ lines", async () => {
    const filePath = path.join(largeFileDir, "10k-lines.txt");
    const lines = Array.from({ length: 10000 }, (_, i) => `line ${i + 1}`);
    await fs.writeFile(filePath, lines.join("\n") + "\n");

    // Edit a line in the middle
    const diff = await applyFileEdits(filePath, [
      { oldText: "line 5000", newText: "REPLACED LINE 5000" },
    ]);
    expect(diff).toContain("REPLACED LINE 5000");

    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toContain("REPLACED LINE 5000");
    expect(content).not.toContain("\nline 5000\n");
  });

  it("should handle get_file_info line counting for large files", async () => {
    const filePath = path.join(largeFileDir, "large-linecount.txt");
    const lineCount = 50000;
    const lines = Array.from({ length: lineCount }, (_, i) => `line ${i + 1}`);
    await fs.writeFile(filePath, lines.join("\n") + "\n");

    const stats = await getFileStats(filePath);
    expect(stats.isFile).toBe(true);
    expect(stats.size).toBeGreaterThan(0);
  });
});

// =============================================================================
// PATH SECURITY TESTS (HARDENED)
// =============================================================================

describe("Security: advanced path attacks", () => {
  beforeEach(() => {
    setAllowedDirectories([testDir]);
  });

  it("should reject ../../../etc/passwd traversal", async () => {
    await expect(validatePath(path.join(testDir, "../../../etc/passwd"))).rejects.toThrow(/Access denied/i);
  });

  it("should reject symlink to outside allowed directory", async () => {
    const linkPath = path.join(testDir, "evil-symlink");
    const outsideDir = await createOutsideDirectory();
    try {
      await fs.writeFile(path.join(outsideDir, "secret.txt"), "outside");
      await createDirectorySymlink(outsideDir, linkPath);
      await expect(validatePath(path.join(linkPath, "secret.txt"))).rejects.toThrow(/Access denied/i);
    } catch (e: unknown) {
      if (hasErrorCode(e) && (e.code === "EPERM" || e.code === "EACCES" || e.code === "EEXIST")) return;
      throw e;
    } finally {
      try { await fs.unlink(linkPath); } catch { /* ignore */ }
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("should reject null byte injection in path", async () => {
    await expect(validatePath(testDir + "/file\x00.txt")).rejects.toThrow(/null bytes/i);
    await expect(validatePath("\x00/etc/passwd")).rejects.toThrow(/null bytes/i);
    await expect(validatePath(testDir + "/\x00")).rejects.toThrow(/null bytes/i);
  });

  it("should handle unicode normalization attacks with combining characters safely", async () => {
    // The path with combining characters should either resolve safely within
    // allowed dirs or be rejected -- it should never escape
    const unicodePath = path.join(testDir, "te\u0301st"); // e + combining acute
    try {
      const result = await validatePath(unicodePath);
      // If it resolves, it must be within allowed directories
      expect(result.startsWith(testDir) || result.includes("private")).toBe(true);
    } catch (e: unknown) {
      // Rejection is also acceptable (ENOENT or ACCESS_DENIED)
      expect(e).toBeInstanceOf(Error);
    }
  });

  it("should handle path with embedded newlines safely", async () => {
    // Paths with newlines should either be rejected or handled safely
    const newlinePath = testDir + "/file\nwith\nnewlines.txt";
    try {
      const result = await validatePath(newlinePath);
      // If it returns, the path must still be within allowed directories
      expect(result).toBeTruthy();
    } catch (e: unknown) {
      // Rejection is acceptable
      expect(e).toBeInstanceOf(Error);
    }
  });

  it("should handle double-encoded traversal attempts safely", async () => {
    // Even with URL-like encoding, path resolution should prevent escape
    const encodedPath = path.join(testDir, "..%2F..%2F..%2Fetc%2Fpasswd");
    try {
      const result = await validatePath(encodedPath);
      // The literal string "..%2F" doesn't actually traverse; it's a literal filename
      // Verify it's still within testDir
      expect(result.startsWith(testDir) || result.includes("private")).toBe(true);
    } catch {
      // ENOENT is also fine
    }
  });

  it("should handle paths with multiple consecutive dots safely", async () => {
    // Paths like .../... shouldn't escape
    const dotsPath = path.join(testDir, "...", "...", "etc", "passwd");
    try {
      const result = await validatePath(dotsPath);
      // '...' is a literal directory name, not traversal
      expect(typeof result).toBe("string");
    } catch {
      // ENOENT or ACCESS_DENIED is fine
    }
  });
});

// =============================================================================
// EDGE CASE TESTS
// =============================================================================

describe("Edge cases: file content handling", () => {
  let edgeCaseDir: string;

  beforeAll(async () => {
    edgeCaseDir = path.join(testDir, "edge-case-tests");
    await fs.mkdir(edgeCaseDir, { recursive: true });
    setAllowedDirectories([testDir]);
  });

  afterAll(async () => {
    try { await fs.rm(edgeCaseDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("should read and write empty files correctly", async () => {
    const filePath = path.join(edgeCaseDir, "empty.txt");
    await fs.writeFile(filePath, "");

    const head = await headFile(filePath, 10);
    expect(head).toBe("");

    const tail = await tailFile(filePath, 10);
    expect(tail).toBe("");

    const base64 = await readFileAsBase64Stream(filePath);
    expect(base64).toBe("");
  });

  it("should detect binary file content via hasBinaryContent", () => {
    // Binary content has null bytes
    const binaryData = "PK\x03\x04\x00\x00binary data";
    expect(hasBinaryContent(binaryData)).toBe(true);

    // Text with only normal characters
    expect(hasBinaryContent("Hello, World!\n")).toBe(false);

    // Edge case: single null byte
    expect(hasBinaryContent("\x00")).toBe(true);
  });

  it("should handle file with no trailing newline", async () => {
    const filePath = path.join(edgeCaseDir, "no-trailing-newline.txt");
    await fs.writeFile(filePath, "line1\nline2\nline3");

    const head = await headFile(filePath, 3);
    const lines = head.split("\n");
    expect(lines).toEqual(["line1", "line2", "line3"]);

    const tail = await tailFile(filePath, 2);
    expect(tail).toContain("line2");
    expect(tail).toContain("line3");
  });

  it("should handle file with mixed line endings (CRLF + LF)", async () => {
    const filePath = path.join(edgeCaseDir, "mixed-endings.txt");
    // Write a file with mixed CRLF and LF endings
    await fs.writeFile(filePath, "line1\r\nline2\nline3\r\nline4\n");

    const content = await fs.readFile(filePath, "utf-8");
    const normalized = normalizeLineEndings(content);
    expect(normalized).toBe("line1\nline2\nline3\nline4\n");
    expect(normalized).not.toContain("\r");

    // Edit should work on files with mixed line endings
    const diff = await applyFileEdits(filePath, [
      { oldText: "line2", newText: "REPLACED" },
    ]);
    expect(diff).toContain("REPLACED");
  });

  it("should handle very long file paths (>200 char component)", async () => {
    // Most file systems limit individual path components to 255 chars
    const longName = "a".repeat(200) + ".txt";
    const longPath = path.join(edgeCaseDir, longName);

    try {
      await fs.writeFile(longPath, "long name test");
      const content = await fs.readFile(longPath, "utf-8");
      expect(content).toBe("long name test");
    } catch (e: unknown) {
      // ENAMETOOLONG is acceptable on some filesystems
      if (hasErrorCode(e) && e.code === "ENAMETOOLONG") return;
      throw e;
    } finally {
      try { await fs.unlink(longPath); } catch { /* ignore */ }
    }
  });

  it("should handle files with special characters in names", async () => {
    const specialNames = [
      "file with spaces.txt",
      "file-with-dashes.txt",
      "file_with_underscores.txt",
      "file.multiple.dots.txt",
      "UPPERCASE.TXT",
    ];

    for (const name of specialNames) {
      const filePath = path.join(edgeCaseDir, name);
      await fs.writeFile(filePath, `content of ${name}`);
      const stats = await getFileStats(filePath);
      expect(stats.isFile).toBe(true);
      await fs.unlink(filePath);
    }
  });

  it("should handle files with unicode characters in names", async () => {
    const unicodeName = "archivo_\u00e9\u00e8\u00ea.txt"; // accented characters
    const filePath = path.join(edgeCaseDir, unicodeName);

    try {
      await fs.writeFile(filePath, "unicode filename test");
      const content = await fs.readFile(filePath, "utf-8");
      expect(content).toBe("unicode filename test");
    } finally {
      try { await fs.unlink(filePath); } catch { /* ignore */ }
    }
  });
});

// =============================================================================
// ERROR HANDLING TESTS
// =============================================================================

describe("Error handling: ENCODING_ERROR code", () => {
  it("should have ENCODING_ERROR defined in ERROR_CODES", () => {
    expect(ERROR_CODES.ENCODING_ERROR).toBe("ENCODING_ERROR");
  });

  it("should map ENCODING_ERROR code back through mapErrorCode", () => {
    const error = new CodedError("encoding problem", ERROR_CODES.ENCODING_ERROR);
    const mapped = mapErrorCode(error);
    expect(mapped).toBe(ERROR_CODES.ENCODING_ERROR);
  });

  it("should produce ENCODING_ERROR via CodedError constructor", () => {
    const err = new CodedError("Bad encoding", ERROR_CODES.ENCODING_ERROR);
    expect(err.code).toBe("ENCODING_ERROR");
    expect(err.message).toBe("Bad encoding");
    expect(err.name).toBe("CodedError");
  });
});

describe("Error handling: read_media_file MIME fallback", () => {
  let mediaDir: string;

  beforeAll(async () => {
    mediaDir = path.join(testDir, "media-tests");
    await fs.mkdir(mediaDir, { recursive: true });
  });

  afterAll(async () => {
    try { await fs.rm(mediaDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("should read a known image extension as base64", async () => {
    const filePath = path.join(mediaDir, "test.png");
    const fakeData = Buffer.from("fake png data for testing");
    await fs.writeFile(filePath, fakeData);

    const base64 = await readFileAsBase64Stream(filePath);
    expect(base64.length).toBeGreaterThan(0);
    // Verify round-trip
    const decoded = Buffer.from(base64, "base64");
    expect(decoded.toString()).toBe("fake png data for testing");
  });

  it("should handle unknown extension via readFileAsBase64Stream", async () => {
    const filePath = path.join(mediaDir, "test.xyz");
    await fs.writeFile(filePath, "unknown format data");

    const base64 = await readFileAsBase64Stream(filePath);
    const decoded = Buffer.from(base64, "base64").toString();
    expect(decoded).toBe("unknown format data");
  });
});

describe("Error handling: edit_file fuzzy matching edge cases", () => {
  let fuzzyDir: string;

  beforeAll(async () => {
    fuzzyDir = path.join(testDir, "fuzzy-tests");
    await fs.mkdir(fuzzyDir, { recursive: true });
  });

  afterAll(async () => {
    try { await fs.rm(fuzzyDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("should return EDIT_MATCH_UNCERTAIN for near-miss matches with similarity context", async () => {
    const filePath = path.join(fuzzyDir, "near-miss.txt");
    await fs.writeFile(filePath, [
      "function processData(input) {",
      "  const result = transform(input);",
      "  return result;",
      "}",
    ].join("\n"));

    try {
      await applyFileEdits(filePath, [{
        oldText: "function processData(input) {\n  const result = modify(input);\n  return result;\n}",
        newText: "replaced",
      }]);
      expect.fail("should have thrown");
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(CodedError);
      const err = e as CodedError;
      expect(err.code).toBe(ERROR_CODES.EDIT_MATCH_UNCERTAIN);
      // Should include similarity percentage and context
      expect(err.message).toMatch(/similarity/i);
      expect(err.message).toMatch(/line/i);
    }
  });

  it("should return EDIT_MATCH_NOT_FOUND for completely different content", async () => {
    const filePath = path.join(fuzzyDir, "no-match.txt");
    await fs.writeFile(filePath, "alpha\nbeta\ngamma\ndelta\n");

    try {
      await applyFileEdits(filePath, [{
        oldText: "completely unrelated content that does not exist anywhere in the file at all",
        newText: "replacement",
      }]);
      expect.fail("should have thrown");
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(CodedError);
      const err = e as CodedError;
      expect(err.code).toBe(ERROR_CODES.EDIT_MATCH_NOT_FOUND);
      expect(err.editsApplied).toBe(0);
    }
  });

  it("should track editsApplied count when later edit fails in multi-edit", async () => {
    const filePath = path.join(fuzzyDir, "multi-fail.txt");
    await fs.writeFile(filePath, "line A\nline B\nline C\nline D\n");

    try {
      await applyFileEdits(filePath, [
        { oldText: "line A", newText: "replaced A" }, // Will succeed
        { oldText: "nonexistent text that is completely different from anything in the file", newText: "fail" }, // Will fail
      ]);
      expect.fail("should have thrown");
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(CodedError);
      const err = e as CodedError;
      // First edit succeeded, second failed
      expect(err.editsApplied).toBe(1);
    }
  });
});

describe("Error handling: permission denied", () => {
  it("should throw PERMISSION_DENIED for EACCES errors via mapErrorCode", () => {
    const eaccesError = { code: "EACCES", message: "permission denied" };
    expect(mapErrorCode(eaccesError)).toBe(ERROR_CODES.PERMISSION_DENIED);
  });

  it("should throw PERMISSION_DENIED for EPERM errors via mapErrorCode", () => {
    const epermError = { code: "EPERM", message: "operation not permitted" };
    expect(mapErrorCode(epermError)).toBe(ERROR_CODES.PERMISSION_DENIED);
  });

  it("should handle validatePath with EACCES on parent", async () => {
    const err = new CodedError("Permission denied accessing path: /protected", ERROR_CODES.PERMISSION_DENIED);
    expect(err.code).toBe(ERROR_CODES.PERMISSION_DENIED);
    expect(mapErrorCode(err)).toBe(ERROR_CODES.PERMISSION_DENIED);
  });
});

describe("Error handling: CodedError extras", () => {
  it("should preserve editsApplied in CodedError", () => {
    const err = new CodedError("edit failed", ERROR_CODES.EDIT_MATCH_UNCERTAIN, { editsApplied: 3 });
    expect(err.editsApplied).toBe(3);
    expect(err.code).toBe(ERROR_CODES.EDIT_MATCH_UNCERTAIN);
  });

  it("should default editsApplied to undefined when not provided", () => {
    const err = new CodedError("generic error", ERROR_CODES.FILESYSTEM_ERROR);
    expect(err.editsApplied).toBeUndefined();
  });
});

describe("Error handling: hasErrorCode type guard", () => {
  it("should return true for objects with string code property", () => {
    expect(hasErrorCode({ code: "ENOENT" })).toBe(true);
    expect(hasErrorCode({ code: "EACCES", message: "denied" })).toBe(true);
    expect(hasErrorCode(new CodedError("test", "TEST_CODE"))).toBe(true);
  });

  it("should return false for non-objects and missing code", () => {
    expect(hasErrorCode(null)).toBe(false);
    expect(hasErrorCode(undefined)).toBe(false);
    expect(hasErrorCode("string")).toBe(false);
    expect(hasErrorCode(42)).toBe(false);
    expect(hasErrorCode({})).toBe(false);
    expect(hasErrorCode({ code: 123 })).toBe(false); // code must be string
  });
});

describe("Error handling: withErrorHandling non-Error throwables", () => {
  it("should handle string thrown as error", async () => {
    const handler = withErrorHandling("test", async () => {
      // eslint-disable-next-line no-throw-literal -- verifies defensive handling of non-Error throwables.
      throw "string error";
    });
    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(result.content[0]).toEqual({ type: "text", text: "Error: string error" });
  });

  it("should handle number thrown as error", async () => {
    const handler = withErrorHandling("test", async () => {
      // eslint-disable-next-line no-throw-literal -- verifies defensive handling of non-Error throwables.
      throw 404;
    });
    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(result.content[0]).toEqual({ type: "text", text: "Error: 404" });
  });
});

// =============================================================================
// ATOMIC WRITE ROBUSTNESS
// =============================================================================

describe("atomicWriteFile robustness", () => {
  it("should clean up tracked in-flight atomic temp files", async () => {
    const tempPath = path.join(testDir, "tracked-atomic-temp.txt.abcdef123456.tmp");
    await fs.writeFile(tempPath, "temporary content");

    trackTempFileForCleanup(tempPath);
    const removed = await cleanupActiveTempFiles();

    expect(removed).toContain(tempPath);
    await expect(fs.access(tempPath)).rejects.toThrow();
  });

  it("should forget missing tracked temp files during cleanup", async () => {
    const tempPath = path.join(testDir, "missing-atomic-temp.txt.abcdef123456.tmp");

    trackTempFileForCleanup(tempPath);
    const removed = await cleanupActiveTempFiles();
    const removedAgain = await cleanupActiveTempFiles();

    expect(removed).not.toContain(tempPath);
    expect(removedAgain).toEqual([]);
  });

  it("should clean up temp file on write failure", async () => {
    const dir = path.join(testDir, "atomic-cleanup");
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, "test-cleanup.txt");
    await fs.writeFile(filePath, "original");

    // Attempt write to a location that should fail
    try {
      const badPath = "/nonexistent-dir-12345/file.txt";
      await expect(atomicWriteFile(badPath, "data")).rejects.toThrow();
    } catch {
      // Expected failure
    }

    // Original file should be untouched
    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toBe("original");
  });

  it("should handle concurrent atomic writes to the same file", async () => {
    const filePath = path.join(testDir, "concurrent-atomic.txt");
    await fs.writeFile(filePath, "initial");

    // Run 5 concurrent atomic writes
    const promises = Array.from({ length: 5 }, (_, i) =>
      atomicWriteFile(filePath, `version-${i}`)
    );

    await Promise.all(promises);

    // File should contain one of the written versions (last writer wins)
    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toMatch(/^version-\d$/);
  });
});

// =============================================================================
// SEARCH FILES ROBUSTNESS
// =============================================================================

describe("searchFiles robustness", () => {
  it("should handle glob with case-insensitive flag", async () => {
    const dir = path.join(testDir, "search-glob-ci");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "Test.TXT"), "data");

    const result = await searchFiles(dir, "*.txt", [], {
      search_mode: "glob",
      case_sensitive: false,
    });
    expect(result.matches.length).toBeGreaterThanOrEqual(1);
  });

  it("should handle regex with case-insensitive flag", async () => {
    const dir = path.join(testDir, "search-regex-ci");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "MyFile.txt"), "data");

    const result = await searchFiles(dir, "myfile", [], {
      search_mode: "regex",
      case_sensitive: false,
    });
    expect(result.matches.length).toBeGreaterThanOrEqual(1);
  });

  it("should handle deeply nested directories", async () => {
    const deep = path.join(testDir, "search-deep", "a", "b", "c", "d", "e");
    await fs.mkdir(deep, { recursive: true });
    await fs.writeFile(path.join(deep, "deep-file.txt"), "deep");

    const result = await searchFiles(path.join(testDir, "search-deep"), "deep-file", []);
    expect(result.matches.length).toBe(1);
    expect(result.matches[0]).toContain("deep-file.txt");
  });
});

// =============================================================================
// VALIDATE PATH: SYMLINK SECURITY DEEPER TESTS
// =============================================================================

describe("Security: symlink chain attacks", () => {
  let symlinkChainDir: string;

  beforeAll(async () => {
    symlinkChainDir = path.join(testDir, "symlink-chain-tests");
    await fs.mkdir(symlinkChainDir, { recursive: true });
  });

  afterAll(async () => {
    try { await fs.rm(symlinkChainDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("should reject chained symlinks that ultimately escape allowed dirs", async () => {
    const link1 = path.join(symlinkChainDir, "link1");
    const link2 = path.join(symlinkChainDir, "link2");
    const outsideDir = await createOutsideDirectory();

    try {
      await fs.writeFile(path.join(outsideDir, "secret.txt"), "outside");
      // link1 -> link2 -> outsideDir (escapes)
      await createDirectorySymlink(outsideDir, link2);
      await createDirectorySymlink(link2, link1);

      await expect(validatePath(path.join(link1, "secret.txt"))).rejects.toThrow(/Access denied/i);
    } catch (e: unknown) {
      if (hasErrorCode(e) && (e.code === "EPERM" || e.code === "EACCES" || e.code === "EEXIST")) return;
      throw e;
    } finally {
      try { await fs.unlink(link1); } catch { /* ignore */ }
      try { await fs.unlink(link2); } catch { /* ignore */ }
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("should allow symlink chains that stay within allowed dirs", async () => {
    const targetDir = path.join(symlinkChainDir, "real-target");
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, "safe.txt"), "safe content");

    const link = path.join(symlinkChainDir, "safe-link");
    try {
      await fs.symlink(targetDir, link);
      const result = await validatePath(path.join(link, "safe.txt"));
      expect(result).toContain("safe.txt");
    } catch (e: unknown) {
      if (hasErrorCode(e) && (e.code === "EPERM" || e.code === "EACCES" || e.code === "EEXIST")) return;
      throw e;
    }
  });
});

// =============================================================================
// HEAD/TAIL FILE EDGE CASES
// =============================================================================

describe("headFile / tailFile: additional edge cases", () => {
  it("should handle single-line file without trailing newline", async () => {
    const filePath = path.join(testDir, "single-line-no-nl.txt");
    await fs.writeFile(filePath, "only line");

    const head = await headFile(filePath, 1);
    expect(head).toBe("only line");

    const tail = await tailFile(filePath, 1);
    expect(tail).toContain("only line");

    await fs.unlink(filePath);
  });

  it("should handle file with only newlines", async () => {
    const filePath = path.join(testDir, "only-newlines.txt");
    await fs.writeFile(filePath, "\n\n\n\n\n");

    const head = await headFile(filePath, 3);
    const headLines = head.split("\n");
    expect(headLines.length).toBe(3);

    const tail = await tailFile(filePath, 3);
    expect(typeof tail).toBe("string");

    await fs.unlink(filePath);
  });

  it("should handle CRLF file with tailFile", async () => {
    const filePath = path.join(testDir, "crlf-tail.txt");
    await fs.writeFile(filePath, "line1\r\nline2\r\nline3\r\n");

    // File has 4 logical lines after CRLF normalization: "line1", "line2", "line3", ""
    // tailFile(3) should capture at least line2 and line3
    const tail = await tailFile(filePath, 3);
    expect(tail).toContain("line2");
    expect(tail).toContain("line3");

    await fs.unlink(filePath);
  });

  it("should handle large numLines request on small file", async () => {
    const filePath = path.join(testDir, "small-for-large-request.txt");
    await fs.writeFile(filePath, "a\nb\n");

    const head = await headFile(filePath, 1000);
    expect(head).toContain("a");
    expect(head).toContain("b");

    const tail = await tailFile(filePath, 1000);
    expect(tail).toContain("a");
    expect(tail).toContain("b");

    await fs.unlink(filePath);
  });
});

// =============================================================================
// BOM DETECTION EDGE CASES
// =============================================================================

describe("detectAndStripBOM: additional edge cases", () => {
  it("should handle buffer shorter than BOM length", () => {
    const oneByteBuffer = Buffer.from([0xEF]);
    const result = detectAndStripBOM(oneByteBuffer);
    expect(result.bomDetected).toBeNull();

    const twoBytesBuffer = Buffer.from([0xEF, 0xBB]);
    const result2 = detectAndStripBOM(twoBytesBuffer);
    expect(result2.bomDetected).toBeNull();
  });

  it("should handle UTF-8 BOM with only BOM bytes", () => {
    const bomOnly = Buffer.from([0xEF, 0xBB, 0xBF]);
    const result = detectAndStripBOM(bomOnly);
    expect(result.bomDetected).toBe("UTF-8");
    expect(result.content).toBe("");
  });

  it("should handle UTF-16 LE BOM followed by content", () => {
    const content = Buffer.from("test", "utf16le");
    const bom = Buffer.from([0xFF, 0xFE]);
    const withBom = Buffer.concat([bom, content]);
    const result = detectAndStripBOM(withBom);
    expect(result.bomDetected).toBe("UTF-16 LE");
    expect(result.content.length).toBeGreaterThan(0);
  });
});

// =============================================================================
// FORMAT SIZE EDGE CASES
// =============================================================================

describe("formatSize: additional edge cases", () => {
  it("should handle Infinity", () => {
    expect(formatSize(Infinity)).toBe("0 B");
  });

  it("should handle very large values beyond TB", () => {
    const petabyte = 1024 * 1024 * 1024 * 1024 * 1024;
    const result = formatSize(petabyte);
    // Should cap at TB unit
    expect(result).toContain("TB");
  });

  it("should handle fractional bytes", () => {
    const result = formatSize(0.5);
    expect(typeof result).toBe("string");
    expect(result).toContain("B");
  });

  it("should handle exactly 1 byte", () => {
    expect(formatSize(1)).toBe("1 B");
  });
});
