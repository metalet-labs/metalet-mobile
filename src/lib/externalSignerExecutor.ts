import { Buffer } from 'buffer';
import { Linking } from 'react-native';
import { bech32 } from 'bech32';
import { crypto, payments, Psbt, Transaction } from 'bitcoinjs-lib';
import { mvc } from 'meta-contract';
import { Chain } from '@metalet/utxo-wallet-service';
import { isObserverWalletMode } from '@/utils/WalletUtils';
import { process as signPsbt } from '@/webs/actions/lib/authorize/btc/sign-psbt';
import { signTransaction } from './crypto';
import { getCurrentWallet } from './wallet';
import { getBtcNetwork, getNetwork } from './network';
import {
  buildExternalSignCallbackUrl,
  EXTERNAL_SIGNER_PROTOCOL_VERSION,
  isHttpCallback,
  type ExternalSignMessageResponse,
  type ExternalSignRequest,
  type ExternalSignTxResponse,
} from './externalSignerProtocol';

type SignResponse = ExternalSignMessageResponse | ExternalSignTxResponse;
type TxRequest = Exclude<ExternalSignRequest, { action: 'signMessage' }>;

function decodePayload(payload: string): Buffer {
  if (/^(?:[\da-f]{2})+$/i.test(payload)) return Buffer.from(payload, 'hex');
  const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Buffer.from(base64, 'base64');
  const canonical = bytes.toString('base64');
  if (!bytes.length || (base64 !== canonical && base64 !== canonical.replace(/=+$/, ''))) {
    throw new Error('Invalid transaction payload encoding.');
  }
  return bytes;
}

// Use the same decoded bytes and signing rules for the review and the actual signature.
function readTransaction(request: TxRequest) {
  const bytes = decodePayload(request.payload);
  const hash = crypto.sha256(bytes).toString('hex');
  if (request.action === 'signPsbt') {
    const psbt = Psbt.fromBuffer(bytes, { network: getBtcNetwork() });
    for (const { sighashType } of psbt.data.inputs) {
      if (
        sighashType !== undefined &&
        sighashType !== Transaction.SIGHASH_DEFAULT &&
        sighashType !== Transaction.SIGHASH_ALL
      ) {
        throw new Error('Only signatures covering all outputs are supported.');
      }
    }
    return { action: request.action, hash, psbt };
  }

  // MVC fork-ID signatures require the previous output's script and value. Encode the
  // existing sign-transaction input (or its { transaction } wrapper) as UTF-8 JSON.
  let body;
  try {
    body = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('MVC signing requires txHex, scriptHex, inputIndex and satoshis.');
  }
  const { txHex, scriptHex, inputIndex, satoshis, sigtype, path } = body?.transaction ?? body ?? {};
  const wallet = getCurrentWallet(Chain.MVC);
  const subPath = `0/${wallet.getAddressIndex()}`;
  const sighash = mvc.crypto.Signature.SIGHASH_ALL | mvc.crypto.Signature.SIGHASH_FORKID;
  if (
    typeof txHex !== 'string' ||
    !/^(?:[\da-f]{2})+$/i.test(txHex) ||
    typeof scriptHex !== 'string' ||
    scriptHex.toLowerCase() !== wallet.getPayment().output.toString('hex') ||
    !Number.isSafeInteger(inputIndex) ||
    inputIndex < 0 ||
    !Number.isSafeInteger(satoshis) ||
    satoshis <= 0 ||
    (path !== undefined && path !== subPath && path !== wallet.getPath()) ||
    (sigtype !== undefined && sigtype !== sighash)
  ) {
    throw new Error('Invalid MVC input for this account.');
  }
  const tx = new mvc.Transaction(txHex);
  if (
    tx.toString() !== txHex.toLowerCase() ||
    !tx.inputs[inputIndex] ||
    tx.inputs[inputIndex].script.toHex()
  ) {
    throw new Error('Expected an unsigned MVC input.');
  }
  return {
    action: request.action,
    hash,
    tx,
    transaction: { txHex, scriptHex, inputIndex, satoshis, path: subPath },
  };
}

