import { describe, expect, it } from 'vitest';
import {
  attachClientContext,
  clientFacts,
  isOfExtension,
  routeFamily,
  sanitizeBreadcrumb,
  sanitizeEvent,
  scrubText,
  signOperation,
  stripUrl,
  translatedBy,
  webviewKind,
} from './sentry';

// These are the guards that stop a signer uploading its users' credentials to a
// third party. In this app the URL IS the credential: a consent redirect carries
// ?access_token=<posts as the user for a week>, and a sign request carries the
// whole operation base64'd in its path.

describe('stripUrl', () => {
  it('drops the query, where the token lives', () => {
    expect(
      stripUrl('https://app.example/cb?access_token=SECRET&username=alice'),
    ).toBe('https://app.example/cb');
  });

  it('drops the fragment too', () => {
    expect(stripUrl('https://signer.example/login#access_token=SECRET')).toBe(
      'https://signer.example/login',
    );
  });

  it('keeps a bare path usable for debugging', () => {
    expect(stripUrl('/oauth2/authorize?client_id=theapp')).toBe(
      '/oauth2/authorize',
    );
  });

  it('never throws on a non-URL', () => {
    expect(stripUrl('not a url at all')).toBe('not a url at all');
    expect(stripUrl('')).toBe('');
  });
});

describe('scrubText', () => {
  it('redacts a WIF private key', () => {
    const wif = '5KT3LKgkovUYzQVSX3WpEGZ4rdazyotpi6piwvdFMxx9eiv8gRL';
    const out = scrubText(`failed to parse ${wif} for alice`);
    expect(out).not.toContain(wif);
    expect(out).toContain('[redacted]');
  });

  it('redacts a Hive public key', () => {
    const pub = 'STM4tb8Quiasc1qFoxqAkA72zug5bTUbZxAFBzDV43LXoBBRZdXkS';
    expect(scrubText(`signer ${pub}`)).not.toContain(pub);
  });

  it('drops the whole query of a URL, since that is where credentials live', () => {
    const out = scrubText(
      'GET /cb?access_token=eyJhbGciOi.abc&code=XYZ123&username=alice',
    );
    expect(out).not.toContain('eyJhbGciOi.abc');
    expect(out).not.toContain('XYZ123');
    // The path stays, so the report still says which endpoint failed.
    expect(out).toContain('/cb');
    expect(out).not.toContain('?');
  });

  it('redacts a named credential in free text, keeping the name readable', () => {
    // Not a URL, so the parameter-level redaction is what applies here.
    const out = scrubText('request failed: access_token=eyJhbGciOi.abc');
    expect(out).not.toContain('eyJhbGciOi.abc');
    expect(out).toContain('access_token=[redacted]');
  });

  it('redacts a passcode and a password', () => {
    const out = scrubText('passcode: hunter2 password=letmein');
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('letmein');
  });

  it('redacts an encoded operation payload from a sign path', () => {
    const out = scrubText('navigated to /sign/op/eyJ0byI6ImF0dGFja2VyIn0');
    expect(out).not.toContain('eyJ0byI6ImF0dGFja2VyIn0');
    expect(out).toContain('[redacted]');
  });

  it('leaves ordinary text alone', () => {
    expect(scrubText('TypeError: cannot read property of undefined')).toBe(
      'TypeError: cannot read property of undefined',
    );
  });
});

describe('sanitizeEvent', () => {
  it('strips the request URL, query_string and referrer', () => {
    const out = sanitizeEvent({
      request: {
        url: 'https://signer.example/oauth2/authorize?access_token=SECRET',
        query_string: 'access_token=SECRET',
        headers: { Referer: 'https://app.example/start?code=ABC' },
      },
    } as never);
    expect(out.request?.url).toBe('https://signer.example/oauth2/authorize');
    expect(out.request?.query_string).toBeUndefined();
    expect((out.request?.headers as Record<string, string>).Referer).toBe(
      'https://app.example/start',
    );
    expect(JSON.stringify(out)).not.toContain('SECRET');
    expect(JSON.stringify(out)).not.toContain('ABC');
  });

  it('scrubs secrets nested anywhere in the event', () => {
    const wif = '5KT3LKgkovUYzQVSX3WpEGZ4rdazyotpi6piwvdFMxx9eiv8gRL';
    const out = sanitizeEvent({
      exception: {
        values: [{ type: 'Error', value: `bad key ${wif}` }],
      },
      extra: { deep: { deeper: [`access_token=SECRET`] } },
    } as never);
    const json = JSON.stringify(out);
    expect(json).not.toContain(wif);
    expect(json).not.toContain('SECRET');
  });

  it('survives a cyclic event instead of throwing (a throw drops the event)', () => {
    const cyclic: Record<string, unknown> = { extra: {} };
    (cyclic.extra as Record<string, unknown>).self = cyclic;
    expect(() => sanitizeEvent(cyclic as never)).not.toThrow();
  });
});

