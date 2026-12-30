# @autessa/webinars

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Run Autessa Webinars from your own code:
- create webinars and add speakers;
- read who registered and what they answered;
- read poll results and the audience's questions;
- share recordings publicly, edit them, enhance their sound and translate their captions;
- send registrations and attendance to your webhook or HubSpot;
- write the speakers' teleprompter script;
- put the live webinar on your own site.

Autessa runs the live video, chat, recording and transcript.

## Quickstart

**1. Install**

```bash
npm install @autessa/webinars
```

**2. Set your key.** A developer key from [Get a free API key](https://builder.autessa.com/get-api-key), or an API key from Settings → API keys with Webinars turned on ("all resources" doesn't include it). The key acts as you, so you need the Webinars permission in your company, and your company needs the Webinars plan turned on. Free keys made before Webinars was added don't reach it, so create a new one.

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

**3. Make a webinar and add a speaker**

```ts
import { Webinars } from '@autessa/webinars';

const webinars = new Webinars();
const w = await webinars.create({
  title: 'Launch day',
  startsAt: '2027-02-03T17:00:00Z',
  timeZone: 'America/New_York',
  vocabulary: ['SecurePass'], // words the transcript should spell right
});
await webinars.addSpeaker(w.id, { name: 'Ana Diaz', email: 'ana@example.com' });
console.log(w.primaryUrl); // the link to hand out
```

## What you can do

| Task | Method |
|---|---|
| List webinars (all of the company's for an admin, else the ones you run) | `list()` |
| Read one, with its people, recordings and links | `get(id)` |
| Create or change one (`update` keeps what you don't send) | `create(input)`, `update(id, changes)` |
| Branding: logo, light or dark page, Register button text, hide Autessa | `update(id, { logoUrl, theme, registerLabel, whiteLabel })` |
| Form link and Public link on or off, the one handed out, which sites may embed it | `setLinks(id, links)` |
| Add a speaker or a host (emails them their own join link) | `addSpeaker(id, person)`, `addHost(id, person)` |
| Join links for hosts and speakers without emailing them | `joinLinks(id, personId?)` |
| Everyone registered, with their answers | `registrants(id)` |
| Remove someone | `removePerson(id, personId)` |
| Poll results and audience questions | `engagement(id)` |
| Download a recording's video, transcript or captions | `recordingUrl(id, recordingId, 'VIDEO' \| 'TRANSCRIPT' \| 'CAPTIONS')` |
| Share a recording publicly (open, passcode or form), stop sharing, see who filled in the form | `shareRecording`, `unshareRecording`, `recordingViewers` |
| Edit a recording: timed words with speaker names, suggested cuts (filler words, long pauses, silence), save cuts, revert, which version the public listing plays | `recordingWords`, `saveEdit`, `getEdit`, `revertEdit`, `setPublicVersion`, `prepareForEditing` |
| Short clips (30–60 s, vertical with burned-in captions, and wide), each generated clip scored 0–100, summary, chapters, takeaways, and per speaker: takeaways, quotes, a LinkedIn post and an X thread | `content`, `regenerateContent`, `createClip`, `updateClip`, `deleteClip`, `clipUrl` |
| Enhance a recording's sound (noise reduced, loudness levelled to -16 LUFS) | `enhanceAudio(id, recordingId, on)` |
| Mute filler words instead of cutting them | `saveEdit(id, recordingId, { cuts, silences, fillerMode: 'SILENCE' })` |
| Translate captions and transcript (15 languages), remove one, download one | `translations`, `requestTranslations`, `removeTranslation`, `translationUrl` |
| Reminder emails 24 hours and 1 hour before the start | `update(id, { reminderDayOn, reminderHourOn })` |
| Send registrations and attendance to a signed webhook or HubSpot | `syncDestinations`, `addWebhook`, `connectHubSpot`, `updateDestination`, `removeDestination`, `testDestination`, `deliveries`, `verifyWebhookSignature` |
| The speakers' teleprompter script | `teleprompter(id)`, `saveTeleprompter(id, { kind, text, baseVersion })` |
| How many attendees may come on stage, and who raised a hand | `update(id, { maxStageGuests })`, `engagement(id).stage` |

### Two links

Every webinar has two links, and you can turn each one on or off:
- the **Form link**: registration with your questions;
- the **Public link**: watch with just a name.

`primaryLink` picks the one shown first and handed out. With the Public link off, only people who registered get in.

```ts
await webinars.setLinks(w.id, { formLinkOn: true, publicLinkOn: false, primaryLink: 'FORM' });
```

### Cut the filler words, then post the clips

```ts
const [rec] = (await webinars.get(w.id)).recordings ?? [];
const { suggestions } = await webinars.recordingWords(w.id, rec.id);
await webinars.saveEdit(w.id, rec.id, {
  cuts: [...suggestions.fillers, ...suggestions.pauses].map((c) => [c.start, c.end]),
});

const content = await webinars.content(w.id, rec.id);
for (const clip of content.clips.filter((c) => c.status === 'READY')) {
  console.log(clip.title, clip.caption, await webinars.clipUrl(w.id, clip.id, 'VERTICAL'));
}
```

Clips and content are made when you ask: call `regenerateContent` (or press **Make clips and content** in Autessa) once a recording has its transcript. It is one AI task, billed to your company. Times are always seconds of the original recording.

Each generated clip has a `score` (0–100, how likely it is to perform) and a one-line `scoreReason`; clips you make yourself have none.

```ts
const best = content.clips.filter((c) => c.score != null).sort((a, b) => b.score! - a.score!)[0];
```

### Mute fillers and enhance the sound

A silence mutes a range but keeps the picture and the timing; its words leave the captions and transcript. `fillerMode` records how fillers were handled, so the editor in Autessa opens the same way.

```ts
await webinars.saveEdit(w.id, rec.id, {
  cuts: suggestions.pauses.map((c) => [c.start, c.end]),
  silences: suggestions.fillers.map((c) => [c.start, c.end]),
  fillerMode: 'SILENCE',
});
await webinars.enhanceAudio(w.id, rec.id, true); // noise reduced, loudness levelled to -16 LUFS
```

The enhanced sound applies to the edited video, or to an "enhanced original" when there is no edit, and the public listing plays it. Clips follow. The original recording is never changed. The recording shows your choice in `enhanceAudio` and the finished render in `enhanced`.

### Translate captions and transcripts

```ts
const { languages } = await webinars.translations(w.id, rec.id); // [{ code: 'es', name: 'Spanish' }, ...]
await webinars.requestTranslations(w.id, rec.id, ['es', 'fr']);
// later, once its status is READY:
const vtt = await webinars.translationUrl(w.id, rec.id, 'es', 'CAPTIONS');
```

Each language is one AI task, billed to your company. A published edit is translated too, and the public listing offers the translated captions and transcript.

### Reminder emails

Registrants get an email 24 hours and 1 hour before the start. Both are on for a new webinar; turn either off:

```ts
await webinars.update(w.id, { reminderDayOn: true, reminderHourOn: false });
```

## Send registrations to your systems

Each registration (`webinar.registration`) and, after the webinar, each attendance (`webinar.attendance`) is sent to every destination that is on. Failed calls are retried with backoff, up to 8 attempts; `deliveries` shows the log.

### A signed webhook

```ts
const hook = await webinars.addWebhook(w.id, 'https://hooks.example.com/autessa');
saveSecret(hook.secret!); // shown only in this answer: store it now
await webinars.testDestination(w.id, hook.id); // sends a webinar.test call
```

Every call is a JSON POST with these headers:
- `X-Autessa-Event`: `webinar.registration`, `webinar.attendance` or `webinar.test`;
- `X-Autessa-Delivery`: the same on every retry, so use it to ignore repeats;
- `X-Autessa-Timestamp`: epoch seconds;
- `X-Autessa-Signature`: `sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<body>` under the secret.

Check it on your server with the raw body, before parsing it:

```ts
import { verifyWebhookSignature, type WebinarWebhookPayload } from '@autessa/webinars';

app.post('/autessa', express.raw({ type: 'application/json' }), async (req, res) => {
  const ok = await verifyWebhookSignature(
    process.env.WEBINAR_HOOK_SECRET!,
    req.header('x-autessa-timestamp'),
    req.body,
    req.header('x-autessa-signature'),
  ); // also refuses a timestamp older than 5 minutes (toleranceSec to change it)
  if (!ok) return res.sendStatus(401);
  const event = JSON.parse(req.body.toString('utf8')) as WebinarWebhookPayload;
  console.log(event.event, event.registrant.email);
  res.sendStatus(200);
});
```

The body:

```json
{
  "event": "webinar.attendance",
  "deliveryId": "6f1c…",
  "webinar": { "id": "…", "title": "Launch day", "startsAt": "2027-02-03T17:00:00Z", "timeZone": "America/New_York" },
  "registrant": {
    "id": "…", "name": "Ana Diaz", "email": "ana@example.com",
    "answers": [{ "question": "Company", "answer": "Example Inc" }],
    "marketingOptIn": true, "registeredAt": "2027-01-20T15:04:05Z"
  },
  "attendance": { "joined": true, "joinedAt": "2027-02-03T17:01:10Z", "minutesWatched": 42 }
}
```

`attendance` is only on `webinar.attendance`. A `webinar.test` call carries a sample registrant. A registrant removed before their call goes out is not sent (the delivery is `SKIPPED`).

### HubSpot

Use a HubSpot private app's access token. Autessa upserts the contact, can add it to a list, and records registration and attendance on a marketing event for the webinar (on unless you turn it off).

```ts
await webinars.connectHubSpot(w.id, process.env.HUBSPOT_TOKEN!, { listId: '123', marketingEvent: true });
```

Turn a destination off or change it with `updateDestination(id, destinationId, { enabled: false })`, and remove it with `removeDestination`.

## Teleprompter

A shared script for the speakers. It shows only in each speaker's own browser, never to attendees or in the recording. Saves start from the version you read, so nobody overwrites someone else's change:

```ts
import { ScriptChangedError } from '@autessa/webinars';

const { script } = await webinars.teleprompter(w.id);
try {
  await webinars.saveTeleprompter(w.id, { kind: 'SCRIPT', text: script.text + '\nThanks for joining!', baseVersion: script.version });
} catch (e) {
  if (e instanceof ScriptChangedError) {
    // someone saved since: read it again and merge
  } else throw e;
}
```

## Guests on stage

Attendees can raise a hand and a host can bring them on stage, in the live room. Set how many may be on stage at once (0 to 10; 0 turns raising hands off) and read the queue from `engagement`:

```ts
await webinars.update(w.id, { maxStageGuests: 2 });
const { stage } = await webinars.engagement(w.id);
console.log(stage?.queue, stage?.guests);
```

Raising, inviting and removing happen in the live room, not through the API.

## Put the webinar on your site

The embed covers registration, the waiting room, the live room with chat, and the replay. Your own domain is simply the page you put it on: your site, or an Autessa custom app with its custom domain. First allow your site:

```ts
await webinars.setLinks(w.id, { embed: 'SITES', embedSites: ['https://www.example.com'] });
```

In the browser:

```ts
import { mountWebinar } from '@autessa/webinars';

mountWebinar(document.getElementById('webinar')!, embedUrl, { view: 'register' });
```

Or paste HTML into a CMS or site builder: `embedSnippet(embedUrl)`, or the webinar's own `embedSnippet` field.
- `view` picks the first screen: `register`, `watch` or `replay`. Leave it out for the host's choice.
- The frame follows the height the webinar reports. It accepts that message only from Autessa's origin and from its own frame.

## Errors

Calls throw `AutessaError` subclasses from `@autessa/core`.
- `PermissionError` (403): the key doesn't act as a person with the Webinars permission (code `WEBINARS_KEY_REQUIRED` or `WEBINARS_PERMISSION_REQUIRED`).
- `NotFoundError`: the webinar isn't one you can open.
- `ValidationError`: a field is invalid; the message says which.
- `ScriptChangedError` (409 `SCRIPT_CHANGED`): someone saved the teleprompter since the version you started from.

## License

Apache-2.0
