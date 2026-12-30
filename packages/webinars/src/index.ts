import { AutessaError, type AutessaClient, type ClientLike, resolveClient, verifyWebhook } from '@autessa/core';

export { embedSnippet, mountWebinar, type EmbedOptions, type MountedWebinar, type WebinarView } from './embed';

/** A question on the registration form. */
export interface WebinarQuestion {
  id?: string;
  label: string;
  required?: boolean;
}

/** A host, speaker or registrant. `email` is null for a viewer who joined the Public link with just a name. */
export interface WebinarPerson {
  id: string;
  role: 'HOST' | 'SPEAKER' | 'ATTENDEE';
  name: string;
  email?: string | null;
  headline?: string | null;
  answers?: Record<string, string>;
  registeredAt?: string;
  marketingOptIn?: boolean;
  emailSent?: boolean;
  firstJoinedAt?: string | null;
  watchedSeconds?: number;
  removed?: boolean;
}

/** How a recording is shared publicly. */
export interface RecordingShare {
  publicId: string;
  status: 'COPYING' | 'READY' | 'FAILED';
  access: 'OPEN' | 'PASSCODE' | 'FORM';
  hasPasscode?: boolean;
  allowDownload?: boolean;
  embed?: 'ANY' | 'NONE' | 'SITES';
  embedSites?: string[];
  viewCount?: number;
  viewerCount?: number;
  pageUrl?: string;
  embedUrl?: string;
  sharedAt?: string;
}

export interface WebinarRecording {
  id: string;
  status: 'PENDING' | 'READY' | 'FAILED';
  durationSeconds?: number | null;
  sizeBytes?: number | null;
  transcriptStatus?: 'PENDING' | 'READY' | 'NO_SPEECH' | 'FAILED';
  share?: RecordingShare | null;
  /** It has timed words, so it can be edited and clipped. Older recordings need `prepareForEditing` first. */
  editable?: boolean;
  editStatus?: 'NONE' | 'PENDING' | 'READY' | 'FAILED';
  edited?: boolean;
  editedDurationSeconds?: number | null;
  /** What the public listing plays. */
  publicVersion?: 'EDITED' | 'ORIGINAL';
  /** Your choice to enhance the sound (noise reduced, loudness levelled to -16 LUFS). */
  enhanceAudio?: boolean;
  /** The newest finished edit (or enhanced original) has the enhanced sound. */
  enhanced?: boolean;
  /** That edit only enhances the sound: it cuts and silences nothing (an "enhanced original"). */
  soundOnly?: boolean;
}

export type WebinarLink = 'FORM' | 'PUBLIC';
export type EmbedSites = 'ANY' | 'NONE' | 'SITES';

/** A webinar as its host sees it. */
export interface Webinar {
  id: string;
  slug: string;
  title: string;
  description?: string | null;
  hostName?: string | null;
  brandColor?: string | null;
  status: 'SCHEDULED' | 'LIVE' | 'ENDED';
  startsAt: string;
  timeZone: string;
  durationMinutes: number;
  /** The registration form's questions. */
  questions?: WebinarQuestion[];
  quality?: 'AUTO' | 'HD' | 'FULL_HD';
  layout?: 'AUTO' | 'SPOTLIGHT' | 'GRID' | null;
  /** Words the transcript should spell right (names of the company, speakers and registrants are added for you). */
  vocabulary?: string[];
  formLinkOn?: boolean;
  publicLinkOn?: boolean;
  /** The link handed out: the registration form, or the Public link (watch with a name). */
  primaryLink?: WebinarLink;
  formUrl?: string;
  publicUrl?: string;
  primaryUrl?: string;
  embedId?: string;
  embedUrl?: string;
  /** Paste this into a page: the webinar in an iframe that sizes itself. */
  embedSnippet?: string;
  embed?: EmbedSites;
  embedSites?: string[];
  logoUrl?: string | null;
  theme?: 'LIGHT' | 'DARK';
  registerLabel?: string | null;
  whiteLabel?: boolean;
  registrantCount?: number;
  people?: WebinarPerson[];
  recordings?: WebinarRecording[];
  /** Public ids of the shared recordings: the replay on the webinar's page once it ended. */
  replays?: string[];
  /** Reminder emails to registrants 24 hours, and 1 hour, before the start. */
  reminderDayOn?: boolean;
  reminderHourOn?: boolean;
  /** How many attendees may be on stage at once; 0 when attendees can't raise their hand. */
  maxStageGuests?: number;
}

