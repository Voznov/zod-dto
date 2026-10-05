import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { aliases } from './aliases';
import { toDto, ZodDto } from '../src';

const stripSecret = ({ secret: _secret, ...rest }: { secret: string; [key: string]: unknown }) => rest;

describe('`in` hook keeps DTO identity', () => {
  class UserDto extends ZodDto(z.object({ userId: z.number(), secret: z.string() }), {
    in: aliases({ user_id: 'userId' }),
    out: stripSecret,
  }) {}

  it('hydrates a class instance via toDto and Dto.parse', () => {
    expect(toDto(UserDto, { user_id: 1, secret: 's' })).toBeInstanceOf(UserDto);
    expect(UserDto.parse({ user_id: 1, secret: 's' })).toBeInstanceOf(UserDto);
  });

  it('`out` fires for a DTO that also has `in`', () => {
    expect(JSON.parse(JSON.stringify(toDto(UserDto, { user_id: 1, secret: 's' })))).toEqual({ userId: 1 });
  });

  it('nested `in` DTO is hydrated and serialized through its own `out`', () => {
    class OuterDto extends ZodDto(z.object({ user: UserDto, users: z.array(UserDto) })) {}
    const dto = toDto(OuterDto, { user: { user_id: 1, secret: 's' }, users: [{ user_id: 2, secret: 's' }] });
    expect(dto.user).toBeInstanceOf(UserDto);
    expect(dto.users[0]).toBeInstanceOf(UserDto);
    expect(JSON.parse(JSON.stringify(dto))).toEqual({ user: { userId: 1 }, users: [{ userId: 2 }] });
  });

  it('`in` DTO works as a discriminatedUnion option', () => {
    class CatDto extends ZodDto(z.object({ kind: z.literal('cat'), petName: z.string() }), { in: aliases({ pet_name: 'petName' }) }) {}
    class DogDto extends ZodDto(z.object({ kind: z.literal('dog'), petName: z.string() })) {}
    const Pet = z.discriminatedUnion('kind', [CatDto, DogDto]);
    const cat = toDto(Pet, { kind: 'cat', pet_name: 'Tom' });
    expect(cat).toBeInstanceOf(CatDto);
    expect(cat).toEqual({ kind: 'cat', petName: 'Tom' });
    expect(toDto(Pet, { kind: 'dog', petName: 'Rex' })).toBeInstanceOf(DogDto);
  });

  it('runs before any validation of the DTO: field checks, then object-level refine', () => {
    const order: string[] = [];
    class OrderedDto extends ZodDto(
      z.object({ userId: z.number().refine(() => (order.push('field'), true)) }).refine(() => (order.push('object'), true)),
      { in: (data) => (order.push('in'), aliases({ user_id: 'userId' })(data)) },
    ) {}

    // Raw input is invalid for the schema — only the `in`-normalized shape is ever validated.
    const parsed = OrderedDto.safeParse({ user_id: 1 });
    expect(parsed.success).toBe(true);
    expect(order).toEqual(['in', 'field', 'object']);
    // Issues point at the normalized shape.
    expect(OrderedDto.safeParse({ user_id: 'x' }).error?.issues.map((issue) => issue.path)).toEqual([['userId']]);
  });

  // A discriminated union routes on the raw input before handing it to an option — which option's `in`
  // to run depends on that routing. When `in` renames/remaps the discriminator, opt into the fallback.
  it('discriminatedUnion routes on raw input; unionFallback lets `in` rename the discriminator', () => {
    const toCamel = aliases({ pet_kind: 'petKind' });
    class CatDto extends ZodDto(z.object({ petKind: z.literal('cat') }), { in: toCamel }) {}
    class DogDto extends ZodDto(z.object({ petKind: z.literal('dog') }), { in: toCamel }) {}

    expect(z.discriminatedUnion('petKind', [CatDto, DogDto]).safeParse({ pet_kind: 'cat' }).success).toBe(false);
    expect(toDto(z.discriminatedUnion('petKind', [CatDto, DogDto], { unionFallback: true }), { pet_kind: 'cat' })).toBeInstanceOf(CatDto);
    expect(toDto(z.union([CatDto, DogDto]), { pet_kind: 'dog' })).toBeInstanceOf(DogDto);
  });

  it('exposes the object shape like a DTO without `in`', () => {
    expect(Object.keys(UserDto.shape)).toEqual(['userId', 'secret']);
  });

  it('runs `in` exactly once per parsed node', () => {
    let calls = 0;
    class CountedDto extends ZodDto(z.object({ a: z.number() }), { in: (data) => (calls++, data) }) {}
    toDto(z.object({ list: z.array(CountedDto) }), { list: [{ a: 1 }, { a: 2 }, { a: 3 }] });
    expect(calls).toBe(3);
  });

  it('hydrates after async refinements resolve (toDto.async)', async () => {
    class AsyncDto extends ZodDto(z.object({ a: z.number().refine(async (n) => n > 0) }), { in: aliases({ alpha: 'a' }) }) {}
    const dto = await toDto.async(AsyncDto, { alpha: 1 });
    expect(dto).toBeInstanceOf(AsyncDto);
    expect(dto).toEqual({ a: 1 });
    await expect(toDto.async(AsyncDto, { alpha: -1 })).rejects.toThrow();
  });

  it('supports an async `in` under toDto.async and rejects it under sync parse', async () => {
    class AsyncInDto extends ZodDto(z.object({ a: z.number() }), { in: async (data) => data }) {}
    expect(await toDto.async(AsyncInDto, { a: 1 })).toBeInstanceOf(AsyncInDto);
    expect(() => AsyncInDto.parse({ a: 1 })).toThrow();
  });
});

