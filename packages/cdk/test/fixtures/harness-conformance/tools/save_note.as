const r = JSON.parse(tools.invokeById('{{ref:OrdersUpdate}}', JSON.stringify({
  rowId: Number(variables.get('rowId')),
  values: { note: { columnType: 'SHORT_TEXT', textValue: variables.get('note') } },
})));
response.setResponse(JSON.stringify(r));
