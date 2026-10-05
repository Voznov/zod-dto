import { z } from 'zod';
import { formatZodIssues, ZodDtoValidationError } from './errors';

// `z.core.$ZodType` rather than `z.ZodType`: an `AnyZodDtoClass<T>` parameter isn't a classic `ZodType`.
type ToDtoResult<T extends z.core.$ZodType> = T extends new () => infer U ? U : z.infer<T>;
type Preprocessor = (data: unknown) => unknown;
type Observer = (data: unknown) => void;
type ErrorClass = new (issues: string[]) => Error;

export type ToDtoOptions = {
  /** Transform input before validation, applied left-to-right. */
  preprocessors?: Preprocessor[];
  /** Side-effect hooks fired after a successful parse (logging, metrics, tagging). Return value is ignored. */
  observers?: Observer[];
  /**
   * Constructor used when validation fails, called with the formatted issues. Defaults to `ZodDtoValidationError`.
   * Any `Error` subclass works — a `ZodDtoValidationError` subclass, or your app's own error hierarchy.
   */
  errorClass?: ErrorClass;
  /** Path prefix for the formatted issues — `{ root: 'rows' }` → `rows[1].count: …` (see `formatZodIssues`). Last-wins in `.with()`. */
  root?: string;
};

export interface ToDto {
  /**
   * Validate `data` against `schema` and return a typed result. Schema can be any DTO class
   * or Zod schema (e.g. `z.array(Dto)`, `z.union([...])`). Throws `ZodDtoValidationError`
   * (or `options.errorClass`) on failure with a formatted `issues: string[]`.
   */
  <T extends z.core.$ZodType>(schema: T, data: unknown, options?: ToDtoOptions): ToDtoResult<T>;
  /**
   * Returns a `toDto`-shaped function with preset options — useful at layer boundaries
   * (e.g. `const fromDb = toDto.with({ preprocessors: [snakeToCamel], errorClass: DbValidationError })`).
   * Chained `.with()` composes (preprocessors/observers concatenate, errorClass is last-wins).
   */
  with(options: ToDtoOptions): ToDto;
  with(preprocessor: Preprocessor): ToDto;
  /**
   * Async variant — uses `safeParseAsync` so schemas with async refines / async transforms parse cleanly.
   * Returns `Promise<result>`; same throw contract on failure.
   */
  async: <T extends z.core.$ZodType>(schema: T, data: unknown, options?: ToDtoOptions) => Promise<ToDtoResult<T>>;
}

const pipe =
  (preprocessors: Preprocessor[]): Preprocessor =>
  (data: unknown) => {
    for (const preprocessor of preprocessors) {
      data = preprocessor(data);
    }

    return data;
  };

const combineOptions = (prev?: ToDtoOptions, next?: ToDtoOptions): ToDtoOptions => ({
  preprocessors: [...(prev?.preprocessors ?? []), ...(next?.preprocessors ?? [])],
  observers: [...(prev?.observers ?? []), ...(next?.observers ?? [])],
  errorClass: next?.errorClass ?? prev?.errorClass,
  root: next?.root ?? prev?.root,
});

const runToDto = <T extends z.core.$ZodType, Async extends boolean>(
  schema: T,
  data: unknown,
  options: ToDtoOptions,
  async: Async,
): Async extends true ? Promise<ToDtoResult<T>> : ToDtoResult<T> => {
  // Preprocessors run here rather than via a per-call `z.preprocess(...)` wrapper: same semantics,
  // without building (and JIT-compiling nothing for) a throwaway schema on every call.
  const preprocessors = options.preprocessors ?? [];
  const input = preprocessors.length > 0 ? pipe(preprocessors)(data) : data;
  const process = (result: z.ZodSafeParseResult<unknown>): ToDtoResult<T> => {
    if (!result.success) {
      const ErrorCtor = options.errorClass ?? ZodDtoValidationError;
      throw new ErrorCtor(formatZodIssues(result.error.issues, { root: options.root }));
    }

    for (const observer of options.observers ?? []) observer(result.data);

    return result.data as ToDtoResult<T>;
  };

  // `z.safeParse(schema, ...)` reads `schema._zod` off the schema it's given — a DTO class (or subclass)
  // resolves its own hydrating `_zod`, same as through its `safeParse` override.
  if (async) {
    return Promise.resolve(input)
      .then(async (value) => z.safeParseAsync(schema, value))
      .then(process) as Async extends true ? Promise<ToDtoResult<T>> : ToDtoResult<T>;
  }
  if (input instanceof Promise) throw new z.core.$ZodAsyncError();

  return process(z.safeParse(schema, input)) as Async extends true ? Promise<ToDtoResult<T>> : ToDtoResult<T>;
};

const getToDto = (prevOptions?: ToDtoOptions): ToDto =>
  Object.assign(
    <T extends z.core.$ZodType>(schema: T, data: unknown, options?: ToDtoOptions): ToDtoResult<T> => runToDto(schema, data, combineOptions(prevOptions, options), false),
    {
      with: (options: ToDtoOptions | Preprocessor) => getToDto(combineOptions(prevOptions, typeof options === 'function' ? { preprocessors: [options] } : options)),
      async: async <T extends z.core.$ZodType>(schema: T, data: unknown, options?: ToDtoOptions): Promise<ToDtoResult<T>> =>
        runToDto(schema, data, combineOptions(prevOptions, options), true),
    },
  );

export const toDto = getToDto();
