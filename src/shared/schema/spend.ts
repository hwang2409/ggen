import { z } from 'zod';

// GET /api/spend (src/server/routes/spend.ts, `getSpendSummary` in src/server/spend/index.ts). Money is integer USD micros.
const micros = z.number().int().nonnegative();

export const SpendLineItem = z.object({
  id: z.string().min(1),
  reservationId: z.string().nullable(),
  jobId: z.string().nullable(),
  state: z.enum(['reserved', 'submitted', 'settled', 'released']),
  model: z.string().nullable(),
  operation: z.string().min(1),
  kind: z.string().nullable(),
  repair: z.boolean(),
  estimatedUsdMicros: micros,
  actualUsdMicros: micros.nullable(),
  providerRequestId: z.string().nullable(),
  reason: z.string().nullable(),
  createdAt: z.string().datetime(),
}).strict();
export type SpendLineItem = z.infer<typeof SpendLineItem>;

export const SpendSummaryResponse = z.object({
  settledUsdMicros: micros,
  reservedUsdMicros: micros,
  availableToPlannedUsdMicros: micros,
  availableToHardUsdMicros: micros,
  paidDisabled: z.boolean(),
  lineItems: z.array(SpendLineItem),
}).strict();
export type SpendSummaryResponse = z.infer<typeof SpendSummaryResponse>;
