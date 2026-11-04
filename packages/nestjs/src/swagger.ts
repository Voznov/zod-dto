import { ApiExtraModels, ApiProperty, type ApiPropertyOptions, type OpenAPIObject, refs } from '@nestjs/swagger';
import { isZodDtoClass, type ZodDtoClass } from '@voznov/zod-dto';
import { z } from 'zod';
import { mapValues } from './utils';

// Derived from the public `OpenAPIObject`: `@nestjs/swagger` >= 11.4 ships an `exports` map, so deep
// `dist/interfaces/*` imports stop resolving (here and in our emitted .d.ts) under node16/bundler resolution.
type SchemaOrReference = NonNullable<NonNullable<OpenAPIObject['components']>['schemas']>[string];
type ReferenceObject = Extract<SchemaOrReference, { $ref: string }>;
type SchemaObject = Exclude<SchemaOrReference, ReferenceObject>;

const schemaObjectToApiPropertyOptions = (so: SchemaObject, selfRequired: boolean): ApiPropertyOptions => {
  if ('oneOf' in so || 'anyOf' in so || 'allOf' in so) {
    return { ...so, type: Array, required: selfRequired };
  }

  // Inline object schema: NestJS Swagger keeps `required: string[]` (inner) separate from
  // `selfRequired: boolean` (parent-required flag) — using one key for both squashes the array.
  // Cast: the `type: 'object'` variants of `ApiPropertyOptions` demand `properties` or `additionalProperties`,
  // a free-form object has neither; NestJS passes the options through as is.
  if (so.type === 'object') {
    return { ...so, type: 'object', selfRequired } as ApiPropertyOptions;
  }

  // Scalars / arrays — `required: boolean` is the only meaning, no inner-array conflict.
  // Cast bridges TS's variant ambiguity (the enumName-bearing union member); shape itself is fine.
  return { ...so, required: selfRequired } as ApiPropertyOptions;
};

export const unwrapSimpleOneOf = (so: SchemaObject): SchemaObject | ReferenceObject =>
  Object.keys(so).length === 1 && Array.isArray(so.oneOf) && so.oneOf.length === 1 ? so.oneOf[0] : so;

const leaf = (so: SchemaObject): { so: SchemaObject; selfRequired: boolean; innerSchemas: Set<ZodDtoClass> } => ({
  so,
  selfRequired: true,
  innerSchemas: new Set(),
});

const decoratedDtoClasses = new Set<ZodDtoClass>();

// Snapshot resolved default per schema instance — Zod's `defaultValue` is a getter that
// re-invokes the thunk on every access. Without this cache, the same `ZodDefault` schema
// surfaced through two paths (JS subclass, `.extend/.pick/.omit`, shared field reuse, ...)
// would emit a different value into each occurrence in the spec.
const defaultValueCache = new WeakMap<z.ZodDefault, unknown>();

// `z.lazy(() => self)` is the only way to introduce a real cycle in a Zod schema graph.
// Track each ZodLazy currently being walked so we can break re-entry without overflowing.
const lazyInProgress = new Set<z.ZodLazy>();

// String checks that only constrain the value by a regex (`.regex()`, `.startsWith()`, `.lowercase()`, …) —
// emitted as `pattern`. Every other `string_format` is a real format (`email`, `uuid`, …) — emitted as `format`.
const PATTERN_CHECK_FORMATS = new Set(['regex', 'starts_with', 'ends_with', 'includes', 'lowercase', 'uppercase']);

export const applySwaggerDecorators = (schema: z.core.$ZodType): { so: SchemaObject; selfRequired: boolean; innerSchemas: Set<ZodDtoClass> } => {
  const result = applyDecoratorsImpl(schema);
  // `.describe(text)` / `.meta({...})` → merged into the OpenAPI schema, the way `z.toJSONSchema`
  // merges registry metadata (minus `id`). Read at every recursion level so it lands in the spec
  // whether it's set on a wrapper (`.optional().describe(...)`) or on the inner type.
  // Also the escape hatch for wire formats Zod can't see, e.g. `z.bigint().meta({ type: 'string' })`
  // when bigints are serialized as strings.
  const { id: _id, ...meta } = z.globalRegistry.get(schema) ?? {};
  if (Object.keys(meta).length > 0) result.so = { ...result.so, ...meta } as SchemaObject;

  return result;
};

