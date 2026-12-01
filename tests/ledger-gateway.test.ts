import { describe, it, expect, vi } from 'vitest';
import { LedgerGateway } from '../src/db/ledgerGateway';

describe('LedgerGateway atomic token mutations', () => {
  it('invokes mutate_user_tokens with the advisory-lock RPC contract', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 42000, error: null });
    const gateway = new LedgerGateway({ rpc } as any);

    const balance = await gateway.mutateUserTokens(
      '11111111-1111-4111-8111-111111111111',
      'utility_token',
      -5000,
      'game_event_debit',
      'evt-123',
      { app_id: 'makerverse' }
    );

    expect(balance).toBe(42000);
    expect(rpc).toHaveBeenCalledWith('mutate_user_tokens', {
      p_user_id: '11111111-1111-4111-8111-111111111111',
      p_token_class: 'utility_token',
      p_delta_bigint: -5000,
      p_operation_type: 'game_event_debit',
      p_idempotency_key: 'evt-123',
      p_metadata: { app_id: 'makerverse' },
    });
  });
});
