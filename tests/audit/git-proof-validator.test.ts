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

  it('detects collisions across other work items in SupabaseAttestationReplayChecker', async () => {
    const mockClient = {
      from: () => ({
        select: () => ({
          eq: () => ({
            limit: async () => ({
              data: [{ id: 'att-99', work_item_id: 'task-original', work_item_ref: 'task-original' }],
              error: null,
            }),
          }),
          contains: () => ({
            limit: async () => ({ data: [], error: null }),
          }),
        }),
      }),
    };

    const checker = new SupabaseAttestationReplayChecker(mockClient as any);
    // Different work item citing same SHA -> replay collision
    expect(
      await checker.hasPriorAttestation(
        'tympollack/sunshade-token-bounty-engine@a1b2c3d4e5f6',
        'task-duplicate'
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
});