/** What a webinar is made or changed with. On a change, a field left out keeps its value. */
export interface WebinarInput {
  title: string;
  /** ISO-8601 instant, for example `2027-02-03T17:00:00Z`. */
  startsAt: string;
  /** IANA time zone the page shows times in, for example `America/Los_Angeles`. */
  timeZone: string;
  durationMinutes?: number;
  description?: string;
  hostName?: string;
  /** `#rrggbb`. */
  brandColor?: string;
  questions?: WebinarQuestion[];
  quality?: 'AUTO' | 'HD' | 'FULL_HD';
  /** Show whoever is talking large (or the speaker the host picks). */
  speakerView?: boolean;
  vocabulary?: string[];
  /** An https address. An empty string removes it. */
  logoUrl?: string;
  theme?: 'LIGHT' | 'DARK';
  /** The Register button's text (40 characters at most). An empty string goes back to "Register". */
  registerLabel?: string;
  /** Hide "Autessa" on the public pages and in emails. */
  whiteLabel?: boolean;
  /** Email registrants 24 hours before the start. Left out: on for a new webinar, unchanged on a change. */
  reminderDayOn?: boolean;
  /** Email registrants 1 hour before the start. Left out: on for a new webinar, unchanged on a change. */
  reminderHourOn?: boolean;
  /** How many attendees may be on stage at once, 0 to 10 (0: nobody can raise a hand). */
  maxStageGuests?: number;
}

export interface LinksInput {
  formLinkOn?: boolean;
  publicLinkOn?: boolean;
  primaryLink?: WebinarLink;
  /** Which sites may embed the webinar: any, none, or `embedSites` (https origins such as `https://example.com`). */
  embed?: EmbedSites;
  embedSites?: string[];
}

export interface PersonInput {
  name: string;
  email: string;
  headline?: string;
}

/** A person with the link they join by. `emailSent` says whether Autessa emailed it. */
export interface PersonLink {
  joinUrl: string;
  emailSent: boolean;
  person?: WebinarPerson;
}

export interface Poll {
  id: string;
  question: string;
  options: string[];
  status: 'DRAFT' | 'OPEN' | 'CLOSED';
  resultsVisibility: 'LIVE' | 'CLOSED';
  /** Votes for each option. */
  counts: number[] | null;
  totalVotes: number | null;
  createdAt: string;
  openedAt?: string | null;
  closedAt?: string | null;
}

export interface AudienceQuestion {
  id: string;
  text: string;
  /** Who asked it. */
  name: string;
  status: 'OPEN' | 'ANSWERING' | 'ANSWERED' | 'DISMISSED';
  votes: number;
  createdAt: string;
  answeredAt?: string | null;
}

/** A raised hand, or a guest on stage. */
export interface StageRequest {
  id: string;
  /** The attendee (their webinar person id). */
  personId: string;
  name: string;
  /** What they want to say; shown to the host, speakers and themselves only. */
  note?: string | null;
  status: 'REQUESTED' | 'INVITED' | 'ON_STAGE' | 'REMOVED' | 'LEFT' | 'LOWERED' | 'DECLINED' | 'DISMISSED' | 'EXPIRED';
  createdAt: string;
  invitedAt?: string | null;
  /** INVITED: when the invite lapses. */
  inviteExpiresAt?: string | null;
  joinedAt?: string | null;
  endedAt?: string | null;
}

/** Attendees brought on stage. Raising a hand and inviting happen in the live room, not through the API. */
export interface Stage {
  /** 0: attendees can't raise their hand in this webinar. */
  maxGuests: number;
  /** How many more can be invited now (hosts and speakers). */
  seatsLeft?: number | null;
  /** Raised hands, REQUESTED and INVITED, oldest first. */
  queue?: StageRequest[];
  /** Who is on stage now. */
  guests?: StageRequest[];
  mine?: StageRequest | null;
}

/** Polls with their results and the audience's questions, during and after the webinar. */
export interface Engagement {
  version: number;
  polls: Poll[];
  questions: AudienceQuestion[];
  pin: { text: string; name?: string | null; url?: string | null; pinnedAt: string } | null;
  /** Raised hands and guests on stage. */
  stage?: Stage | null;
}

export type RecordingFile = 'VIDEO' | 'TRANSCRIPT' | 'CAPTIONS';

export interface ShareSettings {
  access: 'OPEN' | 'PASSCODE' | 'FORM';
  /** PASSCODE: a new passcode, or leave it out to keep the current one. */
  passcode?: string;
  allowDownload?: boolean;
  embed?: EmbedSites;
  embedSites?: string[];
}