describe('Zod wrapper methods called on a DTO keep it hydrated', () => {
  class InnerDto extends ZodDto(z.object({ a: z.number(), secret: z.string() }), { out: stripSecret }) {}
  const inner = { a: 1, secret: 's' };

  it.each([
    ['nullish', () => InnerDto.nullish()],
    ['default', () => InnerDto.default({ a: 1, secret: 's' })],
    ['prefault', () => InnerDto.prefault({ a: 1, secret: 's' })],
    ['catch', () => InnerDto.catch({ a: 0, secret: '' })],
    ['readonly', () => InnerDto.readonly()],
    ['or', () => InnerDto.or(z.string())],
    ['pipe', () => InnerDto.pipe(z.any())],
    ['transform', () => InnerDto.transform((value) => value)],
  ] as const)('%s()', (_, wrap) => {
    const parsed = toDto(z.object({ field: wrap() }), { field: inner });
    expect(parsed.field).toBeInstanceOf(InnerDto);
    expect(JSON.parse(JSON.stringify(parsed.field))).toEqual({ a: 1 });
  });

  // `.default()` short-circuits without parsing in Zod 4; `.prefault()` is the parsed variant.
  it('prefault value is parsed, hence hydrated', () => {
    const parsed = toDto(z.object({ field: InnerDto.prefault({ a: 1, secret: 's' }) }), {});
    expect(parsed.field).toBeInstanceOf(InnerDto);
  });

  it('subclass receiver: wrappers hydrate into the subclass, not the base', () => {
    class Child extends InnerDto {}
    const parsed = toDto(z.object({ field: Child.nullish() }), { field: inner });
    expect(parsed.field).toBeInstanceOf(Child);
  });

  it.each([
    ['meta', () => InnerDto.meta({ deprecated: true })],
    ['describe', () => InnerDto.describe('inner DTO')],
    ['meta on a wrapper', () => InnerDto.optional().describe('optional DTO field')],
  ] as const)('%s() keeps hydration', (_, wrap) => {
    const parsed = toDto(z.object({ field: wrap() }), { field: inner });
    expect(parsed.field).toBeInstanceOf(InnerDto);
    expect(JSON.parse(JSON.stringify(parsed.field))).toEqual({ a: 1 });
  });

  it('meta() / describe() on the DTO carry the metadata on a z.lazy wrapper', () => {
    const withMeta = InnerDto.meta({ deprecated: true, title: 'Inner' });
    expect(withMeta).toBeInstanceOf(z.ZodLazy);
    expect(withMeta.meta()).toEqual({ deprecated: true, title: 'Inner' });
    expect(InnerDto.describe('inner DTO').description).toBe('inner DTO');
    // Chaining merges, as on any Zod schema.
    expect(InnerDto.describe('inner DTO').meta({ deprecated: true }).meta()).toEqual({ description: 'inner DTO', deprecated: true });
  });

  it('meta() without arguments still reads the schema metadata', () => {
    class TitledDto extends ZodDto(z.object({ a: z.number() }).meta({ title: 'Titled' })) {}
    expect(TitledDto.meta()).toEqual({ title: 'Titled' });
    expect(InnerDto.meta()).toBeUndefined();
  });

  it('subclass receiver: meta() / describe() hydrate into the subclass', () => {
    class Child extends InnerDto {}
    const parsed = toDto(z.object({ meta: Child.meta({ deprecated: true }), described: Child.describe('child') }), { meta: inner, described: inner });
    expect(parsed.meta).toBeInstanceOf(Child);
    expect(parsed.described).toBeInstanceOf(Child);
  });

  it('a described DTO works as a discriminatedUnion option', () => {
    class CatDto extends ZodDto(z.object({ kind: z.literal('cat') })) {}
    class DogDto extends ZodDto(z.object({ kind: z.literal('dog') })) {}
    const Pet = z.discriminatedUnion('kind', [CatDto.describe('A cat'), DogDto.meta({ deprecated: true })]);
    expect(toDto(Pet, { kind: 'cat' })).toBeInstanceOf(CatDto);
    expect(toDto(Pet, { kind: 'dog' })).toBeInstanceOf(DogDto);
  });
});
