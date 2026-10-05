import { z } from 'zod';
import { isZodDtoClass, ZodDtoBase, type ZodDtoClass } from './base';
import { notifyDtoCreated } from './register-on-create';

export interface ZodDtoOptions<T extends z.ZodRawShape = z.ZodRawShape, C extends z.core.$ZodObjectConfig = z.core.$strip> {
  /**
   * Preprocesses raw input before validation — embedded in the DTO's own parse step, so nested DTOs
   * resolve their own hook during a parent's `safeParse`. The DTO stays a `ZodObject` (shape,
   * discriminated unions, Swagger). Discriminated unions match on the raw input, before `in` runs.
   */
  in?: (data: unknown) => unknown;
  /**
   * Becomes `toJSON` on the instance prototype — `JSON.stringify` picks it up automatically,
   * so nested DTOs serialize through their own `out` during a parent's `JSON.stringify`.
   */
  out?: (parsed: z.infer<z.ZodObject<T, C>>) => unknown;
}

const perClassZod = new WeakMap<new () => object, object>();

type ZodRunPayload = { value: unknown; issues: unknown[] };
type ZodRunMethod = (payload: ZodRunPayload, ctx: z.core.ParseContextInternal) => ZodRunPayload | Promise<ZodRunPayload>;

/**
 * Turns a Zod object schema into a DTO class — a constructor that's also a Zod schema, an `instanceof` target,
 * and a Swagger source. `class MyDto extends ZodDto(z.object({...})) {}` collapses the type and the schema into one name.
 *
 * Three call shapes:
 * - `ZodDto(schema, options?)` — the standard form. `options.in` preprocesses input before validation (inside the DTO's own parse step); `options.out` becomes `toJSON` on the instance.
 * - `ZodDto(existingDto)` — idempotent passthrough; chained derivations (`extends ZodDto(Base.omit({...}))`) don't blow up tsc.
 * - `ZodDto<Self>()(schema, options?)` — two-step form for subclasses with methods, propagates the subclass type through nested positions (`z.array(Self)`).
 */