export interface RecordingViewer {
  name?: string;
  email?: string;
  answers?: Record<string, string>;
  [key: string]: unknown;
}

/** A spoken word: text, start and end in seconds of the original recording, and who said it when known. */
export interface TimedWord {
  t: string;
  s: number;
  e: number;
  p?: string | null;
}

/** A cut range `[start, end]` in seconds of the original recording. */
export type Cut = [number, number];

/** How filler words were taken out: cut, or muted with the picture and timing kept. */
export type FillerMode = 'CUT' | 'SILENCE';

export interface SuggestedCut {
  /** Index of the word in `words`. */
  word?: number;
  count?: number;
  start: number;
  end: number;
}

export interface RecordingEdit {
  id: string;
  version: number;
  status: 'PENDING' | 'READY' | 'FAILED' | 'CANCELLED';
  cuts: Cut[];
  /** Ranges muted instead of cut, seconds of the original. */
  silences?: Cut[];
  fillerMode?: FillerMode;
  /** It is (or is being) rendered with the enhanced sound. */
  enhanceAudio?: boolean;
  trimStart?: number | null;
  trimEnd?: number | null;
  durationSeconds?: number | null;
  createdAt: string;
  readyAt?: string | null;
}

/** Everything an editor needs: the words, a link to the video, suggested cuts and the current edit. */
export interface RecordingWords {
  words: TimedWord[];
  /** A one-hour link to the original video. */
  videoUrl: string;
  durationSeconds?: number | null;
  suggestions: { fillers: SuggestedCut[]; pauses: SuggestedCut[]; trimStart?: number | null; trimEnd?: number | null };
  edit?: RecordingEdit | null;
  /** The edit shown is the one the public listing plays. */
  editCurrent?: boolean;
  /** Your choice to enhance the recording's sound. */
  enhanceAudio?: boolean;
}

export interface EditInput {
  cuts: Cut[];
  /**
   * Ranges to mute instead of cut, `[start, end]` in seconds of the original. The picture and timing stay; their
   * words leave the captions and transcript.
   */
  silences?: Cut[];
  /** How filler words were taken out, `CUT` (the default) or `SILENCE`; the editor in Autessa opens with it again. */
  fillerMode?: FillerMode;
  /** Render with the enhanced sound. Left out: the recording's current choice. */
  enhanceAudio?: boolean;
  /** Seconds to drop from the start, and the second to end at. */
  trimStart?: number;
  trimEnd?: number;
}

export interface Clip {
  id: string;
  recordingId: string;
  /** Seconds of the original recording. */
  start: number;
  end: number;
  durationSeconds: number;
  title: string;
  hook?: string | null;
  description?: string | null;
  caption?: string | null;
  hashtags?: string[];
  speakerName?: string | null;
  status: 'PENDING' | 'READY' | 'FAILED';
  source: 'GENERATED' | 'MANUAL';
  /** False when the vertical clip was made without burned-in captions. */
  captionsBurned?: boolean;
  thumbnailUrl?: string | null;
  verticalUrl?: string | null;
  /** 0-100, how likely the clip is to perform; null for clips you made. */
  score?: number | null;
  /** One line on why, such as "strong hook"; null with no score. */
  scoreReason?: string | null;
}

export type ClipFile = 'VERTICAL' | 'WIDE' | 'THUMBNAIL' | 'CAPTIONS';

export interface SpeakerContent {
  name: string;
  summary: string;
  takeaways: string[];
  quotes: { text: string; start: number }[];
  /** A ready-to-post LinkedIn post. */
  linkedin: string;
  /** An X (Twitter) thread, one post per entry. */
  xThread: string[];
}

/** What Autessa made from a recording: summary, chapters, takeaways, content per speaker, and short clips. */
export interface RecordingContent {
  status: 'NONE' | 'PENDING' | 'READY' | 'FAILED';
  error?: string | null;
  summary?: string | null;
  takeaways?: string[];
  chapters?: { title: string; start: number }[];
  speakers?: SpeakerContent[];
  /** The transcript was too long to read whole; the end was left out. */
  truncated?: boolean;
  clips: Clip[];
  videoUrl?: string | null;
  editable?: boolean;
}

export interface ClipChanges {
  title?: string;
  hook?: string;
  caption?: string;
  hashtags?: string[];
  /** A new range renders the clip again. */
  start?: number;
  end?: number;
}

export type TranslationFile = 'CAPTIONS' | 'TRANSCRIPT';

/** A language a recording can be translated into: a code such as `es` and its name. */
export interface TranslationLanguage {
  code: string;
  name: string;
}

