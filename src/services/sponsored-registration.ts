import type { RegistrationAttempt, registrationJournal } from '../store/sponsorship.ts';
import type { Settlement } from '../chain/sender.ts';

export interface ActivationState {
  registered: boolean;
  depositEnabled: boolean;
  delegated: boolean;
}
export interface RegistrationDeps {
  account(owner: string): Promise<ActivationState>;
  journal: ReturnType<typeof registrationJournal>;
  settle(attempt: RegistrationAttempt): Promise<Settlement>;
  build(owner: string, existing: boolean): Promise<RegistrationAttempt>;
  relay(owner: string, attempt: RegistrationAttempt): Promise<void>;
  payer: string;
  limit: number;
}
/** Called only after an authenticated owner explicitly requests activation. The receipt commits before relay. */
export async function sponsorRegistration(owner: string, d: RegistrationDeps): Promise<'ready' | 'opening'> {
  const account = await d.account(owner);
  if (account.delegated) throw new Error('account_delegated');
  if (account.depositEnabled) return 'ready';
  const last = await d.journal.latest(owner);
  if (last) {
    const status = await d.settle(last);
    if (status.status === 'confirmed' || status.status === 'unknown') return 'opening';
    if (status.status === 'pending') {
      if (await d.journal.repeat(last.signature)) await d.relay(owner, last).catch(() => {});
      return 'opening';
    }
    // Even a finalized failure can have charged the payer a fee. Keep one billable attempt per owner.
    if (status.status === 'failed_on_chain') throw new Error('owner_sponsor_spent');
    // Only a reconciled, unlanded expiry permits a fresh identity.
  }
  const attempt = await d.journal.reserve(owner, d.payer, d.limit, last?.signature ?? null, () =>
    d.build(owner, account.registered),
  );
  await d.relay(owner, attempt).catch(() => {});
  return 'opening';
}
