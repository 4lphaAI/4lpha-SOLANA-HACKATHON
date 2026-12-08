// After plane/phoenix-session merges, replace these declarations with a re-export
// from ../venue/phoenix/owner-session/service.ts.
export type PhoenixSessionStatus = 'active' | 'lost' | 'none' | 'unavailable';

export interface OwnerSessionGate {
  /** Reads and decrypts the row; no Phoenix call. */
  status(owner: string): Promise<PhoenixSessionStatus>;
  /** Forces a refresh under the row lock and rotates the token. */
  ready(owner: string): Promise<PhoenixSessionStatus>;
  /** Logout and delete when the deployment ends. */
  endPhoenixSession(owner: string): Promise<void>;
}
