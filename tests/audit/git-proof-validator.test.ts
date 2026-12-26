import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import {
  SupabaseAttestationReplayChecker,
  parseGitProofTarget,
  validateGitProof,
  type AttestationReplayChecker,
} from '../../src/lib/services/gitProofValidator';

function makeGitHubFetch(routes: Record<string, { status?: number; body: any }>) {
  return vi.fn(async (url: string | URL) => {
    const pathname = new URL(String(url)).pathname;
    const hit = routes[pathname];
    if (!hit) {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    return new Response(JSON.stringify(hit.body), {
      status: hit.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

const cleanReplayChecker: AttestationReplayChecker = {
  hasPriorAttestation: vi.fn(async () => false),
};

describe('GitHub Proof-of-Work Validator [TASK-TBE-AUDIT-GIT-PROOF-CHECK]', () => {
  it('rejects non-github.com PR URLs to prevent SSRF', () => {
    expect(
      parseGitProofTarget({ metadata: { pr_url: 'https://evil.example.com/org/repo/pull/12' } })
    ).toBeNull();
    expect(
      parseGitProofTarget({
        metadata: { pr_url: 'https://github.com/tympollack/sunshade-token-bounty-engine/pull/10' },
      })
    ).toEqual({
      owner: 'tympollack',
      repo: 'sunshade-token-bounty-engine',
      pullNumber: 10,
      normalizedRef: 'https://github.com/tympollack/sunshade-token-bounty-engine/pull/10',
    });
  });

  it('verifies a merged commit on default branch with matching author handle', async () => {
    const sha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const fetchFn = makeGitHubFetch({
      '/repos/tympollack/sunshade-token-bounty-engine': {
        body: { default_branch: 'main' },
      },
      [`/repos/tympollack/sunshade-token-bounty-engine/commits/${sha}`]: {
        body: {
          sha,
          author: { login: 'tympollack' },
          commit: { author: { email: 'tympollack@example.com' } },
        },
      },
      [`/repos/tympollack/sunshade-token-bounty-engine/compare/main...${sha}`]: {
        body: { status: 'behind' },
      },
    });

    const result = await validateGitProof(
      {
        id: 'task-1',
        metadata: {
          commit_sha: sha,
          github_repo: 'tympollack/sunshade-token-bounty-engine',
        },
      },
      { githubUsername: 'tympollack' },
      { fetchFn, replayChecker: cleanReplayChecker }
    );

    expect(result.verified).toBe(true);
    expect(result.verificationTier).toBe('audited_production');
    expect(result.resolvedSha).toBe(sha);
    expect(result.checks).toEqual({
      githubTargetParsed: true,
      artifactExists: true,
      mergedToDefaultBranch: true,
      authorMatchesClaimant: true,
      notReplayed: true,
    });
  });

  it('downgrades unmerged commits to internal_unverified', async () => {
    const sha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    const fetchFn = makeGitHubFetch({
      '/repos/tympollack/sunshade-token-bounty-engine': { body: { default_branch: 'main' } },
      [`/repos/tympollack/sunshade-token-bounty-engine/commits/${sha}`]: {
        body: {
          sha,
          author: { login: 'tympollack' },
          commit: { author: { email: 'tympollack@example.com' } },
        },
      },
      [`/repos/tympollack/sunshade-token-bounty-engine/compare/main...${sha}`]: {
        body: { status: 'ahead' },
      },
    });

    const result = await validateGitProof(
      { id: 'task-2', metadata: { commit_sha: sha, github_repo: 'tympollack/sunshade-token-bounty-engine' } },
      { githubUsername: 'tympollack' },
      { fetchFn, replayChecker: cleanReplayChecker }
    );

    expect(result.verified).toBe(false);
    expect(result.verificationTier).toBe('internal_unverified');
    expect(result.reason).toMatch(/not merged/i);
  });

  it('blocks closed-without-merge pull requests', async () => {
    const fetchFn = makeGitHubFetch({
      '/repos/tympollack/sunshade-token-bounty-engine': { body: { default_branch: 'main' } },
      '/repos/tympollack/sunshade-token-bounty-engine/pulls/42': {
        body: {
          merged: false,
          state: 'closed',
          base: { ref: 'main' },
          user: { login: 'tympollack' },
        },
      },
    });

    const result = await validateGitProof(
      {
        id: 'task-3',
        metadata: { pr_url: 'https://github.com/tympollack/sunshade-token-bounty-engine/pull/42' },
      },
      { githubUsername: 'tympollack' },
      { fetchFn, replayChecker: cleanReplayChecker }
    );

    expect(result.verified).toBe(false);
    expect(result.verificationTier).toBe('internal_unverified');
    expect(result.reason).toMatch(/not merged/i);
  });

  it('blocks author identity mismatch and spoofed claims', async () => {
    const sha = '1111111122222222333333334444444455555555';
    const fetchFn = makeGitHubFetch({
      '/repos/tympollack/sunshade-token-bounty-engine': { body: { default_branch: 'main' } },
      [`/repos/tympollack/sunshade-token-bounty-engine/commits/${sha}`]: {
        body: {
          sha,
          author: { login: 'alice' },
          commit: { author: { email: 'alice@example.com' } },
        },
      },
      [`/repos/tympollack/sunshade-token-bounty-engine/compare/main...${sha}`]: {
        body: { status: 'identical' },
      },
    });

    const result = await validateGitProof(
      { id: 'task-4', metadata: { commit_sha: sha, github_repo: 'tympollack/sunshade-token-bounty-engine' } },
      { githubUsername: 'mallory', email: 'mallory@example.com' },
      { fetchFn, replayChecker: cleanReplayChecker }
    );

    expect(result.verified).toBe(false);
    expect(result.verificationTier).toBe('internal_unverified');
    expect(result.reason).toMatch(/author identity/i);
  });

  it('detects replayed commit attestations', async () => {
    const sha = 'abcdef12abcdef12abcdef12abcdef12abcdef12';
    const fetchFn = makeGitHubFetch({
      '/repos/tympollack/sunshade-token-bounty-engine': { body: { default_branch: 'main' } },
      [`/repos/tympollack/sunshade-token-bounty-engine/commits/${sha}`]: {
        body: {
          sha,
          author: { login: 'tympollack' },
          commit: { author: { email: 'tympollack@example.com' } },
        },
      },
      [`/repos/tympollack/sunshade-token-bounty-engine/compare/main...${sha}`]: {
        body: { status: 'behind' },
      },
    });

    const replayedChecker: AttestationReplayChecker = {
      hasPriorAttestation: vi.fn(async () => true),
    };

    const result = await validateGitProof(
      { id: 'task-5', metadata: { commit_sha: sha, github_repo: 'tympollack/sunshade-token-bounty-engine' } },
      { githubUsername: 'tympollack' },
      { fetchFn, replayChecker: replayedChecker }
    );

    expect(result.verified).toBe(false);
    expect(result.verificationTier).toBe('internal_unverified');
    expect(result.reason).toMatch(/replay detected/i);
  });

  it('fails closed in POST /api/v1/mint/efficiency when GitHub proof check rejects a spoofed commit', async () => {
    const creditSpy = vi.fn();
    const fakeGateway = {
      findExistingWorkItemAward: vi.fn(async () => false),
      creditWorkRebate: creditSpy,
    };

    const app = createApp({
      skipAuth: true,
      gateway: fakeGateway as any,
      claimantIdentityResolver: async () => ({
        userId: 'usr-spoof',
        githubUsername: 'tympollack',
        email: 'tympollack@example.com',
      }),
      gitProofValidator: async () => ({
        verified: false,
        verificationTier: 'internal_unverified',
        reason: 'Commit not found on GitHub.',
        checks: {
          githubTargetParsed: true,
          artifactExists: false,
          mergedToDefaultBranch: false,
          authorMatchesClaimant: false,
          notReplayed: false,
        },
      }),
    });

    const res = await request(app)
      .post('/api/v1/mint/efficiency')
      .set('x-user-id', 'usr-spoof')
      .send({
        item: {
          id: 'task-spoof-1',
          status: 'complete',
          assignee_id: 'usr-spoof',
          metadata: {
            commit_sha: '0000000000000000000000000000000000000000',
            github_repo: 'tympollack/sunshade-token-bounty-engine',
            bounty_hours: 1.0,
          },
        },
      });

    expect(res.status).toBe(200);
    expect(res.body.isEligibleForBounty).toBe(false);
    expect(res.body.bountyTokensMinted).toBe(0);
    expect(res.body.verificationTier).toBe('internal_unverified');
    // Upkeep stream was credited, personal bounty stream was NOT credited
    expect(creditSpy).toHaveBeenCalledTimes(1);
    expect(creditSpy.mock.calls[0][3]).toBe(true);
    expect(creditSpy.mock.calls[0][4].stream).toBe('triage_upkeep');
  });

  it('detects collisions across other work items in SupabaseAttestationReplayChecker (attestations and ledger)', async () => {
    const mockClient = {
      from: (table: string) => ({
        select: () => ({
          eq: () => ({
            limit: async () => ({
              data:
                table === 'efficiency_mint_attestations'
                  ? [{ id: 'att-99', work_item_id: 'task-original', work_item_ref: 'task-original' }]
                  : [],
              error: null,
            }),
          }),
          contains: (_col: string, filter: Record<string, string>) => ({
            limit: async () => ({
              data:
                table === 'hub_tokens_ledger' &&
                (filter.proof_ref === 'deadbeef1234' || filter.canonical_proof_ref === 'deadbeef1234')
                  ? [{ id: 'led-1', metadata: { work_item_id: 'task-ledger-orig', proof_ref: 'deadbeef1234' } }]
                  : [],
              error: null,
            }),
          }),
        }),
      }),
    };

    const checker = new SupabaseAttestationReplayChecker(mockClient as any);
    // Different work item citing same SHA in attestations -> replay collision
    expect(
      await checker.hasPriorAttestation(
        'tympollack/sunshade-token-bounty-engine@a1b2c3d4e5f6',
        'task-duplicate'
      )
    ).toBe(true);
    // Different work item citing same SHA already paid in hub_tokens_ledger -> replay collision
    expect(
      await checker.hasPriorAttestation(
        'tympollack/sunshade-token-bounty-engine@deadbeef1234',
        'task-other'
      )
    ).toBe(true);
    // Same work item re-checked -> not a collision
    expect(
      await checker.hasPriorAttestation(
        'tympollack/sunshade-token-bounty-engine@a1b2c3d4e5f6',
        'task-original'
      )
    ).toBe(false);
  });

  it('supports commit_hashes/pr_urls arrays and honors selectedProof precedence', () => {
    const shaFromArray = 'abcdef0123456789abcdef0123456789abcdef01';
    expect(
      parseGitProofTarget(
        {
          metadata: {
            commit_hashes: [shaFromArray],
            github_repo: 'tympollack/sunshade-token-bounty-engine',
          },
        },
        { selectedProof: { proofType: 'commit_sha', proofRef: shaFromArray } }
      )
    ).toEqual({
      owner: 'tympollack',
      repo: 'sunshade-token-bounty-engine',
      commitSha: shaFromArray,
      normalizedRef: `tympollack/sunshade-token-bounty-engine@${shaFromArray}`,
    });

    // Mixed commit + PR: selectedProof wins so verified artifact matches persisted artifact
    expect(
      parseGitProofTarget(
        {
          metadata: {
            commit_sha: shaFromArray,
            pr_url: 'https://github.com/tympollack/sunshade-token-bounty-engine/pull/99',
            github_repo: 'tympollack/sunshade-token-bounty-engine',
          },
        },
        { selectedProof: { proofType: 'commit_sha', proofRef: shaFromArray } }
      )?.commitSha
    ).toBe(shaFromArray);
  });

  it('does not infer PR author email from merge_commit_sha (BUG_0004)', async () => {
    const fetchFn = makeGitHubFetch({
      '/repos/tympollack/sunshade-token-bounty-engine': { body: { default_branch: 'main' } },
      '/repos/tympollack/sunshade-token-bounty-engine/pulls/55': {
        body: {
          merged: true,
          base: { ref: 'main' },
          merge_commit_sha: '9999999999999999999999999999999999999999',
          user: { login: 'alice' },
        },
      },
      '/repos/tympollack/sunshade-token-bounty-engine/commits/9999999999999999999999999999999999999999': {
        body: {
          author: { login: 'bob-maintainer' },
          commit: { author: { email: 'bob@example.com' } },
        },
      },
    });

    // Email-only claimant matching the merger (bob) must NOT match Alice's PR
    const res = await validateGitProof(
      {
        id: 'task-pr-merger',
        metadata: { pr_url: 'https://github.com/tympollack/sunshade-token-bounty-engine/pull/55' },
      },
      { email: 'bob@example.com' },
      { fetchFn, replayChecker: cleanReplayChecker }
    );
    expect(res.verified).toBe(false);
    expect(res.resolvedAuthorEmail).toBeNull();
    expect(res.verificationTier).toBe('internal_unverified');
  });

  it('blocks bounty when server-side claimant identity resolver returns null (ignores caller claims)', async () => {
    const creditSpy = vi.fn();
    const validatorSpy = vi.fn();
    const fakeGateway = {
      findExistingWorkItemAward: vi.fn(async () => false),
      creditWorkRebate: creditSpy,
    };

    const app = createApp({
      skipAuth: true,
      gateway: fakeGateway as any,
      claimantIdentityResolver: async () => null,
      gitProofValidator: validatorSpy,
    });

    const res = await request(app)
      .post('/api/v1/mint/efficiency')
      .set('x-user-id', 'usr-unlinked')
      .send({
        item: {
          id: 'task-unlinked-1',
          status: 'complete',
          assignee_id: 'usr-unlinked',
          metadata: {
            commit_sha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
            author_github_login: 'spoofed-owner',
            bounty_hours: 1.0,
          },
        },
      });

    expect(res.status).toBe(200);
    expect(res.body.isEligibleForBounty).toBe(false);
    expect(res.body.verificationTier).toBe('internal_unverified');
    expect(validatorSpy).not.toHaveBeenCalled();
  });
});
