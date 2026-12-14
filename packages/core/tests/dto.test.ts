import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Dto, isZodDtoClass, StrictDto, toDto } from '../src';

describe('Dto', () => {
  class UserDto extends Dto({
    name: z.string(),
    age: z.number(),
  }) {}

  it('is a ZodDto class', () => {
    expect(isZodDtoClass(UserDto)).toBe(true);
  });

  it('parses into an instance and strips unknown keys', () => {
    const user = toDto(UserDto, { name: 'Ada', age: 30, extra: true });
    expect(user).toBeInstanceOf(UserDto);
    expect(user).toEqual({ name: 'Ada', age: 30 });
  });

  it('forwards options.in and options.out', () => {
    class AliasDto extends Dto(
      { userId: z.number() },
      {
        in: (data) => {
          if (typeof data !== 'object' || data === null || !('user_id' in data)) return data;
          const { user_id: userId, ...rest } = data as Record<string, unknown>;

          return { ...rest, userId };
        },
        out: ({ userId }) => ({ id: userId }),
      },
    ) {}

    const user = toDto(AliasDto, { user_id: 7 });
    expect(user).toBeInstanceOf(AliasDto);
    expect(user.userId).toBe(7);
    expect(JSON.parse(JSON.stringify(user))).toEqual({ id: 7 });
  });

  it('Dto<Self>() carries the subclass into nested positions', () => {
    class Point extends Dto<Point>()({ x: z.number(), y: z.number() }) {
      label() {
        return `${this.x},${this.y}`;
      }
    }
    class List extends Dto({ points: z.array(Point) }) {}

    const list = toDto(List, { points: [{ x: 1, y: 2 }] });
    expect(list.points[0]).toBeInstanceOf(Point);
    expect(list.points[0].label()).toBe('1,2');
  });
});

describe('StrictDto', () => {
  class FrozenDto extends StrictDto({ a: z.number() }) {}

  it('is a ZodDto class', () => {
    expect(isZodDtoClass(FrozenDto)).toBe(true);
  });

  it('rejects unknown keys', () => {
    expect(toDto(FrozenDto, { a: 1 })).toEqual({ a: 1 });
    expect(() => toDto(FrozenDto, { a: 1, b: 2 })).toThrow();
  });

  it('has no index signature', () => {
    const dto = toDto(FrozenDto, { a: 1 });
    // @ts-expect-error — strict object has no index signature
    void dto['b'];
  });

  it('StrictDto<Self>() carries the subclass into nested positions', () => {
    class Point extends StrictDto<Point>()({ x: z.number(), y: z.number() }) {
      sum() {
        return this.x + this.y;
      }
    }
    class Box extends StrictDto({ point: Point }) {}

    const box = toDto(Box, { point: { x: 3, y: 4 } });
    expect(box.point.sum()).toBe(7);
    expect(() => toDto(Box, { point: { x: 3, y: 4, z: 1 } })).toThrow();
  });
});
