import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import ts from 'typescript';
import { resolve } from 'node:path';

const file = resolve('netlify/edge-functions/resolve-google-tag-gateway.ts');
const mod = new Module(file);
mod.paths = createRequire(import.meta.url).resolve.paths(file);
mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true }
}).outputText, file);
const { default: handler, config } = mod.exports;
const ctx = { geo: { country: { code: 'US' }, subdivision: { code: 'CA' }, city: 'San Diego', latitude: 32.7, longitude: -117.1 }, ip: '203.0.113.25' };

test('Google tag gateway uses an isolated path and trusted location headers', async () => {
  assert.equal(config.path, '/resolve-gtg-2026/*');
  const originalFetch = global.fetch;
  let forwarded;
  global.fetch = async (url, options) => {
    forwarded = { url, options };
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain', 'Set-Cookie': 'abc=123' } });
  };
  try {
    const input = new Request('https://resolve-us.com/resolve-gtg-2026/?validate_geo=healthy', {
      headers: { 'x-forwarded-country': 'FR', cookie: 'visitor-session=secret', authorization: 'Bearer secret' }
    });
    const output = await handler(input, ctx);
    assert.equal(await output.text(), 'ok');
    assert.equal(forwarded.url, 'https://g-k82jb039dq.fps.goog/resolve-gtg-2026/?validate_geo=healthy');
    assert.equal(forwarded.options.headers.get('X-Forwarded-Country'), 'US');
    assert.equal(forwarded.options.headers.get('X-Forwarded-Region'), 'CA');
    assert.equal(forwarded.options.headers.get('X-Forwarded-CountryRegion'), 'US-CA');
    assert.equal(forwarded.options.headers.get('X-Forwarded-For'), '203.0.113.25');
    assert.equal(forwarded.options.headers.get('X-Gtg-Tag-Id'), null); // Tag ID is already in the Google host
    assert.equal(forwarded.options.headers.get('cookie'), 'visitor-session=secret');
    assert.equal(forwarded.options.headers.get('authorization'), null);
    assert.equal(output.headers.get('set-cookie'), 'abc=123');
    assert.equal((await handler(new Request('https://resolve-us.com/resolve-gtg-2026/healthy', { method: 'PUT' }), ctx)).status, 405);
    assert.equal((await handler(new Request('https://resolve-us.com/different-path'), ctx)).status, 404);
  } finally { global.fetch = originalFetch; }
});

test('upstream failure is contained to gateway path', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error('upstream failed'); };
  try {
    const result = await handler(new Request('https://resolve-us.com/resolve-gtg-2026/healthy'), ctx);
    assert.equal(result.status, 502);
    assert.match(await result.text(), /unavailable/i);
  } finally { global.fetch = originalFetch; }
});

test('consented Google tag uses first-party gateway with a standard-script fallback', () => {
  const source = fs.readFileSync('src/components/CookieConsent.tsx', 'utf8');
  assert.match(source, /src="\/resolve-gtg-2026\/"/);
  assert.match(source, /setUseStandardTagFallback\(true\)/);
  assert.match(source, /useStandardTagFallback &&/);
  assert.match(source, /googletagmanager\.com\/gtag\/js/);
  assert.match(source, /enableGoogleTag && !useStandardTagFallback/);
  assert.match(source, /setEnableGoogleTag\(false\)/);
});

test('gateway rejects incorrect script content type so the loader can fall back', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response('unexpected response', {
    status: 200, headers: { 'Content-Type': 'text/plain' }
  });
  try {
    const result = await handler(new Request('https://resolve-us.com/resolve-gtg-2026/'), ctx);
    assert.equal(result.status, 502);
  } finally { global.fetch = originalFetch; }
});

test('website configures the shared Google tag once without the retired Ads tag', () => {
  const source = fs.readFileSync('src/components/CookieConsent.tsx', 'utf8');
  assert.doesNotMatch(source, /AW-18376694937/);
  assert.match(source, /AW-16666903768/);
  assert.equal((source.match(/window\.gtag\("config",/g) || []).length, 1);
  assert.match(source, /window\.gtag\("config", GA4_ID\)/);
  assert.match(source, /ad_storage: choice\.advertising \? "granted" : "denied"/);
});
