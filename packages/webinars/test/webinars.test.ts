import { describe, expect, it } from 'vitest';
import { AutessaClient, PermissionError, signWebhook } from '@autessa/core';
import { ScriptChangedError, Webinars, embedSnippet, mountWebinar, verifyWebhookSignature } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Webinars(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));

const EMBED = 'https://builder.autessa.com/embed/webinar/0123456789abcdef0123456789abcdef';

describe('Webinars', () => {
  it('create posts the input to /clients/webinars/save; list unwraps webinars', async () => {
    const mock = mockFetch([
      { json: { id: 'w1', title: 'Launch day', status: 'SCHEDULED' } },
      { json: { webinars: [{ id: 'w1' }, { id: 'w2' }] } },
    ]);
    const w = make(mock);
    const made = await w.create({ title: 'Launch day', startsAt: '2027-02-03T17:00:00Z', timeZone: 'America/New_York', vocabulary: ['SecurePass'] });
    expect(made.id).toBe('w1');
    expect(mock.calls[0]!.url.pathname).toBe('/clients/webinars/save');
    expect(mock.calls[0]!.body).toEqual({ title: 'Launch day', startsAt: '2027-02-03T17:00:00Z', timeZone: 'America/New_York', vocabulary: ['SecurePass'] });
    expect((await w.list()).map((x) => x.id)).toEqual(['w1', 'w2']);
    expect(mock.calls[1]!.url.pathname).toBe('/clients/webinars/list');
  });

  it('update reads the webinar and sends it back with the changes, so nothing is cleared by leaving it out', async () => {
    const mock = mockFetch([
      { json: { id: 'w1', title: 'Old', startsAt: '2027-02-03T17:00:00Z', timeZone: 'UTC', durationMinutes: 45, description: 'Kept', questions: [{ id: 'q1', label: 'Company' }] } },
      { json: { id: 'w1', title: 'New' } },
    ]);
    await make(mock).update('w1', { title: 'New', whiteLabel: true });
    expect(mock.calls[0]!.url.pathname).toBe('/clients/webinars/get');
    expect(mock.calls[1]!.body).toMatchObject({
      id: 'w1', title: 'New', startsAt: '2027-02-03T17:00:00Z', timeZone: 'UTC', durationMinutes: 45, description: 'Kept',
      questions: [{ id: 'q1', label: 'Company' }], whiteLabel: true,
    });
  });

  it('people, registrants, links and engagement go to their routes with the webinar id', async () => {
    const mock = mockFetch([
      { json: { joinUrl: 'https://x/join/abc', emailSent: true } },
      { json: { links: [{ joinUrl: 'https://x/join/def', emailSent: false }] } },
      { json: { registrants: [{ joinUrl: 'https://x/webinar/s?join=1', emailSent: true, person: { id: 'p1', role: 'ATTENDEE', name: 'Ana' } }] } },
      { json: { removed: true } },
      { json: { id: 'w1', publicLinkOn: false } },
      { json: { version: 3, polls: [], questions: [], pin: null } },
    ]);
    const w = make(mock);
    expect((await w.addSpeaker('w1', { name: 'Ana Diaz', email: 'ana@example.com' })).emailSent).toBe(true);
    expect(mock.calls[0]!.body).toEqual({ id: 'w1', name: 'Ana Diaz', email: 'ana@example.com' });
    expect(await w.joinLinks('w1')).toHaveLength(1);
    expect(mock.calls[1]!.body).toEqual({ id: 'w1' });
    expect((await w.registrants('w1'))[0]!.person!.name).toBe('Ana');
    await w.removePerson('w1', 'p1');
    expect(mock.calls[3]!.body).toEqual({ id: 'w1', personId: 'p1' });
    await w.setLinks('w1', { publicLinkOn: false, embed: 'SITES', embedSites: ['https://example.com'] });
    expect(mock.calls[4]!.url.pathname).toBe('/clients/webinars/links/save');
    expect((await w.engagement('w1')).version).toBe(3);
  });

  it('recordings: url, share, unshare, viewers', async () => {
    const mock = mockFetch([
      { json: { url: 'https://s3/x.vtt' } },
      { json: { publicId: 'pub_1', status: 'COPYING', access: 'FORM' } },
      { json: { unshared: true } },
      { json: { viewers: [{ name: 'Ana' }] } },
    ]);
    const w = make(mock);
    expect(await w.recordingUrl('w1', 'r1', 'CAPTIONS')).toBe('https://s3/x.vtt');
    expect(mock.calls[0]!.body).toEqual({ id: 'w1', recordingId: 'r1', file: 'CAPTIONS' });
    expect((await w.shareRecording('w1', 'r1', { access: 'FORM', embed: 'NONE' })).publicId).toBe('pub_1');
    expect(mock.calls[1]!.body).toEqual({ id: 'w1', recordingId: 'r1', share: { access: 'FORM', embed: 'NONE' } });
    await w.unshareRecording('w1', 'r1');
    expect(await w.recordingViewers('w1', 'r1')).toEqual([{ name: 'Ana' }]);
  });

  it('editing: words, save (cuts checked first), get, revert, public version', async () => {
    const mock = mockFetch([
      { json: { words: [{ t: 'Um', s: 1, e: 1.3 }], videoUrl: 'https://s3/v.mp4', suggestions: { fillers: [{ word: 0, start: 1, end: 1.3 }], pauses: [] } } },
      { json: { id: 'e1', version: 1, status: 'PENDING', cuts: [[1, 1.3]], createdAt: 'x' } },
      { json: {} },
      { json: { reverted: true } },
      { json: { id: 'r1', publicVersion: 'ORIGINAL' } },
    ]);
    const w = make(mock);
    const words = await w.recordingWords('w1', 'r1');
    expect(words.suggestions.fillers[0]!.start).toBe(1);
    expect(mock.calls[0]!.url.pathname).toBe('/clients/webinars/recordings/words');
    await w.saveEdit('w1', 'r1', { cuts: [[1, 1.3]], trimStart: 0.5 });
    expect(mock.calls[1]!.body).toEqual({ id: 'w1', recordingId: 'r1', cuts: [[1, 1.3]], trimStart: 0.5 });
    expect(await w.getEdit('w1', 'r1')).toBeNull();
    await w.revertEdit('w1', 'r1');
    expect((await w.setPublicVersion('w1', 'r1', 'ORIGINAL')).publicVersion).toBe('ORIGINAL');
    expect(mock.calls[4]!.body).toEqual({ id: 'w1', recordingId: 'r1', version: 'ORIGINAL' });
    expect(() => w.saveEdit('w1', 'r1', { cuts: [[5, 2]] })).toThrow(/end after start/);
  });

  it('clips and content', async () => {
    const mock = mockFetch([
      { json: { status: 'READY', summary: 'S', clips: [{ id: 'c1', start: 10, end: 45, status: 'READY', source: 'GENERATED' }] } },
      { json: { id: 'c2', start: 60, end: 95, status: 'PENDING', source: 'MANUAL' } },
      { json: { id: 'c2', title: 'Better' } },
      { json: { url: 'https://s3/c2-wide.mp4' } },
      { json: { deleted: true } },
    ]);
    const w = make(mock);
    expect((await w.content('w1', 'r1')).clips[0]!.id).toBe('c1');
    await w.createClip('w1', 'r1', { start: 60, end: 95, title: 'Pricing' });
    expect(mock.calls[1]!.body).toEqual({ id: 'w1', recordingId: 'r1', start: 60, end: 95, title: 'Pricing' });
    await w.updateClip('w1', 'c2', { title: 'Better' });
    expect(mock.calls[2]!.body).toEqual({ id: 'w1', clipId: 'c2', title: 'Better' });
    expect(await w.clipUrl('w1', 'c2', 'WIDE')).toBe('https://s3/c2-wide.mp4');
    await w.deleteClip('w1', 'c2');
    expect(mock.calls[4]!.url.pathname).toBe('/clients/webinars/clips/delete');
  });

  it('create sends reminders and the stage limit; engagement carries the stage', async () => {
    const mock = mockFetch([
      { json: { id: 'w1', reminderDayOn: false, reminderHourOn: true, maxStageGuests: 3 } },
      { json: { version: 4, polls: [], questions: [], pin: null, stage: { maxGuests: 3, seatsLeft: 2, queue: [{ id: 's1', personId: 'p1', name: 'Ana', status: 'REQUESTED', createdAt: 'x' }], guests: [] } } },
    ]);
    const w = make(mock);
    const made = await w.create({ title: 'T', startsAt: '2027-02-03T17:00:00Z', timeZone: 'UTC', reminderDayOn: false, reminderHourOn: true, maxStageGuests: 3 });
    expect(made.maxStageGuests).toBe(3);
    expect(mock.calls[0]!.body).toEqual({ title: 'T', startsAt: '2027-02-03T17:00:00Z', timeZone: 'UTC', reminderDayOn: false, reminderHourOn: true, maxStageGuests: 3 });
    expect((await w.engagement('w1')).stage!.queue![0]!.status).toBe('REQUESTED');
  });

  it('editing v3: enhance audio, and save with silences, filler mode and enhanced sound', async () => {
    const mock = mockFetch([
      { json: { id: 'r1', enhanceAudio: true, enhanced: false, soundOnly: false } },
      { json: { id: 'e2', version: 2, status: 'PENDING', cuts: [], silences: [[4, 4.4]], fillerMode: 'SILENCE', enhanceAudio: true, createdAt: 'x' } },
    ]);
    const w = make(mock);
    expect((await w.enhanceAudio('w1', 'r1', true)).enhanceAudio).toBe(true);
    expect(mock.calls[0]!.url.pathname).toBe('/clients/webinars/recordings/enhance');
    expect(mock.calls[0]!.body).toEqual({ id: 'w1', recordingId: 'r1', enhanceAudio: true });
    const e = await w.saveEdit('w1', 'r1', { cuts: [], silences: [[4, 4.4]], fillerMode: 'SILENCE', enhanceAudio: true });
    expect(e.silences).toEqual([[4, 4.4]]);
    expect(mock.calls[1]!.url.pathname).toBe('/clients/webinars/recordings/edit/save');
    expect(mock.calls[1]!.body).toEqual({ id: 'w1', recordingId: 'r1', cuts: [], silences: [[4, 4.4]], fillerMode: 'SILENCE', enhanceAudio: true });
    expect(() => w.saveEdit('w1', 'r1', { cuts: [], silences: [[3, 1]] })).toThrow(/silence/);
    expect(() => w.saveEdit('w1', 'r1', { cuts: [], fillerMode: 'MUTE' as never })).toThrow(/CUT or SILENCE/);
    expect(() => w.enhanceAudio('w1', 'r1', 'yes' as never)).toThrow(/true or false/);
    expect(() => w.enhanceAudio('w1', '', true)).toThrow(/recordingId is required/);
  });

  it('clips carry their score', async () => {
    const mock = mockFetch([{ json: { status: 'READY', clips: [{ id: 'c1', score: 82, scoreReason: 'strong hook', status: 'READY', source: 'GENERATED' }] } }]);
    const clip = (await make(mock).content('w1', 'r1')).clips[0]!;
    expect(clip.score).toBe(82);
    expect(clip.scoreReason).toBe('strong hook');
  });

  it('translations: get, request, remove, url', async () => {
    const answer = { languages: [{ code: 'es', name: 'Spanish' }], translations: [{ language: 'es', name: 'Spanish', version: 'ORIGINAL', status: 'PENDING' }], hasCaptions: true, hasTranscript: true, shownVersion: 'ORIGINAL' };
    const mock = mockFetch([
      { json: answer },
      { json: answer },
      { json: { ...answer, translations: [] } },
      { json: { url: 'https://s3/es.vtt' } },
      { json: { url: 'https://s3/es.txt' } },
    ]);
    const w = make(mock);
    expect((await w.translations('w1', 'r1')).languages[0]!.code).toBe('es');
    expect(mock.calls[0]!.url.pathname).toBe('/clients/webinars/recordings/translations/get');
    expect(mock.calls[0]!.body).toEqual({ id: 'w1', recordingId: 'r1' });
    await w.requestTranslations('w1', 'r1', ['es', 'fr']);
    expect(mock.calls[1]!.url.pathname).toBe('/clients/webinars/recordings/translations/request');
    expect(mock.calls[1]!.body).toEqual({ id: 'w1', recordingId: 'r1', languages: ['es', 'fr'] });
    expect((await w.removeTranslation('w1', 'r1', 'es')).translations).toEqual([]);
    expect(mock.calls[2]!.url.pathname).toBe('/clients/webinars/recordings/translations/remove');
    expect(mock.calls[2]!.body).toEqual({ id: 'w1', recordingId: 'r1', language: 'es' });
    expect(await w.translationUrl('w1', 'r1', 'es')).toBe('https://s3/es.vtt');
    expect(mock.calls[3]!.url.pathname).toBe('/clients/webinars/recordings/translations/url');
    expect(mock.calls[3]!.body).toEqual({ id: 'w1', recordingId: 'r1', language: 'es', file: 'CAPTIONS' });
    await w.translationUrl('w1', 'r1', 'es', 'TRANSCRIPT', 'EDITED');
    expect(mock.calls[4]!.body).toEqual({ id: 'w1', recordingId: 'r1', language: 'es', file: 'TRANSCRIPT', version: 'EDITED' });
    expect(() => w.requestTranslations('w1', 'r1', [])).toThrow(/at least one language/);
    expect(() => w.removeTranslation('w1', 'r1', '')).toThrow(/language is required/);
  });

  it('registration sync: list, webhook, HubSpot, update, remove, test, deliveries', async () => {
    const mock = mockFetch([
      { json: { destinations: [{ id: 'd1', kind: 'WEBHOOK', enabled: true, urlHost: 'hooks.example.com', createdAt: 'x' }] } },
      { json: { id: 'd1', kind: 'WEBHOOK', enabled: true, urlHost: 'hooks.example.com', secret: 'whsec_once', createdAt: 'x' } },
      { json: { id: 'd2', kind: 'HUBSPOT', enabled: true, tokenHint: 'abcd', listId: '12', marketingEvent: false, createdAt: 'x' } },
      { json: { id: 'd1', kind: 'WEBHOOK', enabled: false, createdAt: 'x' } },
      { json: { removed: true } },
      { json: { id: 'x1', destinationId: 'd1', event: 'TEST', status: 'DELIVERED', attempts: 1, httpStatus: 200, createdAt: 'x' } },
      { json: { deliveries: [{ id: 'x1', destinationId: 'd1', event: 'REGISTERED', status: 'SKIPPED', attempts: 0, createdAt: 'x' }] } },
      { json: { deliveries: [] } },
    ]);
    const w = make(mock);
    expect((await w.syncDestinations('w1'))[0]!.urlHost).toBe('hooks.example.com');
    expect(mock.calls[0]!.url.pathname).toBe('/clients/webinars/sync/list');
    expect(mock.calls[0]!.body).toEqual({ id: 'w1' });
    expect((await w.addWebhook('w1', 'https://hooks.example.com/autessa')).secret).toBe('whsec_once');
    expect(mock.calls[1]!.url.pathname).toBe('/clients/webinars/sync/webhook/add');
    expect(mock.calls[1]!.body).toEqual({ id: 'w1', url: 'https://hooks.example.com/autessa' });
    await w.connectHubSpot('w1', 'pat-na1-token', { listId: '12', marketingEvent: false });
    expect(mock.calls[2]!.url.pathname).toBe('/clients/webinars/sync/hubspot/connect');
    expect(mock.calls[2]!.body).toEqual({ id: 'w1', token: 'pat-na1-token', listId: '12', marketingEvent: false });
    await w.updateDestination('w1', 'd1', { enabled: false });
    expect(mock.calls[3]!.url.pathname).toBe('/clients/webinars/sync/update');
    expect(mock.calls[3]!.body).toEqual({ id: 'w1', destinationId: 'd1', enabled: false });
    await w.removeDestination('w1', 'd1');
    expect(mock.calls[4]!.url.pathname).toBe('/clients/webinars/sync/remove');
    expect(mock.calls[4]!.body).toEqual({ id: 'w1', destinationId: 'd1' });
    expect((await w.testDestination('w1', 'd1')).status).toBe('DELIVERED');
    expect(mock.calls[5]!.url.pathname).toBe('/clients/webinars/sync/test');
    expect(mock.calls[5]!.body).toEqual({ id: 'w1', destinationId: 'd1' });
    expect((await w.deliveries('w1', 'd1', 50))[0]!.status).toBe('SKIPPED');
    expect(mock.calls[6]!.url.pathname).toBe('/clients/webinars/sync/deliveries');
    expect(mock.calls[6]!.body).toEqual({ id: 'w1', destinationId: 'd1', limit: 50 });
    await w.deliveries('w1', 'd1');
    expect(mock.calls[7]!.body).toEqual({ id: 'w1', destinationId: 'd1' });
    expect(() => w.addWebhook('w1', '')).toThrow(/url is required/);
    expect(() => w.connectHubSpot('w1', ' ')).toThrow(/token is required/);
    expect(() => w.updateDestination('w1', '', {})).toThrow(/destinationId is required/);
    await expect(w.deliveries('w1', 'd1', 500)).rejects.toThrow(/1 to 200/);
  });

  it('teleprompter: read, save from a version, and SCRIPT_CHANGED is a ScriptChangedError', async () => {
    const mock = mockFetch([
      { json: { script: { kind: 'SCRIPT', text: 'Hello', version: 3 }, notes: null } },
      { json: { script: { kind: 'SCRIPT', text: 'Hello all', version: 4 }, notes: null } },
      { status: 409, json: { code: 'SCRIPT_CHANGED', message: 'Someone else changed the script.' } },
    ]);
    const w = make(mock);
    expect((await w.teleprompter('w1')).script.version).toBe(3);
    expect(mock.calls[0]!.url.pathname).toBe('/clients/webinars/teleprompter');
    expect(mock.calls[0]!.body).toEqual({ id: 'w1' });
    await w.saveTeleprompter('w1', { kind: 'SCRIPT', text: 'Hello all', baseVersion: 3 });
    expect(mock.calls[1]!.url.pathname).toBe('/clients/webinars/teleprompter/save');
    expect(mock.calls[1]!.body).toEqual({ id: 'w1', kind: 'SCRIPT', text: 'Hello all', baseVersion: 3 });
    const err = await w.saveTeleprompter('w1', { kind: 'SCRIPT', text: 'x', baseVersion: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(ScriptChangedError);
    expect(err.status).toBe(409);
    expect(err.code).toBe('SCRIPT_CHANGED');
    await expect(w.saveTeleprompter('w1', { kind: 'DRAFT' as never, text: 'x' })).rejects.toThrow(/SCRIPT or NOTES/);
    await expect(w.saveTeleprompter('', { kind: 'NOTES', text: '' })).rejects.toThrow(/id is required/);
  });

  it('checks arguments before calling, and a key without Webinars is a PermissionError', async () => {
    const w = make(mockFetch([]));
    expect(() => w.get('')).toThrow(/id is required/);
    expect(() => w.setLinks('w1', { embed: 'SITES' })).toThrow(/at least one site/);
    const denied = make(mockFetch([{ status: 403, json: { code: 'WEBINARS_PERMISSION_REQUIRED', message: 'No Webinars permission' } }]));
    await expect(denied.list()).rejects.toBeInstanceOf(PermissionError);
  });
});

describe('verifyWebhookSignature', () => {
  const secret = 'whsec_test';
  const body = JSON.stringify({ event: 'webinar.registration', deliveryId: 'x1' });
  const now = 1_800_000_000_000;
  const ts = String(now / 1000);

  it('accepts the signature Autessa sends, over <timestamp>.<body>', async () => {
    const header = await signWebhook(body, ts, secret);
    expect(header).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(await verifyWebhookSignature(secret, ts, body, header, { now })).toBe(true);
  });

  it('refuses a wrong signature, a changed body, another secret, or a missing header', async () => {
    const header = await signWebhook(body, ts, secret);
    expect(await verifyWebhookSignature(secret, ts, body, 'sha256=' + '0'.repeat(64), { now })).toBe(false);
    expect(await verifyWebhookSignature(secret, ts, body + ' ', header, { now })).toBe(false);
    expect(await verifyWebhookSignature('whsec_other', ts, body, header, { now })).toBe(false);
    expect(await verifyWebhookSignature(secret, ts, body, undefined, { now })).toBe(false);
  });

  it('refuses a stale timestamp, with a tolerance you can widen', async () => {
    const header = await signWebhook(body, ts, secret);
    const later = now + 10 * 60 * 1000;
    expect(await verifyWebhookSignature(secret, ts, body, header, { now: later })).toBe(false);
    expect(await verifyWebhookSignature(secret, ts, body, header, { now: later, toleranceSec: 900 })).toBe(true);
  });
});

describe('embed', () => {
  it('embedSnippet: the iframe with the chosen view, and a script that only listens to that frame and origin', () => {
    const html = embedSnippet(EMBED, { view: 'register', title: 'Launch "day" <live>' });
    expect(html).toContain(`src="${EMBED}?view=register"`);
    expect(html).toContain('title="Launch &quot;day&quot; &lt;live&gt;"');
    expect(html).toContain('allow="autoplay; fullscreen; picture-in-picture; screen-wake-lock"');
    expect(html).toContain("e.origin!=='https://builder.autessa.com'");
    expect(html).toContain('e.source!==f.contentWindow');
  });

  it('refuses anything but an https webinar embed link', () => {
    expect(() => embedSnippet('http://builder.autessa.com/embed/webinar/0123456789abcdef')).toThrow(/https/);
    expect(() => embedSnippet('https://evil.example/somewhere')).toThrow(/embed link/);
    expect(() => embedSnippet('not a url')).toThrow(/embed link/);
  });

  it('mountWebinar adds the iframe and follows the height the webinar reports, only from its own frame', () => {
    const listeners: Array<(e: MessageEvent) => void> = [];
    const iframe: any = { style: {}, contentWindow: {}, remove() { this.removed = true; } };
    const win: any = {
      addEventListener: (_: string, f: any) => listeners.push(f),
      removeEventListener: (_: string, f: any) => listeners.splice(listeners.indexOf(f), 1),
    };
    const container: any = { ownerDocument: { defaultView: win, createElement: () => iframe }, appendChild: (c: any) => (container.child = c) };

    const mounted = mountWebinar(container, EMBED, { view: 'watch' });
    expect(container.child).toBe(iframe);
    expect(iframe.src).toBe(`${EMBED}?view=watch`);
    expect(iframe.style.height).toBe('720px');

    const send = (data: unknown, origin = 'https://builder.autessa.com', source = iframe.contentWindow) =>
      listeners.forEach((f) => f({ data, origin, source } as MessageEvent));
    send({ type: 'autessa-webinar:resize', height: 1234.4 });
    expect(iframe.style.height).toBe('1234px');
    send({ type: 'autessa-webinar:resize', height: 10 }, 'https://evil.example');
    send({ type: 'autessa-webinar:resize', height: 10 }, 'https://builder.autessa.com', {});
    expect(iframe.style.height).toBe('1234px');
    send({ type: 'autessa-webinar:resize', height: 10 });
    expect(iframe.style.height).toBe('320px');

    mounted.destroy();
    expect(listeners).toHaveLength(0);
    expect(iframe.removed).toBe(true);
  });
});