const applyDecoratorsImpl = (schema: z.core.$ZodType): { so: SchemaObject; selfRequired: boolean; innerSchemas: Set<ZodDtoClass> } => {
  // --- Objects ---

  if (schema instanceof z.ZodObject) {
    if (isZodDtoClass(schema) && decoratedDtoClasses.has(schema)) {
      return { so: { oneOf: refs(schema) }, selfRequired: true, innerSchemas: new Set([schema]) };
    }

    const properties: Record<string, SchemaObject> = {};
    const required: string[] = [];
    const innerSchemas = new Set<ZodDtoClass>();
    Object.entries<z.core.$ZodType>(schema.shape).forEach(([key, fieldSchema]) => {
      const { so, selfRequired, innerSchemas: innerSchemas_ } = applySwaggerDecorators(fieldSchema);
      properties[key] = so;
      innerSchemas_.forEach((innerSchema) => innerSchemas.add(innerSchema));
      if (selfRequired) {
        required.push(key);
      }
    });

    if (isZodDtoClass(schema)) {
      decoratedDtoClasses.add(schema);
      for (const [key, propertySo] of Object.entries(properties)) {
        ApiProperty(schemaObjectToApiPropertyOptions(propertySo, required.includes(key)))(schema.prototype, key);
      }
      ApiExtraModels(...[...innerSchemas.values()].filter((innerSchema) => innerSchema !== schema))(schema);

      return { so: { oneOf: refs(schema) }, selfRequired: true, innerSchemas: new Set([schema]) };
    }

    const so: SchemaObject = { type: 'object' };
    if (Object.keys(properties).length > 0) so.properties = mapValues(properties, unwrapSimpleOneOf);
    // OpenAPI 3.0 requires a non-empty `required` array.
    if (required.length > 0) so.required = required;
    // `z.looseObject` / `.loose()` (catchall `unknown`), or the equivalent `.catchall(z.any())`.
    const { catchall } = schema._zod.def;
    if (catchall instanceof z.ZodUnknown || catchall instanceof z.ZodAny) so.additionalProperties = true;

    return { so, selfRequired: true, innerSchemas };
  }

  if (schema instanceof z.ZodRecord) {
    const { so, innerSchemas } = applySwaggerDecorators(schema._zod.def.valueType);

    return { so: { type: 'object', additionalProperties: unwrapSimpleOneOf(so) }, selfRequired: true, innerSchemas };
  }

  // --- Wrappers (unwrap to inner type) ---

  if (schema instanceof z.ZodOptional || schema instanceof z.ZodExactOptional) {
    return { ...applySwaggerDecorators(schema.unwrap()), selfRequired: false };
  }

  if (schema instanceof z.ZodDefault) {
    const inner = applySwaggerDecorators(schema.unwrap());
    if (!defaultValueCache.has(schema)) defaultValueCache.set(schema, schema._zod.def.defaultValue);

    return { ...inner, so: { ...inner.so, default: defaultValueCache.get(schema) }, selfRequired: false };
  }

  if (schema instanceof z.ZodLazy) {
    // `z.lazy(() => self)` is the only way Zod schemas can carry an actual cycle.
    // Track each ZodLazy instance currently being walked; on re-entry, emit a $ref
    // back to the DTO that the lazy resolves to (if any), or a permissive `{}` as a
    // last resort for anonymous self-referential trees.
    if (lazyInProgress.has(schema)) {
      const inner = schema.unwrap();
      if (isZodDtoClass(inner)) return { so: { oneOf: refs(inner) }, selfRequired: true, innerSchemas: new Set([inner]) };

      return leaf({});
    }
    lazyInProgress.add(schema);
    try {
      return applySwaggerDecorators(schema.unwrap());
    } finally {
      lazyInProgress.delete(schema);
    }
  }

  if (schema instanceof z.ZodReadonly || schema instanceof z.ZodCatch) {
    return applySwaggerDecorators(schema.unwrap());
  }

  if (schema instanceof z.ZodNonOptional) {
    return { ...applySwaggerDecorators(schema.unwrap()), selfRequired: true };
  }

  if (schema instanceof z.ZodNullable) {
    const result = applySwaggerDecorators(schema.unwrap());

    return { ...result, so: { ...result.so, nullable: true } };
  }

  if (schema instanceof z.ZodPipe) {
    // z.preprocess() creates a Pipe(in: ZodTransform, out: schema).
    // For swagger, skip the transform and process the output schema directly.
    const inner = schema.in instanceof z.ZodTransform ? schema.out : schema.in;

    return applySwaggerDecorators(inner);
  }

  if (schema instanceof z.ZodTransform) {
    return leaf({});
  }

  // --- Arrays & tuples ---

  if (schema instanceof z.ZodArray) {
    const element = schema.unwrap();
    const { so: itemSo, selfRequired: selfRequiredElement, innerSchemas } = applySwaggerDecorators(element);
    if (!selfRequiredElement) {
      throw new Error('Not required array item is not supported in Swagger. Use nullable instead.');
    }

    // Read `.min()` / `.max()` / `.length()` / `.nonempty()` from the checks, not `_zod.bag`: zod < 4.6 mirrors
    // them into the bag, zod ≥ 4.6 doesn't. Repeated bounds keep the strictest, as the bag did.
    const so: SchemaObject = { type: 'array', items: unwrapSimpleOneOf(itemSo) };
    for (const check of schema._zod.def.checks ?? []) {
      const def = check._zod.def as { check: string; minimum?: number; maximum?: number; length?: number };
      const minimum = def.check === 'min_length' ? def.minimum : def.check === 'length_equals' ? def.length : undefined;
      const maximum = def.check === 'max_length' ? def.maximum : def.check === 'length_equals' ? def.length : undefined;
      if (minimum !== undefined) so.minItems = Math.max(so.minItems ?? minimum, minimum);
      if (maximum !== undefined) so.maxItems = Math.min(so.maxItems ?? maximum, maximum);
    }

    return { so, selfRequired: true, innerSchemas };
  }

  if (schema instanceof z.ZodTuple) {
    const innerSchemas = new Set<ZodDtoClass>();
    const itemSchemas = schema._zod.def.items.map((item) => {
      const { so, innerSchemas: innerSchemas_ } = applySwaggerDecorators(item);
      innerSchemas_.forEach((innerSchema) => innerSchemas.add(innerSchema));

      return unwrapSimpleOneOf(so);
    });

    // Deduplicate by JSON representation to collapse identical types
    const unique = [...new Map(itemSchemas.map((s) => [JSON.stringify(s), s])).values()];
    const items = unique.length === 1 ? unique[0] : { oneOf: unique };

    return { so: { type: 'array', items, minItems: itemSchemas.length, maxItems: itemSchemas.length }, selfRequired: true, innerSchemas };
  }

  // --- Scalars ---

  // ZodString: plain z.string(). ZodStringFormat: z.email(), z.uuid(), z.url(), z.ipv4(), etc.
  // Both share the same properties (minLength, maxLength, format).
  if (schema instanceof z.ZodString || schema instanceof z.ZodStringFormat) {
    const so: SchemaObject = { type: 'string' };
    if (schema.minLength !== null) so.minLength = schema.minLength;
    if (schema.maxLength !== null) so.maxLength = schema.maxLength;
    // Read the checks rather than `_zod.bag`: `.regex()` overwrites `bag.format` (`z.email().regex(...)` would
    // lose `format: email`), and `bag.patterns` mixes a format's built-in regex — `format` already says it —
    // with the patterns the user added. A `ZodStringFormat` (`z.email()`) is itself the first check.
    const patterns: string[] = [];
    for (const check of [schema, ...(schema._zod.def.checks ?? [])]) {
      const { check: kind, format, pattern } = check._zod.def as { check?: string; format?: string; pattern?: RegExp };
      if (kind !== 'string_format' || format === undefined) continue;
      if (PATTERN_CHECK_FORMATS.has(format)) {
        if (pattern) patterns.push(pattern.source);
      } else {
        // Zod's `iso.datetime()` reports `format: 'datetime'`; OpenAPI/JSON Schema spell it `date-time`.
        so.format = format === 'datetime' ? 'date-time' : format;
      }
    }
    // Several patterns go into `allOf`, as `z.toJSONSchema()` does — each entry repeats `type`, since
    // `@nestjs/swagger` drops a property's top-level `type` next to `allOf`.
    if (patterns.length === 1) so.pattern = patterns[0];
    if (patterns.length > 1) so.allOf = patterns.map((pattern) => ({ type: 'string', pattern }));

    return { so, selfRequired: true, innerSchemas: new Set() };
  }

  // Number and integer subtypes (ZodInt, ZodNumberFormat, etc.) — all instanceof ZodNumber.
  if (schema instanceof z.ZodNumber) {
    const fmt = schema.format;
    const isInt = fmt === 'int32' || fmt === 'uint32' || fmt === 'safeint';
    const so: SchemaObject = { type: isInt ? 'integer' : 'number' };
    if (schema.minValue !== null && schema.minValue !== Number.MIN_SAFE_INTEGER && Number.isFinite(schema.minValue)) so.minimum = schema.minValue;
    if (schema.maxValue !== null && schema.maxValue !== Number.MAX_SAFE_INTEGER && Number.isFinite(schema.maxValue)) so.maximum = schema.maxValue;

    return { so, selfRequired: true, innerSchemas: new Set() };
  }

  if (schema instanceof z.ZodBigInt) {
    return leaf({ type: 'integer', format: 'int64' });
  }

  if (schema instanceof z.ZodBoolean) {
    return leaf({ type: 'boolean' });
  }

  if (schema instanceof z.ZodDate) {
    return leaf({ type: 'string', format: 'date-time' });
  }

  if (schema instanceof z.ZodNull) {
    return { so: { nullable: true }, selfRequired: true, innerSchemas: new Set() };
  }

  // --- Enums & literals ---

  if (schema instanceof z.ZodEnum) {
    return leaf({ enum: schema.options });
  }

  if (schema instanceof z.ZodLiteral) {
    return leaf({ enum: [...schema.values] });
  }

  // --- Unions & intersections ---

  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    const innerSchemas = new Set<ZodDtoClass>();
    const oneOf = schema.options.map((option) => {
      const { so, selfRequired, innerSchemas: innerSchemas_ } = applySwaggerDecorators(option);

      if (!selfRequired) {
        throw new Error('Not required option in oneOf is not supported in Swagger. Use nullable instead.');
      }

      innerSchemas_.forEach((innerSchema) => innerSchemas.add(innerSchema));

      return unwrapSimpleOneOf(so);
    });

    if (schema instanceof z.ZodDiscriminatedUnion) {
      const propertyName = schema._zod.def.discriminator;
      const mapping: Record<string, string> = {};
      // All-or-nothing: if any variant can't be mapped, fall back to plain oneOf — partial mappings mislead codegen.
      const allMappable = schema.options.every((option, i) => {
        if (!(option instanceof z.ZodObject)) return false;
        const field: unknown = option.shape[propertyName];
        if (!(field instanceof z.ZodLiteral)) return false;
        if (!('$ref' in oneOf[i])) return false;
        for (const literalValue of field.values) mapping[String(literalValue)] = oneOf[i].$ref;

        return true;
      });

      if (allMappable) {
        return { so: { oneOf, discriminator: { propertyName, mapping } }, selfRequired: true, innerSchemas };
      }
    }

    return { so: { oneOf }, selfRequired: true, innerSchemas };
  }

  if (schema instanceof z.ZodIntersection) {
    const left = applySwaggerDecorators(schema._zod.def.left);
    const right = applySwaggerDecorators(schema._zod.def.right);
    const innerSchemas = new Set([...left.innerSchemas, ...right.innerSchemas]);

    return { so: { allOf: [unwrapSimpleOneOf(left.so), unwrapSimpleOneOf(right.so)] }, selfRequired: true, innerSchemas };
  }

  // --- Catch-all ---

  if (schema instanceof z.ZodAny || schema instanceof z.ZodUnknown) {
    return leaf({});
  }

  if (schema instanceof z.ZodUndefined || schema instanceof z.ZodVoid || schema instanceof z.ZodNever) {
    throw new Error(`applySwaggerDecorators: ${schema.def.type} cannot be represented in JSON`);
  }

  throw new Error(`applySwaggerDecorators: unsupported Zod type "${(schema as z.ZodType).def.type}"`);
};
