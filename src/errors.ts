export type PatParseErrorCode =
  | 'UNSUPPORTED_FORMAT'
  | 'CORRUPT_HEADER'
  | 'TRUNCATED_FILE'
  | 'INTEGRITY_ERROR'
  | 'LIMIT_EXCEEDED'
  | 'SYNTAX_ERROR'
  | 'INVALID_OPTION';

export interface PatParseErrorContext {
  filename?: string;
  offset?: number;
  line?: number;
  column?: number;
  entry?: string;
}

/**
 * Structured error thrown by @patworks/parsers when input cannot be parsed safely.
 */
export class PatParseError extends Error {
  readonly code: PatParseErrorCode;
  readonly filename?: string;
  readonly offset?: number;
  readonly line?: number;
  readonly column?: number;
  readonly entry?: string;

  constructor(
    code: PatParseErrorCode,
    message: string,
    filenameOrContext?: string | PatParseErrorContext,
  ) {
    super(message);
    this.name = 'PatParseError';
    this.code = code;
    if (typeof filenameOrContext === 'string') {
      this.filename = filenameOrContext;
    } else if (filenameOrContext) {
      this.filename = filenameOrContext.filename;
      this.offset = filenameOrContext.offset;
      this.line = filenameOrContext.line;
      this.column = filenameOrContext.column;
      this.entry = filenameOrContext.entry;
    }
  }
}
