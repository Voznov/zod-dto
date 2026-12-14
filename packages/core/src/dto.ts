import { z } from 'zod';
import { type ZodDtoClass } from './base';
import { ZodDto, type ZodDtoOptions } from './zod-dto';

type Shape = z.ZodRawShape;
type Strict = z.core.$strict;

/**
 * `class UserDto extends Dto({ id: z.uuid(), name: z.string().optional() }) {}` — `ZodDto(z.object(shape), options)`.
 * `.pick` / `.omit` / `.extend` stay on the class. `.partial()` returns an object schema; `ZodDto(UserDto.partial())` makes it a DTO again.
 * `Dto<Self>()({ ... })` — for a class with methods or getters, so its own type flows into nested positions.
 */
export function Dto<T extends Shape>(shape: T, options?: ZodDtoOptions<T>): ZodDtoClass<z.ZodObject<T>>;
export function Dto<Self>(): <T extends Shape>(shape: T, options?: ZodDtoOptions<T>) => ZodDtoClass<z.ZodObject<T>, Self>;
export function Dto<T extends Shape>(shape?: T, options?: ZodDtoOptions<T>): ZodDtoClass<z.ZodObject<T>> | ((s: T, o?: ZodDtoOptions<T>) => ZodDtoClass<z.ZodObject<T>>) {
  return shape === undefined ? (s: T, o?: ZodDtoOptions<T>) => ZodDto(z.object(s), o) : ZodDto(z.object(shape), options);
}

/**
 * As `Dto`, but an unknown field is an error (`z.strictObject`).
 * For documents whose format a version freezes, not for transport payloads that may grow extra keys.
 */
export function StrictDto<T extends Shape>(shape: T, options?: ZodDtoOptions<T, Strict>): ZodDtoClass<z.ZodObject<T, Strict>>;
export function StrictDto<Self>(): <T extends Shape>(shape: T, options?: ZodDtoOptions<T, Strict>) => ZodDtoClass<z.ZodObject<T, Strict>, Self>;
export function StrictDto<T extends Shape>(
  shape?: T,
  options?: ZodDtoOptions<T, Strict>,
): ZodDtoClass<z.ZodObject<T, Strict>> | ((s: T, o?: ZodDtoOptions<T, Strict>) => ZodDtoClass<z.ZodObject<T, Strict>>) {
  return shape === undefined ? (s: T, o?: ZodDtoOptions<T, Strict>) => ZodDto(z.strictObject(s), o) : ZodDto(z.strictObject(shape), options);
}
