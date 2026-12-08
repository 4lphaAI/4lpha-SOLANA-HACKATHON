// Futures DCA order identities shared by the engine and the signer (docs/specs/futures-dca.md section 6): one function,
// so the client order ids the engine places are exactly the ones the signer reserves and reads back.
import { createHash } from 'node:crypto';

/** A stable 64-bit tag of the deployment. */
export function dcaDeploymentTag(deploymentId: string): bigint {
  return createHash('sha256').update(`4lpha-dca:${deploymentId}`).digest().readBigUInt64BE(0);
}

/** u128 client order id = tag (64) | roundNo (32) | slot (16) | attempt (16). */
export function dcaClientOrderId(deploymentId: string, roundNo: number, slot: number, attempt: number): bigint {
  if (!Number.isInteger(roundNo) || roundNo < 1 || roundNo >= 2 ** 32) throw new RangeError('round out of range');
  if (!Number.isInteger(slot) || slot < 1 || slot >= 2 ** 16) throw new RangeError('slot out of range');
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= 2 ** 16) throw new RangeError('attempt out of range');
  return (dcaDeploymentTag(deploymentId) << 64n) | (BigInt(roundNo) << 32n) | (BigInt(slot) << 16n) | BigInt(attempt);
}

export function parseDcaClientOrderId(id: bigint): { tag: bigint; roundNo: number; slot: number; attempt: number } {
  if (id < 0n || id >= 1n << 128n) throw new RangeError('client order id out of range');
  return { tag: id >> 64n, roundNo: Number((id >> 32n) & 0xffffffffn), slot: Number((id >> 16n) & 0xffffn), attempt: Number(id & 0xffffn) };
}
