import 'reflect-metadata';
import { isZodDtoClass, toDto, type ToDtoOptions, type ZodDtoClass, ZodDtoValidationError } from '@voznov/zod-dto';
import { z } from 'zod';
import { redecorateFromReflect } from './utils';

export type SchemaLike = z.ZodType | ZodDtoClass;

export const isSchemaLike = (value: unknown): value is SchemaLike => value instanceof z.ZodType || isZodDtoClass(value);

// Inlined (not re-exported from core): cross-module import widens this conditional type and disables the strict return-type check below.
type ToDtoResult<T extends SchemaLike> = T extends new () => infer U ? U : z.infer<T>;
export type Method<T extends SchemaLike> = (...args: never[]) => ToDtoResult<T> | Promise<ToDtoResult<T>>;

/** Thrown when a `@ZodSerialize`-decorated method returns a value that fails the schema */
export class ZodDtoSerializationError extends ZodDtoValidationError {}

export const resolveDesignReturnType = (target: object, propertyKey: string | symbol, decoratorName: string): SchemaLike => {
  const rt: unknown = Reflect.getMetadata('design:returntype', target, propertyKey);
  if (isSchemaLike(rt)) return rt;

  const rtName = rt instanceof Object && 'name' in rt && typeof rt.name === 'string' ? rt.name : 'unknown';
  throw new Error(
    `${decoratorName} on ${target.constructor.name}.${String(propertyKey)}: ` +
      `no Zod schema provided and design:returntype "${rtName}" is not a Zod schema. ` +
      `Pass it explicitly, e.g. ${decoratorName}(z.array(MySchema)).`,
  );
};

const resolveSerializeSchema = (schema: unknown, target: object, propertyKey: string | symbol): SchemaLike => {
  if (schema !== undefined && !isSchemaLike(schema)) {
    throw new Error(`@ZodSerialize on ${target.constructor.name}.${String(propertyKey)}: schema argument must be a Zod type or DTO class (got ${typeof schema}).`);
  }
  if (schema) return schema;

  return resolveDesignReturnType(target, propertyKey, '@ZodSerialize');
};

const wrapMethod =
  (decoratorName: string, wrapper: (originalMethod: Function) => Function): MethodDecorator =>
  (target, methodName, descriptor: PropertyDescriptor) => {
    const originalMethod = descriptor.value;
    if (typeof originalMethod !== 'function') {
      throw new Error(`${decoratorName}: ${target.constructor.name}.${String(methodName)} is not a method`);
    }

    descriptor.value = { [methodName]: wrapper(originalMethod) }[methodName as string];

    redecorateFromReflect(originalMethod, descriptor.value);
  };

/**
 * Method decorator that parses a method's return value through a Zod schema. On mismatch throws
 * `ZodDtoSerializationError` (or `options.errorClass`). Promise returns are awaited and parsed
 * via `safeParseAsync`. Use on services / repositories — for controller routes prefer `@ZodResponse`,
 * which adds Swagger emission.
 *
 * Loose form (`@ZodSerialize()`) resolves the schema from `design:returntype` at runtime; works for
 * single-DTO returns but not for `Array` / `Promise` / unions (TypeScript erases generics in metadata).
 */
export function ZodSerialize(schema?: undefined, options?: ToDtoOptions): MethodDecorator;
/** Strict: schema given → method return type compile-time-checked against schema output. */
export function ZodSerialize<S extends SchemaLike>(
  schema: S,
  options?: ToDtoOptions,
): <T extends Method<S>>(target: object, key: string | symbol, descriptor: TypedPropertyDescriptor<T>) => void;
export function ZodSerialize(schema?: z.ZodType, options?: ToDtoOptions): MethodDecorator {
  return (target, methodName, descriptor) => {
    const resolved = resolveSerializeSchema(schema, target, methodName);
    const serialize = toDto.with({ errorClass: ZodDtoSerializationError, ...options });
    wrapMethod(
      '@ZodSerialize',
      (originalMethod) =>
        function (this: unknown, ...args: unknown[]) {
          const out = originalMethod.apply(this, args);
          if (out instanceof Promise) {
            return out.then(async (v) => serialize.async(resolved, v));
          }

          return serialize(resolved, out);
        },
    )(target, methodName, descriptor);
  };
}
