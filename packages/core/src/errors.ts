import type { z } from 'zod';

export type FormatZodIssuesOptions = {
  /**
   * Path the parsed value sits at in a larger context, prepended to every issue: `{ root: 'rows' }` →
   * `rows[1].count: …`, `rows.count: …`, `rows: …` for an issue on the value itself.
   */
  root?: string;
};

/**
 * Format Zod's `issues` into `path: message` strings — e.g. `['email: Invalid email', 'addr.zip: Required']`.
 * Numeric path segments use bracket notation (`items[0]`), nested keys use dots.
 */
export const formatZodIssues = (issues: z.core.$ZodIssue[], options?: FormatZodIssuesOptions): string[] =>
  issues.map((issue) => {
    const root = options?.root ?? '';
    const path = root + issue.path.map((seg, i) => (typeof seg === 'number' ? `[${seg}]` : i === 0 && root === '' ? String(seg) : `.${String(seg)}`)).join('');

    return path ? `${path}: ${issue.message}` : issue.message;
  });

const summarize = (issues: string[]): string => {
  if (issues.length === 0) return '0 issues';
  if (issues.length === 1) return `1 issue: "${issues[0]}"`;

  return `${issues.length} issues: "${issues[0]}" (+${issues.length - 1} more)`;
};

/**
 * Thrown by `toDto`, `ZodValidationPipe`, and `@ZodSerialize` / `@ZodResponse` on validation failure.
 * `.issues: string[]` carries the formatted issues; `.message` is a short summary suitable for logs.
 * Subclass it (e.g. `class DbValidationError extends ZodDtoValidationError {}`) and pass via
 * `errorClass` option to differentiate boundary errors in exception filters — or pass any other
 * `new (issues: string[]) => Error` to map failures straight onto your app's own error hierarchy.
 */
export class ZodDtoValidationError extends Error {
  public readonly issues: string[];

  constructor(issues: string[]) {
    super(summarize(issues));
    this.name = 'ZodDtoValidationError';
    this.issues = issues;
  }
}
