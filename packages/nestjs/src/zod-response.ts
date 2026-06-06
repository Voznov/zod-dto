import 'reflect-metadata';
import { type CallHandler, type ExecutionContext, HttpException, Injectable, type NestInterceptor, UseInterceptors } from '@nestjs/common';
import { ApiExtraModels, ApiOperation, type ApiOperationOptions, ApiResponse } from '@nestjs/swagger';
import { toDto, type ToDtoOptions, type ZodDtoClass } from '@voznov/zod-dto';
import { catchError, EMPTY, from, mergeMap, type Observable, of } from 'rxjs';
import { z } from 'zod';
import { applySwaggerDecorators, unwrapSimpleOneOf } from './swagger';
import { isSchemaLike, resolveDesignReturnType, type SchemaLike, ZodDtoSerializationError } from './zod-serialize';

/**
 * Spec for one declared HTTP status. Independent optional fields:
 * - `schema` validates the method's return value and contributes to the `Method<...>` constraint.
 * - `throws` validates `HttpException.getResponse()` when the thrown status matches this spec's `status`.
 *
 * Both fields can be set on the same spec — useful when a status describes both a successful return and a
 * conventional exception body (e.g. `200` for `UserDto` returns + alt-shape thrown via `HttpException(200, …)`),
 * or when you want one entry to document both sides of the same status code.
 */
export type ResponseSpec<S extends SchemaLike = SchemaLike, T extends SchemaLike = SchemaLike> = {
  schema?: S;
  throws?: T;
  status?: number;
  description?: string;
} & ToDtoOptions;

/** Schemas that participate in the method's return type — every spec that has `schema` set. */
type ReturnSchemas<Ss extends readonly ResponseSpec[]> = Extract<Ss[number], { schema: SchemaLike }>['schema'];

// Inlined locally (rather than imported from zod-serialize.ts): cross-module imports widen this conditional
// type and disable the strict return-type check on the overloads below.
type ToDtoResult<T extends SchemaLike> = T extends new () => infer U ? U : z.infer<T>;
type Method<T extends SchemaLike> = (...args: never[]) => ToDtoResult<T> | Promise<ToDtoResult<T>>;

type RuntimeEntry = { status: number; serialize: (value: unknown) => Promise<unknown> };

type ExpressLikeResponse = { status(code: number): { json(body: unknown): unknown } };
type FastifyLikeResponse = { code(code: number): { send(body: unknown): unknown } };

/**
 * Platform-agnostic response write — Express exposes `.status(s).json(b)`, Fastify reply exposes
 * `.code(s).send(b)`. Feature-detect rather than DI-inject `HttpAdapterHost` so the interceptor stays
 * usable when constructed manually (the current `@ZodResponse` path does `new ZodResponseInterceptor(...)`).
 */
const writePlatformResponse = (res: unknown, status: number, body: unknown): void => {
  if (typeof (res as { json?: unknown }).json === 'function' && typeof (res as ExpressLikeResponse).status === 'function') {
    (res as ExpressLikeResponse).status(status).json(body);
  } else if (typeof (res as { send?: unknown }).send === 'function' && typeof (res as FastifyLikeResponse).code === 'function') {
    (res as FastifyLikeResponse).code(status).send(body);
  } else {
    throw new Error('@ZodResponse: unsupported HTTP platform — response object has neither Express (.status/.json) nor Fastify (.code/.send) chain.');
  }
};

/**
 * Per-method auto-registered interceptor. Owns the whole `@ZodResponse` transformation:
 * - on a successful method return — tries each return-entry's `serialize(value)`; the first one that resolves
 *   wins, then writes the response directly via the platform's native chain (Express `res.status(s).json(b)`
 *   or Fastify `reply.code(s).send(b)`, picked by feature-detect), then emits `EMPTY` so NestJS's default
 *   `applicationRef.reply()` doesn't run a second `res.status(verbDefault)` over the dispatched status.
 * - on an `HttpException` whose status matches a declared throws-entry — validates the exception body via
 *   that entry's `serialize`. Shape drift surfaces as `ZodDtoSerializationError`; on success, the original
 *   exception re-throws so the standard exception filter chain runs (we deliberately don't write throws-side
 *   directly — filters own error-body shape).
 *
 * Composition note: emitting `EMPTY` after the write means upstream interceptors that *transform* the body
 * (envelope, msgpack, ...) are bypassed by design — `@ZodResponse` is a terminal response contract that
 * defends what it declared in Swagger. Observation interceptors that hook on completion (`finalize`,
 * `tap({ complete })`) still fire normally — `EMPTY` completes cleanly through the pipe.
 *
 * Entries arrive pre-bound to their Zod schema and `ToDtoOptions` — the interceptor is schema-agnostic and
 * only juggles statuses and `(unknown) => Promise<unknown>` serializers.
 */
