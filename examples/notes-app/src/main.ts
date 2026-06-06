import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ZodValidationPipe } from '@voznov/zod-dto-nestjs';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { AppModule } from './app.module';
import { LatencyInterceptor } from './common/latency.interceptor';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { logger: ['log', 'error', 'warn'] });

  app.useGlobalPipes(new ZodValidationPipe());
  app.useGlobalFilters(new AllExceptionsFilter());
  // Demonstrates `@ZodResponse` composing with completion-based observability: latency is measured via
  // `tap({ complete })`, which fires when the inner Observable completes — `EMPTY` (emitted after our write)
  // propagates completion cleanly, so the interceptor logs latency for every route, `@ZodResponse` or not.
  app.useGlobalInterceptors(new LatencyInterceptor());

  const config = new DocumentBuilder().setTitle('Notes API').setDescription('CRUD for notes with tags, pagination, and full-text search').setVersion('1.0').build();
  const doc = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('docs', app, doc);

  // Snapshot the spec to disk for auditing / external diffing.
  const fs = await import('node:fs/promises');
  await fs.writeFile('openapi.json', JSON.stringify(doc, null, 2));

  await app.listen(3000);
  console.log('Listening on :3000, docs at /docs');
}

void bootstrap();
