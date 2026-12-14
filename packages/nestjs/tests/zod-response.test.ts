import 'reflect-metadata';
import { AsyncLocalStorage } from 'node:async_hooks';
import { type CallHandler, type ExecutionContext, HttpException, InternalServerErrorException, Logger, type NestInterceptor } from '@nestjs/common';
import { type ApiOperationOptions } from '@nestjs/swagger';
import { ZodDto, ZodDtoValidationError } from '@voznov/zod-dto';
import { defer, firstValueFrom, from, lastValueFrom, of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type ResponseSpec, ZodResponse, ZodResponseInterceptor } from '../src/zod-response';
import { ZodDtoSerializationError } from '../src/zod-serialize';

class UserDto extends ZodDto(z.object({ id: z.uuid(), name: z.string(), pwd: z.string() }), { out: ({ pwd: _p, ...rest }) => rest }) {}

type ResponseArg = z.ZodType | ResponseSpec | readonly ResponseSpec[];
const decorateAsResponse = <T extends object>(target: T, key: keyof T & string, returnType: unknown, response?: ResponseArg, operation?: ApiOperationOptions) => {
  if (returnType !== undefined) Reflect.defineMetadata('design:returntype', returnType, target, key);
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (!desc) throw new Error(`no descriptor for ${key}`);
  (response === undefined ? ZodResponse(undefined, operation) : (ZodResponse as (r: ResponseArg, o?: ApiOperationOptions) => MethodDecorator)(response, operation))(
    target,
    key,
    desc,
  );
  Object.defineProperty(target, key, desc);
};

const API_RESPONSE_KEY = 'swagger/apiResponse';
const API_OPERATION_KEY = 'swagger/apiOperation';
const API_EXTRA_MODELS_KEY = 'swagger/apiExtraModels';
const INTERCEPTORS_KEY = '__interceptors__';
const INTERNAL_ERROR_BODY = { statusCode: 500, message: 'Internal Server Error' };

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

// `@ZodResponse` doesn't wrap the method. The interceptor arms `res.json`, and Nest's `reply()` is what
// calls it. This helper does that second step after the observable emits, so `result` is the parsed body.
const invokeViaInterceptor = async <T extends object>(
  instance: T,
  method: keyof T & string,
  ...args: unknown[]
): Promise<{ result: unknown; status: number | undefined; error?: unknown }> => {
  const interceptors: NestInterceptor[] = (Reflect.getMetadata(INTERCEPTORS_KEY, (instance as Record<string, unknown>)[method] as object) as NestInterceptor[] | undefined) ?? [];
  const interceptor = interceptors.find((i) => i instanceof ZodResponseInterceptor);
  if (!interceptor) throw new Error(`No ZodResponseInterceptor on ${method}`);

  type MockRes = { status: (code: number) => MockRes; json: (body: unknown) => MockRes };
  const statusMock = vi.fn<(code: number) => MockRes>();
  const jsonMock = vi.fn<(body: unknown) => MockRes>();
  const mockRes: MockRes = { status: statusMock, json: jsonMock };
  statusMock.mockReturnValue(mockRes);
  jsonMock.mockReturnValue(mockRes);
  const mockCtx = { switchToHttp: () => ({ getResponse: () => mockRes }) } as unknown as ExecutionContext;

  const handler: CallHandler = {
    handle: () =>
      defer(() => {
        try {
          const v = ((instance as Record<string, (...a: unknown[]) => unknown>)[method] as (...a: unknown[]) => unknown).apply(instance, args);

          return v instanceof Promise ? from(v) : of(v);
        } catch (e) {
          return throwError(() => e);
        }
      }),
  };

  const originalJson = mockRes.json;
  try {
    const emitted: unknown = await firstValueFrom(interceptor.intercept(mockCtx, handler));
    if (mockRes.json !== originalJson) await mockRes.json(emitted);
    const wroteBody = jsonMock.mock.calls.length > 0;

    return { result: wroteBody ? jsonMock.mock.calls.at(-1)?.[0] : emitted, status: statusMock.mock.calls.at(-1)?.[0] };
  } catch (error) {
    return { result: undefined, error, status: statusMock.mock.calls.at(-1)?.[0] };
  }
};

