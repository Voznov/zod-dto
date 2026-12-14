import { type CallHandler, type ExecutionContext, Injectable, Logger, type NestInterceptor } from '@nestjs/common';
import { type Observable, tap } from 'rxjs';

/**
 * Logs handler latency from Observable completion. `@ZodResponse` passes the return value through and
 * parses it when Nest writes the body, so `complete` fires before that write.
 * A handler or throws-spec failure arrives as `error`. A response body that matches no spec is logged and
 * written as 500 by the response hook, after this callback has already logged completion.
 */
@Injectable()
export class LatencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(LatencyInterceptor.name);

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const start = process.hrtime.bigint();
    const req = ctx.switchToHttp().getRequest<{ method: string; url: string }>();

    return next.handle().pipe(
      tap({
        complete: () => {
          const ms = Number(process.hrtime.bigint() - start) / 1_000_000;
          this.logger.log(`${req.method} ${req.url} → ${ms.toFixed(1)} ms`);
        },
        error: (err: unknown) => {
          const ms = Number(process.hrtime.bigint() - start) / 1_000_000;
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(`${req.method} ${req.url} → ${ms.toFixed(1)} ms (errored: ${msg})`);
        },
      }),
    );
  }
}
