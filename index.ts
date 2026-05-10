#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  RootsListChangedNotificationSchema,
  type Root,
} from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "url";
import fs from "fs/promises";
import path from "path";
import { createHash } from "crypto";
import { z } from "zod";
import { minimatch } from "minimatch";

import { ERROR_CODES, SUPPORTED_ENCODINGS } from "./constants.js";
import { normalizePath, expandHome, isPathWithinDirectory } from "./path-utils.js";
import {
  getAllowedDirectories,
  getAllowedRoots,
  setAllowedDirectories,
  setAllowedRoots,
  type AllowedRoot,
  resolveRelativePathAgainstAllowedDirectories,
  validatePath,
  validateEncoding,
  detectAndStripBOM,
  hasBinaryContent,
  getFileStats,
  searchFiles,
  applyFileEdits,
  createUnifiedDiff,
  normalizeLineEndings,
  overwriteFileWithinRootPolicy,
  formatSize,
  tailFile,
  headFile,
  readFileAsBase64Stream,
  withErrorHandling,
  CodedError,
  hasErrorCode,
  mapErrorCode,
  DEFAULT_MAX_DIR_ENTRIES,
  cleanupActiveTempFiles,
  type FileEdit,
} from "./lib.js";

// --- Schema Definitions ---
const EncodingEnum = z
  .enum(SUPPORTED_ENCODINGS)
  .default("utf-8")
  .optional()
  .describe(
    `File encoding (default: 'utf-8'). Supported: ${SUPPORTED_ENCODINGS.join(", ")}`
  );

const OutputFormatEnum = z
  .enum(["text", "structured", "both"])
  .default("text")
  .optional()
  .describe("Response rendering preference. Defaults to text while still returning structuredContent.");

const FlexibleTextOutputSchema = z.object({ content: z.string() }).catchall(z.unknown());

const ReadSearchModeEnum = z
  .enum(["substring", "regex"])
  .default("substring")
  .optional();

type OutputFormat = "text" | "structured" | "both";

interface NumberedLine {
  lineNumber: number;
  text: string;
}

interface ContentSearchMatch {
  type: "content";
  path: string;
  relativePath: string;
  lineNumber: number;
  column: number;
  text: string;
  before?: NumberedLine[];
  after?: NumberedLine[];
}

interface ContentSearchResult {
  matches: ContentSearchMatch[];
  totalMatches: number;
  truncated: boolean;
  entriesVisited: number;
  entryLimitReached: boolean;
  skippedFiles: Array<{ path: string; reason: string; errorCode?: string }>;
}

function findOwningDirectoryRoot(validPath: string): string | null {
  const normalizedPath = normalizePath(validPath);
  const matchingRoots = getAllowedRoots()
    .filter((root) => root.kind === "directory")
    .map((root) => normalizePath(root.path))
    .filter((rootPath) => isPathWithinDirectory(normalizedPath, rootPath, { caseSensitive: true }))
    .sort((a, b) => b.length - a.length);
  return matchingRoots[0] ?? null;
}

function renderToolResponse(
  text: string,
  structuredContent: Record<string, unknown>,
  outputFormat: OutputFormat = "text",
  result?: Record<string, unknown>
) {
  const renderedText = outputFormat === "structured"
    ? JSON.stringify(structuredContent, null, 2)
    : text;
  return {
    content: [{ type: "text" as const, text: renderedText }],
    structuredContent,
    ...(result && Object.keys(result).length > 0 ? { result } : {}),
  };
}

function normalizeTextLines(content: string): string[] {
  const lines = normalizeLineEndings(content).split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function lineEntries(lines: string[], startLine = 1): NumberedLine[] {
  return lines.map((text, index) => ({ lineNumber: startLine + index, text }));
}

function renderLines(lines: NumberedLine[], showLineNumbers = false): string {
  return lines
    .map((line) => showLineNumbers ? `${line.lineNumber} | ${line.text}` : line.text)
    .join("\n");
}

function buildLineMatcher(
  pattern: string,
  searchMode: "substring" | "regex" = "substring",
  caseSensitive = searchMode === "regex"
): (line: string) => number | null {
  if (searchMode === "regex") {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, caseSensitive ? "" : "i");
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CodedError(`Invalid regex pattern "${pattern}": ${message}`, ERROR_CODES.INVALID_ARGS);
    }
    return (line: string) => {
      const match = regex.exec(line);
      return match?.index ?? null;
    };
  }

  const needle = caseSensitive ? pattern : pattern.toLowerCase();
  return (line: string) => {
    const haystack = caseSensitive ? line : line.toLowerCase();
    const index = haystack.indexOf(needle);
    return index >= 0 ? index : null;
  };
}

async function readFileText(validPath: string, encoding: BufferEncoding) {
  const contentBuffer = await fs.readFile(validPath);
  const bomResult = detectAndStripBOM(contentBuffer);
  const content = bomResult.bomDetected ? bomResult.content : contentBuffer.toString(encoding);
  return { content, bomDetected: bomResult.bomDetected, byteLength: contentBuffer.byteLength };
}

async function sha256File(filePath: string): Promise<string> {
  const content = await fs.readFile(filePath);
  return createHash("sha256").update(content).digest("hex");
}

function normalizeHash(hash: string): string {
  return hash.trim().toLowerCase();
}

async function assertExpectedFileState(
  validPath: string,
  expectedHash?: string,
  expectedModified?: string
): Promise<void> {
  if (expectedHash !== undefined) {
    const actualHash = await sha256File(validPath);
    if (normalizeHash(actualHash) !== normalizeHash(expectedHash)) {
      throw new CodedError(
        `File hash mismatch for ${validPath}. Expected ${expectedHash}, actual ${actualHash}.`,
        ERROR_CODES.INVALID_ARGS
      );
    }
  }
  if (expectedModified !== undefined) {
    const stats = await fs.stat(validPath);
    const actualModified = stats.mtime.toISOString();
    if (actualModified !== expectedModified) {
      throw new CodedError(
        `File modified time mismatch for ${validPath}. Expected ${expectedModified}, actual ${actualModified}.`,
        ERROR_CODES.INVALID_ARGS
      );
    }
  }
}

function mimeTypeForPath(filePath: string): string | undefined {
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap: Record<string, string> = {
    ".txt": "text/plain", ".md": "text/markdown", ".html": "text/html", ".htm": "text/html",
    ".css": "text/css", ".csv": "text/csv", ".xml": "text/xml", ".json": "application/json",
    ".js": "application/javascript", ".mjs": "application/javascript", ".ts": "text/typescript",
    ".tsx": "text/typescript", ".jsx": "application/javascript",
    ".py": "text/x-python", ".rb": "text/x-ruby", ".go": "text/x-go", ".rs": "text/x-rust",
    ".java": "text/x-java", ".c": "text/x-c", ".cpp": "text/x-c++", ".h": "text/x-c",
    ".sh": "text/x-shellscript", ".bash": "text/x-shellscript", ".zsh": "text/x-shellscript",
    ".yaml": "text/yaml", ".yml": "text/yaml", ".toml": "text/toml", ".ini": "text/plain",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml", ".ico": "image/x-icon",
    ".tiff": "image/tiff", ".pdf": "application/pdf", ".zip": "application/zip",
    ".gz": "application/gzip", ".tar": "application/x-tar",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
    ".mp4": "video/mp4", ".webm": "video/webm", ".avi": "video/x-msvideo",
  };
  return mimeMap[ext];
}

async function countFileLines(validPath: string, size: number): Promise<number | string> {
  const MAX_LINE_COUNT_SIZE = 50 * 1024 * 1024;
  if (size > MAX_LINE_COUNT_SIZE) return "(file too large to count)";

  const fileHandle = await fs.open(validPath, "r");
  try {
    let lineCount = 1;
    const buf = Buffer.alloc(65536);
    let readResult;
    let pos = 0;
    while ((readResult = await fileHandle.read({ buffer: buf, offset: 0, length: buf.length, position: pos })).bytesRead > 0) {
      for (let i = 0; i < readResult.bytesRead; i++) {
        if (buf[i] === 0x0A) lineCount++;
      }
      pos += readResult.bytesRead;
    }
    return lineCount;
  } finally {
    await fileHandle.close();
  }
}

