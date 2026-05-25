import { ZodDto } from '@voznov/zod-dto';
import { z } from 'zod';

export const PaginationQuery = <T extends z.ZodRawShape>(shape: T) =>
  ZodDto(
    z
      .object({
        page: z.coerce.number().int().min(1).default(1).describe('1-based page number'),
        limit: z.coerce.number().int().min(1).max(100).default(20).describe('Items per page'),
      })
      .extend(shape),
  );

export const Paginated = <T extends z.ZodType>(item: T) =>
  ZodDto(
    z.object({
      items: z.array(item),
      total: z.number().int().min(0).describe('Total matching records'),
      page: z.number().int().min(1).describe('Current page'),
      limit: z.number().int().min(1).describe('Page size'),
    }),
  );