describe('isOfExtension', () => {
  const rejected = (thrown: unknown) =>
    ({
      exception: { values: [{ type: 'UnhandledRejection' }] },
      extra: { __serialized__: thrown },
    }) as never;

  it('knows a wallet that rejects in our page with an object of its own', () => {
    const message = 'The provider is disconnected from all chains.';
    expect(isOfExtension(rejected({ code: 4900, message }))).toBe(true);
    expect(isOfExtension(rejected({ code: 4900, message, data: {} }))).toBe(
      true,
    );
  });

  it('leaves everything else', () => {
    expect(isOfExtension(rejected({ message: 'no code' }))).toBe(false);
    expect(isOfExtension(rejected({ code: 1 }))).toBe(false);
    expect(isOfExtension(rejected('text'))).toBe(false);
    expect(isOfExtension(rejected(null))).toBe(false);
    expect(
      isOfExtension({
        exception: { values: [{ type: 'TypeError', value: 'code' }] },
      } as never),
    ).toBe(false);
  });
});

describe('sanitizeBreadcrumb', () => {
  it('drops console and user-input breadcrumbs entirely', () => {
    expect(sanitizeBreadcrumb({ category: 'console' } as never)).toBeNull();
    expect(sanitizeBreadcrumb({ category: 'ui.input' } as never)).toBeNull();
  });

  it('strips URLs from navigation and fetch breadcrumbs', () => {
    const out = sanitizeBreadcrumb({
      category: 'navigation',
      data: {
        from: '/login?redirect=/profile',
        to: '/oauth2/authorize?access_token=SECRET',
      },
    } as never);
    expect(out?.data?.from).toBe('/login');
    expect(out?.data?.to).toBe('/oauth2/authorize');
    expect(JSON.stringify(out)).not.toContain('SECRET');
  });

  it('strips the url field of an http breadcrumb', () => {
    const out = sanitizeBreadcrumb({
      category: 'fetch',
      data: { url: 'https://api.example/x?token=SECRET' },
    } as never);
    expect(out?.data?.url).toBe('https://api.example/x');
  });
});

describe('credentials identified by their FIELD NAME, not their shape', () => {
  it('redacts a structured throw that Sentry serialises into extra', () => {
    // Sentry turns a non-Error throw into extra.__serialized__, so
    // `throw { password: 'hunter2' }` arrives as a plain field whose VALUE
    // matches no credential pattern. Checking values alone let it straight
    // through.
    const out = sanitizeEvent({
      extra: {
        __serialized__: {
          password: 'hunter2',
          passcode: 'letmein',
          access_token: 'TOKENVALUE',
          wif: '5KsomethingShort',
        },
      },
    } as never);
    const json = JSON.stringify(out);
    for (const secret of [
      'hunter2',
      'letmein',
      'TOKENVALUE',
      '5KsomethingShort',
    ]) {
      expect(json, `leaked ${secret}`).not.toContain(secret);
    }
  });

  it('redacts a sensitive field at any depth and inside arrays', () => {
    const out = sanitizeEvent({
      contexts: { a: { b: [{ keys: { posting: 'WIFVALUE' } }] } },
    } as never);
    expect(JSON.stringify(out)).not.toContain('WIFVALUE');
  });

  it('keeps non-sensitive fields so a report is still useful', () => {
    const out = sanitizeEvent({
      extra: { username: 'alice', operation: 'transfer' },
    } as never);
    const json = JSON.stringify(out);
    expect(json).toContain('alice');
    expect(json).toContain('transfer');
  });
});

