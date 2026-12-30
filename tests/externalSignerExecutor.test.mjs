import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import * as protocol from '../src/lib/externalSignerProtocol.ts';

const require = createRequire(import.meta.url);
// Use the mobile build so its bundled Buffer stays distinct from Node's.
const contract = require('meta-contract/dist/metaContract.browser.min.js');
const { mvc, BN } = contract;
const { BtcWallet, MvcWallet, CoinType, AddressType } = require('@metalet/utxo-wallet-service');
const { networks, Psbt, Transaction } = require('bitcoinjs-lib');

// Run the app's actual wallet SDK and transaction signers without loading React Native or storage.
function load(file, imports) {
  const source = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, (name) => imports[name] ?? require(name));
  return exports;
}

// Public BIP39 test vector, deliberately using a non-default, two-digit account index.
const mnemonic =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const account = { network: 'mainnet', mnemonic, addressIndex: 10 };
const mvcWallet = new MvcWallet({
  ...account,
  coinType: CoinType.MVC,
  addressType: AddressType.LegacyMvc,
});
const network = { getNetwork: () => 'mainnet', getBtcNetwork: () => networks.bitcoin };

function fixture({ addressType = AddressType.NativeSegwit, observer = false, openURL } = {}) {
  const btc = new BtcWallet({ ...account, coinType: CoinType.BTC, addressType });
  const wallet = {
    getCurrentWallet: (chain) => (chain === 'mvc' ? mvcWallet : btc),
    getActiveWalletOnlyAccount: async () => ({ mnemonic }),
  };
  const shared = {
    '@/lib/network': network,
    '@/lib/wallet': wallet,
    './wallet': wallet,
    'meta-contract': contract,
  };
  const executor = load('lib/externalSignerExecutor.ts', {
    ...shared,
    'react-native': { Linking: { openURL } },
    '@/utils/WalletUtils': { isObserverWalletMode: async () => observer },
    './externalSignerProtocol': protocol,
    './network': network,
    './crypto': load('lib/crypto.ts', {
      ...shared,
      './metadata': {},
      '@/queries/utxos': {},
      '@/lib/config': {},
      '@/queries/transaction': {},
    }),
    '@/webs/actions/lib/authorize/btc/sign-psbt': load(
      'webs/actions/lib/authorize/btc/sign-psbt.ts',
      shared,
    ),
  });
  return { ...executor, btc };
}

const base = {
  v: 1,
  requestId: 'test',
  chain: 'mvc',
  action: 'signMessage',
  message: '  hello + 世界\n',
};

test('message envelope identifies the actual signing key on both chains', async () => {
  const { btc, executeExternalSignRequest } = fixture();
  for (const [chain, wallet] of [
    ['mvc', mvcWallet],
    ['btc', btc],
  ]) {
    const response = await executeExternalSignRequest({ ...base, chain });
    assert.equal(response.signedMessage, base.message);
    assert.equal(response.ownerPublicKey, wallet.getPublicKey().toString('hex'));
    assert.equal(Buffer.from(response.signature, 'base64').length, 65);
    assert.equal(
      new mvc.Message(base.message).verify(response.mvcAddress, response.signature),
      true,
    );
    if (chain === 'mvc') {
      assert.equal(response.ownerGlobalMetaId, 'idq1sdjrtenl3juqsxsm54cfy05ujwlt43mkdjgyg6');
      assert.equal(response.mvcAddress, wallet.getAddress());
    }
  }
  await assert.rejects(fixture({ observer: true }).executeExternalSignRequest(base));
});

test('signMvcTx signs only the specified P2PKH input on the active account', async () => {
  const { executeExternalSignRequest, previewExternalTransaction } = fixture();
  const scriptHex = mvcWallet.getPayment().output.toString('hex');
  const txHex = new mvc.Transaction()
    .from({ txId: '11'.repeat(32), outputIndex: 0, script: scriptHex, satoshis: 5000 })
    .to(mvcWallet.getAddress(), 4800)
    .toString();
  const transaction = { txHex, scriptHex, inputIndex: 0, satoshis: 5000 };
  const request = (value, encoding = 'base64url') => ({
    v: 1,
    requestId: 'test',
    action: 'signMvcTx',
    chain: 'mvc',
    payload: Buffer.from(JSON.stringify(value)).toString(encoding),
  });
  for (const input of [request(transaction), request({ transaction }, 'hex')]) {
    const preview = previewExternalTransaction(input);
    assert.equal(preview.inputTotal - preview.outputs[0].value, 200);
    const response = await executeExternalSignRequest(input);
    const signed = new mvc.Transaction(response.signedPayload);
    const [sig, key] = signed.inputs[0].script.chunks;
    assert.equal(key.buf.toString('hex'), response.signerPublicKey);
    assert.equal(
      mvc.Transaction.Sighash.verify(
        signed,
        mvc.crypto.Signature.fromTxFormat(sig.buf),
        mvc.PublicKey.fromBuffer(key.buf),
        0,
        new mvc.Script(scriptHex),
        new BN(5000),
      ),
      true,
    );
  }
  for (const change of [{ path: '0/0' }, { scriptHex: '00' }, { sigtype: 2 }, { inputIndex: 3 }]) {
    await assert.rejects(executeExternalSignRequest(request({ ...transaction, ...change })));
  }
  await assert.rejects(executeExternalSignRequest({ ...request(transaction), payload: txHex }));
});

