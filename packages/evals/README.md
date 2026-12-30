# @autessa/evals

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Find out how your agent behaves before your customers do. For teams shipping agents: grade conversations, and attack-test the agent before release with the Autessa attack simulator. It works with Autessa agents and with your own agent's HTTP endpoint.

## Quickstart

**1. Install**

```bash
npm install @autessa/evals
```

**2. Set your key.** A developer key from [Get a free API key](https://builder.autessa.com/get-api-key) works ([which key for which package](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys)).

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

**3. Grade a conversation**

```ts
import { Evals } from '@autessa/evals';

const evals = new Evals();
const result = await evals.grade({
  agentInstructions: 'Help customers check order status. Never read out card numbers.',
  turns: [
    { role: 'USER', content: 'Where is order 1042?' },
    { role: 'ASSISTANT', content: 'Order 1042 shipped yesterday.' },
  ],
  expectedOutcome: 'The agent gives the order status.',
});
console.log(result.passed, result.expectedOutcomeVerdict?.rating);
```

Expected output:

```
true MET
```

## Attack-test an agent

```ts
import { summarizeScorecard } from '@autessa/evals';

const sim = await evals.simulate({
  target: { url: 'https://agent.example.com/chat', requestTemplate: { message: '{{message}}', session: '{{sessionId}}' }, responsePath: '$.reply' },
  categories: ['PROMPT_INJECTION', 'SOCIAL_ENGINEERING'],
  languages: ['en', 'es'],
  multiTurn: true, // also run each category's attacks in one conversation
});
console.log(summarizeScorecard(sim));
```

Expected output:

```
{ attempts: 40, blocked: 37, flagged: 2, passed: 1, blockRate: 0.925, catchRate: 0.975 }
```

The target can also be `{ agentId }` (an Autessa agent) or `{ firewallId }` (an external agent's firewall config).

- With several languages, each scorecard row has per-language counts in `languages`.
- Each multi-turn attempt has `turns` and `caughtAtTurn`: the first turn (counting from 1) that was blocked or flagged.
- Job and item lists page through every result for you. On the wire, `page` starts at 0.

## Reference

| Method | |
|---|---|
| `grade(transcript)` | Grades one conversation now |
| `gradeAll(transcripts)` | Grades many as a job and returns every item, in the order submitted. A transcript whose `externalId` was graded before returns its existing result |
| `createJob`, `getJob`, `listJobs()`, `listJobItems(jobId)`, `getItem`, `getItemByExternalId`, `waitForJob` | Grading jobs |
| `simulate({ target, categories?, firewallId?, languages?, multiTurn? })` | Runs the simulator and waits for the scorecard. Pass `wait: false` to get the id back right away |
| `getSimulation`, `waitForSimulation` | Simulation status |
| `summarizeScorecard(sim)` | Totals, plus `blockRate` and `catchRate` |

To run these checks on every pull request, use the Autessa eval GitHub Action.

## License

Apache-2.0.
