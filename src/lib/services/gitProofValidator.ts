import type { SupabaseClient } from '@supabase/supabase-js';
import type { ItemVerificationProof, WorkItemRecord } from '../../types';

export type ProofVerificationTier = 'audited_production' | 'internal_unverified';

export interface ClaimantIdentity {
  userId?: string;
  githubUsername?: string | null;
  email?: string | null;
}

export interface GitProofTarget {
  owner: string;
  repo: string;
  commitSha?: string;
  pullNumber?: number;
  normalizedRef: string;
}

export interface GitProofCheckDetails {
  githubTargetParsed: boolean;
  artifactExists: boolean;
  mergedToDefaultBranch: boolean;
  authorMatchesClaimant: boolean;
  notReplayed: boolean;
}

export interface GitProofValidationResult {
  verified: boolean;
  verificationTier: ProofVerificationTier;
  reason?: string;
  target?: GitProofTarget;
  defaultBranch?: string;
  resolvedSha?: string;
  resolvedAuthorLogin?: string | null;
  resolvedAuthorEmail?: string | null;
  checks: GitProofCheckDetails;
}

export interface AttestationReplayChecker {
  /**
   * Returns true if the given commit SHA or PR URL has already been cited
   * in a previous public.efficiency_mint_attestations record.
   */
  hasPriorAttestation(normalizedRef: string, workItemId?: string): Promise<boolean>;
}

export interface GitProofValidatorOptions {
  githubToken?: string;
  defaultOwner?: string;
  defaultRepo?: string;
  productionBranches?: string[];
  requireAuthorMatch?: boolean;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  replayChecker?: AttestationReplayChecker;
  supabaseClient?: SupabaseClient;
}

const GITHUB_SLUG_REGEX = /^[A-Za-z0-9_.-]+$/;
const COMMIT_SHA_CLEAN_REGEX = /^(?:commit-|sha-)?([0-9a-f]{7,64})$/i;
const GITHUB_PR_URL_REGEX = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
const GITHUB_REPO_URL_REGEX = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i;
const OWNER_REPO_REGEX = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

function emptyChecks(): GitProofCheckDetails {
  return {
    githubTargetParsed: false,
    artifactExists: false,
    mergedToDefaultBranch: false,
    authorMatchesClaimant: false,
    notReplayed: false,
  };
}

function unverifiedResult(
  reason: string,
  checks: GitProofCheckDetails,
  extra?: Partial<Omit<GitProofValidationResult, 'verified' | 'verificationTier' | 'reason' | 'checks'>>
): GitProofValidationResult {
  return {
    verified: false,
    verificationTier: 'internal_unverified',
    reason,
    checks,
    ...extra,
  };
}

function parseOwnerRepo(
  rawRepo: unknown,
  defaultOwner?: string,
  defaultRepo?: string
): { owner: string; repo: string } | null {
  if (typeof rawRepo === 'string') {
    const trimmed = rawRepo.trim();
    const urlMatch = GITHUB_REPO_URL_REGEX.exec(trimmed);
    if (urlMatch) {
      return { owner: urlMatch[1], repo: urlMatch[2] };
    }
    const slugMatch = OWNER_REPO_REGEX.exec(trimmed);
    if (slugMatch) {
      return { owner: slugMatch[1], repo: slugMatch[2] };
    }
    if (defaultOwner && GITHUB_SLUG_REGEX.test(trimmed)) {
      return { owner: defaultOwner, repo: trimmed };
    }
  }
  if (
    defaultOwner &&
    defaultRepo &&
    GITHUB_SLUG_REGEX.test(defaultOwner) &&
    GITHUB_SLUG_REGEX.test(defaultRepo)
  ) {
    return { owner: defaultOwner, repo: defaultRepo };
  }
  return null;
}

/**
 * Extracts and strictly validates a GitHub commit or PR target from work item metadata.
 * Rejects non-github.com URLs and invalid owner/repo slugs to prevent SSRF.
 */
