import { lazyDto, ZodDto } from '@voznov/zod-dto';
import { z } from 'zod';
import { Paginated, PaginationQuery } from '../common/pagination';

const tag = z
  .string()
  .min(1)
  .max(30)
  .regex(/^[a-z0-9-]+$/, 'tag must be lowercase letters, digits, dashes only');

// --- Polymorphic note content (discriminated union of three DTO variants) ---

export class TextContentDto extends ZodDto(
  z.object({
    kind: z.literal('text'),
    body: z.string().max(50_000).describe('Markdown-rendered body'),
  }),
) {}

export class CodeContentDto extends ZodDto(
  z.object({
    kind: z.literal('code'),
    body: z.string().max(50_000).describe('Source code, displayed in a fenced block'),
    language: z.enum(['ts', 'js', 'py', 'sh', 'sql', 'other']).describe('Highlighter hint'),
  }),
) {}

export class ImageContentDto extends ZodDto(
  z.object({
    kind: z.literal('image'),
    src: z.url().describe('Public URL of the image'),
    alt: z.string().max(200).describe('Accessibility text'),
  }),
) {}

const NoteContent = z.discriminatedUnion('kind', [TextContentDto, CodeContentDto, ImageContentDto]);

// --- Note schema ---

export class NoteDto extends ZodDto(
  z.object({
    id: z.uuid().describe('Server-assigned UUID; clients never set this'),
    title: z.string().min(1).max(200).describe('Display title'),
    content: NoteContent.describe('Polymorphic body — type tag in `kind`'),
    tags: z.array(tag).max(10).default([]).describe('Free-form lowercase tags'),
    pinned: z.boolean().default(false).describe('Pinned notes appear first in listings'),
    archived: z.boolean().default(false).describe('Archived notes are hidden from default list'),
    shareWithEmail: z.email().optional().describe('Optional collaborator email'),
    internalNote: z.string().max(500).optional().describe('Admin-only — stripped from JSON via the `out` hook'),
    // Self-referential — `lazyDto<NoteDto>(() => NoteDto)` lets a note carry a thread of nested replies.
    // The Swagger walker emits a proper `$ref` at the cycle (children become `$ref: '#/components/schemas/NoteDto'`),
    // and `lazyDto`'s `<NoteDto>` generic keeps `note.replies[0].title` typed as `string`, not `unknown`.
    replies: z
      .array(lazyDto<NoteDto>(() => NoteDto))
      .default([])
      .describe('Nested thread of reply notes'),
    createdAt: z.iso.datetime().describe('ISO 8601 timestamp'),
    updatedAt: z.iso.datetime().describe('ISO 8601 timestamp'),
  }),
  {
    out: ({ internalNote: _i, ...rest }) => rest,
  },
) {}

// --- Create / Update / Bulk ---

export class CreateNoteDto extends NoteDto.omit({ id: true, createdAt: true, updatedAt: true, internalNote: true }) {}
export class UpdateNoteDto extends ZodDto(CreateNoteDto.partial()) {}

export class BulkCreateNotesDto extends ZodDto(
  z.object({
    items: z.array(CreateNoteDto).min(1).max(100).describe('Up to 100 notes per batch'),
  }),
) {}

// --- Listing ---

export class ListNotesQuery extends PaginationQuery({
  tag: tag.optional().describe('Filter by tag'),
  sort: z
    .enum(['updatedAt:desc', 'updatedAt:asc', 'title:asc', 'title:desc'])
    .default('updatedAt:desc')
    .describe('Sort key:direction')
    .transform((sort) => sort.split(':') as ['updatedAt' | 'title', 'asc' | 'desc']),
}) {}

export class PaginatedNotesDto extends Paginated(NoteDto) {}

// --- Path params (validated via DTOs) ---

export class IdParam extends ZodDto(
  z.object({
    id: z.uuid().describe('Note ID'),
  }),
) {}

// `@Param('status') status: 'pinned' | 'archived' | 'all'` would compile cleanly but accept ANY string at
// runtime — the TS narrowing is a lie. Wrap each path param in a DTO so `ZodValidationPipe` validates it.
export class FilterStatusParam extends ZodDto(
  z.object({
    status: z.enum(['pinned', 'archived', 'all']).describe('Filter mode'),
  }),
) {}

// --- Error response shape (used via `throws:` spec on routes that may throw NotFoundException) ---

export class NotFoundDto extends ZodDto(
  z.object({
    code: z.literal('NOT_FOUND'),
    message: z.string().describe('Human-readable description of what was not found'),
  }),
) {}

// --- Stats (sync method demoing loose `@ZodResponse()` form — schema resolved from `design:returntype`) ---

export class NoteStatsDto extends ZodDto(
  z.object({
    total: z.number().int().min(0).describe('Total notes in the store'),
    pinned: z.number().int().min(0).describe('Pinned count'),
    archived: z.number().int().min(0).describe('Archived count'),
  }),
) {}
