import { Router } from 'express';
import type Database from 'better-sqlite3';
import { getSpendSummary } from '../spend/index.js';

export function spendRouter(db: Database.Database): Router {
  const router = Router();
  router.get('/spend', (_request, response) => response.json(getSpendSummary(db)));
  return router;
}