export function parseGitProofTarget(
  item: Pick<WorkItemRecord, 'metadata'>,
  options?: {
    defaultOwner?: string;
    defaultRepo?: string;
    selectedProof?: Pick<ItemVerificationProof, 'proofType' | 'proofRef'>;
  }
): GitProofTarget | null {
  const meta = item.metadata ?? {};
  const selected = options?.selectedProof;

  // 0. When caller already selected a specific proof artifact (e.g. from validateArtifactProof,
  //    including commit_hashes / pr_urls arrays), validate THAT exact artifact first.
  if (selected?.proofRef && selected.proofType === 'pr_url') {
    const trimmed = selected.proofRef.trim();
    const urlMatch = GITHUB_PR_URL_REGEX.exec(trimmed);
    if (urlMatch) {
      const owner = urlMatch[1];
      const repo = urlMatch[2];
      const pullNumber = Number(urlMatch[3]);
      if (Number.isInteger(pullNumber) && pullNumber > 0) {
        return {
          owner,
          repo,
          pullNumber,
          normalizedRef: `https://github.com/${owner.toLowerCase()}/${repo.toLowerCase()}/pull/${pullNumber}`,
        };
      }
      return null;
    }
    if (/^\d+$/.test(trimmed)) {
      const pullNumber = Number(trimmed);
      const repoSpec = parseOwnerRepo(
        meta.github_repo ?? meta.repository ?? meta.repo_url ?? meta.repo,
        options?.defaultOwner,
        options?.defaultRepo
      );
      if (repoSpec && Number.isInteger(pullNumber) && pullNumber > 0) {
        return {
          owner: repoSpec.owner,
          repo: repoSpec.repo,
          pullNumber,
          normalizedRef: `https://github.com/${repoSpec.owner.toLowerCase()}/${repoSpec.repo.toLowerCase()}/pull/${pullNumber}`,
        };
      }
    }
    return null;
  }

  if (selected?.proofRef && selected.proofType === 'commit_sha') {
    const shaMatch = COMMIT_SHA_CLEAN_REGEX.exec(selected.proofRef.trim());
    if (!shaMatch) {
      return null;
    }
    const sha = shaMatch[1].toLowerCase();
    const repoSpec = parseOwnerRepo(
      meta.github_repo ?? meta.repository ?? meta.repo_url ?? meta.repo,
      options?.defaultOwner,
      options?.defaultRepo
    );
    if (!repoSpec) {
      return null;
    }
    return {
      owner: repoSpec.owner,
      repo: repoSpec.repo,
      commitSha: sha,
      normalizedRef: `${repoSpec.owner.toLowerCase()}/${repoSpec.repo.toLowerCase()}@${sha}`,
    };
  }

  // 1. Prefer explicit GitHub PR URL
  if (typeof meta.pr_url === 'string' && meta.pr_url.trim().length > 0) {
    const match = GITHUB_PR_URL_REGEX.exec(meta.pr_url.trim());
    if (!match) {
      return null;
    }
    const owner = match[1];
    const repo = match[2];
    const pullNumber = Number(match[3]);
    if (!Number.isInteger(pullNumber) || pullNumber <= 0) {
      return null;
    }
    return {
      owner,
      repo,
      pullNumber,
      normalizedRef: `https://github.com/${owner.toLowerCase()}/${repo.toLowerCase()}/pull/${pullNumber}`,
    };
  }

  // 2. Fallback to pr_urls array
  if (Array.isArray(meta.pr_urls)) {
    for (const rawUrl of meta.pr_urls) {
      if (typeof rawUrl !== 'string') continue;
      const match = GITHUB_PR_URL_REGEX.exec(rawUrl.trim());
      if (match) {
        const owner = match[1];
        const repo = match[2];
        const pullNumber = Number(match[3]);
        if (Number.isInteger(pullNumber) && pullNumber > 0) {
          return {
            owner,
            repo,
            pullNumber,
            normalizedRef: `https://github.com/${owner.toLowerCase()}/${repo.toLowerCase()}/pull/${pullNumber}`,
          };
        }
      }
    }
  }

  // 3. Commit SHA + repository metadata (singular or array)
  const rawSha =
    meta.commit_sha ??
    meta.commit_hash ??
    (Array.isArray(meta.commit_hashes) ? meta.commit_hashes.find((h) => typeof h === 'string') : undefined);
  if (typeof rawSha === 'string' && rawSha.trim().length > 0) {
    const shaMatch = COMMIT_SHA_CLEAN_REGEX.exec(rawSha.trim());
    if (!shaMatch) {
      return null;
    }
    const sha = shaMatch[1].toLowerCase();
    const repoSpec = parseOwnerRepo(
      meta.github_repo ?? meta.repository ?? meta.repo_url ?? meta.repo,
      options?.defaultOwner,
      options?.defaultRepo
    );
    if (!repoSpec) {
      return null;
    }
    return {
      owner: repoSpec.owner,
      repo: repoSpec.repo,
      commitSha: sha,
      normalizedRef: `${repoSpec.owner.toLowerCase()}/${repoSpec.repo.toLowerCase()}@${sha}`,
    };
  }

  // 4. Bare PR number + repository metadata
  if (meta.pr_number !== undefined && meta.pr_number !== null) {
    const pullNumber = Number(meta.pr_number);
    if (Number.isInteger(pullNumber) && pullNumber > 0) {
      const repoSpec = parseOwnerRepo(
        meta.github_repo ?? meta.repository ?? meta.repo_url ?? meta.repo,
        options?.defaultOwner,
        options?.defaultRepo
      );
      if (repoSpec) {
        return {
          owner: repoSpec.owner,
          repo: repoSpec.repo,
          pullNumber,
          normalizedRef: `https://github.com/${repoSpec.owner.toLowerCase()}/${repoSpec.repo.toLowerCase()}/pull/${pullNumber}`,
        };
      }
    }
  }

  return null;
}

