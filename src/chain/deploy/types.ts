// The owner-operation seam: deploy, withdraw, revoke (docs/specs/deploy-builder.md v0.7, contract in section 8.1).
// The plane builds these transactions for the OWNER's wallet to sign; it never signs or sends them.
import type { OperationKind, OperationStatus } from '../../store/types.ts';
import type { Permission } from '../../strategies/catalog.ts';

export interface PreparedTransaction {
  /** `start-1`, `withdraw-1` or `revoke-1`. */
  readonly id: string;
  /** Unsigned wire transaction, fee payer = the owner. */
  readonly base64: string;
  readonly summary: readonly string[];
}

export interface ExpectedAccount {
  readonly address: string;
  readonly signer: boolean;
  readonly writable: boolean;
}

/**
 * One instruction the transaction must contain, in order. The check compares the program, the FULL ordered account
 * list with roles, and the exact data bytes; `kind`, `named` and `amountMicro` are display labels only.
 */
export interface ExpectedInstruction {
  readonly programId: string;
  readonly accounts: readonly ExpectedAccount[];
  readonly dataBase64: string;
  readonly kind: string;
  readonly named: Readonly<Record<string, string>>;
  readonly amountMicro?: string;
}

/** What the web app checks before asking the wallet to sign, and the exact bytes it must compare after (section 9). */
export interface ExpectedEffects {
  readonly depositMicro?: string;
  readonly withdrawMicro?: string;
  readonly positionAuthority?: string;
  readonly swapsEnabled?: boolean;
  readonly programs: readonly string[];
  readonly instructions: Readonly<Record<string, readonly ExpectedInstruction[]>>;
  readonly feePayer: string;
  readonly signers: readonly string[];
  /** The exact final message bytes (base64) the owner must sign; a rewritten message is refused by the web app. */
  readonly messageBase64: string;
  /** Owner-signed swaps: the message's lookup tables with their resolved addresses, so the web check can decompile. */
  readonly lookupTables?: Readonly<Record<string, readonly string[]>>;
  /** Owner-signed swaps (docs/specs/owner-swaps.md section 3.5): atoms of the spot asset or micro-USDC. */
  readonly swap?: { readonly direction: 'buy' | 'sell'; readonly market: string; readonly asset: string; readonly amountInAtoms: string;
    readonly minOutAtoms: string; readonly fairOutAtoms: string };
}

export interface PreparedOperation {
  readonly operationId: string;
  readonly kind: OperationKind;
  readonly agentId: string;
  readonly account: { readonly portfolioIndex: 0; readonly subaccountIndex: 0 };
  readonly agentKey: string;
  readonly permissions: readonly Permission[];
  readonly transactions: readonly PreparedTransaction[];
  readonly expected: ExpectedEffects;
  readonly expiresAt: string;
}

export interface OperationView {
  readonly operationId: string;
  readonly deposit?: { readonly amountMicro: string; readonly expiresAt: string };
  readonly kind: OperationKind;
  /** `unpublished` is never shown: it reads as `awaiting_signatures`. */
  readonly status: Exclude<OperationStatus, 'unpublished'>;
  readonly transactions: readonly { readonly id: string; readonly signature: string | null; readonly landed: boolean; readonly slot: string | null; readonly error?: string }[];
  readonly hints: readonly { readonly signature: string; readonly status: 'pending' | 'rejected' | 'matched' }[];
  readonly observed: Readonly<Record<string, unknown>> | null;
  readonly updatedAt: string;
}

export interface ConfirmResult {
  readonly operation: OperationView;
  readonly agent: { readonly agentId: string; readonly state: string; readonly heldReason: string | null };
}

export interface SubmitResult {
  readonly signature: string;
  readonly operation: OperationView;
}

export interface OwnerOperations {
  prepareDeploy(owner: string, draft: unknown): Promise<PreparedOperation>;
  prepareWithdraw(owner: string, agentId: string, body: unknown): Promise<PreparedOperation>;
  prepareRevoke(owner: string, agentId: string): Promise<PreparedOperation>;
  /** Owner-signed swaps (docs/specs/owner-swaps.md section 3): swap_in or swap_out, from the agent's swap phase. */
  prepareSwap(owner: string, agentId: string): Promise<PreparedOperation>;
  /** Records hints, refreshes from the chain (state is the authority); idempotent; never resends. 'swap' matches either swap kind. */
  confirm(owner: string, kind: OperationKind | 'swap', agentId: string | null, operationId: string, signatures: unknown): Promise<ConfirmResult>;
  status(owner: string, operationId: string): Promise<OperationView>;
  /** Ruling 12: verify, bind and relay once an owner-signed action, exact or Solflare's checked change. */
  submit(owner: string, operationId: string, wire: string): Promise<SubmitResult>;
  /** One reconciler pass (section 4): reads and settles only. */
  reconcileOnce(): Promise<number>;
}