@Injectable()
export class ZodResponseInterceptor implements NestInterceptor {
  constructor(
    private readonly returnEntries: RuntimeEntry[],
    private readonly throwsEntries: RuntimeEntry[],
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      mergeMap((value: unknown) => (this.returnEntries.length === 0 ? of(value) : this.writeReturn(ctx, value))),
      catchError((err: unknown) => from(this.handleThrow(err))),
    );
  }

  private writeReturn(ctx: ExecutionContext, value: unknown): Observable<never> {
    return from(this.parseReturn(value)).pipe(
      mergeMap(({ status, body }) => {
        writePlatformResponse(ctx.switchToHttp().getResponse<unknown>(), status, body);

        return EMPTY;
      }),
    );
  }

  private async parseReturn(value: unknown): Promise<{ status: number; body: unknown }> {
    let lastError: unknown;
    for (const entry of this.returnEntries) {
      try {
        const body = await entry.serialize(value);

        return { status: entry.status, body };
      } catch (error: unknown) {
        lastError = error;
      }
    }
    throw lastError;
  }

  private async handleThrow(err: unknown): Promise<never> {
    if (!(err instanceof HttpException)) throw err;
    const matched = this.throwsEntries.find((entry) => entry.status === err.getStatus());
    if (!matched) throw err;
    // Throws ZodDtoSerializationError on shape drift; on success we discard the parsed value and re-throw the original exception untouched.
    await matched.serialize(err.getResponse());
    throw err;
  }
}

/**
 * Method decorator for controller routes — runtime parses the return value (and optionally `HttpException`
 * bodies) through declared Zod schemas, auto-emits `@ApiResponse` Swagger metadata (and `@ApiExtraModels`
 * for inner DTO refs), and dispatches `res.status(spec.status)` on the matched return spec. The second
 * argument is forwarded to `@ApiOperation` (`summary` / `tags` / `description` / `deprecated` / `operationId`)
 * so no separate decorator stacking.
 *
 * First-argument shapes:
 * - a Zod schema or DTO class — simplest form, defaults `status` to 200;
 * - a `ResponseSpec` — `{ schema?, throws?, status?, description? }` plus `ToDtoOptions`;
 * - an array of `ResponseSpec` — multi-response. Each spec's `schema` contributes to the method's return-type
 *   union; each spec's `throws` validates `HttpException.getResponse()` when the thrown status matches;
 * - `undefined` (loose form) — resolves from `design:returntype` metadata. Works only for single-DTO
 *   returns; `Promise<...>` / `Array<...>` erase generics, so pass the schema explicitly.
 */
export function ZodResponse<S extends SchemaLike>(
  schema?: S,
  operation?: ApiOperationOptions,
): <T extends Method<S>>(target: object, key: string | symbol, descriptor: TypedPropertyDescriptor<T>) => void;
export function ZodResponse<S extends SchemaLike>(
  response: ResponseSpec<S>,
  operation?: ApiOperationOptions,
): <T extends Method<S>>(target: object, key: string | symbol, descriptor: TypedPropertyDescriptor<T>) => void;
export function ZodResponse<const Specs extends readonly [ResponseSpec, ...ResponseSpec[]]>(
  responses: Specs,
  operation?: ApiOperationOptions,
): <T extends Method<ReturnSchemas<Specs>>>(target: object, key: string | symbol, descriptor: TypedPropertyDescriptor<T>) => void;
export function ZodResponse(arg?: SchemaLike | ResponseSpec | ResponseSpec[], operation?: ApiOperationOptions): MethodDecorator {
  return (target, methodName, descriptor) => {
    const specs = Array.isArray(arg) ? arg : [arg === undefined || isSchemaLike(arg) ? { schema: arg } : arg];
    if (specs.length === 0) throw new Error(`@ZodResponse on ${target.constructor.name}.${String(methodName)}: array argument must not be an empty list`);

    const innerSchemas = new Set<ZodDtoClass>();
    const returnEntries: RuntimeEntry[] = [];
    const throwsEntries: RuntimeEntry[] = [];

    for (const {
      throws,
      schema = throws === undefined ? resolveDesignReturnType(target, methodName, '@ZodResponse') : undefined,
      status = 200,
      description,
      ...toDtoOpts
    } of specs) {
      toDtoOpts.errorClass ??= ZodDtoSerializationError;
      const serializeWith = toDto.with(toDtoOpts);

      if (schema !== undefined) returnEntries.push({ status, serialize: async (value) => serializeWith.async(schema, value) });
      if (throws !== undefined) throwsEntries.push({ status, serialize: async (value) => serializeWith.async(throws, value) });

      const declared = [...new Set([schema, throws].filter(Boolean))].map(applySwaggerDecorators);
      declared.forEach(({ innerSchemas: iS }) => iS.forEach((inner) => innerSchemas.add(inner)));

      const variants = declared.map(({ so }) => unwrapSimpleOneOf(so));
      const schemaForApi = variants.length === 1 ? variants[0] : { oneOf: variants };
      ApiResponse({ status, description, schema: schemaForApi })(target, methodName, descriptor);
    }
    if (innerSchemas.size > 0) {
      const classTarget = typeof target === 'function' ? target : target.constructor;
      ApiExtraModels(...innerSchemas)(classTarget);
    }

    if (operation) ApiOperation(operation)(target, methodName, descriptor);

    UseInterceptors(new ZodResponseInterceptor(returnEntries, throwsEntries))(target, methodName, descriptor);
  };
}
