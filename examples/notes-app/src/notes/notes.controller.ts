import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ZodResponse } from '@voznov/zod-dto-nestjs';
import { z } from 'zod';
import { BulkCreateNotesDto, CreateNoteDto, FilterStatusParam, IdParam, ListNotesQuery, NoteDto, NoteStatsDto, NotFoundDto, PaginatedNotesDto, UpdateNoteDto } from './notes.dto';
import { NotesService } from './notes.service';

@ApiTags('notes')
@Controller('notes')
export class NotesController {
  constructor(private readonly notesService: NotesService) {}

  @Post()
  @ZodResponse({ schema: NoteDto, status: 201, description: 'Created note' }, { summary: 'Create a single note' })
  async create(@Body() dto: CreateNoteDto): Promise<NoteDto> {
    return this.notesService.create(dto);
  }

  // Array body validation: a single `z.array(CreateNoteDto).min(1).max(100)` check; per-item failures
  // produce structured paths like `items[2].content.kind: Invalid input`.
  @Post('bulk')
  @ZodResponse({ schema: z.array(NoteDto), status: 201, description: 'Created notes' }, { summary: 'Create up to 100 notes in a single request' })
  async createBulk(@Body() dto: BulkCreateNotesDto): Promise<NoteDto[]> {
    return this.notesService.createBulk(dto);
  }

  @Get()
  @ZodResponse(PaginatedNotesDto, { summary: 'List notes (paginated, filterable, full-text searchable, sortable)' })
  async list(@Query() query: ListNotesQuery): Promise<PaginatedNotesDto> {
    return this.notesService.list(query);
  }

  // Path-param validation through a DTO. Without `FilterStatusParam`, writing
  // `@Param('status') status: 'pinned' | 'archived' | 'all'` would compile cleanly but accept any string
  // at runtime — TS narrowing on raw `@Param` is a lie. Wrap the param in a DTO so the pipe validates.
  @Get('filter/:status')
  @ZodResponse(PaginatedNotesDto, { summary: 'List notes filtered by status (pinned | archived | all) — path-param validated via DTO' })
  async listFiltered(@Param() params: FilterStatusParam, @Query() query: ListNotesQuery): Promise<PaginatedNotesDto> {
    return this.notesService.list(query, params.status);
  }

  // Loose `@ZodResponse()` — schema resolved from `design:returntype = NoteStatsDto`. Works only for
  // sync methods that return a bare DTO class; `Promise<...>` / `T[]` erase their generic and won't resolve.
  @Get('stats')
  @ZodResponse()
  stats(): NoteStatsDto {
    return this.notesService.stats();
  }

  // Throws-spec demo: the route returns NoteDto on success or throws `NotFoundException({code, message})`
  // on miss. The throws-spec validates that the exception body matches NotFoundDto — shape drift would
  // surface as ZodDtoSerializationError. Method's return type is just `NoteDto` (throws-specs don't widen it).
  @Get(':id')
  @ZodResponse(
    [
      { schema: NoteDto, status: 200, description: 'Found' },
      { throws: NotFoundDto, status: 404, description: 'Note does not exist' },
    ],
    { summary: 'Get one note by ID' },
  )
  async findOne(@Param() params: IdParam): Promise<NoteDto> {
    return this.notesService.findOne(params.id);
  }

  @Patch(':id')
  @ZodResponse(
    [
      { schema: NoteDto, status: 200, description: 'Updated' },
      { throws: NotFoundDto, status: 404, description: 'Note does not exist' },
    ],
    { summary: 'Partial update' },
  )
  async update(@Param() params: IdParam, @Body() dto: UpdateNoteDto): Promise<NoteDto> {
    return this.notesService.update(params.id, dto);
  }

  @Delete(':id')
  @ZodResponse(z.boolean(), { summary: 'Delete a note' })
  async remove(@Param() params: IdParam): Promise<boolean> {
    return this.notesService.remove(params.id);
  }
}
