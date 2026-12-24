/**
 * The source that runs inside each script's sandbox before the script. It builds every global a
 * script sees from one bridge function, so no host object ever reaches the script. The same text
 * runs in every CDK's local sandbox; the host evaluates it to a function and calls it once.
 */
export const PRELUDE = String.raw`(function (bridge, configJson) {
  'use strict';
  var parse = JSON.parse, stringify = JSON.stringify, S = String, Err = Error, RealDate = Date;
  var config = parse(configJson);
  var g = globalThis;

  function call(op, args) {
    var r = parse(bridge(op, stringify(args === undefined ? null : args)));
    if (r.thrown) {
      var E = g[r.thrown.name] || Err;
      throw new E(r.thrown.message);
    }
    return r.value;
  }
  function define(name, value) {
    Object.defineProperty(g, name, { value: value, writable: true, configurable: true, enumerable: false });
  }
  var frozen = Object.freeze;
  function text(args) {
    var out = [];
    for (var i = 0; i < args.length; i++) out.push(S(args[i]));
    return out.join(' ');
  }
  function orNull(v) { return v === undefined ? null : v; }

  // Globals a browser or Node has and the platform's engine does not.
  ['WebAssembly', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate', 'clearImmediate',
   'queueMicrotask', 'fetch', 'XMLHttpRequest', 'require', 'module', 'process', 'global', 'Buffer', 'window',
   'document'].forEach(function (k) {
    try { delete g[k]; } catch (e) { /* not there */ }
  });

  // A fake clock and a repeatable Math.random.
  var FakeDate = (function () {
    function D() {
      if (!new.target) return new RealDate(call('clock.now')).toString();
      if (arguments.length === 0) return Reflect.construct(RealDate, [call('clock.now')], new.target);
      return Reflect.construct(RealDate, Array.prototype.slice.call(arguments), new.target);
    }
    Object.setPrototypeOf(D, RealDate);
    D.prototype = RealDate.prototype;
    D.now = function () { return call('clock.now'); };
    return D;
  })();
  Object.defineProperty(RealDate.prototype, 'constructor', { value: FakeDate, writable: true, configurable: true });
  define('Date', FakeDate);
  var seed = config.seed >>> 0;
  Math.random = function () {
    seed = (seed + 0x6D2B79F5) >>> 0;
    var t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  function log(level) { return function () { call('console', [level, text(arguments)]); }; }
  define('console', frozen({ log: log('LOG'), info: log('INFO'), warn: log('WARN'), error: log('ERROR'), debug: log('DEBUG') }));
  define('print', function () { call('print', text(arguments)); });

  var finalResponse = null;
  function serialize(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') return v;
    if (typeof v === 'object') { try { return stringify(v); } catch (e) { return S(v); } }
    return S(v);
  }
  define('response', frozen({
    setResponse: function (v) { finalResponse = serialize(v); call('response', finalResponse); },
    getFinalResponse: function () { return finalResponse; }
  }));

  var vars = config.variables;
  var own = Object.prototype.hasOwnProperty;
  define('variables', frozen({
    get: function (k) { return own.call(vars, k) ? vars[k] : null; },
    has: function (k) { return own.call(vars, k); },
    keys: function () { return Object.keys(vars); },
    size: function () { return Object.keys(vars).length; }
  }));

  define('tools', frozen({
    invokeById: function (id, json) { return call('tools.invokeById', [orNull(id), orNull(json)]); },
    invokeAll: function (json) { return call('tools.invokeAll', orNull(json)); },
    lastInvocationId: function () { return call('tools.lastInvocationId'); }
  }));
  define('agents', frozen({
    invoke: function (id, message, images, promptVariables) { return call('agents.invoke', [orNull(id), orNull(message), orNull(images), orNull(promptVariables)]); },
    invokeAll: function (json) { return call('agents.invokeAll', orNull(json)); }
  }));
  define('llm', frozen({
    invoke: function (system, user, maxTokens) { return call('llm.invoke', [orNull(system), orNull(user), orNull(maxTokens)]); }
  }));
  function http(method) {
    return function (request, body) { return call('api', [method.toUpperCase(), orNull(request), orNull(body)]); };
  }
  define('api', frozen({ get: http('get'), post: http('post'), put: http('put'), patch: http('patch'), delete: http('delete') }));
  define('secrets', frozen({
    ref: function (name, opts) { return call('secrets.ref', [orNull(name), orNull(opts)]); },
    verifyHmacSha256: function (name, message, signature) { return call('secrets.verifyHmac', [orNull(name), orNull(message), orNull(signature), { encoding: 'HEX' }]); },
    verifyHmac: function (name, message, signature, opts) { return call('secrets.verifyHmac', [orNull(name), orNull(message), orNull(signature), orNull(opts)]); },
    hmac: function (name, message, opts) { return call('secrets.hmac', [orNull(name), orNull(message), orNull(opts)]); },
    signJwtHs256: function (name, a, b) { return call('secrets.signJwt', b === undefined ? [orNull(name), null, orNull(a)] : [orNull(name), orNull(a), b]); }
  }));
  define('cryptoUtils', frozen({
    hmac: function (key, message, algorithm, encoding) { return call('crypto.hmac', [key, message, algorithm === undefined ? 'SHA256' : algorithm, encoding === undefined ? 'HEX' : encoding]); },
    sha256Hex: function (m) { return call('crypto.hash', [m, 'HEX']); },
    sha256Base64: function (m) { return call('crypto.hash', [m, 'BASE64']); },
    sha256: function (m, encoding) { return call('crypto.hash', [m, encoding === undefined ? 'HEX' : encoding]); },
    // Constant time in the host; null or undefined on either side is false, as on the platform.
    timingSafeEqual: function (a, b) { return call('crypto.timingSafeEqual', [a === undefined ? null : a, b === undefined ? null : b]); },
    // Secure randomness (the platform's SecureRandom; here the host's). Not seeded: unlike Math.random, never repeatable.
    randomToken: function (length, alphabet) { return call('crypto.randomToken', [orNull(length), orNull(alphabet)]); },
    randomBytes: function (n, encoding) { return call('crypto.randomBytes', [orNull(n), orNull(encoding)]); },
    randomUUID: function () { return call('crypto.randomUUID', []); }
  }));
  function num(v) {
    var n = Number(v);
    if (typeof v === 'string' && (v.trim() === '' || Number.isNaN(n))) throw new Err('For input string: "' + v + '"');
    return n;
  }
  define('mathUtils', frozen({
    add: function (a, b) { return num(a) + num(b); },
    subtract: function (a, b) { return a - b; },
    multiply: function (a, b) { return a * b; },
    divide: function (a, b) { if (b === 0) throw new Err('Division by zero'); return a / b; },
    power: function (a, b) { return Math.pow(a, b); },
    sqrt: function (a) { if (a < 0) throw new Err('Cannot calculate square root of negative number'); return Math.sqrt(a); },
    random: function () { return Math.random(); },
    randomBetween: function (min, max) { return min + Math.random() * (max - min); }
  }));
  define('waitUtils', frozen({ sleep: function (ms) { call('wait', ms); } }));
  function helper(name) {
    return new Proxy({}, { get: function (t, m) {
      if (typeof m !== 'string') return undefined;
      return function () { return call('helper', [name, m, Array.prototype.slice.call(arguments)]); };
    } });
  }
  ['connector', 'bank', 'payments', 'db', 'queues', 'vault', 'computePlan', 'metrics', 'telehealth', 'notify', 'files', 'buckets'].forEach(function (k) { define(k, helper(k)); });

  // autessa.<namespace>.<method>(body, opts): every call returns the {ok, data, errors} envelope.
  function sdk(path) {
    function f(body, opts) { return call('sdk', [path.join('.'), body === undefined ? {} : body, orNull(opts)]); }
    return new Proxy(f, { get: function (t, m) {
      if (typeof m !== 'string') return undefined;
      return sdk(path.concat([m]));
    } });
  }
  define('autessa', sdk([]));
})`;

/** The platform's wrapper: a failure is logged with its stack, then rethrown. */
export function wrapScript(source: string): string {
  return `try {
    ${source}
} catch (error) {
    if (error.stack) {
        console.error(error.stack);
    } else {
        console.error(error.name + ':', error.message);
    }
    throw error;
}
`;
}
