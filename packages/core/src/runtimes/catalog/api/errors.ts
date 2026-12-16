import { z } from 'zod';
import { catalogKindSchema } from './schemas';

export const catalogErrorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('not-found'), kind: catalogKindSchema, id: z.string() }),
  /** The record, or the parent it needs, was deleted. Its id is never usable again. */
  z.object({ type: z.literal('deleted'), kind: catalogKindSchema, id: z.string() }),
  /** `field` differs from the stored record, or from the parent's, and can never change. */
  z.object({
    type: z.literal('conflict'),
    kind: catalogKindSchema,
    id: z.string(),
    field: z.string(),
  }),
  z.object({ type: z.literal('io'), message: z.string() }),
]);
export type CatalogError = z.infer<typeof catalogErrorSchema>;
