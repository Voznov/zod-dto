import 'reflect-metadata';
import {
  type CallHandler,
  type ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  type NestInterceptor,
  UseInterceptors,
} from '@nestjs/common';
import { ApiExtraModels, ApiOperation, type ApiOperationOptions, ApiResponse } from '@nestjs/swagger';
import { toDto, type ToDtoOptions, type ZodDtoClass } from '@voznov/zod-dto';
import { catchError, from, mergeMap, type Observable, of } from 'rxjs';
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

type ExpressLikeResponse = { status(code: number): unknown; json(body: unknown): unknown; send?(body?: unknown): unknown };
type FastifyLikeResponse = { code(code: number): unknown; send(body?: unknown): unknown };
type ResponseBox = { entries?: RuntimeEntry[] };

const isExpressResponse = (res: object): res is ExpressLikeResponse =>
  typeof (res as ExpressLikeResponse).json === 'function' && typeof (res as ExpressLikeResponse).status === 'function';

const isFastifyResponse = (res: object): res is FastifyLikeResponse =>
  !isExpressResponse(res) && typeof (res as FastifyLikeResponse).send === 'function' && typeof (res as FastifyLikeResponse).code === 'function';

const isSupportedResponse = (res: unknown): res is ExpressLikeResponse | FastifyLikeResponse =>
  typeof res === 'object' && res !== null && (isExpressResponse(res) || isFastifyResponse(res));

const INTERNAL_ERROR_BODY = { statusCode: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Internal Server Error' };

const logger = new Logger('ZodResponseInterceptor');

const logFailure = (error: unknown): void => {
  const name = error instanceof Error ? error.constructor.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  logger.error(`${name}: ${message}`, error instanceof Error ? error.stack : undefined);
};

const parseReturn = async (entries: RuntimeEntry[], value: unknown): Promise<{ status: number; body: unknown }> => {
  let lastError: unknown;
  for (const entry of entries) {
    try {
      const body = await entry.serialize(value);

      return { status: entry.status, body };
    } catch (error: unknown) {
      lastError = error;
    }
  }
  throw lastError;
};

/**
 * Wraps this response's `json` / `send`, capturing whatever already wrapped them. Parsing happens on the way out, after interceptors,
 * and the spec status is applied after Nest's verb default. `entries` is cleared when the write starts.
 * A failed parse is logged and answered with 500 from here — this hook is the last writer.
 */
const attachWriteHook = (res: ExpressLikeResponse | FastifyLikeResponse): ResponseBox => {
  const box: ResponseBox = {};
  const applyStatus = (status: number) => {
    if (isExpressResponse(res)) res.status(status);
    else res.code(status);
  };
  const consume = (body: unknown, write: (value: unknown) => unknown) => {
    const entries = box.entries;
    if (!entries?.length) return write(body);
    box.entries = undefined;

    return parseReturn(entries, body).then(
      ({ status, body: parsed }) => {
        applyStatus(status);

        return write(parsed);
      },
      (error: unknown) => {
        logFailure(error);
        applyStatus(HttpStatus.INTERNAL_SERVER_ERROR);

        return write(INTERNAL_ERROR_BODY);
      },
    );
  };

  if (isExpressResponse(res)) {
    const json = res.json.bind(res);
    const send = typeof res.send === 'function' ? res.send.bind(res) : undefined;
    res.json = (body: unknown) => consume(body, json);
    // Nest calls `send(String(primitive))` or `send()` for null. `"true"` / `"false"` / a number are written
    // with `json`. Anything else is parsed as `undefined`, which fails the spec and becomes a 500.
    if (send) {
      res.send = (body?: unknown) => {
        const write = (value: unknown) => (typeof value === 'string' || ArrayBuffer.isView(value) ? send(value) : json(value));
        if (body == null) return consume(undefined, write);
        if (typeof body !== 'string' || !box.entries?.length) return consume(body, write);
        const alt = body === 'true' ? true : body === 'false' ? false : /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(body) ? Number(body) : undefined;
        if (typeof alt !== 'boolean' && typeof alt !== 'number') return consume(undefined, write);

        return consume(alt, json);
      };
    }

    return box;
  }
  if (isFastifyResponse(res)) {
    const send = res.send.bind(res);
    res.send = (body?: unknown) => consume(body, send);

    return box;
  }

  throw new Error('@ZodResponse: unsupported HTTP platform — response object has neither Express (.status/.json) nor Fastify (.code/.send) chain.');
};

/**
 * Per-method auto-registered interceptor. On a successful return it arms the write hook installed on this
 * response and passes the value on, so later interceptors still see it. Nest's `reply()` then calls `json`
 * (objects) or `send` (primitives on Express, everything on Fastify); the hook parses that body and sets the
 * spec status. A failed parse is logged and written as 500. An unsupported response fails at the start of
 * `intercept` with 500, before the handler runs.
 * An `HttpException` whose status matches a throws-entry is validated and re-thrown unchanged, so filters
 * own the error body. That path does not arm the hook.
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
    const res: unknown = ctx.switchToHttp().getResponse();
    if (!isSupportedResponse(res)) {
      const error = new Error('@ZodResponse: unsupported HTTP platform — response object has neither Express (.status/.json) nor Fastify (.code/.send) chain.');
      logFailure(error);
      throw new InternalServerErrorException();
    }
    const slot = this.returnEntries.length === 0 ? undefined : attachWriteHook(res);

    return next.handle().pipe(
      mergeMap((value: unknown) => {
        if (!slot) return of(value);
        slot.entries = this.returnEntries;

        return of(value);
      }),
      catchError((err: unknown) => from(this.handleThrow(err))),
    );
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