export interface Translation {
  language: string;
  name: string;
  /** ORIGINAL (the recording) or EDITED (the published edit). */
  version: 'ORIGINAL' | 'EDITED';
  status: 'PENDING' | 'READY' | 'FAILED';
  error?: string | null;
  captions?: boolean;
  transcript?: boolean;
  /** EDITED: it is of the edit published now (otherwise the newer one is being translated). */
  current?: boolean | null;
  updatedAt?: string;
}

/** A recording's translations and the languages you can pick. */
export interface TranslationsResponse {
  languages: TranslationLanguage[];
  translations: Translation[];
  /** The recording has captions / a transcript to translate. */
  hasCaptions?: boolean;
  hasTranscript?: boolean;
  /** The version the public listing shows. */
  shownVersion?: 'ORIGINAL' | 'EDITED';
}

/** Where a webinar's registrations and attendance are sent. */
export interface SyncDestination {
  id: string;
  kind: 'WEBHOOK' | 'HUBSPOT';
  enabled: boolean;
  /** Webhook: the URL's host only. */
  urlHost?: string | null;
  /** HubSpot: the last 4 characters of the token. */
  tokenHint?: string | null;
  listId?: string | null;
  marketingEvent?: boolean | null;
  /** Only in `addWebhook`'s answer: the signing secret. It is never shown again, so store it then. */
  secret?: string | null;
  createdAt: string;
  /** Deliveries by status. */
  delivered?: number;
  pending?: number;
  failed?: number;
}

export interface HubSpotOptions {
  /** A static list to add each contact to (its list id). */
  listId?: string;
  /** Also record registrations and attendance on a HubSpot marketing event for the webinar. Default true. */
  marketingEvent?: boolean;
}

/** What `updateDestination` changes; anything left out stays. */
export interface DestinationChanges {
  enabled?: boolean;
  /** Webhook: a new https URL. */
  url?: string;
  /** HubSpot: the list to add contacts to; an empty string for none. */
  listId?: string;
  marketingEvent?: boolean;
}

export interface SyncDelivery {
  id: string;
  destinationId: string;
  event: 'REGISTERED' | 'ATTENDED' | 'TEST';
  /** SKIPPED: the registrant was removed before it was sent. */
  status: 'PENDING' | 'DELIVERED' | 'FAILED' | 'SKIPPED';
  attempts: number;
  httpStatus?: number | null;
  error?: string | null;
  /** The registrant's name (null for a test). */
  personName?: string | null;
  createdAt: string;
  deliveredAt?: string | null;
  nextAttemptAt?: string | null;
  /** Webhook: the last body sent (JSON). */
  body?: string | null;
}

/**
 * The JSON body of a registration-sync webhook. Headers: `X-Autessa-Event` (the same as `event`),
 * `X-Autessa-Delivery` (the same on every retry, so use it to ignore repeats), `X-Autessa-Timestamp` (epoch seconds)
 * and `X-Autessa-Signature` (`sha256=<hex>`; check it with `verifyWebhookSignature`).
 */
export interface WebinarWebhookPayload {
  event: 'webinar.registration' | 'webinar.attendance' | 'webinar.test';
  deliveryId: string;
  webinar: { id: string; title: string; startsAt: string; timeZone: string };
  registrant: {
    id: string;
    name: string;
    email: string | null;
    /** The registration form's answers, in the form's order. */
    answers: { question: string; answer: string }[];
    marketingOptIn: boolean;
    registeredAt: string;
  };
  /** `webinar.attendance` only. */
  attendance?: { joined: boolean; joinedAt: string | null; minutesWatched: number };
}

export interface VerifyWebhookSignatureOptions {
  /** Oldest timestamp to accept, in seconds. Default 300. */
  toleranceSec?: number;
  /** Clock for tests, in milliseconds since the epoch. */
  now?: number;
}

/**
 * Checks a registration-sync webhook: HMAC-SHA256 of `<timestamp>.<body>` under the destination's secret, compared in
 * constant time with the `X-Autessa-Signature` header (`sha256=<hex>`), and the `X-Autessa-Timestamp` no older than
 * the tolerance (5 minutes by default). Pass the raw body exactly as received, before parsing it.
 *
 *   const ok = await verifyWebhookSignature(secret, req.headers['x-autessa-timestamp'], rawBody, req.headers['x-autessa-signature']);
 */
export function verifyWebhookSignature(
  secret: string,
  timestamp: string | null | undefined,
  body: string | Uint8Array,
  signatureHeader: string | null | undefined,
  options: VerifyWebhookSignatureOptions = {},
): Promise<boolean> {
  return verifyWebhook(body, signatureHeader, timestamp, secret, options);
}

