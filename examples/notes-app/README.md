# notes-app — `@voznov/zod-dto-nestjs` example

A real-feel NestJS service: CRUD on notes with polymorphic content (text / code / image), tag filtering, full-text search, bulk creation, and validated path-param enums. Every library feature shows up through a normal endpoint — no `/test/*` playground.

## Run

```bash
pnpm install
pnpm dev
```

The server listens on `http://localhost:3000`. Swagger UI is at `/docs`, raw OpenAPI spec at `/docs-json` (also written to `openapi.json` on startup).

## What each endpoint demonstrates

| Endpoint                       | Library feature on display                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------- |
| `POST /notes`                  | Body validation (`@Body() dto: CreateNoteDto`); response parsing + Swagger emission via `@ZodResponse`. |
| `POST /notes/bulk`             | Array-of-DTOs body (`z.array(CreateNoteDto).min(1).max(100)`); per-item errors with paths like `items[2].content.kind: …`. |
| `GET /notes`                   | Coerced query params (`page`, `limit`), `.default(...)`, `.optional()`, sort enum.            |
| `GET /notes/filter/:status`    | **Path-param validated through a DTO.** `@Param('status') status: 'pinned' \| 'archived' \| 'all'` would compile but accept any string at runtime — wrap the param in a DTO so the pipe validates it. |
| `GET /notes/:id`               | UUID path-param via `IdParam` DTO; nullable response (`@ZodResponse(NoteDto.nullable())`) — null body when missing, NoteDto when found. |
| `PATCH /notes/:id`             | Partial update (`UpdateNoteDto = CreateNoteDto.partial()`).                                   |
| `DELETE /notes/:id`            | Primitive return (`@ZodResponse(z.boolean())`) — boolean body validated end-to-end.           |

## What's modeled in the schema

- **Polymorphic content** — `content: discriminatedUnion('kind', [TextContentDto, CodeContentDto, ImageContentDto])`. Spec emits proper `discriminator: { propertyName, mapping }` so codegen tools produce a tagged union.
- **`out` hook** — `internalNote` is on the schema (admin field) but stripped on `JSON.stringify` via the DTO's `out` option. Spec advertises the field, the wire format hides it.
- **`.describe()` everywhere** — Zod descriptions surface as OpenAPI `description` on every property.
- **`.default([])` / `.default(false)`** — defaults survive `selfRequired` propagation; spec shows `required: false` for parent + the inner default value.
- **`z.coerce`** — query strings turn into typed numbers / booleans without manual transformers.
- **`z.url()` / `z.uuid()` / `z.email()` / `z.iso.datetime()`** — string subtypes carry their format into the spec.

## Linkage to library sources

`package.json` references the workspace packages via `file:../../packages/{core,nestjs}` so changes to library source rebuild and propagate on `pnpm install`. To pick up a fresh library build:

```bash
# from the repo root
pnpm --filter @voznov/zod-dto --filter @voznov/zod-dto-nestjs build
# from this directory
pnpm install --no-frozen-lockfile
```
