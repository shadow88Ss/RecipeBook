// Privacy layer — account consents, data export and hard account deletion.
// Every database call runs as the caller (RLS); export and deletion are
// SECURITY DEFINER functions that act only on the caller's own Account and
// refuse unless the caller signed in within the last 5 minutes
// (33_Security_and_Privacy.md §2.4, 37_Authentication_and_Login.md §6).
import { AppError, ErrorCode } from '../../lib/errors';
import type { ScopedDbFactory } from '../../lib/scopedDb';
import type { AuthContext } from '../../types/express';
import { REQUIRED_CONSENTS, type ConsentCreateInput } from './account.schemas';

export interface ConsentRow {
  document: string;
  version: string;
  accepted_at: string;
}

export interface ConsentStatus {
  required: Array<{ document: string; version: string }>;
  accepted: ConsentRow[];
  missing: Array<{ document: string; version: string }>;
}

export function mapAccountDbError(err: unknown): unknown {
  const code = (err as { code?: unknown }).code;
  if (code === 'P0401') {
    return new AppError(ErrorCode.FORBIDDEN, 'Please sign in again to continue.', { reason: 'reauthentication_required' });
  }
  if (code === 'P0409') {
    return AppError.conflict('This account shares records with other accounts, so it cannot be deleted automatically. Please contact support.', {
      reason: 'account_has_shared_records',
    });
  }
  if (code === '23505') return AppError.conflict('This consent was already recorded.');
  return err;
}

export class AccountService {
  constructor(private readonly db: ScopedDbFactory) {}

  async consents(auth: AuthContext): Promise<ConsentStatus> {
    const accepted = await this.db.forUser(auth).select<ConsentRow>('account_consent', {
      columns: 'document, version, accepted_at',
      order: { column: 'accepted_at', ascending: true },
    });
    const missing = REQUIRED_CONSENTS.filter((r) => !accepted.some((a) => a.document === r.document && a.version === r.version)).map((r) => ({ ...r }));
    return { required: REQUIRED_CONSENTS.map((r) => ({ ...r })), accepted, missing };
  }

  async accept(auth: AuthContext, input: ConsentCreateInput): Promise<ConsentStatus> {
    const current = REQUIRED_CONSENTS.find((r) => r.document === input.document);
    if (!current || current.version !== input.version) {
      throw AppError.validation('This is not the current version of that document.', { current_version: current?.version ?? null });
    }
    const status = await this.consents(auth);
    if (!status.accepted.some((a) => a.document === input.document && a.version === input.version)) {
      try {
        await this.db.forUser(auth).insert('account_consent', { document: input.document, version: input.version }, 'id');
      } catch (err) {
        throw mapAccountDbError(err);
      }
    }
    return this.consents(auth);
  }

  async exportData(auth: AuthContext): Promise<unknown> {
    try {
      return await this.db.forUser(auth).rpc<unknown>('export_my_account_data', {});
    } catch (err) {
      throw mapAccountDbError(err);
    }
  }

  async deleteAccount(auth: AuthContext): Promise<void> {
    try {
      await this.db.forUser(auth).rpc<unknown>('delete_my_account', {});
    } catch (err) {
      throw mapAccountDbError(err);
    }
  }
}
