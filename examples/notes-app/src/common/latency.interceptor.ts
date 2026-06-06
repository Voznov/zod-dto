import { type CallHandler, type ExecutionContext, Injectable, Logger, type NestInterceptor } from '@nestjs/common';
import { type Observable, tap } from 'rxjs';

/**
 * Demonstrates how to compose `@ZodResponse` with observability interceptors.
 *
 * `@ZodResponse` is a *terminal* response contract — after a successful parse it writes the body via the
 * platform's native chain (Express `res.status().json()` or Fastify `reply.code().send()`) and emits `EMPTY`
 * so NestJS's default `applicationRef.reply()` doesn't run a second `res.status(verbDefault)` over the
 * dispatched status. That means anything *transforming* the body (envelope wrappers, msgpack renderers, ...)
 * sitting outside `@ZodResponse` is bypassed by design.
 *
 * Observability — latency, request counters, traces — is different: it doesn't need to see a `next` value,
 * only the completion of the inner Observable. `EMPTY` completes cleanly through `.pipe(...)`, so
 * `tap({ complete })` (and `finalize`) fire normally. Hook completion, not next, and observability composes.
 *
 * Wire up as a class- or global-level interceptor:
 * ```ts
 * @UseInterceptors(LatencyInterceptor)
 * @Controller('notes')
 * export class NotesController {}
 *
 * // or app.useGlobalInterceptors(new LatencyInterceptor());
 * ```
 */
@Injectable()
export class LatencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(LatencyInterceptor.name);

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const start = process.hrtime.bigint();
    const req = ctx.switchToHttp().getRequest<{ method: string; url: string }>();

    return next.handle().pipe(
      tap({
        // Fires on Observable completion — `@ZodResponse`'s `EMPTY` propagates through here just fine.
        // `next` would never fire for `@ZodResponse`-decorated routes (the interceptor took over the write
        // and emitted `EMPTY`), but `complete` always does, regardless of whether a value was emitted.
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
