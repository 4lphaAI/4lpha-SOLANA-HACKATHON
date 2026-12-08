import { getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder } from '@solana/kit';
import { getWalletAccountFeature, type UiWalletAccount } from '@wallet-standard/react';
import { getWalletAccountForUiWalletAccount } from '@wallet-standard/ui-registry';
import { api, equalBytes, type DepositPrepared } from '../../../lib/manual/client';

export const captureOrigin = 'https://localhost:3443';
const amountMicro = '5000000';

export async function prepareSample(owner: string) {
  if (location.origin !== captureOrigin) throw new Error('Open the local HTTPS diagnostic.');
  const requestId = crypto.randomUUID();
  const prepared = await api<DepositPrepared>('manual/funding/prepare', { amount: '5', requestId });
  if (prepared.operationId !== 'manual_' + requestId || prepared.kind !== 'manual_deposit' ||
      prepared.owner !== owner || prepared.amountMicro !== amountMicro || prepared.transactions.length !== 1 ||
      prepared.transactions[0].id !== 'manual-1') throw new Error('The prepared deposit does not match this sample.');
  const checked = await api<boolean>('/api/manual/check', {
    owner, kind: 'deposit', amountMicro, wire: prepared.transactions[0].base64,
  }, AbortSignal.timeout(20000));
  if (checked !== true) throw new Error('Deposit verification failed.');
  return prepared;
}

// Export only the canonical Solana message. No signature slot or opaque trailing bytes enter the sample.
function messageOnly(wire: Uint8Array) {
  if (wire.length > 1232) throw new Error('Unexpected transaction size.');
  const tx = getTransactionDecoder().decode(wire);
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const encoded = getCompiledTransactionMessageEncoder().encode(message);
  if (!equalBytes(encoded, tx.messageBytes)) throw new Error('Unsupported message encoding.');
  return btoa(String.fromCharCode(...encoded));
}

export async function captureSample(account: UiWalletAccount, prepared: DepositPrepared) {
  if (location.origin !== captureOrigin || account.address !== prepared.owner || !account.chains.includes('solana:mainnet') ||
      !(Date.parse(prepared.expiresAt) > Date.now())) throw new Error('Sample expired or wallet changed. Prepare again.');
  const bytes = Uint8Array.from(atob(prepared.transactions[0].base64), c => c.charCodeAt(0));
  const original = messageOnly(bytes);
  const feature = getWalletAccountFeature(account, 'solana:signTransaction') as {
    signTransaction(input: unknown): Promise<{ signedTransaction: Uint8Array }[]>;
  };
  // Sign only. This diagnostic has no send method or HTTP call after wallet approval.
  const [result] = await feature.signTransaction({
    account: getWalletAccountForUiWalletAccount(account), chain: 'solana:mainnet', transaction: bytes,
  });
  if (!result?.signedTransaction?.length) throw new Error('Solflare returned no transaction.');
  return {
    format: '4lpha-solflare-deposit-messages-v1',
    operationId: prepared.operationId, amountMicro, owner: account.address,
    preparedMessageBase64: original, walletMessageBase64: messageOnly(result.signedTransaction),
  };
}
