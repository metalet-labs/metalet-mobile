import { Buffer } from 'buffer';

export const EXTERNAL_SIGNER_PROTOCOL_VERSION = 1;
export const EXTERNAL_SIGNER_SCHEME = 'metalet://sign';

type RequestFields = {
  v: 1;
  requestId: string;
  app?: 'oac' | 'idbots' | 'idbots-mobile';
  summary?: string;
  callback?: string;
};

export type ExternalSignRequest = RequestFields &
  (
    | { action: 'signMessage'; chain: 'mvc' | 'btc'; message: string }
    | { action: 'signPsbt'; chain: 'btc'; payload: string }
    | { action: 'signMvcTx'; chain: 'mvc'; payload: string }
  );

export type ExternalSignAction = ExternalSignRequest['action'];

export interface ExternalSignMessageResponse {
  v: 1;
  requestId: string;
  action: 'signMessage';
  ownerGlobalMetaId: string;
  ownerPublicKey: string;
  mvcAddress: string;
  signedMessage: string;
  signature: string;
  algorithm: 'ecdsa-secp256k1-bitcoin-message';
}

export interface ExternalSignTxResponse {
  v: 1;
  requestId: string;
  action: 'signPsbt' | 'signMvcTx';
  signedPayload: string;
  signerPublicKey: string;
}

export function isExternalSignUri(raw: string): boolean {
  return (
    typeof raw === 'string' &&
    (raw === EXTERNAL_SIGNER_SCHEME || raw.startsWith(`${EXTERNAL_SIGNER_SCHEME}?`))
  );
}

// Match URLSearchParams form encoding without accepting replacement characters for invalid UTF-8.
function readQuery(query: string): Map<string, string> | null {
  const params = new Map<string, string>();
  try {
    for (const pair of query.replace(/\+/g, ' ').split('&')) {
      if (!pair) continue;
      const separator = pair.indexOf('=');
      const key = decodeURIComponent(separator < 0 ? pair : pair.slice(0, separator));
      if (params.has(key)) return null;
      params.set(key, separator < 0 ? '' : decodeURIComponent(pair.slice(separator + 1)));
    }
  } catch {
    return null;
  }
  return params;
}

function callbackKind(callback: string): 'http' | 'deepLink' | null {
  if (typeof callback !== 'string' || /[\\\s\x00-\x1f\x7f]/.test(callback)) return null;
  // Match the entire authority so credentials, escaped hosts and loopback lookalikes can't pass.
  const match = /^([a-z][a-z\d+.-]*):\/\/([a-z\d.-]+)(?::(\d{1,5}))?(?=[/?#]|$)/i.exec(callback);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  const host = match[2].toLowerCase();
  const port = match[3];
  if (port && (Number(port) === 0 || Number(port) > 65535)) return null;
  if (host.split('.').some((label) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) {
    return null;
  }
  if (scheme === 'https') return 'http';
  if (scheme === 'http' && (host === '127.0.0.1' || host === 'localhost')) return 'http';
  if (!['oac', 'idbots', 'idbots-mobile'].includes(scheme)) return null;

  const base = callback.split('#', 1)[0];
  const query = base.indexOf('?');
  if (query >= 0) {
    const params = readQuery(base.slice(query + 1));
    if (!params || params.has('response')) return null;
  }
  return 'deepLink';
}

export function isHttpCallback(callback: string): boolean {
  return callbackKind(callback) === 'http';
}

export function parseExternalSignUri(
  raw: string,
): { ok: true; request: ExternalSignRequest } | { ok: false; error: string } {
  if (!isExternalSignUri(raw) || raw.includes('#')) {
    return { ok: false, error: 'Invalid external signing URI.' };
  }
  const params = readQuery(raw.slice(EXTERNAL_SIGNER_SCHEME.length + 1));
  if (!params) return { ok: false, error: 'Malformed or duplicate signing parameters.' };
  if (params.get('v') !== String(EXTERNAL_SIGNER_PROTOCOL_VERSION)) {
    return { ok: false, error: 'Unsupported signing protocol version.' };
  }
  const action = params.get('action');
  const requestId = params.get('requestId');
  // The IDBots desktop client sends "IDBots" and may use uppercase chain names.
  const chain = params.get('chain')?.toLowerCase();
  const app = params.get('app')?.toLowerCase();
  const summary = params.get('summary');
  const callback = params.get('callback');
  if (!requestId?.trim()) return { ok: false, error: 'Missing signing request ID.' };
  if (chain !== 'mvc' && chain !== 'btc') return { ok: false, error: 'Unsupported chain.' };
  const common: RequestFields = { v: EXTERNAL_SIGNER_PROTOCOL_VERSION, requestId };
  if (app !== undefined) {
    if (app !== 'oac' && app !== 'idbots' && app !== 'idbots-mobile') {
      return { ok: false, error: 'Unsupported requesting app.' };
    }
    common.app = app;
  }
  if (summary !== undefined) {
    if (!summary.trim()) return { ok: false, error: 'Empty signing summary.' };
    common.summary = summary;
  }
  if (callback !== undefined) {
    if (!callbackKind(callback)) return { ok: false, error: 'Invalid signing callback URL.' };
    common.callback = callback;
  }
  if (action === 'signMessage') {
    const message = params.get('message');
    if (!message?.trim()) return { ok: false, error: 'Missing message to sign.' };
    return { ok: true, request: { ...common, action, chain, message } };
  }
  if (action !== 'signPsbt' && action !== 'signMvcTx') {
    return { ok: false, error: 'Unsupported signing action.' };
  }
  const payload = params.get('payload');
  if (!payload?.trim()) return { ok: false, error: 'Missing transaction payload.' };
  if (action === 'signPsbt' && chain === 'btc') {
    return { ok: true, request: { ...common, action, chain, payload } };
  }
  if (action === 'signMvcTx' && chain === 'mvc') {
    return { ok: true, request: { ...common, action, chain, payload } };
  }
  return { ok: false, error: 'Signing action does not match the chain.' };
}

/** HTTP(S) responses use POST. Only approved app links receive a response in the query. */
export function buildExternalSignCallbackUrl(
  callback: string,
  response: ExternalSignMessageResponse | ExternalSignTxResponse,
): string | null {
  if (callbackKind(callback) !== 'deepLink') return null;
  const encoded = Buffer.from(JSON.stringify(response), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const fragment = callback.indexOf('#');
  const base = fragment < 0 ? callback : callback.slice(0, fragment);
  const suffix = fragment < 0 ? '' : callback.slice(fragment);
  const query = base.indexOf('?');
  const separator = query < 0 ? '?' : query === base.length - 1 || base.endsWith('&') ? '' : '&';
  return `${base}${separator}response=${encoded}${suffix}`;
}