async function collectContentSearchMatches(
  rootPath: string,
  pattern: string,
  excludePatterns: string[],
  options: {
    searchMode: "substring" | "regex";
    caseSensitive?: boolean;
    maxResults: number;
    includeContext: boolean;
    before: number;
    after: number;
    maxFileBytes: number;
    maxMatchesPerFile: number;
    binaryPolicy: "skip" | "include_warning" | "include";
  }
): Promise<ContentSearchResult> {
  const matcher = buildLineMatcher(pattern, options.searchMode, options.caseSensitive ?? (options.searchMode === "regex"));
  const matches: ContentSearchMatch[] = [];
  const skippedFiles: Array<{ path: string; reason: string; errorCode?: string }> = [];
  let totalMatches = 0;
  let entriesVisited = 0;
  let entryLimitReached = false;

  async function processFile(filePath: string, relativePath: string): Promise<void> {
    let stats;
    try {
      const validFilePath = await validatePath(filePath);
      stats = await fs.stat(validFilePath);
      if (stats.size > options.maxFileBytes) {
        skippedFiles.push({ path: filePath, reason: `file exceeds max_file_bytes (${options.maxFileBytes})` });
        return;
      }
      const buffer = await fs.readFile(validFilePath);
      const text = buffer.toString("utf-8");
      if (hasBinaryContent(text) && options.binaryPolicy === "skip") {
        skippedFiles.push({ path: filePath, reason: "binary content detected", errorCode: "BINARY_CONTENT_DETECTED" });
        return;
      }

      const lines = normalizeTextLines(text);
      let fileMatchCount = 0;
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const column = matcher(lines[lineIndex]);
        if (column === null) continue;
        totalMatches++;
        fileMatchCount++;
        if (matches.length < options.maxResults && fileMatchCount <= options.maxMatchesPerFile) {
          const lineNumber = lineIndex + 1;
          const beforeLines = options.includeContext && options.before > 0
            ? lineEntries(lines.slice(Math.max(0, lineIndex - options.before), lineIndex), Math.max(1, lineNumber - options.before))
            : undefined;
          const afterLines = options.includeContext && options.after > 0
            ? lineEntries(lines.slice(lineIndex + 1, lineIndex + 1 + options.after), lineNumber + 1)
            : undefined;
          matches.push({
            type: "content",
            path: filePath,
            relativePath,
            lineNumber,
            column: column + 1,
            text: lines[lineIndex],
            ...(beforeLines && beforeLines.length > 0 ? { before: beforeLines } : {}),
            ...(afterLines && afterLines.length > 0 ? { after: afterLines } : {}),
          });
        }
      }
      if (fileMatchCount > options.maxMatchesPerFile) {
        skippedFiles.push({ path: filePath, reason: `file matches truncated at max_matches_per_file (${options.maxMatchesPerFile})` });
      }
      if (hasBinaryContent(text) && options.binaryPolicy === "include_warning") {
        skippedFiles.push({ path: filePath, reason: "binary content detected but included", errorCode: "BINARY_CONTENT_DETECTED" });
      }
    } catch (error: unknown) {
      const code = hasErrorCode(error) && Object.values(ERROR_CODES).includes(error.code) ? error.code : ERROR_CODES.FILESYSTEM_ERROR;
      skippedFiles.push({ path: filePath, reason: error instanceof Error ? error.message : String(error), errorCode: code });
    }
  }

  async function visit(currentPath: string): Promise<void> {
    if (entryLimitReached) return;
    entriesVisited++;
    if (entriesVisited >= DEFAULT_MAX_DIR_ENTRIES) {
      entryLimitReached = true;
      return;
    }

    let validCurrentPath: string;
    try {
      validCurrentPath = await validatePath(currentPath);
    } catch (error: unknown) {
      const code = hasErrorCode(error) && Object.values(ERROR_CODES).includes(error.code) ? error.code : ERROR_CODES.FILESYSTEM_ERROR;
      skippedFiles.push({ path: currentPath, reason: error instanceof Error ? error.message : String(error), errorCode: code });
      return;
    }

    const stats = await fs.stat(validCurrentPath);
    const relativePath = path.relative(rootPath, validCurrentPath);
    const relativeForMatch = relativePath || path.basename(validCurrentPath);
    if (relativePath && excludePatterns.some((excludePattern) =>
      minimatch(relativePath, excludePattern, { dot: true, matchBase: true })
    )) {
      return;
    }

    if (stats.isDirectory()) {
      let entries;
      try {
        entries = await fs.readdir(validCurrentPath, { withFileTypes: true });
      } catch (error: unknown) {
        const code = hasErrorCode(error) && Object.values(ERROR_CODES).includes(error.code) ? error.code : ERROR_CODES.FILESYSTEM_ERROR;
        skippedFiles.push({ path: validCurrentPath, reason: error instanceof Error ? error.message : String(error), errorCode: code });
        return;
      }
      for (const entry of entries) {
        await visit(path.join(validCurrentPath, entry.name));
        if (entryLimitReached) return;
      }
      return;
    }

    if (stats.isFile()) {
      await processFile(validCurrentPath, relativeForMatch);
    }
  }

  await visit(rootPath);
  return {
    matches,
    totalMatches,
    truncated: totalMatches > matches.length,
    entriesVisited,
    entryLimitReached,
    skippedFiles,
  };
}

function renderContentMatches(matches: ContentSearchMatch[], showLineNumbers: boolean): string {
  return matches
    .map((match) => {
      const displayPath = match.relativePath || path.basename(match.path);
      return showLineNumbers
        ? `${displayPath}:${match.lineNumber} | ${match.text}`
        : `${displayPath}:${match.lineNumber}: ${match.text}`;
    })
    .join("\n");
}

async function getFileInfoRecord(
  requestedPath: string,
  options: {
    resolve: boolean;
    explainAccess: boolean;
    includeLineCount: boolean;
    includeMime: boolean;
    includeSymlink: boolean;
  }
): Promise<Record<string, unknown>> {
  const validPath = await validatePath(requestedPath);
  const info = await getFileStats(validPath);
  const resultData: Record<string, unknown> = {
    path: requestedPath,
    size: info.size,
    created: info.created.toISOString(),
    modified: info.modified.toISOString(),
    accessed: info.accessed.toISOString(),
    isDirectory: info.isDirectory,
    isFile: info.isFile,
    permissions: info.permissions,
  };

  if (options.resolve) resultData.resolvedPath = validPath;
  if (options.explainAccess) {
    resultData.allowed = true;
    resultData.allowedRoots = getAllowedDirectories();
  }

  const expandedInfoPath = expandHome(requestedPath);
  const requestedInfoPath = path.isAbsolute(expandedInfoPath)
    ? path.resolve(expandedInfoPath)
    : resolveRelativePathAgainstAllowedDirectories(expandedInfoPath);

  if (options.includeSymlink) {
    try {
      const lstat = await fs.lstat(requestedInfoPath);
      if (lstat.isSymbolicLink()) {
        resultData.isSymlink = true;
        resultData.resolvedSymlinkTarget = validPath;
        try { resultData.symlinkTarget = await fs.readlink(requestedInfoPath); } catch { resultData.symlinkTarget = "(unresolvable)"; }
      }
    } catch {
      // Symlink metadata is best effort; validatePath/stat already proved access.
    }
  }

  if (info.isFile) {
    if (options.includeMime) {
      const mimeType = mimeTypeForPath(validPath);
      if (mimeType) resultData.mimeType = mimeType;
    }
    if (options.includeLineCount) {
      try { resultData.lineCount = await countFileLines(validPath, info.size); } catch { /* skip */ }
    }
  }

  return resultData;
}

function formatInfoText(record: Record<string, unknown>): string {
  return Object.entries(record).map(([key, value]) => `${key}: ${String(value)}`).join("\n");
}

const ReadFileArgsSchema = z.object({
  path: z.string(),
  mode: z.enum(["full", "range", "head", "tail", "around", "matches"]).optional()
    .describe("Read mode. If omitted, inferred from start_line/end_line/head/tail."),
  start_line: z.number().int().positive().optional()
    .describe("The starting line number to read from (1-based)."),
  end_line: z.number().int().positive().optional()
    .describe("The ending line number to read to (1-based, inclusive)."),
  head: z.number().int().positive().optional()
    .describe("If provided, returns only the first N lines. Mutually exclusive with start_line/end_line and tail."),
  tail: z.number().int().positive().optional()
    .describe("If provided, returns only the last N lines. Mutually exclusive with start_line/end_line and head."),
  line: z.number().int().positive().optional()
    .describe("Center line for mode='around'."),
  before: z.number().int().min(0).optional().default(0)
    .describe("Context lines before mode='around' or mode='matches'."),
  after: z.number().int().min(0).optional().default(0)
    .describe("Context lines after mode='around' or mode='matches'."),
  pattern: z.string().optional()
    .describe("Pattern for mode='matches'."),
  search_mode: ReadSearchModeEnum
    .describe("Pattern mode for mode='matches'."),
  case_sensitive: z.boolean().optional()
    .describe("Case-sensitive matching for mode='matches'. Default: false for substring, true for regex."),
  max_matches: z.number().int().positive().optional().default(1000)
    .describe("Maximum matches returned for mode='matches'."),
  max_bytes: z.number().int().positive().optional()
    .describe("Maximum bytes to return for full reads; content is truncated when exceeded."),
  max_lines: z.number().int().positive().optional()
    .describe("Maximum lines to return after the selected read mode is applied."),
  show_line_numbers: z.boolean().optional().default(false)
    .describe("Prefix returned text lines with 1-based line numbers and include structured line metadata."),
  output_format: OutputFormatEnum,
  encoding: EncodingEnum,
});

const ReadMultipleFilesArgsSchema = z.object({
  paths: z.array(z.string()),
  encoding: EncodingEnum,
  output_format: OutputFormatEnum,
});

