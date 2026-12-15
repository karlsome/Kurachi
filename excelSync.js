// Master Excel sync (Google Drive): 第一工場 material blocks + product (加工品) plan.
// Shared by the server routes (Sync buttons post data parsed in the browser) and by
// scripts/nightly-excel-sync.js (Render Cron Job, 02:00 JST), which does the same
// parsing in Node. Keep the parsers identical to freyaAdmin2:
//   - parseFirstFactory  = FirstFactoryPage.jsx handleSyncExcel (steps 2)
//   - parseProductBlocks = src/utils/excelProductPlan.js parseProductBlocks
const { ObjectId } = require('mongodb');

const EXCEL_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// ─── Excel file ───────────────────────────────────────────────────────────────
function getDriveClient() {
  const { google } = require('googleapis');
  const clientEmail = process.env.HABA_EXTRACTOR_CLIENT_EMAIL;
  let privateKey = process.env.HABA_EXTRACTOR_PRIVATE_KEY;
  if (!clientEmail || !privateKey) throw new Error('Missing HABA_EXTRACTOR_CLIENT_EMAIL or HABA_EXTRACTOR_PRIVATE_KEY');
  if (privateKey.includes('\\n')) privateKey = privateKey.replace(/\\n/g, '\n');
  const auth = new google.auth.GoogleAuth({
    credentials: { client_email: clientEmail, private_key: privateKey },
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
  });
  return google.drive({ version: 'v3', auth });
}