export function previewExternalTransaction(request: TxRequest) {
  const data = readTransaction(request);
  if (data.action === 'signPsbt') {
    const { psbt } = data;
    const inputs = psbt.txInputs;
    const values = psbt.data.inputs.map((input, i) => {
      if (input.nonWitnessUtxo) {
        return Transaction.fromBuffer(input.nonWitnessUtxo).outs[inputs[i].index]?.value;
      }
      return input.witnessUtxo?.value;
    });
    return {
      hash: data.hash,
      inputTotal: values.every(Number.isSafeInteger) ? values.reduce((a, b) => a + b, 0) : null,
      outputs: psbt.txOutputs.map(({ value, address, script }) => ({
        value,
        destination: address || script.toString('hex'),
      })),
    };
  }
  return {
    hash: data.hash,
    inputTotal: data.tx.inputs.length === 1 ? data.transaction.satoshis : null,
    outputs: data.tx.outputs.map(({ satoshis, script }) => ({
      value: satoshis,
      destination:
        script.isPublicKeyHashOut() || script.isScriptHashOut()
          ? script.toAddress(getNetwork()).toString()
          : script.toHex(),
    })),
  };
}

export async function executeExternalSignRequest(
  request: ExternalSignRequest,
): Promise<SignResponse> {
  const chain = request.chain === 'btc' ? Chain.BTC : Chain.MVC;
  const wallet = getCurrentWallet(chain);
  if (
    (await isObserverWalletMode()) ||
    wallet !== getCurrentWallet(chain) ||
    wallet.getNet() !== getNetwork()
  ) {
    throw new Error('Select an active signing wallet on the current network.');
  }
  const pubkey = Buffer.from(wallet.getPublicKey());
  const publicKey = pubkey.toString('hex');
  const common = { v: EXTERNAL_SIGNER_PROTOCOL_VERSION, requestId: request.requestId } as const;

  if (request.action === 'signMessage') {
    // Both SDK wallets use Bitcoin Signed Message. The older MVC web action returns DER.
    const signature = wallet.signMessage(request.message, 'base64');
    // The identity and P2PKH address must belong to the signing key even on a separate BTC path.
    const { address: mvcAddress, hash } = payments.p2pkh({ pubkey, network: wallet.getNetwork() });
    if (
      Buffer.from(signature, 'base64').length !== 65 ||
      !new mvc.Message(request.message).verify(mvcAddress, signature)
    ) {
      throw new Error('The wallet could not sign the message.');
    }
    return {
      ...common,
      action: request.action,
      ownerGlobalMetaId: bech32.encode('idq', bech32.toWords(hash)),
      ownerPublicKey: publicKey,
      mvcAddress,
      signedMessage: request.message,
      signature,
      algorithm: 'ecdsa-secp256k1-bitcoin-message',
    };
  }

  const data = readTransaction(request);
  let signedPayload: string;
  if (data.action === 'signPsbt') {
    signedPayload = await signPsbt({ psbtHex: data.psbt.toHex() });
    // The shared signer leaves a PSBT untouched when it finds no inputs for the active wallet.
    const finalized = Psbt.fromHex(signedPayload).data.inputs.some((input, i) => {
      const before = data.psbt.data.inputs[i];
      return (
        !before.finalScriptSig &&
        !before.finalScriptWitness &&
        (input.finalScriptSig || input.finalScriptWitness)
      );
    });
    if (!finalized) throw new Error('No unsigned BTC inputs for this account.');
  } else {
    const { txHex } = await signTransaction(data.transaction, true);
    const script = new mvc.Transaction(txHex).inputs[data.transaction.inputIndex].script;
    if (!script.isPublicKeyHashIn() || script.chunks[1].buf.toString('hex') !== publicKey) {
      throw new Error('The MVC signing account changed.');
    }
    signedPayload = txHex;
  }
  if (wallet !== getCurrentWallet(chain)) throw new Error('The signing account changed.');
  return { ...common, action: request.action, signedPayload, signerPublicKey: publicKey };
}

export async function deliverExternalSignResponse(
  request: ExternalSignRequest,
  response: SignResponse,
): Promise<{ json: string; error?: string }> {
  const json = JSON.stringify(response);
  const { callback } = request;
  if (!callback) return { json };
  if (response.requestId !== request.requestId || response.action !== request.action) {
    return { json, error: 'The response does not match the request.' };
  }
  if (!isHttpCallback(callback)) {
    const url = buildExternalSignCallbackUrl(callback, response);
    if (!url) return { json, error: 'Invalid callback URL.' };
    try {
      await Linking.openURL(url);
      return { json };
    } catch {
      return { json, error: 'Could not open the receiving app.' };
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const result = await fetch(callback, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: json,
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    return result.ok ? { json } : { json, error: `Callback returned HTTP ${result.status}.` };
  } catch {
    return { json, error: controller.signal.aborted ? 'Callback timed out.' : 'Callback failed.' };
  } finally {
    clearTimeout(timeout);
  }
}