describe('URLs are stripped wherever they appear, not just known fields', () => {
  it('strips a stack frame filename and abs_path', () => {
    // A frame filename is the page URL, so for this app it carries the payload.
    const url = 'https://signer.example/verifymessage?payload=SIGNEDPAYLOAD';
    const out = sanitizeEvent({
      exception: {
        values: [
          {
            type: 'Error',
            stacktrace: { frames: [{ filename: url, abs_path: url }] },
          },
        ],
      },
    } as never);
    const json = JSON.stringify(out);
    expect(json).not.toContain('SIGNEDPAYLOAD');
    expect(json).toContain('https://signer.example/verifymessage');
  });

  it('strips culprit and any other URL-bearing string', () => {
    const out = sanitizeEvent({
      culprit: '/verifymessage?payload=SIGNEDPAYLOAD',
      message: 'failed at https://signer.example/cb?access_token=SECRET',
    } as never);
    const json = JSON.stringify(out);
    expect(json).not.toContain('SIGNEDPAYLOAD');
    expect(json).not.toContain('SECRET');
    expect(json).toContain('/verifymessage');
  });
});

describe('environmentFor', () => {
  it('separates production, staging, testnet and development', async () => {
    const { environmentFor } = await import('./sentry');
    expect(environmentFor('hivesigner.com')).toBe('production');
    expect(environmentFor('www.hivesigner.com')).toBe('production');
    expect(environmentFor('staging.hivesigner.com')).toBe('staging');
    expect(environmentFor('testnet.hivesigner.com')).toBe('testnet');
    expect(environmentFor('localhost')).toBe('development');
    expect(environmentFor('127.0.0.1')).toBe('development');
    expect(environmentFor('evil.example')).toBe('other');
  });
});

describe('redactSecrets', () => {
  it('keeps the link and blanks only credential-shaped values', async () => {
    const { redactSecrets } = await import('./sentry');
    const out = redactSecrets(
      '/login?client_id=ecency.app&code=abc.def&redirect_uri=https://ecency.com/auth',
    );
    expect(out).toContain('/login?client_id=ecency.app');
    expect(out).toContain('code=[redacted]');
    expect(out).toContain('redirect_uri=https://ecency.com/auth');
  });
});

describe('redactSecrets, the report path', () => {
  it('redacts every name in the shared vocabulary, in query and text forms', async () => {
    const { redactSecrets } = await import('./sentry');
    const out = redactSecrets(
      '/x?mnemonic=word1%20word2&seed=abc&private_key=pk1&id_token=idt&authorization=Bearer%20tok&signature=sig1&keep=this',
    );
    for (const name of [
      'mnemonic',
      'seed',
      'private_key',
      'id_token',
      'authorization',
      'signature',
    ]) {
      expect(out, name).toContain(`${name}=[redacted]`);
    }
    for (const v of ['word1', 'abc', 'pk1', 'idt', 'Bearer', 'sig1'])
      expect(out).not.toContain(v);
    expect(out).toContain('keep=this');
    expect(
      redactSecrets(
        'note: authorization: Bearer abc.def and private_key: 5K...x',
      ),
    ).not.toMatch(/abc\.def|5K\.\.\.x/);
  });

  it('sees through percent-encoded names, separators and a nested link', async () => {
    const { redactSecrets } = await import('./sentry');
    expect(redactSecrets('/login?access%5Ftoken=SECRET1&x=1')).toBe(
      '/login?access%5Ftoken=[redacted]&x=1',
    );
    const nested =
      '/login?redirect_uri=' +
      encodeURIComponent('https://app.example/cb?access_token=SECRET2&ok=1');
    const out = redactSecrets(nested);
    expect(out).not.toContain('SECRET2');
    expect(decodeURIComponent(out.split('redirect_uri=')[1])).toBe(
      'https://app.example/cb?access_token=[redacted]&ok=1',
    );
    expect(redactSecrets('a=1&Code=SECRET3&b=2')).toBe(
      'a=1&Code=[redacted]&b=2',
    );
  });

  it('keeps an ordinary link intact', async () => {
    const { redactSecrets } = await import('./sentry');
    const link = '/sign/transfer?to=bob&amount=1%20HIVE&memo=hi%20there&nb';
    expect(redactSecrets(link)).toBe(
      '/sign/transfer?to=bob&amount=1%20HIVE&memo=[redacted]&nb',
    );
  });
});