export type TeleprompterKind = 'SCRIPT' | 'NOTES';

export interface TeleprompterScript {
  kind: TeleprompterKind;
  text: string;
  /** 0 while nothing was saved yet. Send it back as `baseVersion` when you save. */
  version: number;
  updatedAt?: string | null;
  /** Who saved it last (the shared script). */
  updatedBy?: string | null;
}

/** The speakers' teleprompter: the shared script, and your own notes (null for an API key's caller). */
export interface Teleprompter {
  script: TeleprompterScript;
  notes?: TeleprompterScript | null;
}

export interface TeleprompterInput {
  /** SCRIPT (shared with the speakers) or NOTES (your own). */
  kind: TeleprompterKind;
  /** Up to 50,000 characters; an empty string clears it. */
  text: string;
  /** The `version` you started from; 0 or left out when there was none. */
  baseVersion?: number;
}

/** 409 `SCRIPT_CHANGED`: someone saved the teleprompter since the version you started from. Read it again and merge. */
export class ScriptChangedError extends AutessaError {}

/**
 * Autessa Webinars from your own code: make webinars, add speakers, read who registered, read polls and questions,
 * share and edit recordings, and get the short clips and content made from them. The key acts as you, so it reaches the webinars you could open in Autessa and needs your
 * Webinars permission.
 *
 *   const webinars = new Webinars();
 *   const w = await webinars.create({ title: 'Launch day', startsAt: '2027-02-03T17:00:00Z', timeZone: 'America/New_York' });
 *   await webinars.addSpeaker(w.id, { name: 'Ana Diaz', email: 'ana@example.com' });
 *   console.log(w.primaryUrl, w.embedSnippet);
 */
