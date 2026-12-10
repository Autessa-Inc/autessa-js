/**
 * What `autessa-cdk dev` answers: the calls an app makes to Autessa, against the fake backend, plus a
 * small dev-only bar for switching who is signed in. Hosts only serve files and forward requests.
 */
import type { AsSpec, Backend } from './backend';
import type { Json } from './db';

/** Someone a developer can be in `autessa-cdk dev`. */
export interface Actor {
  id: string;
  label: string;
  /** Group shown in the picker, for example Staff or Residents. */
  group?: string;
  /** Only in these apps (logicalIds). Default every app. */
  apps?: string[];
  as: string | AsSpec | null;
}

export interface DevState {
  actors: Actor[];
  /** The actor picked for this app. */
  actorId: string;
  /** Puts the data back as it was when the server started. */
  reset(): void;
}

export interface HttpReply {
  status: number;
  body: Json;
}

const TABLE_ROUTES: Record<string, string> = {
  query: 'query',
  'get-data': 'getData',
  'get-single-row': 'getSingleRow',
  insert: 'insert',
  update: 'update',
  'delete-row': 'deleteRow',
};

/** Conversation ids for `dev` when agents run on Autessa's models. */
let devConversations = 0;

export function handleHttp(backend: Backend, dev: DevState, method: string, path: string, bodyText: string): HttpReply | null {
  const body: Json = bodyText ? safeJson(bodyText) : {};
  const actor = dev.actors.find((a) => a.id === dev.actorId) ?? dev.actors[0];
  const as = actor ? actor.as : null;
  if (path === '/__autessa/state') {
    return { status: 200, body: { actor: actor?.id ?? null, actors: dev.actors.map((a) => ({ id: a.id, label: a.label, group: a.group ?? '' })) } };
  }
  if (path === '/__autessa/actor' && method === 'POST') {
    if (!dev.actors.some((a) => a.id === body.id)) return { status: 400, body: { errors: [`No actor ${String(body.id)}.`] } };
    dev.actorId = String(body.id);
    return { status: 200, body: { actor: dev.actorId } };
  }
  if (path === '/__autessa/reset' && method === 'POST') {
    dev.reset();
    return { status: 200, body: { ok: true } };
  }
  if (path === '/__autessa/calls') return { status: 200, body: { calls: backend.calls() } };
  if (path === '/clients/tool/execute' && method === 'POST') {
    return { status: 200, body: backend.httpTool(String(body.toolId), body.variables ?? {}, as) };
  }
  const table = /^\/clients\/autessadb\/([a-z-]+)$/.exec(path);
  if (table && method === 'POST' && TABLE_ROUTES[table[1]!]) {
    const r = backend.httpTable(`autessadb.query.${TABLE_ROUTES[table[1]!]}`, body, as);
    if (r.ok) return { status: 200, body: r.data };
    return { status: r.status ?? 400, body: { errors: r.errors } };
  }
  const agent = /^\/clients\/agents\/([a-z-]+)$/.exec(path);
  if (agent?.[1] === 'execute-create' && method === 'POST') return { status: 200, body: { conversationId: backend.input.models === 'autessa' ? `local-conversation-${++devConversations}` : 'local-conversation' } };
  if (agent && method === 'POST') {
    const text = String(body.message ?? body.text ?? body.input?.[0]?.content ?? '');
    const conversationId = typeof body.conversationId === 'string' && body.conversationId !== 'local-conversation' ? body.conversationId : undefined;
    const r = backend.agentReply(String(body.agentId ?? ''), text, conversationId);
    return r.success ? { status: 200, body: { text: r.content, content: r.content, conversationId: r.conversationId, output: [{ outputType: 'TEXT', content: r.content }] } } : { status: 400, body: { errors: [r.error] } };
  }
  if (path === '/public/custom-apps-v2/credential' || path === '/public/custom-apps-v2/session/validate') {
    return { status: 200, body: { jwt: 'local-dev', expiresAt: new Date(backend.now() + 3_600_000).toISOString(), valid: true } };
  }
  // Calls through the kit's _poweruserClient: a seed answers them with h.sdk('poweruser.tools.update', reply). Otherwise they succeed with {}.
  // Bank and payments routes answer from the fake bank (the dev seed's `bank`), with the platform's error body.
  if (path.startsWith('/autessa_poweruser/') && method === 'POST') {
    const r = backend.httpSdk(`poweruser.${path.slice('/autessa_poweruser/'.length).split('/').join('.')}`, body, as);
    return r.ok ? { status: 200, body: r.data ?? {} } : { status: r.status ?? 400, body: r.body ?? { errors: r.errors } };
  }
  if (path.startsWith('/clients/') || path.startsWith('/public/custom-apps-v2/')) {
    return { status: 501, body: { errors: [`${path} isn't available in autessa-cdk dev.`] } };
  }
  return null;
}