test('signPsbt finalizes wallet inputs for legacy, SegWit and Taproot without broadcasting', async () => {
  for (const addressType of [
    AddressType.Legacy,
    AddressType.NativeSegwit,
    AddressType.NestedSegwit,
    AddressType.Taproot,
  ]) {
    const { btc, previewExternalTransaction, executeExternalSignRequest } = fixture({
      addressType,
    });
    const funding = new Transaction();
    funding.addInput(Buffer.alloc(32, 1), 0);
    funding.addOutput(Buffer.from(btc.getPayment().output), 10000);
    const utxo =
      addressType === AddressType.Legacy
        ? { nonWitnessUtxo: funding.toBuffer() }
        : { witnessUtxo: funding.outs[0] };
    if (addressType === AddressType.NestedSegwit) {
      utxo.redeemScript = Buffer.from(btc.getPayment().redeem.output);
    }
    const psbt = new Psbt()
      .addInput({ hash: funding.getId(), index: 0, ...utxo })
      .addOutput({ address: btc.getAddress(), value: 9500 });
    const request = {
      v: 1,
      requestId: 'test',
      action: 'signPsbt',
      chain: 'btc',
      payload:
        addressType === AddressType.Legacy ? psbt.toHex() : psbt.toBuffer().toString('base64url'),
    };
    const preview = previewExternalTransaction(request);
    assert.equal(preview.inputTotal - preview.outputs[0].value, 500);
    const response = await executeExternalSignRequest(request);
    assert.equal(response.signerPublicKey, btc.getPublicKey().toString('hex'));
    assert.equal(Psbt.fromHex(response.signedPayload).extractTransaction().outs[0].value, 9500);
    await assert.rejects(
      executeExternalSignRequest({ ...request, payload: response.signedPayload }),
    );
    psbt.updateInput(0, { sighashType: Transaction.SIGHASH_NONE });
    await assert.rejects(executeExternalSignRequest({ ...request, payload: psbt.toHex() }));
  }
});

test('callback failure, timeout and offline mode retain the exact signed JSON', async (t) => {
  const urls = [];
  const { deliverExternalSignResponse, executeExternalSignRequest } = fixture({
    openURL: async (url) => urls.push(url),
  });
  const response = await executeExternalSignRequest(base);
  const json = JSON.stringify(response);
  const deliver = (callback) => deliverExternalSignResponse({ ...base, callback }, response);
  const post = t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 503 }));
  assert.deepEqual(await deliver(), { json });
  assert.deepEqual(await deliver('idbots://sign-result'), { json });
  const received = new URL(urls[0]).searchParams.get('response');
  assert.equal(Buffer.from(received, 'base64url').toString(), json);
  assert.ok((await deliver('javascript:alert(1)')).error);
  assert.equal(urls.length, 1);
  assert.equal(post.mock.callCount(), 0);
  const unavailable = await fixture().deliverExternalSignResponse(
    { ...base, callback: 'oac://sign-result' },
    response,
  );
  assert.equal(unavailable.json, json);
  assert.match(unavailable.error, /receiving app/);
  const failure = await deliver('http://127.0.0.1:8080/result');
  assert.equal(failure.json, json);
  assert.match(failure.error, /503/);
  const [, init] = post.mock.calls[0].arguments;
  assert.equal(init.body, json);
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['Content-Type'], 'application/json');
  post.mock.mockImplementation(async () => ({ ok: true, status: 204 }));
  assert.deepEqual(await deliver('https://example.com/result'), { json });
  post.mock.mockImplementation(
    (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', reject)),
  );
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivery = deliver('http://localhost/result');
  t.mock.timers.tick(10000);
  const timeout = await delivery;
  assert.equal(timeout.json, json);
  assert.match(timeout.error, /timed out/);
});
