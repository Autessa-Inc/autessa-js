// Reads one order, through a table tool.
const raw = tools.invokeById('{{ref:OrdersQuery}}', JSON.stringify({
  whereGroups: [{ conditions: [{ columnName: 'orderId', operator: 'EQUALS', value: variables.get('orderId') }] }],
}));
const r = JSON.parse(raw);
if (r.error) {
  response.setResponse(JSON.stringify({ error: r.errorCode }));
} else {
  const row = r.rows[0];
  response.setResponse(JSON.stringify({ found: !!row, cells: row ? row.columnData : null, count: r.rows.length }));
}