function safeJson(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** Added to each app's index.html. Dev-only: nothing here is part of a deploy. */
export const DEV_BAR = `<script>(function () {
  var realFetch = window.fetch.bind(window);
  // Calls an app builds against the real API come here instead.
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : input && input.url;
    if (typeof url === 'string') {
      var m = /^https:\\/\\/api[.a-z0-9-]*\\.autessa\\.com(\\/.*)$/.exec(url);
      if (m) input = typeof input === 'string' ? m[1] : new Request(m[1], input);
    }
    return realFetch(input, init);
  };
  // The bar lives in a shadow root, so the app's own CSS (select, label, button rules) can't restyle it.
  var BAR_CSS = [
    ':host{all:initial}',
    '.bar{position:fixed;z-index:2147483647;display:flex;gap:8px;align-items:center;padding:6px 10px 6px 4px;',
    'background:#111827;color:#f9fafb;font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;border-radius:8px;',
    'box-shadow:0 4px 16px rgba(0,0,0,.3);user-select:none}',
    '.grip{all:unset;cursor:grab;color:#9ca3af;padding:4px 6px;border-radius:4px;font-size:14px;line-height:1;letter-spacing:-2px}',
    '.grip:hover,.grip:focus-visible{color:#f9fafb;background:#374151}',
    '.grip:focus-visible{outline:2px solid #a5b4fc;outline-offset:1px}',
    '.dragging .grip{cursor:grabbing}',
    'label{display:flex;align-items:center;gap:6px;color:#f9fafb;margin:0;font:inherit}',
    'select,button{font:inherit;color:#111827;background:#fff;border:1px solid #d1d5db;border-radius:6px;padding:3px 6px;margin:0}',
    'select{max-width:240px}',
    'option,optgroup{color:#111827;background:#fff}',
    'button{cursor:pointer}',
    'select:focus-visible,button:focus-visible{outline:2px solid #a5b4fc;outline-offset:1px}'
  ].join('');
  var POS_KEY = 'autessa-dev-bar-position';
  function savedPosition() {
    try { var p = JSON.parse(localStorage.getItem(POS_KEY) || 'null'); return p && typeof p.x === 'number' && typeof p.y === 'number' ? p : null; } catch (e) { return null; }
  }
  function savePosition(p) {
    try { if (p) localStorage.setItem(POS_KEY, JSON.stringify(p)); else localStorage.removeItem(POS_KEY); } catch (e) { /* storage off: position just isn't kept */ }
  }
  function start() {
    realFetch('/__autessa/state').then(function (r) { return r.json(); }).then(function (s) {
      var host = document.createElement('div');
      host.id = 'autessa-dev-bar';
      var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
      var style = document.createElement('style');
      style.textContent = BAR_CSS;
      root.appendChild(style);
      var bar = document.createElement('div');
      bar.className = 'bar';
      bar.setAttribute('role', 'region');
      bar.setAttribute('aria-label', 'Local preview controls');
      var grip = document.createElement('button');
      grip.type = 'button';
      grip.className = 'grip';
      grip.textContent = '⠇⠇';
      grip.title = 'Drag to move. Arrow keys move it too. Double-click to put it back in the corner.';
      grip.setAttribute('aria-label', 'Move the preview bar');
      bar.appendChild(grip);
      // Where the bar sits: the bottom-right corner, or wherever it was last dragged (kept inside the window).
      function place(p) {
        if (!p) { bar.style.left = ''; bar.style.top = ''; bar.style.right = '12px'; bar.style.bottom = '12px'; return; }
        var w = bar.offsetWidth || 300, h = bar.offsetHeight || 40;
        var x = Math.max(4, Math.min(p.x, window.innerWidth - w - 4));
        var y = Math.max(4, Math.min(p.y, window.innerHeight - h - 4));
        bar.style.right = ''; bar.style.bottom = ''; bar.style.left = x + 'px'; bar.style.top = y + 'px';
        return { x: x, y: y };
      }
      function current() { var r = bar.getBoundingClientRect(); return { x: r.left, y: r.top }; }
      grip.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        var start = current(), ox = e.clientX, oy = e.clientY;
        bar.classList.add('dragging');
        grip.setPointerCapture(e.pointerId);
        function move(ev) { place({ x: start.x + ev.clientX - ox, y: start.y + ev.clientY - oy }); }
        function up() {
          bar.classList.remove('dragging');
          grip.removeEventListener('pointermove', move);
          grip.removeEventListener('pointerup', up);
          grip.removeEventListener('pointercancel', up);
          savePosition(current());
        }
        grip.addEventListener('pointermove', move);
        grip.addEventListener('pointerup', up);
        grip.addEventListener('pointercancel', up);
      });
      grip.addEventListener('keydown', function (e) {
        var step = e.shiftKey ? 40 : 10, d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
        if (!d) return;
        e.preventDefault();
        var p = current();
        savePosition(place({ x: p.x + d[0], y: p.y + d[1] }));
      });
      grip.addEventListener('dblclick', function () { savePosition(null); place(null); });
      window.addEventListener('resize', function () { var p = savedPosition(); if (p) place(p); });
      var label = document.createElement('label');
      label.textContent = 'Local preview, signed in as';
      var select = document.createElement('select');
      var groups = {};
      s.actors.forEach(function (a) {
        var parent = select;
        if (a.group) {
          parent = groups[a.group];
          if (!parent) { parent = document.createElement('optgroup'); parent.label = a.group; select.appendChild(parent); groups[a.group] = parent; }
        }
        var o = document.createElement('option');
        o.value = a.id; o.textContent = a.label; o.selected = a.id === s.actor;
        parent.appendChild(o);
      });
      select.onchange = function () {
        realFetch('/__autessa/actor', { method: 'POST', body: JSON.stringify({ id: select.value }) }).then(function () { location.href = '/'; });
      };
      label.appendChild(select);
      var reset = document.createElement('button');
      reset.type = 'button';
      reset.textContent = 'Reset data';
      reset.onclick = function () { realFetch('/__autessa/reset', { method: 'POST' }).then(function () { location.reload(); }); };
      bar.appendChild(label);
      bar.appendChild(reset);
      root.appendChild(bar);
      document.body.appendChild(host);
      place(savedPosition());
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();</script>`;

export function withDevBar(html: string): string {
  const at = html.search(/<head[^>]*>/i);
  if (at < 0) return DEV_BAR + html;
  const end = html.indexOf('>', at) + 1;
  return html.slice(0, end) + DEV_BAR + html.slice(end);
}

/** Marks a `src/autessa` folder as written by `autessa-cdk dev`, so a later run can refresh it and never touches a real one. */
export const DEV_LIBRARY_MARKER = '.autessa-dev';

/** The one file the kit can't use as it is: real sign-in runs through the Autessa viewer, so locally everyone is signed in. */
const DEV_AUTH = `
export function _postToVerifiedParent(_message: unknown): boolean {
  return false;
}
export function _verifiedParentOrigin(): string | null {
  return null;
}
const credential = async (): Promise<TemporaryCredential> => ({ jwt: 'local-dev', expiresAt: new Date(Date.now() + 3600000).toISOString() } as TemporaryCredential);
export const AuthService = {
  waitForInit: async (): Promise<void> => undefined,
  isReady: (): boolean => true,
  getTemporaryCredential: (_options?: { forceRefresh?: boolean }) => credential(),
  getPoweruserCredential: (_options?: { forceRefresh?: boolean }) => credential(),
  clearCache: (): void => undefined,
  getAppUserInfo: (): AppUserInfo | null => null,
  waitForAppUserInfo: async (): Promise<AppUserInfo | null> => null,
  canSignOut: (): boolean => false,
  signOut: async (): Promise<boolean> => false,
  deleteAccount: async (): Promise<boolean> => false,
};
`;

/**
 * The files `autessa-cdk dev` writes to an app's `src/autessa`: the platform's own kit, as Autessa writes it when it
 * publishes, pointed at the local server. The folder is never part of an app's source.
 */
export function devLibrary(kit: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, text] of Object.entries(kit)) out[path] = text.split('{{AUTESSA_BASE_URL}}').join('');
  const types = (kit['services/auth.ts'] ?? '').match(/^export interface \w+ \{[\s\S]*?^\}$/gm) ?? [];
  out['services/auth.ts'] = `// Written by autessa-cdk dev for local builds. The platform writes the real file when it publishes.\n\n${types.join('\n\n')}\n${DEV_AUTH}`;
  return out;
}
