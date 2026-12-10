/** `init agent <name>`: a working agent project, ready for `test`, `chat`, `diff` and `deploy`. */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface InitOptions {
  /** The folder the project's folder goes in. Default the current folder. */
  parentDir?: string;
  /** Write into this folder instead of `<parentDir>/<name>`. */
  dir?: string;
}

export interface InitResult {
  dir: string;
  agent: string;
  files: string[];
}

export const INIT_TEMPLATES = ['agent'] as const;

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** `order-helper` becomes `OrderHelper`. */
export function agentIdFor(name: string): string {
  const id = name.split(/[-_]+/).filter(Boolean).map((p) => p[0]!.toUpperCase() + p.slice(1)).join('');
  return ['Lookup', 'Guardrails'].includes(id) ? `${id}Agent` : id;
}

function files(name: string, agent: string): Record<string, string> {
  return {
    'autessa.config.ts': `// ${name}: an Autessa agent in code.
//   npx autessa-cdk test                 run tests/ offline (the model is stubbed)
//   npx autessa-cdk chat ${agent}  talk to it here, on Autessa's models
//   npx autessa-cdk diff --stage dev     see what a deploy would change
//   npx autessa-cdk deploy --stage dev
import { Agent, FirewallPolicy, Project, Tool } from '@autessa/cdk';

const project = new Project({ name: '${name}' });

const lookup = new Tool(project, 'Lookup', {
  source: 'tools/lookup.as',
  description: 'Look up an order by its id. Returns its status and expected delivery date.',
  inputSchema: {
    type: 'object',
    properties: { orderId: { type: 'string', description: 'The order id, for example A1001' } },
    required: ['orderId'],
  },
});

// Blocks prompt injection in what users say and in what tools return.
const guardrails = new FirewallPolicy(project, 'Guardrails', {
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

new Agent(project, '${agent}', {
  instructions: 'You help customers with their orders. Look the order up before you answer, and keep replies short. Never read out payment details.',
  model: 'small',
  tools: [lookup],
  firewall: guardrails,
});

export default project;
`,
    'tools/lookup.as': `// Looks up an order. Replace the sample orders with a table query or an API call.
const orders = {
  A1001: { status: 'SHIPPED', expectedDelivery: '2026-03-04' },
  A1002: { status: 'PROCESSING', expectedDelivery: null },
};
const orderId = String(variables.get('orderId') || '').trim().toUpperCase();
const order = orders[orderId];
response.setResponse(JSON.stringify(order
  ? { found: true, orderId: orderId, status: order.status, expectedDelivery: order.expectedDelivery }
  : { found: false, orderId: orderId }));
`,
    'autessa.stages.yaml': `# Where this project deploys. Put your tenant's id below, and its deploy key in AUTESSA_DEPLOY_KEY_DEV.
stages:
  - name: dev
    tenant: your-tenant-id
    deployKeyEnv: AUTESSA_DEPLOY_KEY_DEV
`,
    'tests/agent.test.yaml': `name: ${agent}
# These cases run offline: the agent's model turns come from the stubs below.
# Add "models: autessa" to a case (or to this file) to run it on Autessa's models instead.
cases:
  - name: the lookup tool finds an order
    run: Lookup
    inputs: { orderId: A1001 }
    expect:
      response: { found: true, status: SHIPPED }

  - name: the agent looks the order up, then answers
    run: ${agent}
    inputs: { message: "Where is my order A1001?" }
    stubs:
      agents:
        - when: { agent: ${agent}, turn: 1 }
          reply: { toolCalls: [{ name: Lookup, arguments: { orderId: A1001 } }] }
        - when: { agent: ${agent}, turn: 2 }
          reply: Order A1001 has shipped and should arrive on March 4.
    expect:
      responseText: { $contains: shipped }
      calls:
        tool: { count: 1, contains: [{ tool: Lookup, inputs: { orderId: A1001 } }] }

  - name: an unknown order is reported as not found
    run: Lookup
    inputs: { orderId: Z9999 }
    expect:
      response: { found: false }
`,
    'package.json': `${JSON.stringify({
      name,
      private: true,
      type: 'module',
      scripts: {
        test: 'autessa-cdk test',
        check: 'autessa-cdk test --before-deploy',
        chat: `autessa-cdk chat ${agent}`,
        diff: 'autessa-cdk diff --stage dev',
        deploy: 'autessa-cdk deploy --stage dev',
      },
      devDependencies: { '@autessa/cdk': '^0.1.0' },
    }, null, 2)}\n`,
    '.gitignore': '.autessa/\nnode_modules/\n.env.test\n',
    'README.md': `# ${name}

An Autessa agent, defined in \`autessa.config.ts\`: the agent \`${agent}\`, one tool (\`tools/lookup.as\`) and a firewall policy.

## 1. Test it

\`\`\`bash
npx autessa-cdk test
\`\`\`

The cases in \`tests/agent.test.yaml\` run on your machine with the model stubbed, so they need no account.

## 2. Chat with it

\`\`\`bash
export AUTESSA_API_KEY="<keyId>:<secret>"   # a developer key made by a company admin, or an API key with "Run agents locally"
npx autessa-cdk chat ${agent}
\`\`\`

Autessa answers each turn the way it answers the deployed agent; its tool runs here, and each tool call
is printed as it runs. Add \`--stub\` to chat without a key (replies come from stubs).

Once its tools are deployed, chat with it in the tenant (its tools run in Autessa) with the stage's deploy key:

\`\`\`bash
npx autessa-cdk chat ${agent} --stage dev
\`\`\`

This sets up an agent named \`local-harness-agent\` in the tenant with ${agent}'s settings. The deploy key needs
the "Chat with agents from your machine" permission.

## 3. See what a deploy would change

Put your tenant's id in \`autessa.stages.yaml\`, and a deploy key in \`AUTESSA_DEPLOY_KEY_DEV\` (a company admin
creates one in Settings > Deploy keys; diff needs "Preview changes", deploy needs "Deploy"):

\`\`\`bash
npx autessa-cdk diff --stage dev
\`\`\`

## 4. Deploy

\`\`\`bash
npx autessa-cdk deploy --stage dev
\`\`\`

The same code runs on Autessa unchanged. Deploy checks the project offline first; run those checks
yourself with \`npx autessa-cdk test --before-deploy\`.
`,
  };
}

/** Writes a new agent project. Refuses, writing nothing, when any of its files already exists. */
export function initProject(template: string, name: string, opts: InitOptions = {}): InitResult {
  if (!(INIT_TEMPLATES as readonly string[]).includes(template)) {
    throw new InitError(`Unknown template "${template}". Templates: ${INIT_TEMPLATES.join(', ')}.`);
  }
  if (!NAME.test(name)) {
    throw new InitError(`"${name}" can't name a project. Use letters, digits, "-" or "_", starting with a letter.`);
  }
  const dir = resolve(opts.dir ?? join(opts.parentDir ?? '.', name));
  const agent = agentIdFor(name);
  const all = files(name, agent);
  const there = Object.keys(all).filter((f) => existsSync(join(dir, f)));
  if (there.length) {
    throw new InitError(`Not overwriting what is already in ${dir}: ${there.join(', ')}. Choose another name or folder.`);
  }
  for (const [rel, text] of Object.entries(all)) {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, { flag: 'wx' });
  }
  return { dir, agent, files: Object.keys(all) };
}

export class InitError extends Error {}