const WriteFileArgsSchema = z.object({
  path: z.string(),
  content: z.string(),
  encoding: EncodingEnum,
  append: z.boolean().optional().default(false)
    .describe("Append to the file instead of overwriting."),
  create_parents: z.boolean().optional().default(false)
    .describe("Create parent directories if they don't exist."),
  overwrite: z.boolean().optional().default(false)
    .describe("Required if append is false and the target file exists."),
  dryRun: z.boolean().optional().default(false)
    .describe("Validate and preview the write without changing the file."),
  expected_hash: z.string().optional()
    .describe("Expected current SHA-256 hash. The write is rejected if it does not match."),
  expected_modified: z.string().optional()
    .describe("Expected current modified timestamp as an ISO string. The write is rejected if it does not match."),
  create_backup: z.boolean().optional().default(false)
    .describe("Create a sibling backup before changing an existing file. Requires a directory root that allows the backup path."),
  return_diff: z.boolean().optional().default(false)
    .describe("Return a git-style diff of the proposed or completed write."),
  output_format: OutputFormatEnum,
});

const EditOperationSchema = z.object({
  oldText: z.string().optional().describe("Text to search for"),
  newText: z.string().describe("Replacement or inserted text"),
  start_line: z.number().int().positive().optional().describe("Start line for inclusive line-range replacement."),
  end_line: z.number().int().positive().optional().describe("End line for inclusive line-range replacement."),
  insert_at_line: z.number().int().positive().optional().describe("Insert before this 1-based line number."),
}).superRefine((edit, ctx) => {
  const hasTextEdit = edit.oldText !== undefined;
  const hasRangeEdit = edit.start_line !== undefined || edit.end_line !== undefined;
  const hasInsertEdit = edit.insert_at_line !== undefined;
  const modes = [hasTextEdit, hasRangeEdit, hasInsertEdit].filter(Boolean).length;
  if (modes !== 1) {
    ctx.addIssue({
      code: "custom",
      message: "Each edit must use exactly one form: oldText/newText, start_line/end_line/newText, or insert_at_line/newText.",
    });
  }
  if (hasRangeEdit) {
    if (edit.start_line === undefined || edit.end_line === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Line-range edits require both start_line and end_line.",
      });
    } else if (edit.start_line > edit.end_line) {
      ctx.addIssue({
        code: "custom",
        message: "start_line cannot be greater than end_line.",
      });
    }
  }
});

const EditFileArgsSchema = z.object({
  path: z.string(),
  edits: z.array(EditOperationSchema),
  encoding: EncodingEnum,
  dryRun: z.boolean().default(false).optional()
    .describe("Preview changes using git-style diff format"),
  expected_hash: z.string().optional()
    .describe("Expected current SHA-256 hash. The edit is rejected if it does not match."),
  show_line_numbers_on_error: z.boolean().optional().default(false)
    .describe("Include numbered file context for no-match edit errors."),
  output_format: OutputFormatEnum,
});

const CreateDirectoryArgsSchema = z.object({ path: z.string() });

const ListDirectoryArgsSchema = z.object({
  path: z.string(),
  recursive: z.boolean().optional().default(false)
    .describe("List directory contents recursively."),
  include_metadata: z.boolean().optional().default(false)
    .describe("Include file metadata (size, modified date) in the output."),
  include_hidden: z.boolean().optional().default(true)
    .describe("Include dotfiles and dot-directories. Defaults to true to preserve existing behavior."),
  include_errors: z.boolean().optional().default(true)
    .describe("Include entries for filesystem/stat errors instead of silently skipping them."),
  maxDepth: z.number().int().positive().optional()
    .describe("Maximum recursive depth. 1 lists only direct children."),
  fields: z.array(z.string()).optional()
    .describe("Optional structured entry fields to return."),
  sortBy: z.enum(["name", "size", "modified"]).optional().default("name")
    .describe("Sort entries by name, size, or modified date."),
  order: z.enum(["asc", "desc"]).optional()
    .describe("Sort order. Default: asc for name, desc for size/modified."),
  output_format: OutputFormatEnum,
});

const ReadTextFileArgsSchema = z.object({
  path: z.string(),
  tail: z.number().int().positive().optional().describe("If provided, returns only the last N lines of the file"),
  head: z.number().int().positive().optional().describe("If provided, returns only the first N lines of the file"),
});

const ReadMediaFileArgsSchema = z.object({ path: z.string() });

const ListDirectoryWithSizesArgsSchema = z.object({
  path: z.string(),
  sortBy: z.enum(["name", "size"]).optional().default("name").describe("Sort entries by name or size"),
});

const DirectoryTreeArgsSchema = z.object({
  path: z.string(),
  excludePatterns: z.array(z.string()).optional().default([]).describe("Glob patterns to exclude from the tree"),
  maxDepth: z.number().int().positive().optional().describe("Maximum recursion depth"),
});

const RenameFileArgsSchema = z.object({ source: z.string(), destination: z.string() });

const SearchFilesArgsSchema = z.object({
  path: z.string(),
  pattern: z.string(),
  excludePatterns: z.array(z.string()).optional().default([]),
  search_mode: z.enum(["substring", "regex", "glob"]).optional().default("substring")
    .describe("Search mode: 'substring' (default), 'regex', or 'glob'."),
  case_sensitive: z.boolean().optional()
    .describe("Case-sensitive matching. Default: false for substring, true for regex/glob."),
  max_results: z.number().int().positive().optional().default(1000)
    .describe("Maximum number of results to return (default: 1000)."),
  match_path: z.boolean().optional().default(false)
    .describe("If true, match against the full relative path instead of just the file/directory name."),
  target: z.enum(["name", "path", "content", "all"]).optional()
    .describe("Search target. Defaults to name, or path when match_path=true."),
  content_pattern: z.string().optional()
    .describe("Optional separate content pattern. Defaults to pattern."),
  include_context: z.boolean().optional().default(false)
    .describe("Include before/after context for content matches."),
  before: z.number().int().min(0).optional().default(0)
    .describe("Context lines before each content match."),
  after: z.number().int().min(0).optional().default(0)
    .describe("Context lines after each content match."),
  show_line_numbers: z.boolean().optional().default(false)
    .describe("Include line numbers in content search text output."),
  max_file_bytes: z.number().int().positive().optional().default(1024 * 1024)
    .describe("Maximum file size to read for content search."),
  max_matches_per_file: z.number().int().positive().optional().default(100)
    .describe("Maximum content matches per file."),
  binary_policy: z.enum(["skip", "include_warning", "include"]).optional().default("skip")
    .describe("How content search handles files containing null bytes."),
  output_format: OutputFormatEnum,
});

const GetFileInfoArgsSchema = z.object({
  path: z.string().optional(),
  paths: z.array(z.string()).optional(),
  resolve: z.boolean().optional().default(false)
    .describe("Include resolved absolute path in structured output."),
  explain_access: z.boolean().optional().default(false)
    .describe("Include allowed-root access details in structured output."),
  include_line_count: z.boolean().optional().default(true)
    .describe("Count file lines when practical."),
  include_mime: z.boolean().optional().default(true)
    .describe("Include MIME type for known file extensions."),
  include_symlink: z.boolean().optional().default(true)
    .describe("Include symlink information when the requested path is a symlink."),
  output_format: OutputFormatEnum,
}).superRefine((args, ctx) => {
  if (args.path === undefined && (args.paths === undefined || args.paths.length === 0)) {
    ctx.addIssue({ code: "custom", message: "Provide path or paths." });
  }
});