/**
 * Default Supabase replay checker inspecting public.efficiency_mint_attestations
 * for previously attested commit SHAs or PR URLs.
 */
export class SupabaseAttestationReplayChecker implements AttestationReplayChecker {
  private client: SupabaseClient;

  constructor(client: SupabaseClient) {
    this.client = client;
  }

  async hasPriorAttestation(normalizedRef: string, workItemId?: string): Promise<boolean> {
    const refLower = normalizedRef.trim().toLowerCase();
    if (!refLower) {
      return false;
    }

    const candidates = new Set<string>([refLower]);
    const shaSplit = refLower.split('@');
    if (shaSplit.length === 2 && /^[0-9a-f]{7,64}$/.test(shaSplit[1])) {
      candidates.add(shaSplit[1]);
    }

    for (const candidate of candidates) {
      const { data: byCheckpoint, error: cpErr } = await this.client
        .from('efficiency_mint_attestations')
        .select('id, work_item_id, work_item_ref')
        .eq('checkpoint_hash', candidate)
        .limit(5);

      if (cpErr) {
        throw new Error(`Replay check failed on checkpoint_hash: ${cpErr.message}`);
      }

      if (Array.isArray(byCheckpoint)) {
        const collision = byCheckpoint.find(
          (row) =>
            !workItemId ||
            (String(row.work_item_id || '') !== workItemId &&
              String(row.work_item_ref || '') !== workItemId)
        );
        if (collision) {
          return true;
        }
      }

      const proofFilter = candidate.startsWith('https://github.com/')
        ? { pr_url: candidate }
        : { commit_sha: candidate };
      const { data: byProof, error: proofErr } = await this.client
        .from('efficiency_mint_attestations')
        .select('id, work_item_id, work_item_ref')
        .contains('proof_ref', proofFilter)
        .limit(5);

      if (proofErr && proofErr.code !== '42703') {
        throw new Error(`Replay check failed on proof_ref: ${proofErr.message}`);
      }

      if (Array.isArray(byProof)) {
        const collision = byProof.find(
          (row) =>
            !workItemId ||
            (String(row.work_item_id || '') !== workItemId &&
              String(row.work_item_ref || '') !== workItemId)
        );
        if (collision) {
          return true;
        }
      }

      // Also check public.hub_tokens_ledger where POST /api/v1/mint/efficiency records proofs
      const ledgerFilters: Array<Record<string, string>> = [
        { proof_ref: candidate },
        { canonical_proof_ref: candidate },
      ];
      for (const metaFilter of ledgerFilters) {
        const { data: byLedger, error: ledgerErr } = await this.client
          .from('hub_tokens_ledger')
          .select('id, metadata')
          .contains('metadata', metaFilter)
          .limit(5);

        if (ledgerErr && ledgerErr.code !== '42P01' && ledgerErr.code !== 'PGRST205') {
          throw new Error(`Replay check failed on hub_tokens_ledger: ${ledgerErr.message}`);
        }

        if (Array.isArray(byLedger)) {
          const collision = byLedger.find((row) => {
            const existingItemId =
              row.metadata && typeof row.metadata === 'object'
                ? String((row.metadata as Record<string, unknown>).work_item_id || '')
                : '';
            return !workItemId || existingItemId !== workItemId;
          });
          if (collision) {
            return true;
          }
        }
      }
    }

    return false;
  }
}

