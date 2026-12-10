const key = secrets.ref('carrier-token');
const res = JSON.parse(api.post(JSON.stringify({
  endpoint: 'https://carrier.example/v1/track',
  headers: { Authorization: 'Bearer ' + key },
  body: { orderId: variables.get('orderId') },
})));
tools.invokeById('{{ref:TextCustomer}}', JSON.stringify({ to: '+15550100', message: 'Status ' + res.statusCode }));
console.log('sent', res.statusCode);
response.setResponse(JSON.stringify({ status: res.statusCode, body: JSON.parse(res.body), handle: key.indexOf('[[autessa-secret:') === 0 }));
