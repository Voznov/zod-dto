import { z } from 'zod';
import { type ZodDtoClass } from './base';
import { formatZodIssues, ZodDtoValidationError } from './errors';

type ToDtoResult<T extends z.ZodType> = T extends new () => infer U ? U : z.infer<T>;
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
};

export interface ToDto {
  /**
   * Validate `data` against `schema` and return a typed result. Schema can be any DTO class
   * or `z.ZodType` (e.g. `z.array(Dto)`, `z.union([...])`). Throws `ZodDtoValidationError`
   * (or `options.errorClass`) on failure with a formatted `issues: string[]`.
   */
  <T extends z.ZodType | ZodDtoClass>(schema: T, data: unknown, options?: ToDtoOptions): ToDtoResult<T>;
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
  async: <T extends z.ZodType | ZodDtoClass>(schema: T, data: unknown, options?: ToDtoOptions) => Promise<ToDtoResult<T>>;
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
});

const runToDto = <T extends z.ZodType | ZodDtoClass, Async extends boolean>(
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
      throw new ErrorCtor(formatZodIssues(result.error.issues));
    }

    for (const observer of options.observers ?? []) observer(result.data);

    return result.data as ToDtoResult<T>;
  };

  if (async) {
    return Promise.resolve(input)
      .then(async (value) => schema.safeParseAsync(value))
      .then(process) as Async extends true ? Promise<ToDtoResult<T>> : ToDtoResult<T>;
  }
  if (input instanceof Promise) throw new z.core.$ZodAsyncError();

  return process(schema.safeParse(input)) as Async extends true ? Promise<ToDtoResult<T>> : ToDtoResult<T>;
};

const getToDto = (prevOptions?: ToDtoOptions): ToDto =>
  Object.assign(
    <T extends z.ZodType | ZodDtoClass>(schema: T, data: unknown, options?: ToDtoOptions): ToDtoResult<T> => runToDto(schema, data, combineOptions(prevOptions, options), false),
    {
      with: (options: ToDtoOptions | Preprocessor) => getToDto(combineOptions(prevOptions, typeof options === 'function' ? { preprocessors: [options] } : options)),
      async: async <T extends z.ZodType | ZodDtoClass>(schema: T, data: unknown, options?: ToDtoOptions): Promise<ToDtoResult<T>> =>
        runToDto(schema, data, combineOptions(prevOptions, options), true),
    },
  );

export const toDto = getToDto();