export function ZodDto<T extends z.ZodRawShape, C extends z.core.$ZodObjectConfig = z.core.$strip>(objectSchema: ZodDtoClass<z.ZodObject<T, C>>): ZodDtoClass<z.ZodObject<T, C>>;
export function ZodDto<T extends z.ZodRawShape, C extends z.core.$ZodObjectConfig = z.core.$strip>(
  objectSchema: z.ZodObject<T, C>,
  options?: ZodDtoOptions<T, C>,
): ZodDtoClass<z.ZodObject<T, C>>;
export function ZodDto<Self>(): <T extends z.ZodRawShape, C extends z.core.$ZodObjectConfig = z.core.$strip>(
  objectSchema: z.ZodObject<T, C>,
  options?: ZodDtoOptions<T, C>,
) => ZodDtoClass<z.ZodObject<T, C>, Self>;
export function ZodDto<T extends z.ZodRawShape, C extends z.core.$ZodObjectConfig = z.core.$strip>(
  objectSchema?: z.ZodObject<T, C> | ZodDtoClass<z.ZodObject<T, C>>,
  options?: ZodDtoOptions<T, C>,
): ZodDtoClass<z.ZodObject<T, C>> | ((s: z.ZodObject<T, C>, o?: ZodDtoOptions<T, C>) => ZodDtoClass<z.ZodObject<T, C>>) {
  if (objectSchema === undefined) {
    return (s, o) => ZodDto<T, C>(s, o);
  }
  if (isZodDtoClass(objectSchema)) {
    return objectSchema as ZodDtoClass<z.ZodObject<T, C>>;
  }

  const inHook = options?.in;

  class Dto extends ZodDtoBase {
    toJSON(this: z.infer<z.ZodObject<T, C>>) {
      return options?.out ? options.out(this) : this;
    }
  }

  const result = Dto as unknown as ZodDtoClass<z.ZodObject<T, C>>;

  // Per-class `_zod`: Zod's internal nested parse (`element._zod.run(...)`) reads `_zod`
  // off whichever schema holds it — for `z.array(MyPoint)` that's `MyPoint`. Making `_zod`
  // a getter means every class (base + each `class X extends ZodDto(...)`) lazily gets its
  // own `_zod` keyed in a WeakMap, with the class captured in the getter's closure. The
  // `run` override then builds `new cls()` — the correct subclass, every time.
  //
  // `in` runs inside that override rather than as a `z.preprocess` wrapper: a wrapper would make the
  // DTO a `ZodPipe`, whose run returns a fresh payload (hydration lost → no instance, no `out`), which
  // hides `propValues` from discriminated unions and isn't a `ZodObject` for Swagger.
  const baseZod = objectSchema._zod as z.core.$ZodObjectInternals<T, C> & { run: ZodRunMethod };
  const originalRun = baseZod.run;
  Object.defineProperty(result, '_zod', {
    configurable: true,
    get(this: new () => object) {
      const cached = perClassZod.get(this);
      if (cached) return cached;

      const cls = this;
      const hydrate = (payload: ZodRunPayload): ZodRunPayload => {
        if (payload.issues.length === 0 && typeof payload.value === 'object' && payload.value !== null) {
          payload.value = Object.assign(new cls(), payload.value);
        }

        return payload;
      };
      const runObject = (payload: ZodRunPayload, ctx: z.core.ParseContextInternal): ZodRunPayload | Promise<ZodRunPayload> => {
        const r = originalRun.call(baseZod, payload, ctx);

        return r instanceof Promise ? r.then(hydrate) : hydrate(r);
      };
      const classZod = Object.create(baseZod) as { run: ZodRunMethod };
      classZod.run = (payload, ctx): ZodRunPayload | Promise<ZodRunPayload> => {
        if (!inHook || ctx.direction === 'backward') return runObject(payload, ctx);

        const input = inHook(payload.value);
        if (input instanceof Promise) {
          if (!ctx.async) throw new z.core.$ZodAsyncError();

          return input.then(async (value) => {
            payload.value = value;

            return runObject(payload, ctx);
          });
        }
        payload.value = input;

        return runObject(payload, ctx);
      };
      perClassZod.set(this, classZod);

      return classZod;
    },
  });

  // Zod's `safeParse`/`parse`/async variants on schema prototypes are closures over the
  // original schema instance (`(data, params) => parse.safeParse(inst, data, params)`) —
  // they ignore `this`, so our `_zod` getter would never fire. Route these through the
  // `z.core` helpers that take the schema explicitly, so `this` (the called class,
  // possibly a user subclass) propagates to our getter.
  result.safeParse = function safeParse(this, data, params) {
    return z.core.safeParse(this, data, params) as ReturnType<typeof result.safeParse>;
  };
  result.parse = function parse(this, data, params) {
    return z.core.parse(this, data, params);
  };
  result.safeParseAsync = async function safeParseAsync(this, data, params) {
    return z.core.safeParseAsync(this, data, params) as ReturnType<typeof result.safeParseAsync>;
  };
  result.parseAsync = async function parseAsync(this, data, params) {
    return z.core.parseAsync(this, data, params);
  };

  // Override Zod wrapper methods so they reference `result` (the DTO class) directly.
  // Without this, TestDto.optional() wraps the raw ZodObject, not TestDto,
  // so isZodDtoClass() misses the nested DTO during swagger generation.
  //
  // Casts: `ZodDtoClass<S>` is `Omit<$ZodNarrow<S, Self>, ZodDtoMethods> & ZodDtoMethods & new() => infer<S>`,
  // and zod 4.4+ tightened `$ZodNarrow` / `$InferObjectInput` structurally so tsc can't prove
  // `ZodOptional<ZodDtoClass<S>>` ↔ `ZodOptional<$ZodNarrow<S, Self>>` even though they're runtime-identical
  // (our `meta`/`describe` returning `ZodLazy` make the two incomparable outright) — hence `this: $ZodType`.
  // The cast-to-slot-type is the type-safe form of `as any` — we satisfy the declared property contract.
  result.optional = function (this: z.core.$ZodType) {
    return z.optional(this);
  } as typeof result.optional;
  result.nullable = function (this: z.core.$ZodType) {
    return z.nullable(this);
  } as typeof result.nullable;
  result.array = function (this: z.core.$ZodType) {
    return z.array(this);
  } as typeof result.array;
  // Same for the rest of the wrapping builders: Zod's own versions are bound to the raw object
  // schema, so the wrapper would parse without hydration — no instance, and `out` never fires.
  // `refine` isn't here: it clones via the `ZodObject` constructor, which `ZodDto(Base.refine(...))` relies on.
  result.exactOptional = function (this: z.core.$ZodType) {
    return z.exactOptional(this);
  } as typeof result.exactOptional;
  result.nullish = function (this: z.core.$ZodType) {
    return z.optional(z.nullable(this));
  } as typeof result.nullish;
  result.nonoptional = function (this: z.core.$ZodType, params?: Parameters<typeof result.nonoptional>[0]) {
    return z.nonoptional(this, params);
  } as typeof result.nonoptional;
  result.default = function (this: z.core.$ZodType, value: unknown) {
    return z._default(this, value as never);
  } as typeof result.default;
  result.prefault = function (this: z.core.$ZodType, value: unknown) {
    return z.prefault(this, value as never);
  } as typeof result.prefault;
  result.catch = function (this: z.core.$ZodType, value: unknown) {
    return z.catch(this, value as never);
  } as typeof result.catch;
  result.readonly = function (this: z.core.$ZodType) {
    return z.readonly(this);
  } as typeof result.readonly;
  result.or = function (this: z.core.$ZodType, other: z.core.SomeType) {
    return z.union([this, other]);
  } as typeof result.or;
  result.and = function (this: z.core.$ZodType, other: z.core.SomeType) {
    return z.intersection(this, other);
  } as typeof result.and;
  result.pipe = function (this: z.core.$ZodType, target: z.core.$ZodType) {
    return z.pipe(this, target as never);
  } as unknown as typeof result.pipe;
  result.transform = function (this: z.core.$ZodType, fn: Parameters<typeof z.transform>[0]) {
    return z.pipe(this, z.transform(fn) as never);
  } as unknown as typeof result.transform;
  // Zod's `meta`/`describe` clone the raw object schema into a plain `ZodObject` (no instance, inlined in Swagger).
  // Field-level metadata goes on a `z.lazy` wrapper instead — it parses through the class and Swagger emits
  // `{ oneOf: [$ref], ...meta }`. The getter form (`.meta()` without arguments) still reads the schema's own metadata.
  result.meta = function (this: z.core.$ZodType, ...args: [] | [z.core.GlobalMeta]) {
    return args.length === 0 ? objectSchema.meta() : z.lazy(() => this).meta(args[0]);
  } as typeof result.meta;
  result.describe = function (this: z.core.$ZodType, description: string) {
    return z.lazy(() => this).describe(description);
  } as typeof result.describe;

  // Delegate to raw objectSchema and re-wrap as a DTO.
  // Options don't forward: a narrowed/extended shape would invalidate `out`'s typed argument.
  // The `@ts-expect-error` is a deliberate local escape hatch: zod 4.4 tightened structural
  // shape inference inside `ZodObject.extend/omit/pick` such that our `ZodDtoMethods` interface's
  // `$ZodLooseShape` / `Mask<keyof S['shape']>` parameters and the new `ZodObject.*` overload
  // demands "may not sufficiently overlap" per tsc, even though the runtime semantics are
  // identical. If zod ever relaxes this back, the expect-error will fail and ping us to drop it.
  // @ts-expect-error — zod 4.4 ZodObject.extend overload tightening; runtime is correct.
  result.extend = (augmentation) => ZodDto(objectSchema.extend(augmentation));
  // @ts-expect-error — zod 4.4 ZodObject.omit overload tightening; runtime is correct.
  result.omit = (mask) => ZodDto(objectSchema.omit(mask));
  // @ts-expect-error — zod 4.4 ZodObject.pick overload tightening; runtime is correct.
  result.pick = (mask) => ZodDto(objectSchema.pick(mask));

  // Wrap the class in a Proxy so any Zod method defined on the schema's *prototype*
  // (Zod 4.4+ moved most methods there: `partial`, `required`, `merge`, `default`, etc.)
  // is reachable via property lookup with `this` bound to the schema. Own properties on
  // the DTO class — including all our explicit overrides above — take precedence.
  const proxy = new Proxy(result, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver);
      if (prop in objectSchema) {
        const v = (objectSchema as unknown as Record<string | symbol, unknown>)[prop as string];

        return typeof v === 'function' ? v.bind(objectSchema) : v;
      }

      return undefined;
    },
  }) as ZodDtoClass<z.ZodObject<T, C>>;

  notifyDtoCreated(proxy as ZodDtoClass);

  return proxy;
}
