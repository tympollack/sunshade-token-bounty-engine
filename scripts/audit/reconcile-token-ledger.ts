import 'dotenv/config';
import { runLedgerReconciliation } from '../../src/lib/audit/reconcileLedger';

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const jsonOutput = args.has('--json');
  const freezeOnDiscrepancy = !args.has('--no-freeze');
  const alertOnDiscrepancy = !args.has('--no-alert');

  const report = await runLedgerReconciliation({
    dryRun,
    freezeOnDiscrepancy,
    alertOnDiscrepancy,
  });

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`=== SunShade Token Ledger Reconciliation (${report.capturedAt}) ===`);
    console.log(
      `Rows inspected: attestations=${report.rowCounts.attestations}, wallets=${report.rowCounts.wallets}, ledger=${report.rowCounts.ledgerEntries}`
    );
    console.log(`Status: ${report.balanced ? 'BALANCED (0 discrepancies)' : `DRIFT DETECTED (${report.discrepancies.length} failing invariants)`}`);
    for (const check of report.invariants) {
      const icon = check.passed ? 'PASS' : 'FAIL';
      console.log(
        `  [${icon}] ${check.label}: expected=${check.expected} actual=${check.actual} delta=${check.delta}`
      );
    }
    if (!report.balanced && !report.dryRun) {
      console.log(
        `Redemption Freeze (${report.redemptionFreeze.flagKey}): attempted=${report.redemptionFreeze.attempted} frozen=${report.redemptionFreeze.frozen}${report.redemptionFreeze.error ? ` error="${report.redemptionFreeze.error}"` : ''}`
      );
      if (report.alerts.discord) {
        console.log(`Discord Alert: sent=${report.alerts.discord.sent}${report.alerts.discord.error ? ` error="${report.alerts.discord.error}"` : ''}`);
      }
      if (report.alerts.pagerDuty) {
        console.log(`PagerDuty Alert: sent=${report.alerts.pagerDuty.sent}${report.alerts.pagerDuty.error ? ` error="${report.alerts.pagerDuty.error}"` : ''}`);
      }
    }
  }

  if (!report.balanced) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal reconciliation error:', err instanceof Error ? err.message : err);
  process.exitCode = 2;
});
