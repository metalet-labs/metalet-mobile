import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXTERNAL_SIGNER_PROTOCOL_VERSION,
  EXTERNAL_SIGNER_SCHEME,
  buildExternalSignCallbackUrl,
  isExternalSignUri,
  isHttpCallback,
  parseExternalSignUri,
} from '../src/lib/externalSignerProtocol.ts';

const message = '  绑定设备 🗝️\r\nA+B & C=#%2B\n ';
const response = {
  v: 1,
  action: 'signMessage',
  requestId: '123',
  ownerGlobalMetaId: 'owner',
  ownerPublicKey: 'public-key',
  mvcAddress: 'address',
  signedMessage: message,
  signature: 'a+/=',
  algorithm: 'ecdsa-secp256k1-bitcoin-message',
};

function uri(fields = {}) {
  const params = new URLSearchParams({
    v: '1',
    action: 'signMessage',
    requestId: '123',
    chain: 'mvc',
    message,
    ...fields,
  });
  return `metalet://sign?${params}`;
}

function assertInvalid(raw) {
  const result = parseExternalSignUri(raw);
  assert.equal(result.ok, false, raw);
  assert.ok(result.error);
}

test('recognizes only the exact signing endpoint', () => {
  assert.equal(EXTERNAL_SIGNER_PROTOCOL_VERSION, 1);
  assert.equal(EXTERNAL_SIGNER_SCHEME, 'metalet://sign');
  assert.equal(isExternalSignUri(uri()), true);
  for (const endpoint of [
    'https://sign',
    'metalet://signer',
    'metalet://sign.evil',
    'metalet://sign/path',
  ]) {
    const raw = uri().replace('metalet://sign', endpoint);
    assert.equal(isExternalSignUri(raw), false);
    assertInvalid(raw);
  }
});

test('reads OAC form encoding and preserves all message whitespace, Unicode and literal +', () => {
  const raw =
    'metalet://sign?v=1&action=signMessage&requestId=123&app=oac&chain=mvc&message=metabot-owner-binding%3Aidq1device&summary=Bind+device';
  assert.deepEqual(parseExternalSignUri(raw), {
    ok: true,
    request: {
      v: 1,
      action: 'signMessage',
      requestId: '123',
      app: 'oac',
      chain: 'mvc',
      message: 'metabot-owner-binding:idq1device',
      summary: 'Bind device',
    },
  });
  assert.deepEqual(parseExternalSignUri(uri({ chain: 'btc' })), {
    ok: true,
    request: { v: 1, action: 'signMessage', requestId: '123', chain: 'btc', message },
  });
});

test('normalizes IDBots app and chain names without changing the signed transfer intent', () => {
  for (const chain of ['MVC', 'BTC']) {
    const intent = JSON.stringify({
      type: 'wallet_transfer',
      chain,
      toAddress: 'aBcD',
      amountSats: 100,
    });
    const raw = uri({ app: 'IDBots', chain, message: intent });
    assert.deepEqual(parseExternalSignUri(raw), {
      ok: true,
      request: {
        v: 1,
        action: 'signMessage',
        requestId: '123',
        app: 'idbots',
        chain: chain.toLowerCase(),
        message: intent,
      },
    });
  }
});

test('checks version, required fields, optional fields and encoding before signing', () => {
  for (const key of ['v', 'action', 'requestId', 'chain', 'message']) {
    const raw = new URL(uri());
    raw.searchParams.delete(key);
    assertInvalid(raw.href);
  }
  for (const fields of [
    { v: '01' },
    { v: '2' },
    { action: 'sign' },
    { requestId: ' ' },
    { chain: 'eth' },
    { message: '\n\t' },
    { app: 'unknown' },
    { summary: ' ' },
    { callback: '' },
  ])
    assertInvalid(uri(fields));
  for (const suffix of ['#fragment', '%', '%AB', '&%6dessage=other', '&v=1', '&extra=1&extra=2']) {
    assertInvalid(uri() + suffix);
  }
});

test('accepts only the matching transaction chain and a nonempty payload', () => {
  for (const [action, chain, app, payload] of [
    ['signPsbt', 'btc', 'idbots', 'cHNidP8BAF8-'],
    ['signMvcTx', 'mvc', 'idbots-mobile', '01000000'],
  ]) {
    const base = `metalet://sign?v=1&requestId=123&action=${action}&app=${app}&chain=${chain}`;
    assert.deepEqual(parseExternalSignUri(`${base}&payload=${payload}`), {
      ok: true,
      request: { v: 1, requestId: '123', action, app, chain, payload },
    });
    assertInvalid(base);
    assertInvalid(`${base}&payload=+`);
    assertInvalid(uri({ action, chain: chain === 'btc' ? 'mvc' : 'btc', payload }));
  }
});

test('HTTP callbacks are limited to HTTPS and exact local hosts, and never carry a response URL', () => {
  for (const callback of [
    'https://app.example/cb?q=1',
    'http://127.0.0.1:9021/cb',
    'http://localhost',
  ]) {
    assert.equal(parseExternalSignUri(uri({ callback })).request.callback, callback);
    assert.equal(isHttpCallback(callback), true);
    assert.equal(buildExternalSignCallbackUrl(callback, response), null);
  }
});

test('rejects arbitrary schemes, confused authorities and prefilled response parameters', () => {
  for (const callback of [
    'data:text/plain,x',
    'javascript:alert(1)',
    'file:///tmp/x',
    'evil://return',
    'http://evil.test',
    'http://localhost.evil.test',
    'http://127.0.0.1.evil.test',
    'http://localhost@evil.test',
    'http://localhost:80\\@evil.test',
    'http://localhost%2fevil.test',
    'http://127.0.0.1:65536',
    'https://',
    'https://foo@bar',
    'https://a.test/\nb',
    'idbots://cb?%72esponse=bad',
    'idbots-malicious://cb',
    'oac://user@cb',
  ]) {
    assertInvalid(uri({ callback }));
    assert.equal(isHttpCallback(callback), false);
    assert.equal(buildExternalSignCallbackUrl(callback, response), null);
  }
});

test('deep links round-trip the UTF-8 response as unpadded base64url before the fragment', () => {
  for (const callback of [
    'idbots://cb',
    'oac://cb?state=a%26b#done',
    'idbots-mobile://cb?next=?',
  ]) {
    assert.equal(parseExternalSignUri(uri({ callback })).request.callback, callback);
    assert.equal(isHttpCallback(callback), false);
    const original = new URL(callback);
    const url = new URL(buildExternalSignCallbackUrl(callback, response));
    assert.equal(url.hash, original.hash);
    for (const [key, value] of original.searchParams)
      assert.equal(url.searchParams.get(key), value);
    const encoded = url.searchParams.get('response');
    assert.match(encoded, /^[\w-]+$/);
    assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')), response);
  }
});
