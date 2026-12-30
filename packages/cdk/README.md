# @autessa/cdk

The Autessa CDK for TypeScript and JavaScript: infrastructure as code for Autessa. Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js). `init`, `test` and `dev` run with no account; `diff` and `deploy` need a deploy key. The same CDK is available for Python and Java (see below).

Stop clicking the same tenant together by hand in every environment. The Autessa CDK is for teams who want their Autessa tables, AutessaScript tools, agents, React apps, phone numbers and permissions in a repo: define them in TypeScript (or YAML), test them on your machine, preview every change, then deploy to one tenant or many.

## Before you start

- Node 18 or later.
- A deploy key for the tenant. A company admin creates it in Autessa under Settings → Deploy keys: "Preview changes" lets it run `diff`, and "Deploy" lets it run `deploy`. See [Keys](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys).

## Quickstart

**1. Install**

```bash
npm install --save-dev @autessa/cdk
```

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
response.setResponse({ orderId: variables.get('orderId'), status: 'shipped' });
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
| `deploy --stage X` | Applies the project, waits for it to finish, then names the agents to publish again so they run the changed tools. What you took out of the project stays, unless you add `--prune` |
| `rollback --stage X` | Goes back to the previous deployment |
| `remove --stage X` | Removes the whole project from the stage: previews every step (**DELETES DATA** on tables deleted with their rows), asks you to type the project's name (or `--confirm <project>`), then removes it |
| `pull --stage X` | Exports a tenant into project files |
| `adopt-app <app> --stage X` | Brings an app built in the web app under a repo |

`npx autessa-cdk --help` lists every flag and exit code. Agents in code, local testing, keeping tools small (`shakeScript`), constructs, stages, fanout, app grants and the rest are in the [CDK reference](https://github.com/Autessa-Inc/autessa-js/blob/main/docs/cdk-reference.md).

## Use it from code

```ts
import { diff, renderDiffMarkdown } from '@autessa/cdk';

const [preview] = await diff({ projectDir: '.', stage: 'dev' });
console.log(renderDiffMarkdown(preview.target.label, preview.target.tenant, preview.preview));
```

## The Autessa CDK in every language

| Language | Install | Preview, then deploy |
|---|---|---|
| Python | `pip install autessa-cdk` | `autessa-cdk diff --stage dev`, then `autessa-cdk deploy --stage dev` |
| TypeScript | `npm install @autessa/cdk` | `npx autessa-cdk diff --stage dev`, then `npx autessa-cdk deploy --stage dev` |
| Java (Maven) | `com.autessa:autessa-cdk` and the plugin `com.autessa:autessa-cdk-maven-plugin` | `mvn autessa-cdk:diff -Dautessa.stage=dev`, then `mvn autessa-cdk:deploy -Dautessa.stage=dev` |
| Java (Gradle) | `id("com.autessa.cdk") version "0.2.1"` and `com.autessa:autessa-cdk` | `gradle autessaDiff -Pautessa.stage=dev`, then `gradle autessaDeploy -Pautessa.stage=dev` |

Docs per language: [Python](https://github.com/Autessa-Inc/autessa-python/tree/main/packages/autessa-cdk), [TypeScript](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/cdk), [Java](https://github.com/Autessa-Inc/autessa-java/tree/main/autessa-cdk). A complete project to start from: [autessa-cdk-sample](https://github.com/Autessa-Inc/autessa-cdk-sample). In CI: [autessa-deploy-action](https://github.com/Autessa-Inc/autessa-deploy-action) for TypeScript and Java projects; for Python, run the two commands above in your workflow, `deploy` with `--yes`.

## License

Apache-2.0.
