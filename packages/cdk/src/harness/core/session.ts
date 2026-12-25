/**
 * One JSON-in, JSON-out door to the fake, for hosts in other languages: Python talks to it through
 * the Node runner, Java through its own local sandbox. Every SDK gets the same behavior from the same code.
 */
import { Backend, HARNESS_VERSION, type BackendInput, type HostApi, type Stub } from './backend';
import { allPassed, formatReport, runCaseFile, type FileResult } from './cases';
import { checkManifest, formatChecks, type CheckInput } from './checks';
import type { Json } from './db';
import { DEV_LIBRARY_MARKER, devLibrary, handleHttp, withDevBar, type Actor, type DevState } from './http';

export function defaultActors(b: Backend): Actor[] {
  const roles = [...b.roles.keys()].map((r): Actor => ({ id: `role:${r}`, label: String(b.roles.get(r).name ?? r), group: 'Roles', as: r }));
  // A member of each project team: they hold the roles assigned to the team.
  const teams = [...b.teams.keys()].map((t): Actor => ({ id: `team:${t}`, label: String(b.teams.get(t).name ?? t), group: 'Teams', as: { teams: [String(b.teams.get(t).name ?? t)] } }));
  return [{ id: 'owner', label: 'Table owner (sees everything)', as: null }, ...roles, ...teams];
}

/** Applies an `autessa.dev.yaml` document: `seed`, `clock`, `bank`, `stubs`, `run` steps and `actors`. */
export function applyDevDoc(b: Backend, doc: Json): Actor[] {
  if (doc?.clock !== undefined) b.setClock(doc.clock);
  if (doc?.bank !== undefined) b.setBank(doc.bank);
  for (const t of Object.keys(doc?.seed ?? {})) b.seed(t, doc.seed[t]);
  for (const step of doc?.run ?? []) {
    const r = b.run(String(step.tool), step.inputs ?? {}, step.as === undefined ? {} : { as: step.as });
    if (!r.ok) throw new Error(`Dev seed: ${String(step.tool)} failed: ${r.error}`);
  }
  return doc?.actors ?? defaultActors(b);
}

export class Session {
  readonly backend: Backend;
  private results: FileResult[] = [];
  private devStates = new Map<string, DevState>();
  private actors: Actor[] = [];

  constructor(input: BackendInput, private readonly host: HostApi) {
    this.backend = new Backend(input, host);
  }

  /** `method` and a JSON array of arguments. Returns `{result}` or `{error}` as JSON. */
  call(method: string, argsJson: string): string {
    try {
      const a = JSON.parse(argsJson || '[]') as Json[];
      const result = this.dispatch(method, a);
      return JSON.stringify({ result: result === undefined ? null : result });
    } catch (e) {
      return JSON.stringify({ error: (e as Error)?.message ?? String(e) });
    }
  }

  private dispatch(method: string, a: Json[]): Json {
    const b = this.backend;
    switch (method) {
      case 'version': return HARNESS_VERSION;
      case 'seed': return b.seed(a[0], a[1]);
      case 'rows': return b.rows(a[0], a[1] ?? {});
      case 'run': return b.run(a[0], a[1] ?? {}, a[2] ?? {});
      case 'stub': return b.stub(a[0] as Stub);
      case 'clearStubs': return b.clearStubs();
      case 'calls': return b.calls(a[0] ?? undefined);
      case 'clearCalls': return b.clearCalls();
      case 'setClock': return b.setClock(a[0]);
      case 'advance': return b.advance(a[0]);
      case 'now': return b.isoNow();
      case 'snapshot': return b.snapshot();
      case 'changes': return b.changes();
      case 'reset': return b.reset();
      case 'problems': return b.problems;
      case 'agentInfo': return b.agentRunner.info(String(a[0])) as unknown as Json;
      case 'agentStart': return b.agentStart(String(a[0]), String(a[1] ?? ''), a[2] ?? {}) as unknown as Json;
      case 'agentStep': return b.agentStep(String(a[0]), a[1]) as unknown as Json;
      // One whole turn: {conversationId, reply, blocked, stopReason, error, errorCategory, toolCalls, turns, logs}.
      // Model turns go through the host's modelTurn (the Node runner has one when a key is set).
      case 'chat': return b.agentRunner.chat(String(a[0]), String(a[1] ?? ''), a[2] ?? {}) as unknown as Json;
      case 'runAgent': return b.runAgent(String(a[0]), String(a[1] ?? ''), a[2] ?? {}) as unknown as Json;
      case 'runCases': {
        const r = runCaseFile(b, a[0], String(a[1]), a[2] ?? undefined);
        this.results.push(r);
        return r;
      }
      case 'report': return { text: formatReport(this.results), passed: allPassed(this.results) };
      case 'check': {
        const r = checkManifest({ ...(a[0] as CheckInput), parse: (s) => this.host.parseScript(s) });
        return { ...r, text: formatChecks(r) };
      }
      case 'devInit': {
        this.actors = applyDevDoc(b, a[0]);
        const seeded = b.store.dump();
        const clock = b.now();
        for (const app of a[1] as string[]) {
          const actors = this.actors.filter((x) => !x.apps || x.apps.includes(app));
          this.devStates.set(app, {
            actors,
            actorId: actors[0]?.id ?? '',
            reset: () => {
              b.store.restore(seeded);
              b.setClock(clock);
              b.clearCalls();
            },
          });
        }
        return null;
      }
      case 'devHttp': return handleHttp(b, this.devStates.get(String(a[0]))!, a[1], a[2], a[3] ?? '');
      case 'devPage': return withDevBar(String(a[0]));
      case 'devLibrary': return { marker: DEV_LIBRARY_MARKER, files: devLibrary(a[0] as Record<string, string>) };
      default:
        throw new Error(`Unknown local runner method ${method}.`);
    }
  }
}

export function createSession(inputJson: string, host: HostApi): Session {
  return new Session(JSON.parse(inputJson) as BackendInput, host);
}
