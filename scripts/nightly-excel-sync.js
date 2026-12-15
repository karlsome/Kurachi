#!/usr/bin/env node
// Nightly master Excel sync: Render Cron Job, schedule "0 17 * * *" (17:00 UTC = 02:00 JST).
// Does what the Sync Excel buttons do (第一工場 page + Factory List Space view):
//   - 第一工場 material blocks -> Sasaki_Coating_MasterDB.firstFactoryProduction
//   - product plan blocks     -> Sasaki_Coating_MasterDB.excelProductPlan
// for this month and next month (next month only when its sheet exists), checks saved
// 第一工場 schedules against the new numbers, and writes a report to excelSyncLog
// (the First Factory page shows its changes as a banner until someone dismisses it).
//
// Env: MONGODB_URI, GOOGLE_DRIVE_EXCEL_FILE_ID, HABA_EXTRACTOR_CLIENT_EMAIL, HABA_EXTRACTOR_PRIVATE_KEY
// Usage: node scripts/nightly-excel-sync.js [--dry-run] [--months 2026-12,2027-01]
if (process.env.NODE_ENV !== 'production') {
  try { require('dotenv').config(); } catch { /* optional */ }
}
const { MongoClient, ServerApiVersion } = require('mongodb');
const { runExcelSync } = require('../excelSync');

function jstMonths() {
  const now = new Date(Date.now() + 9 * 3600 * 1000); // JST wall clock
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const fmt = (yy, mm) => `${yy}-${String(mm + 1).padStart(2, '0')}`;
  return [fmt(y, m), m === 11 ? fmt(y + 1, 0) : fmt(y, m + 1)];
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const mi = args.indexOf('--months');
  const months = mi >= 0 ? String(args[mi + 1] || '').split(',').filter((m) => /^\d{4}-\d{2}$/.test(m)) : jstMonths();
  const uri = process.env.MONGODB_URI;
  const fileId = process.env.GOOGLE_DRIVE_EXCEL_FILE_ID;
  if (!uri) throw new Error('MONGODB_URI is not set');
  if (!fileId) throw new Error('GOOGLE_DRIVE_EXCEL_FILE_ID is not set');
  if (!months.length) throw new Error('no months');

  console.log(`[excel-sync] ${new Date().toISOString()} months=${months.join(',')}${dryRun ? ' (dry run)' : ''}`);
  const client = new MongoClient(uri, { serverApi: { version: ServerApiVersion.v1, strict: false, deprecationErrors: true } });
  await client.connect();
  try {
    const report = await runExcelSync({ client, months, fileId, trigger: 'nightly', dryRun, log: (m) => console.log(`[excel-sync] ${m}`) });
    const mem = process.memoryUsage();
    console.log(`[excel-sync] done in ${report.seconds} s, ok=${report.ok}, schedule changes on ${report.impactCount} day(s), peak rss ${(mem.rss / 1e6).toFixed(0)} MB`);
    if (dryRun) {
      report.results.forEach((r) => (r.impact || []).forEach((d) => d.issues.forEach((i) => console.log(`  ${d.dateKey} ${i.hinban}: ${i.text}`))));
    }
    if (!report.ok) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('[excel-sync] FAILED', err);
  process.exit(1);
});
