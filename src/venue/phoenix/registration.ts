import { AccountRole, address, type Instruction } from '@solana/kit';
import { type PhoenixClient } from '@ellipsis-labs/rise';
import { mainTraderAddress } from './owner-ops/addresses.ts';
import {
  PHOENIX_PROGRAM,
  PHOENIX_LOG_AUTHORITY,
  PHOENIX_GLOBAL_CONFIGURATION,
  PHOENIX_GLOBAL_TRADER_INDEX,
  PHOENIX_ACTIVE_TRADER_BUFFER,
  SYSTEM_PROGRAM,
} from './owner-ops/verify.ts';
import { compileV0Message, TX_SIZE_LIMIT, type Lifetime } from '../../chain/transactions.ts';

// The exact no-referral activation recorded in FINDINGS.md. Account roles are checked in the compiled message.
export const PHOENIX_ONBOARDER = 'EzkM8YbCkBLaCqX2cdxtMyxfTLpKui3mWQWnhe5w2P4Z';
const PERMISSION = '6UCimUpRW2CGh3ESJm3S59c4WcCaVLYcpPPbbrfX2nzr';
export const registerRequest = (owner: string, payer: string) => ({
  traderAuthority: owner,
  txFeePayer: payer,
  maxPositions: 32,
  traderPdaIndex: 0,
  traderSubaccountIndex: 0,
});
type RegisterResponse = Awaited<ReturnType<ReturnType<PhoenixClient['api']['exchange']>['buildRegisterIxs']>>;

/** A new trader can only consume its rent and this transaction's fee. An existing trader costs the fee only. */
export function checkOpeningCost(cap: bigint, before: bigint, after: bigint, fee: bigint | null, rent: bigint) {
  const debit = before - after;
  if (
    fee === null ||
    fee < 0n ||
    rent < 0n ||
    cap <= 0n ||
    rent + fee > cap ||
    before < rent + fee ||
    (debit !== rent && debit !== rent + fee)
  )
    throw new Error('sponsor_budget');
}

export async function checkedRegistration(
  owner: string,
  payer: string,
  existing: boolean,
  response: RegisterResponse,
  lifetime: Lifetime,
) {
  const trader = await mainTraderAddress(owner);
  const refuse = (): never => {
    throw new Error('Phoenix registration did not match the requested account.');
  };
  if (
    [payer, PHOENIX_ONBOARDER].includes(owner) ||
    payer === PHOENIX_ONBOARDER ||
    response.traderPda !== trader ||
    response.traderOnboarder !== PHOENIX_ONBOARDER ||
    response.txFeePayer !== payer ||
    response.maxPositions !== 32 ||
    response.includeRegisterTrader !== !existing
  )
    return refuse();
  const meta = (key: string, role: AccountRole = AccountRole.READONLY) => ({ address: address(key), role });
  const writable = (key: string) => meta(key, AccountRole.WRITABLE);
  const prefix = [meta(PHOENIX_PROGRAM), meta(PHOENIX_LOG_AUTHORITY), meta(PHOENIX_GLOBAL_CONFIGURATION)];
  const ix = (hex: string, accounts: ReturnType<typeof meta>[]): Instruction => ({
    programAddress: address(PHOENIX_PROGRAM),
    accounts,
    data: new Uint8Array(Buffer.from(hex, 'hex')),
  });
  const expected: Instruction[] = [];
  if (!existing)
    expected.push(
      ix('4bf3e0a70105332020000000000000000000', [
        ...prefix,
        meta(payer, AccountRole.WRITABLE_SIGNER),
        meta(owner),
        writable(trader),
        meta(SYSTEM_PROGRAM),
      ]),
    );
  expected.push(
    ix('cfaa11153523589706000000000101010301020104010501', [
      ...prefix,
      meta(PHOENIX_ONBOARDER, AccountRole.READONLY_SIGNER),
      writable(PERMISSION),
      writable(trader),
      ...PHOENIX_GLOBAL_TRADER_INDEX.map(writable),
      ...PHOENIX_ACTIVE_TRADER_BUFFER.map(writable),
    ]),
  );
  if (response.instructions.length !== expected.length) return refuse();
  const received = response.instructions.map((i) => ({
    programAddress: address(i.programId),
    data: Uint8Array.from(i.data),
    accounts: i.keys.map((k) =>
      meta(
        k.pubkey,
        k.isSigner
          ? k.isWritable
            ? AccountRole.WRITABLE_SIGNER
            : AccountRole.READONLY_SIGNER
          : k.isWritable
            ? AccountRole.WRITABLE
            : AccountRole.READONLY,
      ),
    ),
  }));
  const approved = compileV0Message(payer, expected, lifetime);
  if (
    approved.size > TX_SIZE_LIMIT ||
    !Buffer.from(approved.messageBytes).equals(
      Buffer.from(compileV0Message(payer, received, lifetime).messageBytes),
    )
  )
    return refuse();
  return approved;
}
