const ALLOWED = [
  'boomlings.com',
  'robtopgames.org',
  'ngfiles.com',
  'newgrounds.com',
  'geometrydashfiles.b-cdn.net',
  'geometrydashcontent.b-cdn.net',
];
const METHODS = ['GET', 'HEAD', 'POST'];
const MAX_BODY = 5 * 1024 * 1024;
const MAX_HOPS = 3;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const SONG_SECRET = 'Wmfd2893gb7';

function uaFor(host: string): string {
  return /(^|\.)((boomlings\.com)|(robtopgames\.org))$/i.test(host)
    ? ''
    : BROWSER_UA;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function reply(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: {
      ...CORS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function allowed(host: string): boolean {
  const lower = host.toLowerCase();
  return ALLOWED.some((d) => lower === d || lower.endsWith('.' + d));
}

function targetOf(requestUrl: string): URL | null {
  const i = requestUrl.indexOf('?url=');
  if (i < 0) return null;
  let target = requestUrl.slice(i + 5);
  if (/^https?%3A/i.test(target)) {
    try {
      target = decodeURIComponent(target);
    } catch {
      return null;
    }
  }
  try {
    return new URL(target);
  } catch {
    return null;
  }
}

async function readBody(req: Request): Promise<Uint8Array> {
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.length;
    if (total > MAX_BODY) throw new Error('request body too large');
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function songLink(id: string): Promise<URL | null> {
  const response = await fetch(
    'https://www.boomlings.com/database/getGJSongInfo.php',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': '',
      },
      body: 'songID=' + encodeURIComponent(id) + '&secret=' + SONG_SECRET,
    },
  );

  const parts = (await response.text()).split('~|~');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] === '10') {
      try {
        return new URL(decodeURIComponent(parts[i + 1]!));
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function main(req: Request): Promise<Response> {
  const method = req.method;

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (!METHODS.includes(method)) {
    return reply(405, 'method not allowed: ' + method);
  }

  let target = targetOf(req.url);
  if (!target) return reply(400, 'missing or invalid ?url=');
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return reply(400, 'invalid protocol');
  }
  if (!allowed(target.hostname)) {
    return reply(403, 'host not allowed: ' + target.hostname);
  }

  const song =
    /(^|\.)newgrounds\.com$/i.test(target.hostname) &&
    /^\/audio\/download\/(\d+)\/?$/.exec(target.pathname);
  if (song) {
    let link: URL | null = null;
    try {
      link = await songLink(song[1]!);
    } catch {
      /* preserve original behavior */
    }
    if (!link) return reply(404, 'song link not found');
    if (!allowed(link.hostname))
      return reply(403, 'song host not allowed: ' + link.hostname);
    target = link;
  }

  let body: Uint8Array | undefined;
  if (method === 'POST') {
    try {
      body = await readBody(req);
    } catch {
      return reply(413, 'request body too large');
    }
  }

  const headers: Record<string, string> = {};
  const contentType = req.headers.get('content-type');
  if (contentType) headers['Content-Type'] = contentType;

  let upstream: Response;
  try {
    for (let hop = 0; ; hop++) {
      headers['User-Agent'] = uaFor(target.hostname);

      upstream = await fetch(target.href, {
        method,
        headers,
        body: method === 'POST' ? body : undefined,
        redirect: 'manual',
      });

      const location = upstream.headers.get('location');
      if (upstream.status >= 300 && upstream.status < 400 && location) {
        if (hop >= MAX_HOPS) return reply(508, 'too many redirects');
        target = new URL(location, target);
        if (!allowed(target.hostname)) {
          return reply(403, 'redirect to a host not allowed: ' + target.hostname);
        }
        continue;
      }
      break;
    }
  } catch {
    return reply(502, 'upstream fetch failed');
  }

  const out = new Headers(CORS);
  const type = upstream.headers.get('content-type');
  if (type) out.set('Content-Type', type);
  out.set('Cache-Control', 'no-store');

  return new Response(method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers: out,
  });
}

export default {
  async fetch(req: Request): Promise<Response> {
    try {
      return await main(req);
    } catch {
      return reply(500, 'proxy internal error');
    }
  },
};
