import { randomUUID } from 'node:crypto';
import { Injectable, NotFoundException } from '@nestjs/common';
import { ZodSerialize } from '@voznov/zod-dto-nestjs';
import { BulkCreateNotesDto, CreateNoteDto, FilterStatusParam, ListNotesQuery, NoteDto, NoteStatsDto, PaginatedNotesDto, UpdateNoteDto } from './notes.dto';

@Injectable()
export class NotesService {
  private store = new Map<string, NoteDto>();

  @ZodSerialize(NoteDto)
  async create(dto: CreateNoteDto): Promise<NoteDto> {
    const now = new Date().toISOString();
    const id = randomUUID();
    const note: NoteDto = { id, ...dto, createdAt: now, updatedAt: now };
    this.store.set(id, note);

    return note;
  }

  async createBulk({ items }: BulkCreateNotesDto): Promise<NoteDto[]> {
    return Promise.all(items.map(async (item) => this.create(item)));
  }

  @ZodSerialize(NoteDto)
  async findOne(id: string): Promise<NoteDto> {
    const note = this.store.get(id);
    if (!note) throw new NotFoundException({ code: 'NOT_FOUND', message: `Note ${id} not found` });

    return note;
  }

  @ZodSerialize(NoteDto)
  async update(id: string, dto: UpdateNoteDto): Promise<NoteDto> {
    const note = this.store.get(id);
    if (!note) throw new NotFoundException({ code: 'NOT_FOUND', message: `Note ${id} not found` });
    const updated: NoteDto = { ...note, ...dto, updatedAt: new Date().toISOString() };
    this.store.set(id, updated);

    return updated;
  }

  async remove(id: string): Promise<boolean> {
    return this.store.delete(id);
  }

  // Sync method on purpose — lets the controller use loose `@ZodSerialize()` and `@ZodResponse()`
  @ZodSerialize()
  stats(): NoteStatsDto {
    const items = [...this.store.values()];

    return { total: items.length, pinned: items.filter((n) => n.pinned).length, archived: items.filter((n) => n.archived).length };
  }

  @ZodSerialize(PaginatedNotesDto)
  async list(query: ListNotesQuery, status: FilterStatusParam['status'] = 'all'): Promise<PaginatedNotesDto> {
    const [field, direction] = query.sort;
    const items = [...this.store.values()]
      .filter((item) => status === 'all' || (status === 'pinned' ? item.pinned : item.archived))
      .filter((n) => !query.tag || n.tags.includes(query.tag))
      .sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : (direction === 'asc' ? -1 : 1) * a[field].localeCompare(b[field])));

    const total = items.length;
    const start = (query.page - 1) * query.limit;

    return { items: items.slice(start, start + query.limit), total, page: query.page, limit: query.limit };
  }
}