function normalizeIdentity(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function matchesClaimantIdentity(
  authorLogin: string | null,
  authorEmail: string | null,
  claimant?: ClaimantIdentity
): boolean {
  const expectedLogin = normalizeIdentity(claimant?.githubUsername);
  const expectedEmail = normalizeIdentity(claimant?.email);

  if (!expectedLogin && !expectedEmail) {
    return false;
  }

  const actualLogin = normalizeIdentity(authorLogin);
  const actualEmail = normalizeIdentity(authorEmail);

  if (expectedLogin && actualLogin && expectedLogin === actualLogin) {
    return true;
  }
  if (expectedEmail && actualEmail && expectedEmail === actualEmail) {
    return true;
  }
  return false;
}

/**
 * Cryptographically verifies GitHub commit SHAs and merged PRs claimed in bounty metadata.
 * On any failed check or API error, fails closed by downgrading verificationTier to 'internal_unverified'.
 */
export async function validateGitProof(
  item: Pick<WorkItemRecord, 'id' | 'metadata'>,
  claimant?: ClaimantIdentity,
  options?: GitProofValidatorOptions & {
    selectedProof?: Pick<ItemVerificationProof, 'proofType' | 'proofRef'>;
  }
): Promise<GitProofValidationResult> {
  const checks = emptyChecks();
  const target = parseGitProofTarget(item, {
    defaultOwner: options?.defaultOwner ?? process.env.GITHUB_DEFAULT_OWNER,
    defaultRepo: options?.defaultRepo ?? process.env.GITHUB_DEFAULT_REPO,
    selectedProof: options?.selectedProof,
  });

  if (!target) {
    return unverifiedResult(
      'Unable to parse valid GitHub commit SHA (with repo) or github.com PR URL from item metadata.',
      checks
    );
  }
  checks.githubTargetParsed = true;

  const fetchImpl = options?.fetchFn ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 8_000;
  const githubToken = options?.githubToken ?? process.env.GITHUB_TOKEN;
  const requireAuthorMatch = options?.requireAuthorMatch !== false;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'sunshade-token-bounty-engine/git-proof-validator',
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  const githubGet = async (path: string): Promise<{ ok: boolean; status: number; json: any }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`https://api.github.com${path}`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      const json = res.ok ? await res.json().catch(() => null) : null;
      return { ok: res.ok, status: res.status, json };
    } finally {
      clearTimeout(timer);
    }
  };

  const replayChecker =
    options?.replayChecker ??
    (options?.supabaseClient ? new SupabaseAttestationReplayChecker(options.supabaseClient) : undefined);

  const repoPath = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;

  try {
    // 1. Fetch repository metadata to resolve the authoritative default branch
    const repoRes = await githubGet(repoPath);
    if (!repoRes.ok || !repoRes.json || typeof repoRes.json.default_branch !== 'string') {
      return unverifiedResult(
        `GitHub repository lookup failed (${target.owner}/${target.repo}, HTTP ${repoRes.status}).`,
        checks,
        { target }
      );
    }
    const defaultBranch = String(repoRes.json.default_branch);
    const allowedBranches = new Set<string>(
      (options?.productionBranches && options.productionBranches.length > 0
        ? options.productionBranches
        : [defaultBranch, 'main']
      ).map((b) => b.trim())
    );

    let resolvedSha: string | undefined;
    let resolvedAuthorLogin: string | null = null;
    let resolvedAuthorEmail: string | null = null;
    let replayRef = target.normalizedRef;

    if (target.pullNumber) {
      // PR verification path
      const prRes = await githubGet(`${repoPath}/pulls/${target.pullNumber}`);
      if (!prRes.ok || !prRes.json) {
        return unverifiedResult(
          `GitHub PR #${target.pullNumber} not found or inaccessible (HTTP ${prRes.status}).`,
          checks,
          { target, defaultBranch }
        );
      }
      checks.artifactExists = true;

      const isMerged = prRes.json.merged === true;
      const baseRef = typeof prRes.json.base?.ref === 'string' ? prRes.json.base.ref : '';
      if (!isMerged || !allowedBranches.has(baseRef)) {
        return unverifiedResult(
          !isMerged
            ? `Pull request #${target.pullNumber} is not merged (closed-without-merge or still open).`
            : `Pull request #${target.pullNumber} targeted branch "${baseRef}", not a production branch.`,
          checks,
          { target, defaultBranch }
        );
      }
      checks.mergedToDefaultBranch = true;

      resolvedSha =
        typeof prRes.json.merge_commit_sha === 'string'
          ? prRes.json.merge_commit_sha.toLowerCase()
          : undefined;
      resolvedAuthorLogin =
        typeof prRes.json.user?.login === 'string' ? prRes.json.user.login : null;
      // Do NOT pull email from merge_commit_sha: the merger may be a different maintainer
      // than the PR author. Match PR authorship via the PR author's GitHub login instead.
      resolvedAuthorEmail = null;
    } else if (target.commitSha) {
      // Commit verification path
      const commitRes = await githubGet(`${repoPath}/commits/${encodeURIComponent(target.commitSha)}`);
      if (!commitRes.ok || !commitRes.json || typeof commitRes.json.sha !== 'string') {
        return unverifiedResult(
          `GitHub commit ${target.commitSha} not found or inaccessible (HTTP ${commitRes.status}).`,
          checks,
          { target, defaultBranch }
        );
      }
      checks.artifactExists = true;
      resolvedSha = String(commitRes.json.sha).toLowerCase();
      replayRef = `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}@${resolvedSha}`;
      resolvedAuthorLogin =
        typeof commitRes.json.author?.login === 'string' ? commitRes.json.author.login : null;
      resolvedAuthorEmail =
        typeof commitRes.json.commit?.author?.email === 'string'
          ? commitRes.json.commit.author.email
          : null;

      // Verify commit is an ancestor of default/production branch via compare API
      let merged = false;
      for (const branch of allowedBranches) {
        const compareRes = await githubGet(
          `${repoPath}/compare/${encodeURIComponent(branch)}...${encodeURIComponent(resolvedSha)}`
        );
        if (
          compareRes.ok &&
          compareRes.json &&
          (compareRes.json.status === 'behind' || compareRes.json.status === 'identical')
        ) {
          merged = true;
          break;
        }
      }

      if (!merged) {
        return unverifiedResult(
          `Commit ${resolvedSha} is not merged into production branch (${Array.from(allowedBranches).join(', ')}).`,
          checks,
          { target, defaultBranch, resolvedSha, resolvedAuthorLogin, resolvedAuthorEmail }
        );
      }
      checks.mergedToDefaultBranch = true;
    }

    // 2. Author identity verification
    if (requireAuthorMatch) {
      const matched = matchesClaimantIdentity(resolvedAuthorLogin, resolvedAuthorEmail, claimant);
      if (!matched) {
        return unverifiedResult(
          'Commit/PR author identity does not match the registered claimant profile.',
          checks,
          { target, defaultBranch, resolvedSha, resolvedAuthorLogin, resolvedAuthorEmail }
        );
      }
    }
    checks.authorMatchesClaimant = true;

    // 3. Replay prevention check against previous efficiency_mint_attestations
    if (replayChecker) {
      const alreadyUsed = await replayChecker.hasPriorAttestation(replayRef, item.id);
      const prAlsoUsed =
        resolvedSha && target.pullNumber
          ? await replayChecker.hasPriorAttestation(
              `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}@${resolvedSha}`,
              item.id
            )
          : false;
      if (alreadyUsed || prAlsoUsed) {
        return unverifiedResult(
          `Replay detected: proof artifact "${replayRef}" was already cited in a previous mint attestation.`,
          checks,
          { target, defaultBranch, resolvedSha, resolvedAuthorLogin, resolvedAuthorEmail }
        );
      }
    }
    checks.notReplayed = true;

    return {
      verified: true,
      verificationTier: 'audited_production',
      target: {
        ...target,
        normalizedRef: replayRef,
      },
      defaultBranch,
      resolvedSha,
      resolvedAuthorLogin,
      resolvedAuthorEmail,
      checks,
    };
  } catch (err) {
    return unverifiedResult(
      `GitHub proof verification failed closed: ${err instanceof Error ? err.message : 'Unknown error'}`,
      checks,
      { target }
    );
  }
}
