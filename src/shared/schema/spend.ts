import { z } from 'zod';

// GET /api/spend and POST /api/spend/resume (src/server/routes/spend.ts, `getSpendSummary` in src/server/spend/index.ts). Money is integer USD micros.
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
  unattributedSettledUsdMicros: micros.optional(),
  unattributedReservedUsdMicros: micros.optional(),
  // the configured caps; availability stops at zero once spend passes a cap, so the caps are sent as they are
  plannedCapUsdMicros: micros,
  hardCapUsdMicros: micros,
  availableToPlannedUsdMicros: micros,
  availableToHardUsdMicros: micros,
  paidDisabled: z.boolean(),
  // while paused: the settled entry whose charge passed its reservation; POST /api/spend/resume clears the pause
  paidPausedBy: SpendLineItem.nullable(),
  paidResumedAt: z.string().datetime().nullable(),
  lineItems: z.array(SpendLineItem),
}).strict();
export type SpendSummaryResponse = z.infer<typeof SpendSummaryResponse>;

export const ProjectSpendStage = z.enum(['story', 'references', 'keyframes', 'clips', 'assembly']);
export type ProjectSpendStage = z.infer<typeof ProjectSpendStage>;
export const ProjectSpendBucket = z.object({
  stage: ProjectSpendStage,
  model: z.string().nullable(),
  settledUsdMicros: micros,
  reservedUsdMicros: micros,
}).strict();
export type ProjectSpendBucket = z.infer<typeof ProjectSpendBucket>;

export const ProjectSpendResponse = z.object({
  projectId: z.string().min(1),
  settledUsdMicros: micros,
  reservedUsdMicros: micros,
  buckets: z.array(ProjectSpendBucket),
}).strict();
export type ProjectSpendResponse = z.infer<typeof ProjectSpendResponse>;

export const FinishEstimateStage = z.object({
  stage: ProjectSpendStage,
  itemCount: z.number().int().nonnegative(),
  inFlightItemCount: z.number().int().nonnegative(),
  inFlightReservationUsdMicros: micros,
  maxReservationUsdMicros: micros.nullable(),
  model: z.string().nullable(),
  unavailableReason: z.string().nullable(),
}).strict();
export type FinishEstimateStage = z.infer<typeof FinishEstimateStage>;

export const FinishEstimateResponse = z.object({
  projectId: z.string().min(1),
  maxReservationUsdMicros: micros,
  complete: z.boolean(),
  stages: z.array(FinishEstimateStage),
}).strict();
export type FinishEstimateResponse = z.infer<typeof FinishEstimateResponse>;