export class Webinars {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'webinars');
  }

  /** The company's webinars for an admin, otherwise the ones you run. Newest start first, up to 200. */
  async list(): Promise<Webinar[]> {
    const res = await this.client.post<{ webinars?: Webinar[] }>('/clients/webinars/list', {});
    return res.webinars ?? [];
  }

  /** One webinar, with its people, recordings and links. */
  get(id: string): Promise<Webinar> {
    return this.client.post<Webinar>('/clients/webinars/get', { id: required(id, 'id') });
  }

  /** Makes a webinar. Needs the company's Webinars plan to be on. */
  create(input: WebinarInput): Promise<Webinar> {
    return this.client.post<Webinar>('/clients/webinars/save', input);
  }

  /**
   * Changes a webinar that hasn't ended. The server replaces the title, times, description and questions with what
   * you send, so this reads the webinar first and sends it back with your changes.
   */
  async update(id: string, changes: Partial<WebinarInput>): Promise<Webinar> {
    const now = await this.get(id);
    const body: WebinarInput & { id: string } = {
      id,
      title: now.title,
      startsAt: now.startsAt,
      timeZone: now.timeZone,
      durationMinutes: now.durationMinutes,
      description: now.description ?? undefined,
      hostName: now.hostName ?? undefined,
      brandColor: now.brandColor ?? undefined,
      questions: now.questions,
      ...changes,
    };
    return this.client.post<Webinar>('/clients/webinars/save', body);
  }

  /** Turns the Form and Public links on or off, picks the one handed out, and sets which sites may embed it. */
  setLinks(id: string, links: LinksInput): Promise<Webinar> {
    if (links.embed === 'SITES' && !(links.embedSites && links.embedSites.length)) {
      throw new AutessaError({ status: 0, code: 'bad_request', message: 'embed SITES needs at least one site in embedSites.' });
    }
    return this.client.post<Webinar>('/clients/webinars/links/save', { id: required(id, 'id'), ...links });
  }

  /** Adds a speaker. Autessa emails them their own join link (it leads on stage) and returns it. */
  addSpeaker(id: string, person: PersonInput): Promise<PersonLink> {
    return this.client.post<PersonLink>('/clients/webinars/speakers/add', { id: required(id, 'id'), ...person });
  }

  /** Adds a host. Hosts must be people in your company. */
  addHost(id: string, person: PersonInput): Promise<PersonLink> {
    return this.client.post<PersonLink>('/clients/webinars/hosts/add', { id: required(id, 'id'), ...person });
  }

  /** New join links for every host and speaker (or one person), emailing nobody. Older links keep working. */
  async joinLinks(id: string, personId?: string): Promise<PersonLink[]> {
    const res = await this.client.post<{ links?: PersonLink[] }>('/clients/webinars/people/copy-links',
      { id: required(id, 'id'), ...(personId ? { personId } : {}) });
    return res.links ?? [];
  }

  /** Everyone registered, with their answers and the link they join by. */
  async registrants(id: string): Promise<PersonLink[]> {
    const res = await this.client.post<{ registrants?: PersonLink[] }>('/clients/webinars/registrants', { id: required(id, 'id') });
    return res.registrants ?? [];
  }

  /** Removes a host, speaker or registrant; whoever is watching is disconnected. */
  async removePerson(id: string, personId: string): Promise<void> {
    await this.client.post('/clients/webinars/people/remove', { id: required(id, 'id'), personId: required(personId, 'personId') });
  }

  /** Polls with their results and the audience's questions with who asked them. */
  engagement(id: string): Promise<Engagement> {
    return this.client.post<Engagement>('/clients/webinars/engagement', { id: required(id, 'id') });
  }

  /** A link (good for an hour) to download a recording's video, transcript or captions. */
  async recordingUrl(id: string, recordingId: string, file: RecordingFile = 'VIDEO'): Promise<string> {
    const res = await this.client.post<{ url: string }>('/clients/webinars/recordings/url',
      { id: required(id, 'id'), recordingId: required(recordingId, 'recordingId'), file });
    return res.url;
  }

  /** Shares a recording publicly: open, behind a passcode, or behind the webinar's form. */
  shareRecording(id: string, recordingId: string, share: ShareSettings): Promise<RecordingShare> {
    return this.client.post<RecordingShare>('/clients/webinars/recordings/share',
      { id: required(id, 'id'), recordingId: required(recordingId, 'recordingId'), share });
  }

  /** Stops sharing a recording. Its public links stop working. */
  async unshareRecording(id: string, recordingId: string): Promise<void> {
    await this.client.post('/clients/webinars/recordings/unshare',
      { id: required(id, 'id'), recordingId: required(recordingId, 'recordingId') });
  }

  // ---- editing a recording ------------------------------------------------------------------------

  /** The recording's timed words with speaker names, a link to the video, suggested cuts and the current edit. */
  recordingWords(id: string, recordingId: string): Promise<RecordingWords> {
    return this.client.post<RecordingWords>('/clients/webinars/recordings/words', ids(id, recordingId));
  }

  /** A recording from before editing has no timed words: this transcribes it again to keep them. */
  prepareForEditing(id: string, recordingId: string): Promise<WebinarRecording> {
    return this.client.post<WebinarRecording>('/clients/webinars/recordings/prepare', ids(id, recordingId));
  }

  /**
   * Saves an edit: the ranges to cut (seconds of the original) and trims. The edited video renders in the background;
   * the public listing plays it once ready (unless `setPublicVersion` says ORIGINAL). The original is never changed.
   */
  saveEdit(id: string, recordingId: string, edit: EditInput): Promise<RecordingEdit> {
    for (const [a, b] of edit.cuts) {
      if (!(Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b > a)) {
        throw new AutessaError({ status: 0, code: 'bad_request', message: 'Each cut is [start, end] in seconds, with end after start.' });
      }
    }
    for (const [a, b] of edit.silences ?? []) {
      if (!(Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b > a)) {
        throw new AutessaError({ status: 0, code: 'bad_request', message: 'Each silence is [start, end] in seconds, with end after start.' });
      }
    }
    if (edit.fillerMode !== undefined && edit.fillerMode !== 'CUT' && edit.fillerMode !== 'SILENCE') {
      throw new AutessaError({ status: 0, code: 'bad_request', message: 'fillerMode is CUT or SILENCE.' });
    }
    return this.client.post<RecordingEdit>('/clients/webinars/recordings/edit/save', { ...ids(id, recordingId), ...edit });
  }

  /** The current edit, or null when there is none. */
  async getEdit(id: string, recordingId: string): Promise<RecordingEdit | null> {
    const res = await this.client.post<{ edit?: RecordingEdit }>('/clients/webinars/recordings/edit/get', ids(id, recordingId));
    return res.edit ?? null;
  }

  /** Back to the original recording. */
  async revertEdit(id: string, recordingId: string): Promise<void> {
    await this.client.post('/clients/webinars/recordings/edit/revert', ids(id, recordingId));
  }

  /**
   * Turns the enhanced sound on or off: noise reduced and loudness levelled to -16 LUFS. The edit (or, with no edit,
   * an "enhanced original") renders again and the public listing plays it; clips follow. The original is never changed.
   */
  enhanceAudio(id: string, recordingId: string, on: boolean): Promise<WebinarRecording> {
    if (typeof on !== 'boolean') {
      throw new AutessaError({ status: 0, code: 'bad_request', message: 'on is true or false.' });
    }
    return this.client.post<WebinarRecording>('/clients/webinars/recordings/enhance', { ...ids(id, recordingId), enhanceAudio: on });
  }

  /** What the public listing plays: the edited recording (once rendered) or the original. */
  setPublicVersion(id: string, recordingId: string, version: 'EDITED' | 'ORIGINAL'): Promise<WebinarRecording> {
    return this.client.post<WebinarRecording>('/clients/webinars/recordings/public-version', { ...ids(id, recordingId), version });
  }

  // ---- clips and content --------------------------------------------------------------------------

  /** The summary, chapters, takeaways, content per speaker and clips made from a recording. */
  content(id: string, recordingId: string): Promise<RecordingContent> {
    return this.client.post<RecordingContent>('/clients/webinars/content/get', ids(id, recordingId));
  }

  /** Makes the content and the suggested clips again (one AI task, billed to your company). Clips you made stay. */
  regenerateContent(id: string, recordingId: string): Promise<RecordingContent> {
    return this.client.post<RecordingContent>('/clients/webinars/content/generate', ids(id, recordingId));
  }

  /** A clip of `start`-`end` (seconds of the original, 3 to 180 s), snapped to whole words. It renders in the background. */
  createClip(id: string, recordingId: string, clip: { start: number; end: number; title?: string; caption?: string; hashtags?: string[] }): Promise<Clip> {
    return this.client.post<Clip>('/clients/webinars/clips/create', { ...ids(id, recordingId), ...clip });
  }

  /** Changes a clip's text; a new start or end renders it again. */
  updateClip(id: string, clipId: string, changes: ClipChanges): Promise<Clip> {
    return this.client.post<Clip>('/clients/webinars/clips/update', { id: required(id, 'id'), clipId: required(clipId, 'clipId'), ...changes });
  }

  async deleteClip(id: string, clipId: string): Promise<void> {
    await this.client.post('/clients/webinars/clips/delete', { id: required(id, 'id'), clipId: required(clipId, 'clipId') });
  }

  /** A one-hour link to a clip's vertical (9:16, captions burned in) or wide video, thumbnail or captions. */
  async clipUrl(id: string, clipId: string, variant: ClipFile = 'VERTICAL'): Promise<string> {
    const res = await this.client.post<{ url: string }>('/clients/webinars/clips/url',
      { id: required(id, 'id'), clipId: required(clipId, 'clipId'), variant });
    return res.url;
  }

  /** Who filled in a shared recording's form. */
  async recordingViewers(id: string, recordingId: string): Promise<RecordingViewer[]> {
    const res = await this.client.post<{ viewers?: RecordingViewer[] }>('/clients/webinars/recordings/viewers',
      { id: required(id, 'id'), recordingId: required(recordingId, 'recordingId') });
    return res.viewers ?? [];
  }

  // ---- translations -------------------------------------------------------------------------------

  /** A recording's translations, and the languages you can pick. */
  translations(id: string, recordingId: string): Promise<TranslationsResponse> {
    return this.client.post<TranslationsResponse>('/clients/webinars/recordings/translations/get', ids(id, recordingId));
  }

  /**
   * Translates the recording's captions and transcript into languages (codes from `translations().languages`, such as
   * `es`). Each language is one AI task, billed to your company; a published edit is translated too.
   */
  requestTranslations(id: string, recordingId: string, languages: string[]): Promise<TranslationsResponse> {
    if (!Array.isArray(languages) || !languages.length || languages.some((l) => typeof l !== 'string' || !l.trim())) {
      throw new AutessaError({ status: 0, code: 'bad_request', message: 'languages needs at least one language code.' });
    }
    return this.client.post<TranslationsResponse>('/clients/webinars/recordings/translations/request', { ...ids(id, recordingId), languages });
  }

  /** Removes one language's translation. */
  removeTranslation(id: string, recordingId: string, language: string): Promise<TranslationsResponse> {
    return this.client.post<TranslationsResponse>('/clients/webinars/recordings/translations/remove',
      { ...ids(id, recordingId), language: required(language, 'language') });
  }

  /** A one-hour link to one language's captions or transcript; `version` defaults to what the public listing shows. */
  async translationUrl(id: string, recordingId: string, language: string, file: TranslationFile = 'CAPTIONS',
    version?: 'ORIGINAL' | 'EDITED'): Promise<string> {
    const res = await this.client.post<{ url: string }>('/clients/webinars/recordings/translations/url',
      { ...ids(id, recordingId), language: required(language, 'language'), file, ...(version ? { version } : {}) });
    return res.url;
  }

  // ---- registration sync --------------------------------------------------------------------------

  /** Where the webinar's registrations and attendance are sent. */
  async syncDestinations(id: string): Promise<SyncDestination[]> {
    const res = await this.client.post<{ destinations?: SyncDestination[] }>('/clients/webinars/sync/list', { id: required(id, 'id') });
    return res.destinations ?? [];
  }

  /**
   * Sends registrations and attendance to an https webhook. The answer's `secret` signs every call and is shown only
   * this once: store it, then check each call with `verifyWebhookSignature`.
   */
  addWebhook(id: string, url: string): Promise<SyncDestination> {
    return this.client.post<SyncDestination>('/clients/webinars/sync/webhook/add', { id: required(id, 'id'), url: required(url, 'url') });
  }

  /** Sends registrations and attendance to HubSpot with a private app's access token (checked first, never shown again). */
  connectHubSpot(id: string, token: string, options: HubSpotOptions = {}): Promise<SyncDestination> {
    return this.client.post<SyncDestination>('/clients/webinars/sync/hubspot/connect',
      { id: required(id, 'id'), token: required(token, 'token'), ...options });
  }

  /** Turns a destination on or off, or changes its URL, HubSpot list or marketing event. */
  updateDestination(id: string, destinationId: string, changes: DestinationChanges): Promise<SyncDestination> {
    return this.client.post<SyncDestination>('/clients/webinars/sync/update', { ...syncIds(id, destinationId), ...changes });
  }

  /** Removes a destination and its delivery log. */
  async removeDestination(id: string, destinationId: string): Promise<void> {
    await this.client.post('/clients/webinars/sync/remove', syncIds(id, destinationId));
  }

  /** Sends a test registration (`webinar.test`) to a webhook, or checks a HubSpot token. */
  testDestination(id: string, destinationId: string): Promise<SyncDelivery> {
    return this.client.post<SyncDelivery>('/clients/webinars/sync/test', syncIds(id, destinationId));
  }

  /** A destination's delivery log, newest first (up to `limit`, at most 200). */
  async deliveries(id: string, destinationId: string, limit?: number): Promise<SyncDelivery[]> {
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 200)) {
      throw new AutessaError({ status: 0, code: 'bad_request', message: 'limit is 1 to 200.' });
    }
    const res = await this.client.post<{ deliveries?: SyncDelivery[] }>('/clients/webinars/sync/deliveries',
      { ...syncIds(id, destinationId), ...(limit !== undefined ? { limit } : {}) });
    return res.deliveries ?? [];
  }

  // ---- teleprompter -------------------------------------------------------------------------------

  /** The speakers' teleprompter script. It shows only in each speaker's own browser, never to attendees or in the recording. */
  teleprompter(id: string): Promise<Teleprompter> {
    return this.client.post<Teleprompter>('/clients/webinars/teleprompter', { id: required(id, 'id') });
  }

  /**
   * Saves the teleprompter script from the `baseVersion` you read. When someone saved since, this throws
   * `ScriptChangedError` (409 `SCRIPT_CHANGED`): read it again and merge your change.
   */
  async saveTeleprompter(id: string, input: TeleprompterInput): Promise<Teleprompter> {
    if (input.kind !== 'SCRIPT' && input.kind !== 'NOTES') {
      throw new AutessaError({ status: 0, code: 'bad_request', message: 'kind is SCRIPT or NOTES.' });
    }
    if (typeof input.text !== 'string') {
      throw new AutessaError({ status: 0, code: 'bad_request', message: 'text is required (an empty string clears it).' });
    }
    try {
      return await this.client.post<Teleprompter>('/clients/webinars/teleprompter/save', { id: required(id, 'id'), ...input });
    } catch (e) {
      if (e instanceof AutessaError && e.status === 409 && e.code === 'SCRIPT_CHANGED') throw new ScriptChangedError(e.toJSON());
      throw e;
    }
  }
}

function syncIds(id: string, destinationId: string): { id: string; destinationId: string } {
  return { id: required(id, 'id'), destinationId: required(destinationId, 'destinationId') };
}

function ids(id: string, recordingId: string): { id: string; recordingId: string } {
  return { id: required(id, 'id'), recordingId: required(recordingId, 'recordingId') };
}

function required(value: string | undefined, name: string): string {
  if (!value || !value.trim()) {
    throw new AutessaError({ status: 0, code: 'bad_request', message: `${name} is required.` });
  }
  return value;
}
