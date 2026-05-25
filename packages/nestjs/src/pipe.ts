import { BadRequestException, Injectable, type PipeTransform } from '@nestjs/common';
import { type ArgumentMetadata } from '@nestjs/common/interfaces';
import { formatZodIssues, isZodDtoClass } from '@voznov/zod-dto';

export interface ZodValidationPipeOptions {
  /** Build a custom `Error` from the formatted issues. Default: `BadRequestException(issues)`. */
  createError?: (issues: string[]) => Error;
}

/**
 * Global validation pipe for `@Body()` / `@Param()` / `@Query()` parameters typed as `ZodDto` classes.
 * Engages only when the parameter's metatype is a `ZodDtoClass`; everything else (primitives, plain
 * classes, class-validator DTOs) passes through untouched — safe to register globally alongside an
 * existing setup.
 */
@Injectable()
export class ZodValidationPipe implements PipeTransform {
  private readonly createError: (issues: string[]) => Error;

  constructor(options?: ZodValidationPipeOptions) {
    this.createError = options?.createError ?? ((issues) => new BadRequestException(issues));
  }

  transform(value: unknown, { metatype }: ArgumentMetadata): unknown {
    if (!metatype || !isZodDtoClass(metatype)) {
      return value;
    }

    const result = metatype.safeParse(value);
    if (!result.success) {
      throw this.createError(formatZodIssues(result.error.issues));
    }

    return result.data;
  }
}
