// --- Error Codes ---
export const ERROR_CODES = {
  INVALID_ARGS: "INVALID_ARGS",
  INVALID_ENCODING: "INVALID_ENCODING",
  ACCESS_DENIED: "ACCESS_DENIED",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  PATH_NOT_FOUND: "PATH_NOT_FOUND",
  DESTINATION_EXISTS: "DESTINATION_EXISTS",
  EDIT_MATCH_UNCERTAIN: "EDIT_MATCH_UNCERTAIN",
  EDIT_MATCH_NOT_FOUND: "EDIT_MATCH_NOT_FOUND",
  ENCODING_ERROR: "ENCODING_ERROR",
  FILESYSTEM_ERROR: "FILESYSTEM_ERROR",
};

// Supported encodings for read/write operations (subset of Node.js BufferEncoding)
export const SUPPORTED_ENCODINGS = [
  "utf8",
  "utf-8",
  "ascii",
  "latin1",
  "base64",
  "hex",
  "ucs2",
  "utf16le",
] as const;
export type SupportedEncoding = (typeof SUPPORTED_ENCODINGS)[number];

export const FUZZY_MATCH_THRESHOLD = 0.8;

// Platform-conditional default for general path comparisons.
// Security checks that compare real filesystem paths pass an explicit policy.
/* v8 ignore next 2 -- platform-specific: only one branch taken per OS */
export const CASE_INSENSITIVE_FS =
  process.platform === "darwin" || process.platform === "win32";