describe('ZodResponse — runtime serialization (via interceptor)', () => {
  it('parses return value through the schema (DTO class)', async () => {
    class C {
      findOne(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'Ada', pwd: 'secret' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'findOne', UserDto, UserDto);
    const { result } = await invokeViaInterceptor(new C(), 'findOne');
    expect(result).toBeInstanceOf(UserDto);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ id: '00000000-0000-4000-8000-000000000000', name: 'Ada' });
  });

  it('rejects with ZodDtoSerializationError on invalid return', async () => {
    class C {
      broken(): UserDto {
        return { id: 'bad', name: 'X', pwd: 'y' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'broken', UserDto, UserDto);
    const { result, status } = await invokeViaInterceptor(new C(), 'broken');
    expect(status).toBe(500);
    expect(result).toEqual(INTERNAL_ERROR_BODY);
    expect(Logger.prototype.error).toHaveBeenCalled();
  });
});

describe('ZodResponse — ApiResponse metadata (simple form)', () => {
  it('sets metadata at default status 200 with a $ref-bearing schema for a DTO class', () => {
    class C {
      findOne(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'findOne', UserDto, UserDto);
    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.findOne);
    expect(meta).toBeDefined();
    expect(meta).toHaveProperty('200');
    expect(meta['200']).toMatchObject({ schema: expect.any(Object) });
  });
});

describe('ZodResponse — ApiResponse metadata (spec form)', () => {
  it('overrides status from { status }', () => {
    class C {
      create(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'create', UserDto, { schema: UserDto, status: 201 });
    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.create);
    expect(meta).toHaveProperty('201');
    expect(meta).not.toHaveProperty('200');
  });

  it('passes description through (response description)', () => {
    class C {
      get(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, { schema: UserDto, description: 'fetched user' });
    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.get);
    expect(meta['200'].description).toBe('fetched user');
  });

  it('respects ToDtoOptions on the spec (errorClass / observers)', async () => {
    class CustomError extends ZodDtoValidationError {}
    const seen: unknown[] = [];
    class C {
      get(): UserDto {
        return { id: 'bad', name: 'X', pwd: 'y' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, { schema: UserDto, errorClass: CustomError, observers: [(v) => seen.push(v)] });
    const { result, status } = await invokeViaInterceptor(new C(), 'get');
    expect(status).toBe(500);
    expect(result).toEqual(INTERNAL_ERROR_BODY);
    expect(seen).toHaveLength(0);
    expect(vi.mocked(Logger.prototype.error).mock.calls.some(([message]) => String(message).includes('CustomError'))).toBe(true);
  });
});

describe('ZodResponse — ApiOperation forwarding (2nd argument)', () => {
  it('forwards summary into ApiOperation metadata', () => {
    class C {
      get(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, UserDto, { summary: 'Get current user' });
    const op = Reflect.getMetadata(API_OPERATION_KEY, C.prototype.get);
    expect(op).toMatchObject({ summary: 'Get current user' });
  });

  it('forwards full ApiOperationOptions (tags / deprecated / operationId / description)', () => {
    class C {
      get(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, UserDto, { tags: ['users'], deprecated: true, operationId: 'getUser', description: 'Returns the current user' });
    const op = Reflect.getMetadata(API_OPERATION_KEY, C.prototype.get);
    expect(op).toMatchObject({ tags: ['users'], deprecated: true, operationId: 'getUser', description: 'Returns the current user' });
  });

  it('omits ApiOperation metadata when operation argument is not provided', () => {
    class C {
      get(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, UserDto);
    const op = Reflect.getMetadata(API_OPERATION_KEY, C.prototype.get);
    expect(op).toBeUndefined();
  });
});

describe('ZodResponse — multi-response (array form)', () => {
  class NotFoundDto extends ZodDto(z.object({ kind: z.literal('not-found'), id: z.string() })) {}
  class UserShapeDto extends ZodDto(z.object({ kind: z.literal('user'), id: z.uuid(), name: z.string() })) {}

  it('emits one ApiResponse per spec at the declared statuses', () => {
    class C {
      get(): UserShapeDto | NotFoundDto {
        return { kind: 'user', id: '00000000-0000-4000-8000-000000000000', name: 'A' };
      }
    }
    decorateAsResponse(C.prototype, 'get', Object, [
      { schema: UserShapeDto, status: 200, description: 'Found' },
      { schema: NotFoundDto, status: 404, description: 'Not found' },
    ]);

    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.get);
    expect(meta).toHaveProperty('200');
    expect(meta).toHaveProperty('404');
    expect(meta['200'].description).toBe('Found');
    expect(meta['404'].description).toBe('Not found');
  });

  it('parses return against the union of schemas — success path picks the matching variant', async () => {
    class C {
      get(mode: 'ok' | 'err'): UserShapeDto | NotFoundDto {
        return mode === 'ok' ? { kind: 'user', id: '00000000-0000-4000-8000-000000000000', name: 'A' } : { kind: 'not-found', id: 'x' };
      }
    }
    decorateAsResponse(C.prototype, 'get', Object, [
      { schema: UserShapeDto, status: 200 },
      { schema: NotFoundDto, status: 404 },
    ]);

    const ok = await invokeViaInterceptor(new C(), 'get', 'ok');
    const err = await invokeViaInterceptor(new C(), 'get', 'err');
    expect(ok.result).toBeInstanceOf(UserShapeDto);
    expect(ok.result).toMatchObject({ kind: 'user' });
    expect(err.result).toBeInstanceOf(NotFoundDto);
    expect(err.result).toMatchObject({ kind: 'not-found' });
    expect(err.status).toBe(404);
  });

  it('parses return against the union of schemas — neither shape matches → ZodDtoSerializationError', async () => {
    class C {
      get(): UserShapeDto | NotFoundDto {
        return { kind: 'other' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', Object, [
      { schema: UserShapeDto, status: 200 },
      { schema: NotFoundDto, status: 404 },
    ]);
    const { result, status } = await invokeViaInterceptor(new C(), 'get');
    expect(status).toBe(500);
    expect(result).toEqual(INTERNAL_ERROR_BODY);
  });

  it('rejects empty array argument with a readable error', () => {
    class C {
      get(): UserDto {
        return null as never;
      }
    }
    expect(() => decorateAsResponse(C.prototype, 'get', UserDto, [])).toThrow(/array argument must not be an empty list/);
  });
});

describe('ZodResponse — schema variations', () => {
  it('z.array(DtoClass): array schema + DTO registered via ApiExtraModels', () => {
    class C {
      list(): UserDto[] {
        return [] as never;
      }
    }
    decorateAsResponse(C.prototype, 'list', Array, z.array(UserDto));
    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.list);
    expect(meta['200'].schema).toMatchObject({ type: 'array' });

    const extras: unknown[] | undefined = Reflect.getMetadata(API_EXTRA_MODELS_KEY, C);
    expect(extras).toBeDefined();
    expect(extras).toContain(UserDto);
  });

  it('z.union of DTOs: registers all branches via ApiExtraModels', () => {
    class ErrorDto extends ZodDto(z.object({ code: z.string() })) {}
    class C {
      either(): UserDto | ErrorDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'either', Object, z.union([UserDto, ErrorDto]));
    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.either);
    expect(meta).toHaveProperty('200');
    expect(meta['200'].schema).toBeDefined();

    const extras: unknown[] | undefined = Reflect.getMetadata(API_EXTRA_MODELS_KEY, C);
    expect(extras).toEqual(expect.arrayContaining([UserDto, ErrorDto]));
  });

  it('z.record(key, DtoClass): object schema + DTO registered via ApiExtraModels', () => {
    class C {
      map(): Record<string, UserDto> {
        return {} as never;
      }
    }
    decorateAsResponse(C.prototype, 'map', Object, z.record(z.string(), UserDto));
    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.map);
    expect(meta['200'].schema).toMatchObject({ type: 'object' });

    const extras: unknown[] | undefined = Reflect.getMetadata(API_EXTRA_MODELS_KEY, C);
    expect(extras).toContain(UserDto);
  });

  it('z.tuple of DTOs: array schema + all DTOs registered via ApiExtraModels', () => {
    class ErrorDto extends ZodDto(z.object({ code: z.string() })) {}
    class C {
      pair(): [UserDto, ErrorDto] {
        return [] as never;
      }
    }
    decorateAsResponse(C.prototype, 'pair', Array, z.tuple([UserDto, ErrorDto]));
    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.pair);
    expect(meta['200'].schema).toMatchObject({ type: 'array', minItems: 2, maxItems: 2 });

    const extras: unknown[] | undefined = Reflect.getMetadata(API_EXTRA_MODELS_KEY, C);
    expect(extras).toEqual(expect.arrayContaining([UserDto, ErrorDto]));
  });

  it('primitive schema (z.string()): inline type, no ApiExtraModels', () => {
    class C {
      ping(): string {
        return 'pong' as never;
      }
    }
    decorateAsResponse(C.prototype, 'ping', String, z.string());
    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.ping);
    expect(meta['200'].schema).toMatchObject({ type: 'string' });

    const extras: unknown[] | undefined = Reflect.getMetadata(API_EXTRA_MODELS_KEY, C);
    expect(extras ?? []).toHaveLength(0);
  });
});

describe('ZodResponse — schema resolution', () => {
  it('resolves schema from design:returntype when arg omitted', async () => {
    class C {
      findOne(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'findOne', UserDto);
    const { result } = await invokeViaInterceptor(new C(), 'findOne');
    expect(result).toBeInstanceOf(UserDto);
    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.findOne);
    expect(meta).toHaveProperty('200');
  });

  it('throws when no schema and design:returntype is non-Zod', () => {
    class C {
      foo() {
        return 'x' as never;
      }
    }
    expect(() => decorateAsResponse(C.prototype, 'foo', String)).toThrow(/design:returntype "String" is not a Zod schema/);
  });
});

describe('ZodResponse — status dispatch (via interceptor)', () => {
  it('always registers ZodResponseInterceptor on the method', () => {
    class C {
      get(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, UserDto);
    const interceptors: unknown[] | undefined = Reflect.getMetadata(INTERCEPTORS_KEY, C.prototype.get);
    expect(interceptors?.some((i) => i instanceof ZodResponseInterceptor)).toBe(true);
  });

  it('dispatches the matched return spec status', async () => {
    class C {
      get(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, { schema: UserDto, status: 201 });
    const { status } = await invokeViaInterceptor(new C(), 'get');
    expect(status).toBe(201);
  });

  it('defaults the dispatched status to 200 when the matched return spec has no explicit status', async () => {
    class C {
      get(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, UserDto);
    const { status } = await invokeViaInterceptor(new C(), 'get');
    expect(status).toBe(200);
  });

  it('dispatches status for primitive returns too', async () => {
    class C {
      ping(): boolean {
        return true as never;
      }
    }
    decorateAsResponse(C.prototype, 'ping', Boolean, { schema: z.boolean(), status: 202 });
    const { result, status } = await invokeViaInterceptor(new C(), 'ping');
    expect(result).toBe(true);
    expect(status).toBe(202);
  });
});

describe('ZodResponse — throws-marked spec (exception body validation via interceptor)', () => {
  class NotFoundBody extends ZodDto(z.object({ kind: z.literal('not-found'), id: z.string() })) {}

  it('lets HttpException through untouched when body matches the throws-marked spec', async () => {
    class C {
      get(): UserDto {
        throw new HttpException({ kind: 'not-found', id: 'abc' }, 404);
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, [
      { schema: UserDto, status: 200 },
      { throws: NotFoundBody, status: 404 },
    ]);
    const { error } = await invokeViaInterceptor(new C(), 'get');
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(404);
    expect((error as HttpException).getResponse()).toEqual({ kind: 'not-found', id: 'abc' });
  });

  it('throws ZodDtoSerializationError on shape drift (body does not match the declared throws schema)', async () => {
    class C {
      get(): UserDto {
        throw new HttpException({ kind: 'wrong-kind' }, 404);
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, [
      { schema: UserDto, status: 200 },
      { throws: NotFoundBody, status: 404 },
    ]);
    const { error } = await invokeViaInterceptor(new C(), 'get');
    expect(error).toBeInstanceOf(ZodDtoSerializationError);
  });

  it('passes through HttpException whose status is not declared as a throws spec', async () => {
    class C {
      get(): UserDto {
        throw new HttpException({ message: 'forbidden' }, 403);
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, [
      { schema: UserDto, status: 200 },
      { throws: NotFoundBody, status: 404 },
    ]);
    const { error } = await invokeViaInterceptor(new C(), 'get');
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(403);
  });

  it('passes through non-HttpException throws (vanilla Error)', async () => {
    class C {
      get(): UserDto {
        throw new Error('boom');
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, [
      { schema: UserDto, status: 200 },
      { throws: NotFoundBody, status: 404 },
    ]);
    const { error } = await invokeViaInterceptor(new C(), 'get');
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('boom');
  });

  it('does not validate exception bodies when no throws-marked specs are declared', async () => {
    class C {
      get(): UserDto {
        throw new HttpException({ kind: 'completely-wrong' }, 404);
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, [
      { schema: UserDto, status: 200 },
      { schema: NotFoundBody, status: 404 },
    ]);
    const { error } = await invokeViaInterceptor(new C(), 'get');
    expect(error).toBeInstanceOf(HttpException);
    expect(error).not.toBeInstanceOf(ZodDtoSerializationError);
  });

  it('async: validates HttpException body across the promise boundary', async () => {
    class C {
      async get(): Promise<UserDto> {
        throw new HttpException({ kind: 'wrong-kind' }, 404);
      }
    }
    decorateAsResponse(C.prototype, 'get', Promise, [
      { schema: UserDto, status: 200 },
      { throws: NotFoundBody, status: 404 },
    ]);
    const { error } = await invokeViaInterceptor(new C(), 'get');
    expect(error).toBeInstanceOf(ZodDtoSerializationError);
  });

  it('throws-marked specs do not participate in return-value validation', async () => {
    class C {
      get(): UserDto {
        // Returning a NotFoundBody-shaped value where only UserDto is a return spec → no return spec matches → throws.
        return { kind: 'not-found', id: 'abc' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', Object, [
      { schema: UserDto, status: 200 },
      { throws: NotFoundBody, status: 404 },
    ]);
    const { result, status } = await invokeViaInterceptor(new C(), 'get');
    expect(status).toBe(500);
    expect(result).toEqual(INTERNAL_ERROR_BODY);
  });

  it('still emits ApiResponse metadata for throws-marked specs', () => {
    class C {
      get(): UserDto {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A', pwd: 'b' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserDto, [
      { schema: UserDto, status: 200 },
      { throws: NotFoundBody, status: 404, description: 'Not found' },
    ]);
    const meta = Reflect.getMetadata(API_RESPONSE_KEY, C.prototype.get);
    expect(meta).toHaveProperty('200');
    expect(meta).toHaveProperty('404');
    expect(meta['404'].description).toBe('Not found');
  });
});

// Drives the interceptor, then the platform write (`json` or `send`) the same way Nest's `reply()` does.
type PlatformProbe = { expressStatus?: number; expressBody?: unknown; fastifyCode?: number; fastifyBody?: unknown };
const driveInterceptor = async <T extends object>(instance: T, method: keyof T & string, makeRes: () => unknown, ...args: unknown[]): Promise<unknown> => {
  const interceptors = (Reflect.getMetadata(INTERCEPTORS_KEY, (instance as Record<string, unknown>)[method] as object) as NestInterceptor[] | undefined) ?? [];
  const interceptor = interceptors.find((i) => i instanceof ZodResponseInterceptor);
  if (!interceptor) throw new Error(`No ZodResponseInterceptor on ${method}`);
  const res = makeRes();
  const ctx = {
    switchToHttp: () => ({ getResponse: () => res }),
    getClass: () => instance.constructor,
    getHandler: () => (instance as Record<string, unknown>)[method],
  } as unknown as ExecutionContext;
  const handler: CallHandler = {
    handle: () =>
      defer(() => {
        try {
          const v = ((instance as Record<string, (...a: unknown[]) => unknown>)[method] as (...a: unknown[]) => unknown).apply(instance, args);

          return v instanceof Promise ? from(v) : of(v);
        } catch (e) {
          return throwError(() => e);
        }
      }),
  };
  const emitted = await lastValueFrom(interceptor.intercept(ctx, handler));
  const writable = res as { json?: (body: unknown) => unknown; send?: (body: unknown) => unknown };
  if (typeof writable.json === 'function') await writable.json(emitted);
  else if (typeof writable.send === 'function') await writable.send(emitted);

  return res;
};

describe('ZodResponse — platform-agnostic write (Express vs Fastify feature detection)', () => {
  class UserShape extends ZodDto(z.object({ id: z.uuid(), name: z.string() })) {}

  it('writes via Express chain (.status().json()) when the response exposes .json', async () => {
    class C {
      get(): UserShape {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserShape, { schema: UserShape, status: 201 });
    const probe: PlatformProbe = {};
    const makeExpressRes = () => {
      const r = {
        status(code: number) {
          probe.expressStatus = code;

          return r;
        },
        json(body: unknown) {
          probe.expressBody = body;

          return r;
        },
      };

      return r;
    };
    await driveInterceptor(new C(), 'get', makeExpressRes);
    expect(probe.expressStatus).toBe(201);
    expect(probe.expressBody).toMatchObject({ id: '00000000-0000-4000-8000-000000000000', name: 'A' });
    expect(probe.fastifyCode).toBeUndefined();
  });

  it('writes via Fastify chain (.code().send()) when the response exposes .send but not .json', async () => {
    class C {
      get(): UserShape {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserShape, { schema: UserShape, status: 202 });
    const probe: PlatformProbe = {};
    const makeFastifyRes = () => {
      const r = {
        code(c: number) {
          probe.fastifyCode = c;

          return r;
        },
        send(body: unknown) {
          probe.fastifyBody = body;

          return r;
        },
      };

      return r;
    };
    await driveInterceptor(new C(), 'get', makeFastifyRes);
    expect(probe.fastifyCode).toBe(202);
    expect(probe.fastifyBody).toMatchObject({ id: '00000000-0000-4000-8000-000000000000', name: 'A' });
    expect(probe.expressStatus).toBeUndefined();
  });

  it('throws a clear error when neither Express nor Fastify chain is detected', async () => {
    class C {
      get(): UserShape {
        return { id: '00000000-0000-4000-8000-000000000000', name: 'A' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserShape, UserShape);
    await expect(driveInterceptor(new C(), 'get', () => ({}))).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(vi.mocked(Logger.prototype.error).mock.calls.some(([message]) => String(message).includes('unsupported HTTP platform'))).toBe(true);
  });
});

describe('ZodResponse — write hook on the response', () => {
  class UserShape extends ZodDto(z.object({ id: z.uuid(), name: z.string() })) {}
  const id = '00000000-0000-4000-8000-000000000000';

  const expressProbe = () => {
    const probe: { status?: number; body?: unknown; sent?: unknown } = {};
    const res = {
      status(code: number) {
        probe.status = code;

        return res;
      },
      json(body: unknown) {
        probe.body = body;

        return res.send(JSON.stringify(body));
      },
      send(body: unknown) {
        probe.sent = body;

        return res;
      },
    };

    return { probe, res };
  };

  const fastifyProbe = () => {
    const probe: { status?: number; body?: unknown } = {};
    const res = {
      code(c: number) {
        probe.status = c;

        return res;
      },
      send(body: unknown) {
        probe.body = body;

        return res;
      },
    };

    return { probe, res };
  };

  const run = async <T extends object>(instance: T, method: keyof T & string, res: object, ...args: unknown[]): Promise<unknown> => {
    const interceptors = (Reflect.getMetadata(INTERCEPTORS_KEY, (instance as Record<string, unknown>)[method] as object) as NestInterceptor[] | undefined) ?? [];
    const interceptor = interceptors.find((i) => i instanceof ZodResponseInterceptor);
    if (!interceptor) throw new Error(`No ZodResponseInterceptor on ${method}`);
    const ctx = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ExecutionContext;
    const handler: CallHandler = {
      handle: () =>
        defer(() => {
          try {
            const v = ((instance as Record<string, (...a: unknown[]) => unknown>)[method] as (...a: unknown[]) => unknown).apply(instance, args);

            return v instanceof Promise ? from(v) : of(v);
          } catch (e) {
            return throwError(() => e);
          }
        }),
    };

    return lastValueFrom(interceptor.intercept(ctx, handler));
  };

  it('parses on Express json after the default status, and leaves send to that json', async () => {
    class C {
      get(): UserShape {
        return { id, name: 'A' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserShape, { schema: UserShape, status: 201 });
    const { probe, res } = expressProbe();
    const emitted = await run(new C(), 'get', res);
    expect(probe.body).toBeUndefined();
    res.status(200);
    await res.json(emitted);
    expect(probe.status).toBe(201);
    expect(probe.body).toBeInstanceOf(UserShape);
    expect(probe.sent).toBe(JSON.stringify({ id, name: 'A' }));
  });

  it('parses the body json receives, including one changed after the interceptor', async () => {
    class C {
      get(): UserShape {
        return { id, name: 'A' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserShape, UserShape);
    const { probe, res } = expressProbe();
    const emitted = (await run(new C(), 'get', res)) as { name: string };
    emitted.name = 'B';
    await res.json(emitted);
    expect(probe.body).toMatchObject({ name: 'B' });
  });

  it('writes 500 and logs when the body matches no return spec', async () => {
    class C {
      get(): UserShape {
        return { id: 'bad', name: 'A' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserShape, UserShape);
    const { probe, res } = expressProbe();
    const emitted = await run(new C(), 'get', res);
    await res.json(emitted);
    expect(probe.status).toBe(500);
    expect(probe.body).toEqual(INTERNAL_ERROR_BODY);
    expect(Logger.prototype.error).toHaveBeenCalled();
  });

  it('parses on Fastify send and sets the spec status there', async () => {
    class C {
      get(): UserShape {
        return { id, name: 'A' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', UserShape, { schema: UserShape, status: 202 });
    const { probe, res } = fastifyProbe();
    const emitted = await run(new C(), 'get', res);
    res.code(200);
    await res.send(emitted);
    expect(probe.status).toBe(202);
    expect(probe.body).toMatchObject({ id, name: 'A' });
  });

  it('does not pin a success contract when the method throws', async () => {
    class NotFoundBody extends ZodDto(z.object({ kind: z.literal('missing') })) {}
    class C {
      get(): UserShape {
        throw new HttpException({ kind: 'missing' }, 404);
      }
    }
    decorateAsResponse(C.prototype, 'get', UserShape, [
      { schema: UserShape, status: 200 },
      { throws: NotFoundBody, status: 404 },
    ]);
    const { probe, res } = expressProbe();
    await expect(run(new C(), 'get', res)).rejects.toBeInstanceOf(HttpException);
    await res.json({ kind: 'missing' });
    expect(probe.body).toEqual({ kind: 'missing' });
  });

  it('runs in outside a json wrapper installed first, and out inside it', async () => {
    const responseView = new AsyncLocalStorage<true>();
    let duringIn: boolean | undefined;
    let duringOut: boolean | undefined;
    class Profile extends ZodDto(z.object({ name: z.string() }), {
      in: (data) => {
        duringIn = responseView.getStore() === true;

        return data;
      },
      out: (parsed) => {
        duringOut = responseView.getStore() === true;

        return parsed;
      },
    }) {}
    class C {
      get(): Profile {
        return { name: 'Ada' } as never;
      }
    }
    decorateAsResponse(C.prototype, 'get', Profile, Profile);
    const { res } = expressProbe();
    const json = res.json.bind(res);
    res.json = (body) => responseView.run(true, () => json(body));
    const emitted = await run(new C(), 'get', res);
    await res.json(emitted);
    expect(duringIn).toBe(false);
    expect(duringOut).toBe(true);
  });

  it('reads a boolean back from the string Express sends and writes it with json', async () => {
    class C {
      ping(): boolean {
        return true as never;
      }
    }
    decorateAsResponse(C.prototype, 'ping', Boolean, { schema: z.boolean(), status: 202 });
    const { probe, res } = expressProbe();
    await run(new C(), 'ping', res);
    res.status(200);
    await res.send(String(true));
    expect(probe.status).toBe(202);
    expect(probe.body).toBe(true);
  });

  it('answers 500 when Express send gets null or a string that is not a primitive', async () => {
    class C {
      ping(): string {
        return 'hello' as never;
      }
    }
    decorateAsResponse(C.prototype, 'ping', String, z.string());
    const text = expressProbe();
    await run(new C(), 'ping', text.res);
    await text.res.send('hello');
    expect(text.probe.status).toBe(500);
    expect(text.probe.body).toEqual(INTERNAL_ERROR_BODY);

    const empty = expressProbe();
    await run(new C(), 'ping', empty.res);
    await empty.res.send(null);
    expect(empty.probe.status).toBe(500);
    expect(empty.probe.body).toEqual(INTERNAL_ERROR_BODY);
  });
});
