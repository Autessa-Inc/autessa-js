/// <reference types="@autessa/autessascript-types" />
// @ts-check
const orderId = variables.get('orderId');
if (!orderId) {
  response.setResponse(JSON.stringify({ error: 'orderId is required' }));
} else {
  const raw = api.get(JSON.stringify({
    endpoint: 'https://orders.example.com/v1/orders/' + encodeURIComponent(orderId),
    headers: { Authorization: 'Bearer ' + secrets.ref('orders-api-token') },
  }));
  const res = JSON.parse(raw);
  response.setResponse(res.statusCode === 200 ? res.body : JSON.stringify({ error: 'Order not found' }));
}
