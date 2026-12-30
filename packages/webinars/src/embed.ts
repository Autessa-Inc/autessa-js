/**
 * The webinar on your own page: registration, waiting room, the live room with chat, and the replay, in an iframe
 * that sizes itself. Works in any page or framework; a custom domain is simply the domain of the page you put it on.
 * Only the sites the host allowed (Webinars.setLinks `embed`) can show it.
 */

/** The first screen: the registration form, the room (watch), or the replay. Leave it out for the host's choice. */
export type WebinarView = 'register' | 'watch' | 'replay';

export interface EmbedOptions {
  view?: WebinarView;
  /** Height before the page reports its own, in pixels. Default 720. */
  height?: number;
  /** The iframe's title, for screen readers. Default "Webinar". */
  title?: string;
}

export interface MountedWebinar {
  iframe: HTMLIFrameElement;
  /** Removes the iframe and stops listening. */
  destroy(): void;
}

const MIN_HEIGHT = 320;
const MAX_HEIGHT = 4000;
const RESIZE = 'autessa-webinar:resize';

/** The webinar's embed address with the first screen chosen, checked to be an https `/embed/webinar/<id>` link. */
function src(embedUrl: string, view?: WebinarView): URL {
  let url: URL;
  try {
    url = new URL(embedUrl);
  } catch {
    throw new Error('embedUrl must be the webinar\'s embed link (Webinar.embedUrl).');
  }
  if (url.protocol !== 'https:' || !/^\/embed\/webinar\/[A-Za-z0-9_-]{16,64}$/.test(url.pathname)) {
    throw new Error('embedUrl must be the webinar\'s https embed link (Webinar.embedUrl).');
  }
  if (view) url.searchParams.set('view', view);
  return url;
}

function clampHeight(h: number): number {
  return Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(h)));
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * HTML to paste into a page (a CMS, a site builder): the iframe and a small script that follows the height the
 * webinar reports. Accepts that message only from the webinar's own origin and frame.
 */
export function embedSnippet(embedUrl: string, options: EmbedOptions = {}): string {
  const url = src(embedUrl, options.view);
  const id = `autessa-webinar-${url.pathname.split('/').pop()}`;
  const height = clampHeight(options.height ?? 720);
  return `<iframe id="${id}" src="${escapeAttr(url.toString())}" title="${escapeAttr(options.title ?? 'Webinar')}" `
    + `style="width:100%;height:${height}px;border:0" allow="autoplay; fullscreen; picture-in-picture; screen-wake-lock" allowfullscreen></iframe>\n`
    + `<script>(function(){var f=document.getElementById('${id}');window.addEventListener('message',function(e){`
    + `if(e.origin!=='${url.origin}'||!f||e.source!==f.contentWindow)return;var d=e.data;`
    + `if(d&&d.type==='${RESIZE}'&&typeof d.height==='number')f.style.height=Math.max(${MIN_HEIGHT},Math.min(${MAX_HEIGHT},Math.round(d.height)))+'px';});})();</script>`;
}

/**
 * Puts the webinar into `container` (in a browser) and keeps its height right.
 *
 *   const w = await webinars.get(id);              // on your server
 *   mountWebinar(document.getElementById('webinar')!, w.embedUrl!, { view: 'register' });  // in the page
 */
export function mountWebinar(container: HTMLElement, embedUrl: string, options: EmbedOptions = {}): MountedWebinar {
  const url = src(embedUrl, options.view);
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const iframe = doc.createElement('iframe');
  iframe.src = url.toString();
  iframe.title = options.title ?? 'Webinar';
  iframe.allow = 'autoplay; fullscreen; picture-in-picture; screen-wake-lock';
  iframe.allowFullscreen = true;
  iframe.style.width = '100%';
  iframe.style.border = '0';
  iframe.style.height = `${clampHeight(options.height ?? 720)}px`;
  const onMessage = (e: MessageEvent) => {
    if (e.origin !== url.origin || e.source !== iframe.contentWindow) return;
    const d = e.data as { type?: unknown; height?: unknown } | null;
    if (d && d.type === RESIZE && typeof d.height === 'number' && Number.isFinite(d.height)) {
      iframe.style.height = `${clampHeight(d.height)}px`;
    }
  };
  win?.addEventListener('message', onMessage);
  container.appendChild(iframe);
  return {
    iframe,
    destroy() {
      win?.removeEventListener('message', onMessage);
      iframe.remove();
    },
  };
}
