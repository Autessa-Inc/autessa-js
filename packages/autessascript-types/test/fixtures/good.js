/// <reference path="../../index.d.ts" />
// @ts-check
const orderId = variables.get('orderId');
const app = autessa.app.get({ appId: String(variables.get('appId')) });
if (app.ok) autessa.app.domains.status({ appId: String(app.data.app?.appId) });
autessa.connectors.gmail.all({});
autessa.connectors.outlook.listFolders({ connectorId: 'c1' });
const { ok, data, errors } = autessa.autessadb.query.getData({ tableId: 'tbl_orders', page: 1, pageSize: 50 });
if (!ok) {
  console.error('failed', errors[0]);
  response.setResponse(JSON.stringify({ error: errors[0] }));
} else {
  const count = data.rows ? data.rows.length : 0;
  const raw = api.get(JSON.stringify({ endpoint: 'https://example.test/orders/' + orderId }));
  const res = JSON.parse(raw);
  const summary = llm.invoke('Summarize.', String(res.body), 200);
  if (typeof responseStream !== 'undefined' && responseStream) responseStream.addStreamMessage('done');
  response.setResponse(JSON.stringify({ count, summary, total: mathUtils.add(1, 2) }));
}
/** @type {AutessaScript.BankResult<AutessaScript.BankTransactionsPage>} */
const page = JSON.parse(bank.transactionsSync('cn_1', JSON.stringify({ count: 100 })));
if (page.success) console.log(page.data.nextCursor, page.data.added.length);
else console.error(page.code, page.retryAfterSeconds);
bank.accounts('cn_1');
bank.balances('cn_1');
bank.identityMatch('cn_1', JSON.stringify({ accountId: 'ba_1', legalName: 'Acme LLC' }));
bank.authNumbers('cn_1', 'ba_1');
/** @type {AutessaScript.PaymentRequest} */
const pay = { connectorId: 'cn_1', accountId: 'ba_1', amountCents: 12500, idempotencyKey: 'inv-1042' };
/** @type {AutessaScript.BankResult<AutessaScript.PaymentTransfer>} */
const moved = JSON.parse(payments.debit(JSON.stringify(pay)));
if (moved.success) payments.status(moved.data.transferId);
payments.events(JSON.stringify({ afterId: 0 }));
/** @type {AutessaScript.NotifySendResult} */
const sent = JSON.parse(notify.send('BatchDone', JSON.stringify({ body: { batch: 42 }, key: 'batch-42' })));
if ('deliveryId' in sent) {
  /** @type {AutessaScript.NotifyDelivery} */
  const delivery = JSON.parse(notify.status(sent.deliveryId));
  console.log(delivery.status, delivery.attempts);
} else if ('error' in sent && sent.retry) throw new Error(sent.errorMessage);
/** @type {AutessaScript.NotifyTargetInfo[]} */
const targets = JSON.parse(notify.targets());
if (targets[0] && !targets[0].webhookSet) notify.setUrl('BatchDone', JSON.stringify({ url: 'https://example.test/hook' }));
notify.rotateSecret('BatchDone');
notify.clearUrl('BatchDone');
const counted = metrics.count('RecordsFinished', { Lane: 'long' }, 3) && metrics.count('RecordsFinished');
metrics.gauge('QueueDepth', 12);
metrics.gauge('QueueDepth', { Lane: 'long' }, counted ? 1 : 0);
/** @type {AutessaScript.Headroom} */
const room = JSON.parse(queues.headroom(JSON.stringify({ timeZone: 'America/Chicago', overnight: { startHour: 22, hours: 8, floor: 4 } })));
if (room.measured) console.log(room.calls, room.inFlight);
queues.enqueue('q1', JSON.stringify([{ payload: {} }]));
/** @type {AutessaScript.FileTables} */
const found = JSON.parse(files.tables('s3://bucket/file.docx', JSON.stringify({ maxRows: 500 })));
for (const t of found.tables) console.log(t.page, t.rows.length, found.truncated);
buckets.update('bc_1', JSON.stringify({ webhookUrl: 'https://example.test/bucket-hook' }));
buckets.sendWebhook('bc_1', JSON.stringify({ body: { done: true } }));
