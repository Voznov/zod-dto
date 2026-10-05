import { type z } from 'zod';

type ZodDtoMethods<S extends z.ZodObject> = {
  extend<U extends z.core.$ZodLooseShape>(shape: U): ZodDtoClass<z.ZodObject<z.core.util.Extend<S['shape'], U>, S['_zod']['config']>>;
  pick<M extends z.core.util.Mask<keyof S['shape']>>(
    mask: M & Record<Exclude<keyof M, keyof S['shape']>, never>,
  ): ZodDtoClass<z.ZodObject<z.core.util.Flatten<Pick<S['shape'], Extract<keyof S['shape'], keyof M>>>, S['_zod']['config']>>;
  omit<M extends z.core.util.Mask<keyof S['shape']>>(
    mask: M & Record<Exclude<keyof M, keyof S['shape']>, never>,
  ): ZodDtoClass<z.ZodObject<z.core.util.Flatten<Omit<S['shape'], Extract<keyof S['shape'], keyof M>>>, S['_zod']['config']>>;
  // The metadata goes on a `z.lazy` wrapper around the class (the `ZodObject` versions clone it into a plain object):
  // a field typed `MyDto.meta({...})` still parses to an instance and is still a `$ref` in Swagger.
  meta(): z.core.GlobalMeta | undefined;
  meta<Self extends z.core.SomeType>(this: Self, data: z.core.GlobalMeta): z.ZodLazy<Self>;
  describe<Self extends z.core.SomeType>(this: Self, description: string): z.ZodLazy<Self>;
};

/**
 * A DTO class. The optional `Self` generic narrows Zod's inferred output type
 * (via Zod's own `$ZodNarrow`) — pass it as `ZodDto<MyPoint>(...)` when subclassing
 * via `class MyPoint extends ZodDto<MyPoint>(...)`, and subclass methods will
 * propagate through `z.infer` in nested positions (`z.array(MyPoint)`,
 * `z.object({ p: MyPoint })`, discriminated unions, ...). Default `Self = z.infer<S>`
 * matches plain (non-subclassed) DTO behavior.
 */
export type ZodDtoClass<S extends z.ZodObject = z.ZodObject, Self = z.infer<S>> = Omit<z.core.$ZodNarrow<S, Self>, keyof ZodDtoMethods<S>> &
  ZodDtoMethods<S> &
  (new () => z.infer<S>);

/**
 * Any DTO class whose instances are `T` — for helpers that take a DTO class and return its instance:
 * `const load = <T extends object>(dto: AnyZodDtoClass<T>, row: unknown): T => toDto(dto, row)`.
 * `T` is inferred from the constructor, so subclasses with `declare`d fields, methods or a generic
 * parameter keep their own type (`ZodDtoClass<z.ZodObject, T>` doesn't accept a concrete DTO class).
 */
export type AnyZodDtoClass<T extends object = object> = z.core.$ZodType<object> & (new () => T);

export class ZodDtoBase {}

export const isZodDtoClass = (value: unknown): value is ZodDtoClass => typeof value === 'function' && (value === ZodDtoBase || value.prototype instanceof ZodDtoBase);