// Whole file as a Buffer (Google Sheet -> exported as .xlsx, uploaded .xlsx -> as is).
async function downloadMasterExcel(drive, fileId) {
  const meta = await drive.files.get({ fileId, fields: 'mimeType', supportsAllDrives: true });
  const response = meta.data.mimeType === 'application/vnd.google-apps.spreadsheet'
    ? await drive.files.export({ fileId, mimeType: EXCEL_MIME }, { responseType: 'arraybuffer' })
    : await drive.files.get({ fileId, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
  return Buffer.from(response.data);
}

const sheetNameFor = (month) => {
  const [year, m] = month.split('-');
  return `${year}年${parseInt(m, 10)}月`;
};

// ─── Parsers (same as the browser) ────────────────────────────────────────────
// 第一工場: a block starts at a 20-character code in column B; its first 受注/出荷
// row = orders, its first 生産 row = production (columns F.. = days 1..31).
function parseFirstFactory(rows, month) {
  const parsedData = [];
  let currentBlock = null;
  let hasFoundOrders = false;
  let hasFoundProd = false;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const valB = String(row[1] || '').trim();
    const isHinbanRow = valB.length === 20 && /^[A-Z0-9/*\-.]+$/.test(valB);
    if (isHinbanRow) {
      if (currentBlock) parsedData.push(currentBlock);
      currentBlock = {
        id: Date.now().toString() + Math.random().toString(36).substring(2, 9),
        month,
        hinban: valB,
        orders: Array(31).fill(0),
        production: Array(31).fill(0),
      };
      hasFoundOrders = false;
      hasFoundProd = false;
      continue;
    }
    if (currentBlock) {
      let rowLabel = '';
      for (let c = 0; c < 6; c++) if (row[c]) rowLabel += String(row[c]);
      const isOrderRow = rowLabel.includes('受注') || rowLabel.includes('出荷');
      const isProdRow = rowLabel.includes('生産');
      if (isOrderRow && !hasFoundOrders) {
        for (let i = 0; i < 31; i++) currentBlock.orders[i] = Number(Number(row[5 + i] || 0).toFixed(1));
        hasFoundOrders = true;
      } else if (isProdRow && !hasFoundProd) {
        for (let i = 0; i < 31; i++) currentBlock.production[i] = Number(Number(row[5 + i] || 0).toFixed(1));
        hasFoundProd = true;
      }
    }
  }
  if (currentBlock) parsedData.push(currentBlock);
  return parsedData;
}

// Product blocks: a name row, an 出荷 row, a 生産 row and an optional code row.
function parseProductBlocks(rows) {
  const blocks = [];
  const cellText = (v) => String(v ?? '').trim();
  const dayNums = (row) => Array.from({ length: 31 }, (_, i) => Number(Number(row[5 + i] || 0).toFixed(3)) || 0);
  for (let r = 0; r + 2 < rows.length; r++) {
    const l1 = cellText(rows[r + 1]?.[3]);
    const l2 = cellText(rows[r + 2]?.[3]);
    const shipRow = l1 === '出荷' || (l1 === '受注' && cellText(rows[r + 1]?.[1]).startsWith('取数'));
    if (!shipRow || l2 !== '生産') continue;
    const codeRow = rows[r + 3] || [];
    const hasCode = !['出荷', '受注'].includes(cellText(rows[r + 4]?.[3]));
    blocks.push({
      row: r + 1,
      group: cellText(rows[r][0]),
      title: cellText(rows[r][1]),
      code: hasCode ? cellText(codeRow[1]) : '',
      ship: dayNums(rows[r + 1]),
      prod: dayNums(rows[r + 2]),
    });
    r += hasCode ? 3 : 2;
  }
  return blocks;
}

// ─── Matching product blocks to masterDB ──────────────────────────────────────
const planNorm = (v) => String(v ?? '').normalize('NFKC').trim().toUpperCase();
function excelPlanKeys(title, code) {
  const out = new Set();
  [title, code].forEach((raw) => {
    let s = planNorm(raw);
    if (!s) return;
    s = s.replace(/^[A-Z*]{1,3}\//, ''); // B<customer>/ prefix
    out.add(s);
    s.split(/[\s/]+/).forEach((t) => { if (t) out.add(t); });
  });
  return out;
}
// Order: 品番 exact (also without a leading "9-"), 品番 inside a longer code, 背番号.
function matchExcelPlanBlock(keys, master) {
  let hits = master.filter((m) => m.H && (keys.has(m.H) || keys.has(m.H.replace(/^\d-/, ''))));
  if (!hits.length) hits = master.filter((m) => m.H.length >= 8 && [...keys].some((k) => k.includes(m.H)));
  if (!hits.length) hits = master.filter((m) => m.S.length >= 2 && keys.has(m.S));
  const seen = new Set();
  return hits.filter((m) => {
    if (!m.factory) return false; // masterDB record without a 工場
    const k = `${m.factory}|${m.seban}|${m.hinban}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).map((m) => ({ factory: m.factory, sebanggo: m.seban, hinban: m.hinban, by: keys.has(m.H) ? 'hinban' : (m.S && keys.has(m.S) ? 'sebanggo' : 'hinban-in-code') }));
}
function masterListFromDocs(docs) {
  return docs
    .filter((m) => m['品番'] || m['背番号'])
    .map((m) => ({ hinban: String(m['品番'] || '').trim(), seban: String(m['背番号'] || '').trim(), factory: String(m['工場'] || '').trim(), H: planNorm(m['品番']), S: planNorm(m['背番号']) }));
}

// ─── Saving ───────────────────────────────────────────────────────────────────
async function saveFirstFactory(client, month, data) {
  const collection = client.db('Sasaki_Coating_MasterDB').collection('firstFactoryProduction');
  await collection.deleteMany({ month });
  if (data.length > 0) {
    const syncedAt = new Date();
    await collection.insertMany(data.map((item) => ({ ...item, id: item.id || new ObjectId().toString(), syncedAt })));
  }
  return { count: data.length };
}

async function saveProductPlan(client, month, blocks) {
  const masterDocs = await client.db('Sasaki_Coating_MasterDB').collection('masterDB')
    .find({}, { projection: { 品番: 1, 背番号: 1, 工場: 1 } }).toArray();
  const master = masterListFromDocs(masterDocs);
  const nums = (arr) => Array.from({ length: 31 }, (_, i) => Number(Number((arr || [])[i] || 0).toFixed(3)) || 0);
  const syncedAt = new Date();
  const docs = blocks.map((b) => {
    const keys = excelPlanKeys(b.title, b.code);
    return {
      month,
      row: Number(b.row) || 0,
      group: String(b.group || '').slice(0, 80),
      title: String(b.title || '').slice(0, 200),
      code: String(b.code || '').slice(0, 120),
      ship: nums(b.ship),
      prod: nums(b.prod),
      keys: [...keys],
      matches: matchExcelPlanBlock(keys, master),
      syncedAt,
    };
  });
  const col = client.db('Sasaki_Coating_MasterDB').collection('excelProductPlan');
  await col.deleteMany({ month });
  if (docs.length) await col.insertMany(docs);
  const matched = docs.filter((d) => d.matches.length).length;
  return { blocks: docs.length, matched, unmatched: docs.length - matched };
}

// ─── Schedule check (same as the browser report after a sync) ─────────────────
// Saved 第一工場 schedules whose rolls no longer match the new Excel numbers.
function scheduleDateString(month, date) {
  return `${month}-${String(date).padStart(2, '0')}`;
}
async function computeScheduleImpact(client, month, parsedData) {
  const schedules = client.db('submittedDB').collection('firstFactorySchedule');
  const byHinban = new Map(parsedData.map((i) => [i.hinban, i]));
  const impact = [];

  const monthDocs = await schedules.find({ type: 'dailySchedule', month }, { projection: { month: 1, date: 1, scheduleOrder: 1 } }).toArray();
  monthDocs.forEach((sched) => {
    const dayNum = Number(sched.date);
    if (!dayNum || !Array.isArray(sched.scheduleOrder) || sched.scheduleOrder.length === 0) return;
    const dayKey = scheduleDateString(month, dayNum);
    const ownRolls = sched.scheduleOrder.filter((i) => i.type === 'hinban' && i.hinban && (!i.sourceDate || i.sourceDate === dayKey));
    const issues = [];
    [...new Set(ownRolls.map((i) => i.hinban))].forEach((hinban) => {
      const scheduledMeters = ownRolls.filter((i) => i.hinban === hinban).reduce((s, r) => s + (Number(r.meters) || 0), 0);
      const found = byHinban.get(hinban);
      if (!found) {
        issues.push({ hinban, type: 'missing', text: 'Not found in Excel dataset for this month' });
        return;
      }
      const prodQty = found.production[dayNum - 1] || 0;
      if (prodQty === 0) {
        const otherDays = [];
        for (let d = 1; d <= 31; d++) if ((found.production[d - 1] || 0) > 0) otherDays.push(`${d}th (${found.production[d - 1]}m)`);
        issues.push({
          hinban,
          type: 'moved_or_zero',
          text: otherDays.length ? `Moved in Excel to: Day ${otherDays.join(', ')} (0m on Day ${dayNum})` : 'Excel production reduced to 0m',
        });
      } else if (Number(prodQty.toFixed(1)) !== Number(scheduledMeters.toFixed(1))) {
        issues.push({ hinban, type: 'qty_mismatch', text: `Quantity changed: Scheduled ${scheduledMeters}m → Excel ${prodQty}m` });
      }
    });
    if (issues.length) impact.push({ date: dayNum, dateKey: dayKey, issues });
  });

  // rolls taken from this month's plan into another day ("11/19分")
  const srcDocs = await schedules.find(
    { type: 'dailySchedule', 'scheduleOrder.sourceDate': { $regex: `^${month}-` } },
    { projection: { month: 1, date: 1, scheduleOrder: 1 } }
  ).toArray();
  srcDocs.forEach((doc) => {
    const dateStr = scheduleDateString(doc.month, doc.date);
    const bySrc = {};
    (doc.scheduleOrder || [])
      .filter((i) => i && i.type !== 'setup' && i.hinban && i.sourceDate && i.sourceDate.startsWith(`${month}-`) && i.sourceDate !== dateStr)
      .forEach((r) => {
        const k = `${r.hinban}|${r.sourceDate}`;
        if (!bySrc[k]) bySrc[k] = { hinban: r.hinban, src: r.sourceDate, meters: 0 };
        bySrc[k].meters += Number(r.meters) || 0;
      });
    const issues = [];
    Object.values(bySrc).forEach(({ hinban, src, meters }) => {
      const label = `${Number(src.slice(5, 7))}/${Number(src.slice(8, 10))}分`;
      const scheduled = Number(meters.toFixed(1));
      const found = byHinban.get(hinban);
      const qty = found ? Number((found.production[Number(src.slice(8, 10)) - 1] || 0).toFixed(1)) : 0;
      if (!found) issues.push({ hinban, type: 'missing', text: `${label}: Not found in Excel dataset for ${month}` });
      else if (qty === 0) issues.push({ hinban, type: 'moved_or_zero', text: `${label}: Excel production for ${src} is now 0m` });
      else if (qty !== scheduled) issues.push({ hinban, type: 'qty_mismatch', text: `${label}: Quantity changed: Scheduled ${scheduled}m → Excel ${qty}m` });
    });
    if (!issues.length) return;
    const existing = impact.find((x) => x.dateKey === dateStr);
    if (existing) existing.issues.push(...issues);
    else impact.push({ date: Number(dateStr.slice(8, 10)), dateKey: dateStr, issues });
  });

  return impact.sort((a, b) => a.dateKey.localeCompare(b.dateKey));
}

// ─── Nightly run ──────────────────────────────────────────────────────────────
// months: ['YYYY-MM', ...]; a month whose sheet is missing is skipped (not an error
// for next month, which may not exist yet). dryRun: parse + check only, no writes.
async function runExcelSync({ client, months, fileId, trigger = 'nightly', dryRun = false, log = console.log }) {
  const XLSX = require('xlsx');
  const startedAt = new Date();
  const t0 = Date.now();
  const drive = getDriveClient();
  const buffer = await downloadMasterExcel(drive, fileId);
  log(`downloaded ${(buffer.length / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const wanted = months.map(sheetNameFor);
  const workbook = XLSX.read(buffer, { type: 'buffer', sheets: wanted, dense: true, cellFormula: false, cellHTML: false, cellText: false, cellStyles: false, cellDates: false, bookVBA: false });
  const results = [];
  for (const month of months) {
    const sheet = workbook.Sheets[sheetNameFor(month)];
    if (!sheet) {
      results.push({ month, ok: false, skipped: true, error: `sheet ${sheetNameFor(month)} not found` });
      log(`${month}: sheet not found, skipped`);
      continue;
    }
    try {
      const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
      const firstFactory = parseFirstFactory(rows, month);
      const products = parseProductBlocks(rows);
      const impact = await computeScheduleImpact(client, month, firstFactory);
      let plan = { blocks: products.length, matched: null };
      if (!dryRun) {
        await saveFirstFactory(client, month, firstFactory);
        plan = await saveProductPlan(client, month, products);
      }
      results.push({ month, ok: true, firstFactory: firstFactory.length, productBlocks: plan.blocks, matched: plan.matched, impact });
      log(`${month}: 第一工場 ${firstFactory.length}, product blocks ${plan.blocks}${plan.matched != null ? ` (${plan.matched} matched)` : ''}, schedule changes on ${impact.length} day(s)${dryRun ? ' [dry run, nothing saved]' : ''}`);
    } catch (err) {
      results.push({ month, ok: false, error: err.message });
      log(`${month}: FAILED ${err.message}`);
    }
  }
  const report = {
    trigger,
    startedAt,
    finishedAt: new Date(),
    seconds: Math.round((Date.now() - t0) / 100) / 10,
    ok: results.every((r) => r.ok || r.skipped),
    results,
    impactCount: results.reduce((n, r) => n + (r.impact?.length || 0), 0),
    dismissedAt: null,
    dismissedBy: null,
  };
  if (!dryRun) await client.db('Sasaki_Coating_MasterDB').collection('excelSyncLog').insertOne(report);
  return report;
}

module.exports = {
  getDriveClient,
  downloadMasterExcel,
  sheetNameFor,
  parseFirstFactory,
  parseProductBlocks,
  planNorm,
  excelPlanKeys,
  matchExcelPlanBlock,
  masterListFromDocs,
  saveFirstFactory,
  saveProductPlan,
  computeScheduleImpact,
  runExcelSync,
};
