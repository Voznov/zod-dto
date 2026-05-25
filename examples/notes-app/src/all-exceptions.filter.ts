import { type ArgumentsHost, Catch, type ExceptionFilter, HttpStatus, Logger } from '@nestjs/common';
import { ZodDtoValidationError } from '@voznov/zod-dto';
import { ZodDtoSerializationError } from '@voznov/zod-dto-nestjs';
import { type Response } from 'express';

// Alternative — register a focused `@Catch(ZodDtoSerializationError)` filter alongside the default pipeline if you don't want a global filter.
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<{ method: string; url: string }>();
    const res = ctx.getResponse<Response>();

    if (exception instanceof ZodDtoValidationError) {
      if (exception instanceof ZodDtoSerializationError) {
        this.logger.error(`Response validation failed at ${req.method} ${req.url}: ${exception.message}`);

        return res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ errors: ['Internal Server Error'] });
      }

      return res.status(HttpStatus.BAD_REQUEST).json({ errors: exception.issues });
    }

    // Here is your additional logic
  }
}
