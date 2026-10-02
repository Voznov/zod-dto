import { type ArgumentMetadata, BadRequestException, Injectable, type PipeTransform } from '@nestjs/common';
import { formatZodIssues, isZodDtoClass } from '@voznov/zod-dto';

export interface ZodValidationPipeOptions {
  /** Build a custom `Error` from the formatted issues. Default: `BadRequestException(issues)`. */
  createError?: (issues: string[]) => Error;
}

/**
 * Global validation pipe for `@Body()` / `@Param()` / `@Query()` parameters typed as `ZodDto` classes.
 * Engages only when the parameter's metatype is a `ZodDtoClass`; everything else (primitives, plain
 * classes, class-validator DTOs) passes through untouched. A class-validator `ValidationPipe` registered
 * next to it does *not* skip `ZodDto` parameters — see "Gradual migration" in the README.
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
