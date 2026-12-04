import { Router } from 'express';
import { z } from 'zod';
import { getSession } from '../../core/auth/session';
import { BillingError, billingActor, changePostpaidPayment, cancelSaleWithBilling } from './billingService';
import { logger } from '../../core/logger/logger';

const requestSchema = z.object({
  operationId: z.string().regex(/^[a-zA-Z0-9-]{1,80}$/),
  expectedRevision: z.number().int().nonnegative(),
  reason: z.string().trim().min(1).max(500).optional()
}).strict();

export function postpaidBillingRouter() {
  const router = Router();
  router.post('/api/sales/:saleId/cancel', async (req, res) => {
    const session = await getSession(req).catch(() => undefined);
    if (!session) return res.status(401).json({ error: 'Sign in before cancelling a sale.' });
    const uid = session.profile.uid;
    try {
      await cancelSaleWithBilling(await billingActor(uid), req.params.saleId, 'UI');
      return res.json({ success: true });
    } catch (error) {
      if (error instanceof BillingError) return res.status(error.status).json({ error: error.message });
      logger.error(`Sale cancellation failed: ${error}`);
      return res.status(500).json({ error: 'Could not cancel this sale. Refresh and try again.' });
    }
  });
  router.post(['/api/postpaid/:saleId/bills/:billNumber/pay', '/api/postpaid/:saleId/undo-payment'], async (req, res) => {
    const session = await getSession(req).catch(() => undefined);
    if (!session) return res.status(401).json({ error: 'Sign in before confirming a bill payment.' });
    const uid = session.profile.uid;
    const parsed = requestSchema.safeParse(req.body);
    const action = req.path.endsWith('/undo-payment') ? 'undo' : 'pay';
    const billNumber = action === 'pay' ? Number(req.params.billNumber) : undefined;
    if (!parsed.success || action === 'pay' && ![1, 2].includes(billNumber!)) return res.status(400).json({ error: 'Invalid billing request.' });
    try {
      const actor = await billingActor(uid);
      const result = await changePostpaidPayment({ ...parsed.data, actor, saleId: req.params.saleId, action, billNumber, source: 'UI' });
      return res.json({ success: true, ...result });
    } catch (error) {
      if (error instanceof BillingError) return res.status(error.status).json({ error: error.message });
      logger.error(`Postpaid billing request failed: ${error}`);
      return res.status(500).json({ error: 'Could not update billing. Retry this request.' });
    }
  });
  return router;
}