// --- Server Setup (exported for testing) ---
export function setupServer(): McpServer {
  const server = new McpServer({ name: "filesystem-ts", version: "2.0.0" });

  // --- Tool Registrations ---
  server.registerTool(
    "read_file",
    {
      title: "Read File",
      description:
        "Read file contents. Supports full, range, head, tail, around-line, and pattern-match modes. " +
        "Use `show_line_numbers` for numbered text and `output_format` for JSON-rendered structured output. Optional `encoding` (default 'utf-8'). " +
        "Returns structured line/match metadata and `result: { lineCount: number }` when available. " +
        "May include warnings such as `END_OUT_OF_BOUNDS`, `CONTENT_TRUNCATED`, or `BINARY_CONTENT_DETECTED`. " +
        "On failure, may return `result.errorCode` ('INVALID_ARGS', 'ACCESS_DENIED', 'PATH_NOT_FOUND', 'FILESYSTEM_ERROR'). " +
        "Only works within allowed roots.",
      inputSchema: ReadFileArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("read_file", async (args: z.infer<typeof ReadFileArgsSchema>) => {
      const {
        path: requestedPath,
        start_line,
        end_line,
        head: headN,
        tail: tailN,
        before = 0,
        after = 0,
        max_matches = 1000,
        show_line_numbers = false,
        output_format = "text",
      } = args;
      const encoding = validateEncoding(args.encoding || "utf-8");

      const hasLineRange = start_line !== undefined || end_line !== undefined;
      const hasHeadTail = headN !== undefined || tailN !== undefined;
      if (hasLineRange && hasHeadTail) {
        throw new CodedError("Cannot use head/tail together with start_line/end_line. Use one group or the other.", ERROR_CODES.INVALID_ARGS);
      }
      if (headN !== undefined && tailN !== undefined) {
        throw new CodedError("Cannot specify both head and tail simultaneously.", ERROR_CODES.INVALID_ARGS);
      }
      if (start_line !== undefined && end_line !== undefined && start_line > end_line) {
        throw new CodedError(`start_line (${start_line}) cannot be greater than end_line (${end_line}).`, ERROR_CODES.INVALID_ARGS);
      }

      let mode = args.mode;
      if (mode === undefined) {
        if (headN !== undefined) mode = "head";
        else if (tailN !== undefined) mode = "tail";
        else if (hasLineRange) mode = "range";
        else mode = "full";
      }
      if ((mode === "head" && headN === undefined) || (mode === "tail" && tailN === undefined)) {
        throw new CodedError(`mode='${mode}' requires the matching '${mode}' line count argument.`, ERROR_CODES.INVALID_ARGS);
      }
      if (mode === "around" && args.line === undefined) {
        throw new CodedError("mode='around' requires line.", ERROR_CODES.INVALID_ARGS);
      }
      if (mode === "matches" && args.pattern === undefined) {
        throw new CodedError("mode='matches' requires pattern.", ERROR_CODES.INVALID_ARGS);
      }

      const validPath = await validatePath(requestedPath);
      const result: Record<string, unknown> = {};
      let text: string;
      let structured: Record<string, unknown>;

      if ((mode === "head" || mode === "tail") && !show_line_numbers && args.max_lines === undefined) {
        text = mode === "head"
          ? await headFile(validPath, headN as number, encoding)
          : await tailFile(validPath, tailN as number, encoding);
        if (hasBinaryContent(text)) {
          result.warningCode = "BINARY_CONTENT_DETECTED";
          result.warningMessage = "File contains null bytes and may be binary. Consider using 'read_media_file' for binary files.";
        }
        structured = { content: text, mode };
        return renderToolResponse(text, structured, output_format, result);
      }

      const readResult = await readFileText(validPath, encoding);
      let content = readResult.content;
      if (readResult.bomDetected) result.bomDetected = readResult.bomDetected;
      if (args.max_bytes !== undefined && readResult.byteLength > args.max_bytes) {
        content = Buffer.from(content, encoding).subarray(0, args.max_bytes).toString(encoding);
        result.warningCode = "CONTENT_TRUNCATED";
        result.warningMessage = `Content truncated at max_bytes (${args.max_bytes}).`;
      }
      if (hasBinaryContent(content)) {
        result.warningCode = "BINARY_CONTENT_DETECTED";
        result.warningMessage = "File contains null bytes and may be binary. Consider using 'read_media_file' for binary files.";
      }

      const allLines = normalizeTextLines(content);
      result.lineCount = mode === "full" ? content.split("\n").length : allLines.length;

      if (mode === "full") {
        let selectedLines = lineEntries(allLines);
        if (args.max_lines !== undefined && selectedLines.length > args.max_lines) {
          selectedLines = selectedLines.slice(0, args.max_lines);
          result.warningCode = "CONTENT_TRUNCATED";
          result.warningMessage = `Content truncated at max_lines (${args.max_lines}).`;
        }
        text = show_line_numbers ? renderLines(selectedLines, true) : content;
        if (show_line_numbers || args.max_lines !== undefined) {
          text = renderLines(selectedLines, show_line_numbers);
        }
        structured = { content: text, mode, lineCount: result.lineCount, lines: selectedLines };
        return renderToolResponse(text, structured, output_format, result);
      }

      if (mode === "range" || mode === "around" || mode === "head" || mode === "tail") {
        let startLine = start_line ?? 1;
        let endLine = end_line ?? allLines.length;
        if (mode === "around") {
          const centerLine = args.line as number;
          startLine = Math.max(1, centerLine - before);
          endLine = Math.min(allLines.length, centerLine + after);
        } else if (mode === "head") {
          startLine = 1;
          endLine = Math.min(allLines.length, headN as number);
        } else if (mode === "tail") {
          endLine = allLines.length;
          startLine = Math.max(1, endLine - (tailN as number) + 1);
        }

        if (startLine > allLines.length && allLines.length > 0) {
          throw new CodedError(`start_line (${startLine}) is greater than the total number of lines (${allLines.length}) in the file.`, ERROR_CODES.INVALID_ARGS);
        }
        if (end_line !== undefined && end_line > allLines.length) {
          result.warningCode = "END_OUT_OF_BOUNDS";
          result.warningMessage = `Warning: end_line (${end_line}) exceeded total lines (${allLines.length}); read until end of file.`;
        }

        let selectedLines = lineEntries(allLines.slice(startLine - 1, endLine), startLine);
        if (args.max_lines !== undefined && selectedLines.length > args.max_lines) {
          selectedLines = selectedLines.slice(0, args.max_lines);
          result.warningCode = "CONTENT_TRUNCATED";
          result.warningMessage = `Content truncated at max_lines (${args.max_lines}).`;
        }
        text = renderLines(selectedLines, show_line_numbers);
        structured = {
          content: text,
          mode,
          startLine,
          endLine: selectedLines.length > 0 ? selectedLines[selectedLines.length - 1].lineNumber : startLine,
          lineCount: result.lineCount,
          lines: selectedLines,
        };
        return renderToolResponse(text, structured, output_format, result);
      }

      const matcher = buildLineMatcher(args.pattern as string, args.search_mode || "substring", args.case_sensitive ?? (args.search_mode === "regex"));
      const matches: Array<NumberedLine & { before?: NumberedLine[]; after?: NumberedLine[]; column: number }> = [];
      let totalMatches = 0;
      for (let index = 0; index < allLines.length; index++) {
        const column = matcher(allLines[index]);
        if (column === null) continue;
        totalMatches++;
        if (matches.length < max_matches) {
          const lineNumber = index + 1;
          matches.push({
            lineNumber,
            text: allLines[index],
            column: column + 1,
            ...(before > 0 ? { before: lineEntries(allLines.slice(Math.max(0, index - before), index), Math.max(1, lineNumber - before)) } : {}),
            ...(after > 0 ? { after: lineEntries(allLines.slice(index + 1, index + 1 + after), lineNumber + 1) } : {}),
          });
        }
      }
      if (totalMatches > matches.length) {
        result.warningCode = "RESULTS_TRUNCATED";
        result.warningMessage = `Matches truncated at max_matches (${max_matches}).`;
        result.totalMatches = totalMatches;
      }
      text = matches.map((match) => renderLines([match], show_line_numbers)).join("\n");
      structured = { content: text, mode, lineCount: result.lineCount, matches };
      return renderToolResponse(text, structured, output_format, result);
    })
  );

  server.registerTool(
    "read_text_file",
    {
      title: "Read Text File",
      description:
        "Read a text file with optional head/tail line limiting. " +
        "If both head and tail are omitted, returns the full file. " +
        "On failure, may return `result.errorCode` ('ACCESS_DENIED', 'PATH_NOT_FOUND', 'FILESYSTEM_ERROR'). " +
        "Only works within allowed roots.",
      inputSchema: ReadTextFileArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("read_text_file", async (args: z.infer<typeof ReadTextFileArgsSchema>) => {
      const { path: filePath, head: headLines, tail: tailLines } = args;
      const validPath = await validatePath(filePath);
      if (headLines !== undefined && tailLines !== undefined) {
        throw new CodedError("Cannot specify both head and tail simultaneously.", ERROR_CODES.INVALID_ARGS);
      }
      let content: string;
      if (headLines !== undefined) {
        content = await headFile(validPath, headLines);
      } else if (tailLines !== undefined) {
        content = await tailFile(validPath, tailLines);
      } else {
        content = (await fs.readFile(validPath)).toString("utf-8");
      }
      return { content: [{ type: "text" as const, text: content }], structuredContent: { content } };
    })
  );

  server.registerTool(
    "read_media_file",
    {
      title: "Read Media File",
      description: "Read an image or audio file. Returns base64 data and MIME type for supported raster/audio media. Unknown or active-content types return metadata only. Only works within allowed roots.",
      inputSchema: ReadMediaFileArgsSchema.shape,
      outputSchema: { mimeType: z.string(), size: z.number() },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("read_media_file", async (args: z.infer<typeof ReadMediaFileArgsSchema>) => {
      const validPath = await validatePath(args.path);
      const extension = path.extname(validPath).toLowerCase();
      const stats = await fs.stat(validPath);
      const mimeTypes: Record<string, string> = {
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
        ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
        ".ico": "image/x-icon", ".tiff": "image/tiff",
        ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
        ".flac": "audio/flac", ".aac": "audio/aac", ".m4a": "audio/mp4",
      };
      const mimeType = mimeTypes[extension] || "application/octet-stream";
      if (mimeType.startsWith("image/")) {
        const data = await readFileAsBase64Stream(validPath);
        return { content: [{ type: "image" as const, data, mimeType }], structuredContent: { mimeType, size: stats.size } };
      } else if (mimeType.startsWith("audio/")) {
        const data = await readFileAsBase64Stream(validPath);
        return { content: [{ type: "audio" as const, data, mimeType }], structuredContent: { mimeType, size: stats.size } };
      }
      // Fallback for unknown types: do not expose arbitrary binary data.
      return { content: [{ type: "text" as const, text: `[base64 data omitted: ${mimeType}, ${stats.size} bytes]` }], structuredContent: { mimeType, size: stats.size } };
    })
  );

  server.registerTool(
    "read_multiple_files",
    {
      title: "Read Multiple Files",
      description: "Read multiple files. Optional `encoding` (default 'utf-8') and `output_format`. Returns text plus structured per-path success/error entries. Only works within allowed roots.",
      inputSchema: ReadMultipleFilesArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("read_multiple_files", async (args: z.infer<typeof ReadMultipleFilesArgsSchema>) => {
      const validatedEncoding = validateEncoding(args.encoding || "utf-8");
      const { paths, output_format = "text" } = args;
      const fileResults = await Promise.all(
        paths.map(async (filePath: string) => {
          try {
            const validPath = await validatePath(filePath);
            const content = await fs.readFile(validPath, { encoding: validatedEncoding });
            return { path: filePath, success: true, content };
          } catch (error: unknown) {
            const code = mapErrorCode(error);
            const message = error instanceof Error ? error.message : String(error);
            return { path: filePath, success: false, errorCode: code, error: message };
          }
        })
      );
      const text = fileResults.map((result) => {
        if (result.success) return `${result.path}:\n${result.content}\n`;
        return `${result.path}: Error (${result.errorCode}) - ${result.error}`;
      }).join("\n---\n");
      return renderToolResponse(text, { content: text, files: fileResults }, output_format);
    })
  );

  server.registerTool(
    "write_file",
    {
      title: "Write File",
      description:
        "Create/append to a file, or overwrite if specified. Optional `encoding` (default 'utf-8'), " +
        "`append: boolean` (default false), `create_parents: boolean` (default false), `overwrite: boolean` (default false), " +
        "`dryRun`, `expected_hash`, `expected_modified`, `create_backup`, `return_diff`. " +
        "If `append` is false and the file exists, an error (`DESTINATION_EXISTS`) is returned unless `overwrite: true` is provided. " +
        "Only works within allowed roots.",
      inputSchema: WriteFileArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true },
    },
    withErrorHandling("write_file", async (args: z.infer<typeof WriteFileArgsSchema>) => {
      const validatedEncoding = validateEncoding(args.encoding || "utf-8");
      const {
        path: writePath,
        content: writeContent,
        append = false,
        create_parents = false,
        overwrite = false,
        dryRun = false,
        expected_hash,
        expected_modified,
        create_backup = false,
        return_diff = false,
        output_format = "text",
      } = args;
      const validPath = await validatePath(writePath);
      if (create_parents) await fs.mkdir(path.dirname(validPath), { recursive: true });
      let fileExists = false;
      try { await fs.access(validPath); fileExists = true; } catch (e: unknown) { if (!hasErrorCode(e) || e.code !== "ENOENT") throw e; }
      if (!append && fileExists && !overwrite) {
        let existingInfo = "";
        try { const stats = await fs.stat(validPath); existingInfo = ` (size: ${stats.size} bytes, modified: ${stats.mtime.toISOString()})`; } catch { /* stats unavailable */ }
        throw new CodedError(`File already exists at ${writePath}${existingInfo}. Set 'overwrite: true' to replace it.`, ERROR_CODES.DESTINATION_EXISTS);
      }

      if (fileExists) {
        await assertExpectedFileState(validPath, expected_hash, expected_modified);
      } else if (expected_hash !== undefined || expected_modified !== undefined) {
        throw new CodedError("Cannot check expected_hash or expected_modified because the target file does not exist.", ERROR_CODES.PATH_NOT_FOUND);
      }

      const existingContent = fileExists ? await fs.readFile(validPath, { encoding: validatedEncoding }) : "";
      const nextContent = append ? `${existingContent}${writeContent}` : writeContent;
      const diff = (dryRun || return_diff)
        ? createUnifiedDiff(existingContent, nextContent, writePath)
        : undefined;
      const backupPath = fileExists && create_backup && !dryRun
        ? `${validPath}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`
        : undefined;

      if (!dryRun) {
        if (backupPath) {
          await validatePath(backupPath);
          await fs.copyFile(validPath, backupPath);
        }
        if (append) {
          await fs.appendFile(validPath, writeContent, { encoding: validatedEncoding });
        } else if (fileExists) {
          await overwriteFileWithinRootPolicy(validPath, writeContent, validatedEncoding);
        } else {
          await fs.writeFile(validPath, writeContent, { encoding: validatedEncoding, flag: "wx" });
        }
      }

      const action = dryRun ? "Dry run" : append ? "Successfully appended to" : "Successfully wrote to";
      const textParts = [`${action} ${writePath}`];
      if (backupPath) textParts.push(`Backup created at ${backupPath}`);
      if (diff) textParts.push(diff);
      const text = textParts.join("\n\n");
      const structured: Record<string, unknown> = {
        content: text,
        path: writePath,
        dryRun,
        append,
        overwritten: fileExists && !append,
        created: !fileExists,
        ...(backupPath ? { backupPath } : {}),
        ...(diff ? { diff } : {}),
      };
      return renderToolResponse(text, structured, output_format);
    })
  );

  server.registerTool(
    "edit_file",
    {
      title: "Edit File",
      description:
        "Edit a file using exact text replacement, inclusive line-range replacement, or line insertion. Optional `encoding` (default 'utf-8'). " +
        "Text replacements try exact match, then whitespace-trimmed match. " +
        "If no match, performs fuzzy search and returns `result.errorCode: 'EDIT_MATCH_UNCERTAIN'` with details. " +
        "If no plausible match found, returns `result.errorCode: 'EDIT_MATCH_NOT_FOUND'`. " +
        "Returns a git-style diff on success. Use `dryRun`, `expected_hash`, and `show_line_numbers_on_error` for safer edits. Only works within allowed roots.",
      inputSchema: EditFileArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true },
    },
    withErrorHandling("edit_file", async (args: z.infer<typeof EditFileArgsSchema>) => {
      const validatedEncoding = validateEncoding(args.encoding || "utf-8");
      const {
        path: editPath,
        edits,
        dryRun,
        expected_hash,
        show_line_numbers_on_error = false,
        output_format = "text",
      } = args;
      const validPath = await validatePath(editPath);
      await assertExpectedFileState(validPath, expected_hash);
      const diffResult = await applyFileEdits(
        validPath,
        edits as FileEdit[],
        validatedEncoding,
        dryRun,
        { showLineNumbersOnError: show_line_numbers_on_error }
      );
      return renderToolResponse(diffResult, { content: diffResult, path: editPath, dryRun, editsApplied: edits.length }, output_format);
    })
  );

  server.registerTool(
    "create_directory",
    {
      title: "Create Directory",
      description: "Create a directory, including parents. Succeeds silently if exists. Only works within allowed roots.",
      inputSchema: CreateDirectoryArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    },
    withErrorHandling("create_directory", async (args: z.infer<typeof CreateDirectoryArgsSchema>) => {
      const validPath = await validatePath(args.path);
      await fs.mkdir(validPath, { recursive: true });
      const text = `Successfully created directory ${args.path}`;
      return { content: [{ type: "text" as const, text }], structuredContent: { content: text } };
    })
  );

  server.registerTool(
    "list_directory",
    {
      title: "List Directory",
      description:
        "List directory contents. Optional `recursive`, `include_metadata`, `include_hidden`, `include_errors`, `maxDepth`, `fields`, `sortBy`, `order`, and `output_format`. " +
        "Output format varies based on options ([FILE]/[DIR] prefixes, indentation for recursive, stats for metadata). " +
        "Always returns structured entry metadata. " +
        "Only works within allowed roots.",
      inputSchema: ListDirectoryArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("list_directory", async (args: z.infer<typeof ListDirectoryArgsSchema>) => {
      const {
        path: listPath,
        recursive = false,
        include_metadata = false,
        include_hidden = true,
        include_errors = true,
        maxDepth,
        fields,
        sortBy = "name",
        output_format = "text",
      } = args;
      const sortOrder = args.order ?? (sortBy === "name" ? "asc" : "desc");
      const validPath = await validatePath(listPath);

      type StructuredEntry = Record<string, unknown> & {
        name: string;
        path: string;
        relativePath: string;
        type: "file" | "directory" | "other";
        depth: number;
        size?: number;
        modified?: string;
        errorCode?: string;
      };
      type EntryWithStats = { name: string; isDir: boolean; size: number; modified: Date; formatted: string; structured: StructuredEntry };
      function sortEntries(entries: EntryWithStats[]): EntryWithStats[] {
        return [...entries].sort((a, b) => {
          const cmp = sortBy === "size" ? a.size - b.size
            : sortBy === "modified" ? a.modified.getTime() - b.modified.getTime()
            : a.name.localeCompare(b.name);
          return sortOrder === "desc" ? -cmp : cmp;
        });
      }
      function filterStructuredEntry(entry: StructuredEntry): StructuredEntry {
        if (!fields || fields.length === 0) return entry;
        const filtered: StructuredEntry = {
          name: entry.name,
          path: entry.path,
          relativePath: entry.relativePath,
          type: entry.type,
          depth: entry.depth,
        };
        for (const field of fields) {
          if (field in entry) filtered[field] = entry[field];
        }
        return filtered;
      }

      if (!recursive) {
        const rawEntries = await fs.readdir(validPath, { withFileTypes: true });
        const entriesWithStats: EntryWithStats[] = await Promise.all(
          rawEntries.filter((entry) => include_hidden || !entry.name.startsWith(".")).map(async (entry) => {
            const type = entry.isDirectory() ? "[DIR]" : "[FILE]";
            const entryPath = path.join(validPath, entry.name);
            const relativePath = path.relative(validPath, entryPath) || entry.name;
            const structured: StructuredEntry = {
              name: entry.name,
              path: entryPath,
              relativePath,
              type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
              depth: 0,
            };
            let size = 0, modified = new Date(0);
            try {
              const validatedEntryPath = await validatePath(entryPath);
              const stats = await getFileStats(validatedEntryPath);
              size = stats.size; modified = stats.modified;
              structured.size = stats.size;
              structured.modified = stats.modified.toISOString();
              if (include_metadata) return { name: entry.name, isDir: entry.isDirectory(), size, modified, formatted: `${type} ${entry.name} (Size: ${stats.size} bytes, Modified: ${stats.modified.toISOString()})`, structured };
            } catch (statError: unknown) {
              const errInfo = hasErrorCode(statError) ? statError.code : (statError instanceof Error ? statError.message : String(statError));
              structured.errorCode = hasErrorCode(statError) ? statError.code : ERROR_CODES.FILESYSTEM_ERROR;
              structured.error = errInfo;
              if (include_metadata && include_errors) return { name: entry.name, isDir: entry.isDirectory(), size, modified, formatted: `${type} ${entry.name} (Error getting stats: ${errInfo})`, structured };
            }
            return { name: entry.name, isDir: entry.isDirectory(), size, modified, formatted: `${type} ${entry.name}`, structured };
          })
        );
        const sorted = sortEntries(entriesWithStats);
        const lines = sorted.map((e) => e.formatted);
        if (include_metadata) {
          const totalFiles = sorted.filter((e) => !e.isDir).length;
          const totalDirs = sorted.filter((e) => e.isDir).length;
          const totalSize = sorted.reduce((sum, e) => sum + (e.isDir ? 0 : e.size), 0);
          lines.push("", `Total: ${totalFiles} files, ${totalDirs} directories, ${formatSize(totalSize)}`);
        }
        const text = lines.join("\n");
        const structuredEntries = sorted.map((entry) => filterStructuredEntry(entry.structured));
        return renderToolResponse(text, { content: text, entries: structuredEntries }, output_format);
      }

      const outputLines: string[] = [];
      const structuredEntries: StructuredEntry[] = [];
      let entryCount = 0;
      let entryLimitHit = false;
      async function listRecursive(currentPath: string, depth: number) {
        if (entryLimitHit) return;
        let entries;
        try { entries = await fs.readdir(currentPath, { withFileTypes: true }); }
        catch (readDirError: unknown) {
          const errInfo = hasErrorCode(readDirError) ? readDirError.code : (readDirError instanceof Error ? readDirError.message : String(readDirError));
          if (include_errors) {
            outputLines.push(`${"  ".repeat(depth)}[Error reading ${path.relative(validPath, currentPath) || "."}: ${errInfo}]`);
            structuredEntries.push({
              name: path.basename(currentPath),
              path: currentPath,
              relativePath: path.relative(validPath, currentPath) || ".",
              type: "directory",
              depth,
              errorCode: hasErrorCode(readDirError) ? readDirError.code : ERROR_CODES.FILESYSTEM_ERROR,
              error: errInfo,
            });
          }
          return;
        }
        const filteredEntries = entries.filter((entry) => include_hidden || !entry.name.startsWith("."));
        const sortedEntries = sortEntries(await Promise.all(filteredEntries.map(async (entry) => {
          const entryPath = path.join(currentPath, entry.name);
          let size = 0, modified = new Date(0);
          try {
            const validatedEntryPath = await validatePath(entryPath);
            const stats = await getFileStats(validatedEntryPath);
            size = stats.size;
            modified = stats.modified;
          } catch {
            // Keep zeroed stats for sorting when metadata is inaccessible.
          }
          return { name: entry.name, isDir: entry.isDirectory(), size, modified, formatted: "", structured: {
            name: entry.name,
            path: entryPath,
            relativePath: path.relative(validPath, entryPath) || entry.name,
            type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
            depth,
          } satisfies StructuredEntry };
        })));
        for (const entry of sortedEntries) {
          if (entryLimitHit) return;
          entryCount++;
          if (entryCount >= DEFAULT_MAX_DIR_ENTRIES) {
            entryLimitHit = true;
            outputLines.push(`${"  ".repeat(depth)}[... listing truncated at ${DEFAULT_MAX_DIR_ENTRIES} entries]`);
            return;
          }
          const entryPath = entry.structured.path;
          const type = entry.isDir ? "[DIR]" : "[FILE]";
          let line = `${"  ".repeat(depth)}${type} ${entry.name}`;
          const structuredEntry = entry.structured;
          if (include_metadata) {
            try {
              const validatedEntryPath = await validatePath(entryPath);
              const stats = await getFileStats(validatedEntryPath);
              structuredEntry.size = stats.size;
              structuredEntry.modified = stats.modified.toISOString();
              line += ` (Size: ${stats.size} bytes, Modified: ${stats.modified.toISOString()})`;
            }
            catch (statError: unknown) {
              const errInfo = hasErrorCode(statError) ? statError.code : (statError instanceof Error ? statError.message : String(statError));
              structuredEntry.errorCode = hasErrorCode(statError) ? statError.code : ERROR_CODES.FILESYSTEM_ERROR;
              structuredEntry.error = errInfo;
              if (include_errors) line += ` (Error getting stats: ${errInfo})`;
            }
          }
          outputLines.push(line);
          structuredEntries.push(filterStructuredEntry(structuredEntry));
          if (entry.isDir && (maxDepth === undefined || depth + 1 < maxDepth)) await listRecursive(entryPath, depth + 1);
        }
      }
      await listRecursive(validPath, 0);
      const text = outputLines.join("\n");
      const result: Record<string, unknown> = {};
      if (entryLimitHit) {
        result.warningCode = "ENTRY_LIMIT_REACHED";
        result.warningMessage = `Listing truncated at ${DEFAULT_MAX_DIR_ENTRIES} entries. Use excludePatterns or a more specific path.`;
      }
      return renderToolResponse(text, { content: text, entries: structuredEntries }, output_format, result);
    })
  );

  server.registerTool(
    "list_directory_with_sizes",
    {
      title: "List Directory with Sizes",
      description: "List directory contents with file sizes and modification times. Only works within allowed roots.",
      inputSchema: ListDirectoryWithSizesArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("list_directory_with_sizes", async (args: z.infer<typeof ListDirectoryWithSizesArgsSchema>) => {
      const { path: listPath, sortBy = "name" } = args;
      const validPath = await validatePath(listPath);
      const entries = await fs.readdir(validPath, { withFileTypes: true });
      const detailedEntries = await Promise.all(
        entries.map(async (entry) => {
          const entryPath = path.join(validPath, entry.name);
          try {
            const validatedEntryPath = await validatePath(entryPath);
            const stats = await getFileStats(validatedEntryPath);
            return { name: entry.name, isDir: entry.isDirectory(), size: stats.size, modified: stats.modified,
              formatted: `${entry.isDirectory() ? "[DIR]" : "[FILE]"} ${entry.name}\t${formatSize(stats.size)}\t${stats.modified.toISOString()}` };
          } catch (statError: unknown) {
            const errMsg = hasErrorCode(statError) ? statError.code : (statError instanceof Error ? statError.message : String(statError));
            return { name: entry.name, isDir: entry.isDirectory(), size: 0, modified: new Date(0),
              formatted: `${entry.isDirectory() ? "[DIR]" : "[FILE]"} ${entry.name}\t(error: ${errMsg})` };
          }
        })
      );
      const sorted = detailedEntries.sort((a, b) => sortBy === "size" ? b.size - a.size : a.name.localeCompare(b.name));
      const totalSize = sorted.reduce((sum, e) => sum + (e.isDir ? 0 : e.size), 0);
      const totalFiles = sorted.filter((e) => !e.isDir).length;
      const totalDirs = sorted.filter((e) => e.isDir).length;
      const lines = sorted.map((e) => e.formatted);
      lines.push("", `Total: ${totalFiles} files, ${totalDirs} directories, ${formatSize(totalSize)}`);
      const text = lines.join("\n");
      return { content: [{ type: "text" as const, text }], structuredContent: { content: text } };
    })
  );

  server.registerTool(
    "directory_tree",
    {
      title: "Directory Tree",
      description: "Get a recursive directory tree as JSON. Supports `excludePatterns` (globs) and `maxDepth`. Only works within allowed roots.",
      inputSchema: DirectoryTreeArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("directory_tree", async (args: z.infer<typeof DirectoryTreeArgsSchema>) => {
      const { path: treePath, excludePatterns = [], maxDepth } = args;
      const validPath = await validatePath(treePath);
      interface TreeEntry { name: string; type: "file" | "directory"; children?: TreeEntry[]; truncated?: boolean; }
      let treeEntryCount = 0;
      let treeLimitHit = false;
      async function buildTree(currentPath: string, depth: number): Promise<TreeEntry[]> {
        if (maxDepth !== undefined && depth >= maxDepth) return [];
        if (treeLimitHit) return [];
        let entries;
        try { entries = await fs.readdir(currentPath, { withFileTypes: true }); } catch { return []; }
        const result: TreeEntry[] = [];
        for (const entry of entries) {
          if (treeLimitHit) break;
          treeEntryCount++;
          if (treeEntryCount >= DEFAULT_MAX_DIR_ENTRIES) {
            treeLimitHit = true;
            result.push({ name: `... truncated at ${DEFAULT_MAX_DIR_ENTRIES} entries`, type: "file", truncated: true });
            break;
          }
          const fullPath = path.join(currentPath, entry.name);
          const relativePath = path.relative(validPath, fullPath);
          if (excludePatterns.some((pattern: string) => minimatch(relativePath, pattern, { dot: true, matchBase: true }))) continue;
          if (entry.isDirectory()) {
            result.push({ name: entry.name, type: "directory", children: await buildTree(fullPath, depth + 1) });
          } else {
            result.push({ name: entry.name, type: "file" });
          }
        }
        return result;
      }
      const tree = await buildTree(validPath, 0);
      const text = JSON.stringify(tree, null, 2);
      const result: Record<string, unknown> = {};
      if (treeLimitHit) {
        result.warningCode = "ENTRY_LIMIT_REACHED";
        result.warningMessage = `Tree truncated at ${DEFAULT_MAX_DIR_ENTRIES} entries. Use excludePatterns or maxDepth to narrow results.`;
      }
      return { content: [{ type: "text" as const, text }], structuredContent: { content: text }, ...(Object.keys(result).length > 0 ? { result } : {}) };
    })
  );

  server.registerTool(
    "rename_file",
    {
      title: "Rename File",
      description: "Rename files/directories within the same allowed directory root. Fails if destination exists. Cross-root and cross-device copy/delete rename emulation is refused.",
      inputSchema: RenameFileArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true },
    },
    withErrorHandling("rename_file", async (args: z.infer<typeof RenameFileArgsSchema>) => {
      const validSource = await validatePath(args.source);
      const validDest = await validatePath(args.destination);
      const sourceRoot = findOwningDirectoryRoot(validSource);
      const destRoot = findOwningDirectoryRoot(validDest);
      if (!sourceRoot || !destRoot || sourceRoot !== destRoot) {
        throw new CodedError(
          "rename_file only permits renames within the same allowed directory root. Cross-root renames are refused to prevent using rename as a delete/exfiltration workaround.",
          ERROR_CODES.ACCESS_DENIED
        );
      }
      try {
        await fs.access(validDest);
        throw new CodedError(`Destination already exists: ${args.destination}`, ERROR_CODES.DESTINATION_EXISTS);
      } catch (e: unknown) { if (e instanceof CodedError && e.code === ERROR_CODES.DESTINATION_EXISTS) throw e; }
      try {
        await fs.rename(validSource, validDest);
      } catch (renameError: unknown) {
        if (hasErrorCode(renameError) && renameError.code === "EXDEV") {
          throw new CodedError(
            "Cross-device renames are not supported. The server does not emulate rename with copy/delete because it has no file deletion capability.",
            ERROR_CODES.FILESYSTEM_ERROR
          );
        }
        throw renameError;
      }
      const text = `Successfully renamed ${args.source} to ${args.destination}`;
      return { content: [{ type: "text" as const, text }], structuredContent: { content: text } };
    })
  );

  server.registerTool(
    "search_files",
    {
      title: "Search Files",
      description:
        "Recursively search file/directory names, paths, file contents, or all targets. Optional `search_mode`, `case_sensitive`, " +
        "`max_results`, `match_path`, `target`, context controls, and `output_format`. Supports `excludePatterns` (globs). Only searches within allowed roots.",
      inputSchema: SearchFilesArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("search_files", async (args: z.infer<typeof SearchFilesArgsSchema>) => {
      const {
        path: searchPath,
        pattern,
        excludePatterns = [],
        search_mode = "substring",
        case_sensitive,
        max_results = 1000,
        match_path = false,
        include_context = false,
        before = 0,
        after = 0,
        show_line_numbers = false,
        max_file_bytes = 1024 * 1024,
        max_matches_per_file = 100,
        binary_policy = "skip",
        output_format = "text",
      } = args;
      const validPath = await validatePath(searchPath);
      const target = args.target ?? (match_path ? "path" : "name");
      if (target === "content" && search_mode === "glob") {
        throw new CodedError("target='content' supports search_mode 'substring' or 'regex', not 'glob'.", ERROR_CODES.INVALID_ARGS);
      }

      const pathMatchesEnabled = target === "name" || target === "path" || target === "all";
      const contentMatchesEnabled = target === "content" || target === "all";
      const pathSearchResult = pathMatchesEnabled
        ? await searchFiles(validPath, pattern, excludePatterns, {
          search_mode,
          case_sensitive,
          max_results,
          match_path: target === "path" || target === "all" || match_path,
        })
        : { matches: [], totalMatches: 0, truncated: false, entriesVisited: 0, entryLimitReached: false };
      const contentSearchResult = contentMatchesEnabled && search_mode !== "glob"
        ? await collectContentSearchMatches(validPath, args.content_pattern ?? pattern, excludePatterns, {
          searchMode: search_mode,
          caseSensitive: case_sensitive,
          maxResults: max_results,
          includeContext: include_context,
          before,
          after,
          maxFileBytes: max_file_bytes,
          maxMatchesPerFile: max_matches_per_file,
          binaryPolicy: binary_policy,
        })
        : undefined;

      const pathText = pathSearchResult.matches.join("\n");
      const contentText = contentSearchResult ? renderContentMatches(contentSearchResult.matches, show_line_numbers) : "";
      const textParts = [pathText, contentText].filter(Boolean);
      const text = textParts.length > 0 ? textParts.join("\n") : "No matches found";
      const result: Record<string, unknown> = {};
      const warnings: string[] = [];
      if (pathSearchResult.truncated || contentSearchResult?.truncated) {
        result.warningCode = "RESULTS_TRUNCATED";
        const shown = pathSearchResult.matches.length + (contentSearchResult?.matches.length ?? 0);
        const total = pathSearchResult.totalMatches + (contentSearchResult?.totalMatches ?? 0);
        result.warningMessage = `Results truncated: showing ${shown} of ${total} total matches.`;
        result.totalMatches = total;
        warnings.push(`Results truncated - ${shown} of ${total} matches shown`);
      }
      if (pathSearchResult.entryLimitReached || contentSearchResult?.entryLimitReached) {
        result.entryLimitReached = true;
        result.entriesVisited = pathSearchResult.entriesVisited + (contentSearchResult?.entriesVisited ?? 0);
        warnings.push(`Entry limit reached (${result.entriesVisited} entries visited). Results may be incomplete.`);
      }
      if (contentSearchResult && contentSearchResult.skippedFiles.length > 0) {
        result.skippedFiles = contentSearchResult.skippedFiles;
      }
      const warningText = warnings.length > 0 ? `\n\n[Warning: ${warnings.join(". ")}]` : "";
      const structuredMatches = contentMatchesEnabled && !pathMatchesEnabled
        ? contentSearchResult?.matches ?? []
        : [
          ...pathSearchResult.matches.map((matchPath) => ({ type: "path" as const, path: matchPath })),
          ...(contentSearchResult?.matches ?? []),
        ];
      return renderToolResponse(
        `${text}${warningText}`,
        {
          content: text,
          target,
          matches: structuredMatches,
          paths: pathSearchResult.matches,
          contentMatches: contentSearchResult?.matches ?? [],
          truncated: Boolean(pathSearchResult.truncated || contentSearchResult?.truncated),
          totalMatches: pathSearchResult.totalMatches + (contentSearchResult?.totalMatches ?? 0),
          skippedFiles: contentSearchResult?.skippedFiles ?? [],
        },
        output_format,
        result
      );
    })
  );

  server.registerTool(
    "get_file_info",
    {
      title: "Get File Info",
      description: "Get single-path or batch file/directory metadata. Optional `paths`, `resolve`, `explain_access`, `include_line_count`, `include_mime`, `include_symlink`, and `output_format`. Detects symlinks. Only works within allowed roots.",
      inputSchema: GetFileInfoArgsSchema.shape,
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("get_file_info", async (args: z.infer<typeof GetFileInfoArgsSchema>) => {
      const requestedPaths = [
        ...(args.path !== undefined ? [args.path] : []),
        ...(args.paths ?? []),
      ];
      const uniquePaths = [...new Set(requestedPaths)];
      const options = {
        resolve: args.resolve ?? false,
        explainAccess: args.explain_access ?? false,
        includeLineCount: args.include_line_count ?? true,
        includeMime: args.include_mime ?? true,
        includeSymlink: args.include_symlink ?? true,
      };

      if (args.paths === undefined || args.paths.length === 0) {
        const record = await getFileInfoRecord(uniquePaths[0], options);
        const text = formatInfoText(record);
        return renderToolResponse(text, { content: text, ...record }, args.output_format || "text");
      }

      const files = await Promise.all(uniquePaths.map(async (requestedPath) => {
        try {
          const record = await getFileInfoRecord(requestedPath, options);
          return { success: true, ...record };
        } catch (error: unknown) {
          const code = mapErrorCode(error);
          return {
            path: requestedPath,
            success: false,
            errorCode: code,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }));
      const text = files.map((file) => file.success ? formatInfoText(file) : `${file.path}: Error (${file.errorCode}) - ${file.error}`).join("\n---\n");
      return renderToolResponse(text, { content: text, files }, args.output_format || "text");
    })
  );

  server.registerTool(
    "list_allowed_directories",
    {
      title: "List Allowed Directories",
      description: "Returns the filesystem roots this server is allowed to access. Roots may be directories or exact files.",
      inputSchema: {},
      outputSchema: FlexibleTextOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const text = `Allowed filesystem roots:\n${getAllowedDirectories().join("\n")}`;
      return { content: [{ type: "text" as const, text }], structuredContent: { content: text } };
    }
  );

  // --- MCP Roots Protocol Support (uses module-level exports) ---
  server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    try {
      const response = await server.server.listRoots();
      if (response && "roots" in response) await updateAllowedDirectoriesFromRoots(response.roots);
    } catch (error) {
      console.error("Failed to request roots from client:", error instanceof Error ? error.message : String(error));
    }
  });

  server.server.oninitialized = async () => {
    const clientCapabilities = server.server.getClientCapabilities();
    if (clientCapabilities?.roots) {
      try {
        const response = await server.server.listRoots();
        if (response && "roots" in response) { await updateAllowedDirectoriesFromRoots(response.roots); }
        else { console.error("Client returned no roots set, keeping current settings"); }
      } catch (error) {
        console.error("Failed to request initial roots from client:", error instanceof Error ? error.message : String(error));
      }
    } else {
      const currentDirs = getAllowedDirectories();
      if (currentDirs.length > 0) {
        console.error("Client does not support MCP Roots, using allowed filesystem roots set from server args:", currentDirs);
      } else {
        throw new Error(
          "Server cannot operate: No allowed filesystem roots available. " +
          "Server was started without command-line directories and client either does not support MCP roots protocol " +
          "or provided empty roots. Please either: 1) Start server with directory arguments, or 2) Use a client that " +
          "supports MCP roots protocol and provides valid file:// directory or file roots."
        );
      }
    }
  };

  return server;
}

// --- MCP Roots Helpers (module-level exports for testability) ---
export async function parseRootUri(rootUri: string): Promise<string | null> {
  try {
    if (!rootUri.startsWith("file://")) return null;
    const absolutePath = path.resolve(fileURLToPath(rootUri));
    const resolvedPath = await fs.realpath(absolutePath);
    return normalizePath(resolvedPath);
  } catch { return null; }
}

export async function getValidRootDirectories(requestedRoots: readonly Root[]): Promise<AllowedRoot[]> {
  const validatedRoots: AllowedRoot[] = [];
  for (const requestedRoot of requestedRoots) {
    const resolvedPath = await parseRootUri(requestedRoot.uri);
    if (!resolvedPath) { console.error(`Skipping invalid path or inaccessible: ${requestedRoot.uri}`); continue; }
    try {
      const stats = await fs.stat(resolvedPath);
      if (stats.isDirectory()) { validatedRoots.push({ path: resolvedPath, kind: "directory" }); }
      else if (stats.isFile()) { validatedRoots.push({ path: resolvedPath, kind: "file" }); }
      else { console.error(`Skipping unsupported root type: ${resolvedPath}`); }
    } catch (error) {
      console.error(`Skipping invalid directory: ${resolvedPath} due to error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return validatedRoots;
}

export async function updateAllowedDirectoriesFromRoots(requestedRoots: Root[]) {
  const validatedRoots = await getValidRootDirectories(requestedRoots);
  if (validatedRoots.length > 0) {
    setAllowedRoots(validatedRoots);
    console.error(`Updated allowed roots from MCP roots: ${validatedRoots.length} valid roots`);
  } else {
    console.error("No valid root directories or files provided by client");
  }
}

let cleanupHandlersInstalled = false;

export function installProcessCleanupHandlers(): void {
  if (cleanupHandlersInstalled) return;
  cleanupHandlersInstalled = true;

  let cleanupInProgress = false;
  const cleanupThenExit = async (exitCode: number, reason: string): Promise<void> => {
    if (cleanupInProgress) return;
    cleanupInProgress = true;
    try {
      const removed = await cleanupActiveTempFiles();
      if (removed.length > 0) {
        console.error(`Cleaned up ${removed.length} in-flight atomic write temp file(s) after ${reason}`);
      }
    } catch (error: unknown) {
      console.error("Failed to clean up in-flight atomic write temp files:", error instanceof Error ? error.message : String(error));
    } finally {
      process.exit(exitCode);
    }
  };

  const signalExitCodes: Partial<Record<NodeJS.Signals, number>> = {
    SIGHUP: 129,
    SIGINT: 130,
    SIGTERM: 143,
  };
  if (process.platform === "win32") {
    signalExitCodes.SIGBREAK = 131;
  }

  for (const [signal, exitCode] of Object.entries(signalExitCodes) as Array<[NodeJS.Signals, number]>) {
    process.once(signal, () => {
      void cleanupThenExit(exitCode, signal);
    });
  }

  process.once("uncaughtException", (error: Error) => {
    console.error("Uncaught exception:", error);
    void cleanupThenExit(1, "uncaught exception");
  });

  process.once("unhandledRejection", (reason: unknown) => {
    console.error("Unhandled rejection:", reason);
    void cleanupThenExit(1, "unhandled rejection");
  });
}

// --- CLI Entry Point (only runs when executed directly, not when imported by tests) ---
if (!process.env.VITEST) {
  installProcessCleanupHandlers();
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("Usage: mcp-server-filesystem [allowed-directories...]");
    console.error("Note: Allowed filesystem roots can be provided via:");
    console.error("  1. Command-line arguments (shown above)");
    console.error("  2. MCP roots protocol (if client supports it)");
    console.error("At least one directory must be provided by EITHER method for the server to operate.");
  }

  // Store BOTH original and resolved allowed dirs to handle symlinks (e.g. macOS /tmp -> /private/tmp)
  const initialDirectories = (
    await Promise.all(
      args.map(async (dir) => {
        const expanded = expandHome(dir);
        const absolute = path.resolve(expanded);
        const normalizedOriginal = normalizePath(absolute);
        try {
          const resolved = await fs.realpath(absolute);
          const normalizedResolved = normalizePath(resolved);
          if (normalizedOriginal !== normalizedResolved) {
            return [normalizedOriginal, normalizedResolved];
          }
          return [normalizedResolved];
        } catch {
          return [normalizedOriginal];
        }
      })
    )
  ).flat();

  // Filter to only accessible directories, warn about inaccessible ones
  const accessibleDirectories: string[] = [];
  for (const dir of initialDirectories) {
    try {
      const stats = await fs.stat(dir);
      if (stats.isDirectory()) {
        accessibleDirectories.push(dir);
      } else {
        console.error(`Warning: ${dir} is not a directory, skipping`);
      }
    } catch {
      console.error(`Warning: Cannot access directory ${dir}, skipping`);
    }
  }

  if (accessibleDirectories.length === 0 && args.length > 0) {
    console.error("Error: None of the specified directories are accessible");
    process.exit(1);
  }

  setAllowedDirectories(accessibleDirectories);
  const server = setupServer();

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("filesystem-ts MCP server running on stdio");
  const currentDirs = getAllowedDirectories();
  if (currentDirs.length === 0) {
    console.error("Started without allowed filesystem roots - waiting for client to provide roots via MCP protocol");
  } else {
    console.error("Allowed filesystem roots:", currentDirs);
  }
}
