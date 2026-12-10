# Local test runner conformance project

One project and one test file that every CDK's local test runner must pass, so `autessa-cdk test` means the same
thing in TypeScript, Python and Java. Each CDK repo keeps a copy under its own test folder; change it here first.

Agent runs (`run: <Agent>` with `inputs.message`) are covered on stubs here. Runs on Autessa's models (`models: autessa`) need a fake model-turn server, so each CDK tests those in its own suite against the model-turn failure messages and the loop rules (tool call, then reply; `maxIterations`; blocked turns).
