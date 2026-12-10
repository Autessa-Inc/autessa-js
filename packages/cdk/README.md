# @autessa/cdk

Stop clicking the same tenant together by hand in every environment. The Autessa CDK is for teams who want their Autessa tables, AutessaScript tools, agents, React apps, phone numbers and permissions in a repo: define them in TypeScript (or YAML), test them on your machine, preview every change, then deploy to one tenant or many.

> Early release (0.x): APIs may change before 1.0.

## Before you start

- Node 18 or later.
- A deploy key for the tenant. A company admin creates it in Autessa under Settings → Deploy keys: "Preview changes" lets it run `diff`, and "Deploy" lets it run `deploy`. See [Keys](../../README.md#keys).

## Quickstart

**1. Install**

```bash
npm install --save-dev @autessa/cdk
```

Not on npm yet: until release, [install from a clone](../../README.md#install-before-release) (pack `@autessa/core`, `@autessa/agents` and `@autessa/cdk`).

**2. Set your deploy key**

```bash
export AUTESSA_DEPLOY_KEY_DEV="<deploy key>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_DEPLOY_KEY_DEV = "<deploy key>"
```

**3. Describe the project**

`autessa.config.ts`:

```ts
import { Project, Table, Tool, Agent, Grant } from '@autessa/cdk';

const project = new Project({ name: 'support-desk' });
const greeting = project.variable('greeting');

const faq = new Table(project, 'Faq', {
  columns: [{ name: 'question', type: 'SHORT_TEXT' }, { name: 'answer', type: 'LONG_TEXT' }],
  vectorize: ['answer'],
});
const lookup = new Tool(project, 'LookupOrder', { source: 'tools/lookup-order.as', inputSchema: { type: 'object', properties: { orderId: { type: 'string' } } } });
new Agent(project, 'SupportAgent', { instructions: `Start with: ${greeting}`, model: 'small', tools: [lookup], table: faq });
new Grant(project, 'DevelopersEditFaq', { principal: { companyRole: 'Developer' }, resource: faq, level: 'EDIT' });

export default project;
```

`tools/lookup-order.as`:

```js
response.setResponse({ orderId: variables.orderId, status: 'shipped' });
```

`autessa.stages.yaml`:

```yaml
stages:
  - name: dev
    tenant: tn_dev          # your dev tenant's id
    deployKeyEnv: AUTESSA_DEPLOY_KEY_DEV
    variables: { greeting: "Hi from dev" }
```

**4. Preview, then deploy**

```bash
npx autessa-cdk diff --stage dev
```

Expected output on an empty tenant:

```
Stage dev (tenant tn_dev)
  + create  tables  Faq
  + create  tools   LookupOrder
  + create  agents  SupportAgent
  + create  grant   Faq
      permission ROLE:Developer: none -> EDIT  WIDENS ACCESS

Summary: 4 to create, 0 to update, 0 to delete, 1 permission change (1 widens access)
```

```bash
npx autessa-cdk deploy --stage dev --allow-widen
```

A deploy that widens access, like this grant, stops after the preview until you pass `--allow-widen`. Review the diff first.

## Commands

| Command | What it does |
|---|---|
| `init agent <name>` | Writes a working agent project into `./<name>` |
| `test` | Runs `tests/*.test.yaml` on your machine against a local Autessa: no account, no network. `--before-deploy` runs the checks a deploy would fail on |
| `chat <Agent>` | Talks to an agent here; the project's tools run locally. `--stub` needs no key |
| `dev` | Serves the project's apps locally with sample data |
| `build` | Writes `.autessa/manifest.json` and `.autessa/files/` (add `.autessa/` to `.gitignore`) |
| `diff --stage X` | Shows what a deploy would change. Marks **WIDENS ACCESS**, **WILL PURCHASE**, **ADOPT** and **DELETES DATA** |
| `deploy --stage X` | Applies the project, waits for it to finish, then names the agents to publish again so they run the changed tools |
| `rollback --stage X` | Goes back to the previous deployment |
| `pull --stage X` | Exports a tenant into project files |
| `adopt-app <app> --stage X` | Brings an app built in the web app under a repo |

`npx autessa-cdk --help` lists every flag and exit code. Agents in code, local testing, keeping tools small (`shakeScript`), constructs, stages, fanout, app grants and the rest are in the [CDK reference](../../docs/cdk-reference.md).

## Use it from code

```ts
import { diff, renderDiffMarkdown } from '@autessa/cdk';

const [preview] = await diff({ projectDir: '.', stage: 'dev' });
console.log(renderDiffMarkdown(preview.target.label, preview.target.tenant, preview.preview));
```

## License

Apache-2.0.
