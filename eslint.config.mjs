// Ecosystem lint rollout adoption (2026-12): shared strict config plus the
// staged-burndown override. Strict rules are errors everywhere; the six
// judgment-call rules run at warn with an exact-count --max-warnings ratchet
// in the lint script. Promote each rule to error as its count reaches zero.
// See docs.sunshade.icu shared-architecture/lint-toolchain.
import { base } from '@digitalcanopy/eslint-config';
import { staged } from '@digitalcanopy/eslint-config/staged';

export default [
  ...base,
  staged,
];
