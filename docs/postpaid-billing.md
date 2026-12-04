# Sold postpaid two-bill tracking

New postpaid sales keep their follow-up in `sales.postpaidBilling`; they are never retained in active stock. Both bill dates are fixed when sold: the saved bill date at IST midnight, then one calendar month later with month-end clamping. Historical sales without tracking are left unchanged. `pdBill` and the sale's `paymentStatus` retain their existing meanings.

The UI lists inventory, pre-bookings, and incomplete tracked sales in Postpaid Numbers. Use **Manage bills** to confirm the current due bill. Completed tracked sales remain in Sales → **Sale details / Postpaid bills**, where admins can reverse the most recent payment with a reason. The equivalent Telegram entry is **Postpaid Management → Manage Sold Bills / Payment Corrections**; enter the number and select its sale if there is more than one.

## Server behavior

- `POST /api/postpaid/:saleId/bills/:billNumber/pay`: `{ operationId, expectedRevision }`.
- `POST /api/postpaid/:saleId/undo-payment`: `{ operationId, expectedRevision, reason }`.
- `POST /api/sales/:saleId/cancel`: `{}`; used for all UI sale cancellations so inventory restoration, history and reminder resolution commit together.

UI requests use the secure HVN session cookie. Telegram resolves one registered profile and invokes the same service. Permissions, assignment, and billing revision are checked inside each transaction. Only admins and the original employee assignee can pay; only admins can reverse. Payments cannot be early or out of order.

Payment/reversal/cancellation writes include lifecycle history and queued Activities notifications. The server reconciles due bill reminders on changes and every minute. The existing 07:00 Asia/Kolkata scheduler queues a dated postpaid summary to Work Reminders and the master channel; retries retain delivery progress. Obsolete due notifications are rechecked before delivery. Generic Done, bulk Done, and assignment operations cannot suppress unpaid billing follow-up. Completed reminder cleanup does not remove sale history.

Activities with `postpaid-operation-`, `postpaid-daily-`, or `postpaid-due-` IDs are retained as audit/idempotency/delivery receipts and excluded from activity-log deletion. Cancelling a sale returns the number to Unassigned inventory with its lifecycle history, and resale begins fresh tracking.

## Verification

From the bot directory, run `npm test` (build plus mocked regression tests). From the UI directory, run `npm test`, `npm run typecheck`, and `npm run build`. For PowerShell, use `node node_modules/next/dist/bin/next build` if the existing POSIX `NODE_ENV=production` build script is unavailable.

Run the backend unit tests with `npm test` and the disposable MySQL rehearsal with `npm run test:mysql`. Run the UI unit tests in the web repository. The tests cover authorization, sale and billing atomicity, concurrency, payment order, reversal, and cancellation.

Follow the [MySQL cutover guide](mysql-cutover.md) for manual schema application, data reconciliation, and deployment. Historical sales retain their existing billing state.
