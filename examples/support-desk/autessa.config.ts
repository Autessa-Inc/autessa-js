// An example Autessa CDK project.
//   npx autessa-cdk diff --stage dev
//   npx autessa-cdk deploy --stage dev
import { Agent, App, FirewallPolicy, Grant, PhoneNumber, Project, SecretRef, Table, Tool } from '@autessa/cdk';

const project = new Project({ name: 'support-desk', description: 'Order-status support agent with a FAQ, a web portal and a phone line' });
const greeting = project.variable('greeting', { description: 'What callers hear first' });

const ordersApi = new SecretRef(project, 'OrdersApiToken', { name: 'orders-api-token' });

const faq = new Table(project, 'Faq', {
  columns: [
    { name: 'question', type: 'SHORT_TEXT' },
    { name: 'answer', type: 'LONG_TEXT' },
  ],
  vectorize: ['answer'],
  knowledgeBase: true,
});

const lookupOrder = new Tool(project, 'LookupOrder', {
  source: 'tools/lookup-order.as',
  description: 'Look up an order by id and return its status',
  inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
  secrets: [ordersApi],
});

const strict = new FirewallPolicy(project, 'SupportPolicy', {
  policy: {
    mode: 'ENFORCE',
    injectionThreshold: 0.7,
    rules: [{
      id: 'block-injection', name: 'Block prompt injection', enabled: true, type: 'ACTION',
      phases: ['USER_INPUT', 'TOOL_RESULT'], match: 'ALL',
      conditions: [{ field: 'injection.score', op: 'gte', value: 0.7 }], action: 'BLOCK',
    }],
  },
});

const agent = new Agent(project, 'SupportAgent', {
  instructions: `Greet the customer with "${greeting}". Help with order status. Never read out payment details.`,
  model: 'small',
  tools: [lookupOrder],
  table: faq,
  firewallPolicy: strict,
});

new App(project, 'Portal', { dir: 'apps/portal', agents: [agent], auth: { mode: 'COMPANY_MEMBERS' } });

new PhoneNumber(project, 'MainLine', {
  requirement: { country: 'US', areaCode: '206', capabilities: ['VOICE'] },
  routing: { agent },
  greeting: greeting.token,
});

// The Support team (a team in your company) edits the FAQ and uses the agent.
new Grant(project, 'TeamEditsFaq', { principal: { group: 'Support' }, resource: faq, level: 'EDIT' });
new Grant(project, 'TeamUsesAgent', { principal: { group: 'Support' }, resource: agent, level: 'USE' });

export default project;