describe('coarse client context on every event', () => {
  // The cutover-day crashes carried no route, browser or OS, because the
  // HttpContext integration (which would also send the full URL) is off.
  const CHROME =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Mobile Safari/537.36';

  it('names the route family, never the path', () => {
    expect(routeFamily('/')).toBe('home');
    expect(routeFamily('/oauth2/authorize')).toBe('oauth2');
    expect(routeFamily('/sign/vote')).toBe('sign');
    expect(routeFamily('/authorize/ecency.app')).toBe('authorize');
    expect(routeFamily('/Login-Request/ecency.app')).toBe('login-request');
    expect(
      routeFamily('/hs/5KT3LKgkovUYzQVSX3WpEGZ4rdazyotpi6piwvdFMxx9eiv8gRL'),
    ).toBe('other');
  });

  it('names a known sign operation and calls everything else unknown', () => {
    expect(signOperation('/sign/vote')).toBe('vote');
    expect(signOperation('/sign/update_proposal_votes')).toBe(
      'update_proposal_votes',
    );
    expect(signOperation('/sign/drop%20table')).toBe('unknown');
    // Legacy spellings the parser accepts get the table's name, not "unknown".
    expect(signOperation('/sign/transferToVesting')).toBe(
      'transfer_to_vesting',
    );
    expect(signOperation('/sign/transfer-to-vesting')).toBe(
      'transfer_to_vesting',
    );
    // Inherited object properties are not operations.
    for (const bad of [
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
    ])
      expect(signOperation(`/sign/${bad}`), bad).toBe('unknown');
    // The encoded forms name the form, never the payload.
    expect(signOperation('/sign/op/eyJ0eXBlIjoidm90ZSJ9')).toBe('op');
    expect(signOperation('/sign/ops/abc')).toBe('ops');
    expect(signOperation('/sign/tx/abc')).toBe('tx');
    // A malformed escape must not throw out of beforeSend.
    expect(signOperation('/sign/%E0%A4%A')).toBe('unknown');
    expect(signOperation('/sign')).toBeUndefined();
    expect(signOperation('/accounts')).toBeUndefined();
  });

  it('spots a machine-translated document', () => {
    document.documentElement.className = '';
    document.body.innerHTML = '';
    expect(translatedBy(document)).toBe('no');
    document.documentElement.classList.add('translated-ltr');
    expect(translatedBy(document)).toBe('chrome');
    document.documentElement.className = '';
    document.body.innerHTML = '<font _msttexthash="1">x</font>';
    expect(translatedBy(document)).toBe('edge');
    document.body.innerHTML = '<font class="goog-text-highlight">x</font>';
    expect(translatedBy(document)).toBe('widget');
    document.body.innerHTML = '';
  });

  it('classifies embedded web views', () => {
    expect(webviewKind(CHROME)).toBe('no');
    expect(webviewKind(CHROME.replace('Chrome/128.0', 'wv Chrome/128.0'))).toBe(
      'android',
    );
    expect(
      webviewKind(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
      ),
    ).toBe('ios');
    expect(
      webviewKind(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('no');
    expect(webviewKind(`${CHROME} [FBAN/FB4A;FBAV/400]`)).toBe('app');
  });

  it('adds only bounded tags and the user agent, never the URL', () => {
    const out = attachClientContext({ tags: { boundary: 'route' } } as never, {
      pathname: '/sign/vote',
      userAgent: CHROME,
      translated: 'chrome',
      lang: 'es<script>',
    });
    expect(out.tags).toEqual({
      boundary: 'route',
      route: 'sign',
      sign_op: 'vote',
      translated: 'chrome',
      webview: 'no',
      page_lang: 'esscript',
    });
    expect(out.request).toEqual({ headers: { 'User-Agent': CHROME } });
    expect(JSON.stringify(out)).not.toContain('/sign/vote');
  });

  it('reads the live page without throwing and never carries the query', () => {
    window.history.replaceState({}, '', '/oauth2/authorize?access_token=S');
    document.documentElement.classList.add('translated-rtl');
    document.documentElement.lang = 'ar';
    const facts = clientFacts();
    expect(facts.pathname).toBe('/oauth2/authorize');
    expect(facts.translated).toBe('chrome');
    expect(facts.lang).toBe('ar');
    expect(facts.userAgent).toBe(navigator.userAgent);
    const out = attachClientContext({} as never, facts);
    expect(out.tags).toMatchObject({
      route: 'oauth2',
      translated: 'chrome',
      page_lang: 'ar',
    });
    expect(JSON.stringify(out)).not.toContain('access_token');
    document.documentElement.className = '';
    document.documentElement.lang = '';
    window.history.replaceState({}, '', '/');
  });

  it('keeps an existing request URL out even if the SDK set one', () => {
    const out = attachClientContext(
      { request: { url: 'https://hivesigner.com/x?access_token=S' } } as never,
      { pathname: '/', userAgent: CHROME, translated: 'no', lang: '' },
    );
    expect(out.request?.url).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('access_token');
    expect(out.tags?.page_lang).toBeUndefined();
  });
});
