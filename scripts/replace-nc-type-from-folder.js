#!/usr/bin/env node
// Replace every NC program of one machine type (e.g. 1h_25 = NCC01) with the PCE files of a local folder.
//
//   1. Remove: every active ncProgramsDB record of that machine type (type slot or machine-specific) is removed the
//      way DELETE /api/nc-programs/:id does it (isActive false, Drive file moved to _history: restorable).
//      Files left in "freyaAdmin pce 2" with the type's slot name (<x>_<type>.pce) or in a machine subfolder of
//      the type (e.g. NCC01/) that no active record owns are moved to _history too.
//   2. Upload: each <背番号>.pce (or <背番号>_<type>.pce) in the folder is converted to points with freyaAdmin2's
//      pceParser.js and saved with server.js's own _ncSaveProgram as the type slot <背番号>_<type>.pce, i.e. the
//      same result as the PCE Files tab. Names that are not a 背番号 in masterDB (non-SCNA) are skipped + listed.
//
//   node scripts/replace-nc-type-from-folder.js --type 1h_25 --dir "<folder>"            dry run (writes nothing)
//   node scripts/replace-nc-type-from-folder.js --type 1h_25 --dir "<folder>" --apply    do it
//   options: --by <uploadedBy>  --parser <path to freyaAdmin2 src/utils/pceParser.js>
//            --replace-only   skip step 1: only the slots of the folder's 背番号 are replaced (their current version
//                             goes to _history inside _ncSaveProgram); every other program of the type is left alone
// Before --apply, the current records (no points) are saved to scripts/nc-backup-<type>-<time>.json.
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { pathToFileURL } = require("url");
const { Readable } = require("stream");

const ROOT = path.join(__dirname, "..");
require("dotenv").config({ path: path.join(ROOT, ".env") });
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const { google } = require("googleapis");

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const APPLY = args.includes("--apply");
const TYPE = opt("--type");
const DIR = opt("--dir");
const BY = opt("--by") || "ranile2 (folder replace)";
const REPLACE_ONLY = args.includes("--replace-only");
const PARSER = path.resolve(opt("--parser") || path.join(ROOT, "../freyaAdmin2/src/utils/pceParser.js"));
if (!/^\d+h_\d{2}$/.test(TYPE || "") || !DIR) {
  console.error('usage: --type 1h_25 --dir "<folder>" [--apply]');
  process.exit(2);
}

function buildDrive() {
  const auth = new google.auth.GoogleAuth({
    credentials: { client_email: process.env.GOOGLE_CLIENT_EMAIL, private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, "\n") },
    scopes: ["https://www.googleapis.com/auth/drive"],
  });
  return google.drive({ version: "v3", auth });
}

async function listChildren(drive, folderId, foldersOnly = false) {
  const out = [];
  let pageToken;
  do {
    const r = await drive.files.list({
      q: `'${folderId}' in parents and trashed=false and mimeType ${foldersOnly ? "=" : "!="} 'application/vnd.google-apps.folder'`,
      fields: "nextPageToken,files(id,name)", pageSize: 1000, pageToken,
      supportsAllDrives: true, includeItemsFromAllDrives: true,
    });
    out.push(...r.data.files);
    pageToken = r.data.nextPageToken;
  } while (pageToken);
  return out;
}

// server.js's point validation + NC PROGRAMS block, run with the real Drive and Mongo clients (same as migrate-pce-to-pce2.js)
function loadServerHelpers(client, drive) {
  const src = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const vStart = src.indexOf("function _validateScnaNcPoints");
  const vEnd = src.indexOf('app.post("/api/scna-nc-programs"');
  const bStart = src.indexOf("// ==================== NC PROGRAMS (non-SCNA");
  const bEnd = src.indexOf("// ==================== END NC PROGRAMS");
  if ([vStart, vEnd, bStart, bEnd].some((i) => i < 0)) throw new Error("server.js: NC PROGRAMS block not found");
  const app = { get() {}, post() {}, delete() {}, patch() {}, put() {} };
  const ctx = {
    app, client, ObjectId, Readable, DB_NAME: "Sasaki_Coating_MasterDB", _buildDriveClient: () => drive,
    console, process, Buffer, Date, Map, Set, Number, String, Array, Object, JSON, Math, Promise, Error, RegExp,
  };
  vm.createContext(ctx);
  vm.runInContext(`${src.slice(vStart, vEnd)}\n${src.slice(bStart, bEnd)}
    ;globalThis.__nc = { _validateScnaNcPoints, _ncSaveProgram, _ncFindItem, _ncRootFolder, _ncEnsureFolder, _ncMove, _ncHistoryName, _ncTypeFromRecord, _ncIsAolMachine };`, ctx);
  return ctx.__nc;
}

(async () => {
  const { parsePce } = await import(pathToFileURL(PARSER).href);
  const drive = buildDrive();
  const client = new MongoClient(process.env.MONGODB_URI, {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
    tlsAllowInvalidCertificates: true, tlsAllowInvalidHostnames: true,
  });
  await client.connect();
  const database = client.db("Sasaki_Coating_MasterDB");
  const nc = loadServerHelpers(client, drive);
  const programs = database.collection("ncProgramsDB");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const report = { mode: APPLY ? "apply" : "dry-run", type: TYPE, dir: DIR, at: new Date().toISOString(),
    machines: [], removed: [], strayFiles: [], uploaded: [], skipped: [], failed: [] };

  // Machines of this type (their machine-specific programs and Drive subfolders belong to the type too)
  const setsubi = await database.collection("setsubiDB").find({}, { projection: { name: 1, noOfHead: 1, tableLength: 1 } }).toArray();
  const machines = setsubi.filter((r) => nc._ncIsAolMachine(r.name) && (nc._ncTypeFromRecord(r) || "1h_12") === TYPE).map((r) => String(r.name).trim());
  report.machines = machines;
  console.log(`machine type ${TYPE}: ${machines.join(", ") || "(no machines)"}`);

  // ---- 1. Remove ----
  const active = REPLACE_ONLY ? [] : await programs.find(
    { isActive: true, $or: [{ machineType: TYPE }, { machine: { $in: machines } }] }, { projection: { points: 0 } }).toArray();
  if (APPLY) {
    const backup = path.join(ROOT, "scripts", `nc-backup-${TYPE}-${stamp}.json`);
    fs.writeFileSync(backup, JSON.stringify(await programs.find(
      { $or: [{ machineType: TYPE }, { machine: { $in: machines } }] }, { projection: { points: 0 } }).toArray(), null, 1));
    console.log(`backup of current records: ${backup}`);
  }
  const root = await nc._ncRootFolder(drive);
  const hist = APPLY ? await nc._ncEnsureFolder(drive, root, "_history") : null;
  const nowIso = new Date().toISOString();
  for (const doc of active) {
    const histName = nc._ncHistoryName(doc);
    report.removed.push({ id: String(doc._id), 背番号: doc.背番号, machine: doc.machine, drivePath: doc.drivePath, fileName: doc.fileName });
    if (!APPLY) continue;
    const set = { isActive: false, removedAt: nowIso, updatedAt: nowIso, removedBy: BY };
    if (doc.driveFileId) {
      try {
        await nc._ncMove(drive, doc.driveFileId, hist, histName);
        set.driveName = histName; set.drivePath = `_history/${histName}`;
      } catch (e) { console.warn(`  could not move ${doc.drivePath} to _history: ${e.message}`); }
    }
    await programs.updateOne({ _id: doc._id }, { $set: set });
  }
  console.log(`${APPLY ? "removed" : "would remove"}: ${active.length} active records`);

  // Stray files: <x>_<TYPE>.pce in the root and anything in a machine subfolder of this type, not owned by a record
  const ownedIds = new Set(active.map((d) => d.driveFileId).filter(Boolean));
  const stray = [];
  for (const f of REPLACE_ONLY ? [] : await listChildren(drive, root)) {
    if (f.name.toLowerCase().endsWith(`_${TYPE}.pce`.toLowerCase()) && !ownedIds.has(f.id)) stray.push({ ...f, where: "" });
  }
  const subfolders = REPLACE_ONLY ? [] : (await listChildren(drive, root, true)).filter((f) => machines.includes(f.name));
  for (const sf of subfolders) {
    for (const f of await listChildren(drive, sf.id)) if (!ownedIds.has(f.id)) stray.push({ ...f, where: `${sf.name}/` });
  }
  for (const f of stray) {
    const histName = `${f.where.replace("/", "_")}${f.name.replace(/\.pce$/i, "")}__untracked_${stamp}.pce`;
    report.strayFiles.push({ name: `${f.where}${f.name}`, to: `_history/${histName}` });
    if (APPLY) await nc._ncMove(drive, f.id, hist, histName);
  }
  console.log(`${APPLY ? "moved" : "would move"} to _history: ${stray.length} untracked files`);

  // ---- 2. Upload ----
  const files = fs.readdirSync(DIR).filter((n) => /\.pce$/i.test(n)).sort((a, b) => a.localeCompare(b, "ja", { numeric: true }));
  const seen = new Map();
  for (const name of files) {
    const base = name.replace(/\.pce$/i, "");
    const sebanggo = base.toLowerCase().endsWith(`_${TYPE}`.toLowerCase()) ? base.slice(0, -(TYPE.length + 1)) : base;
    const item = await nc._ncFindItem(database, sebanggo);
    if (!item) { report.skipped.push({ name, reason: "背番号 not in masterDB" }); continue; }
    if (item.工場 === "SCNA") { report.skipped.push({ name, reason: "SCNA item" }); continue; }
    if (seen.has(sebanggo)) { report.skipped.push({ name, reason: `same 背番号 as ${seen.get(sebanggo)}` }); continue; }
    seen.set(sebanggo, name);
    try {
      const buffer = fs.readFileSync(path.join(DIR, name));
      const parsed = parsePce(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
      const error = nc._validateScnaNcPoints(parsed.points);
      if (error) throw new Error(error);
      const entry = { name, sebanggo, 工場: item.工場, points: parsed.pointCount, slot: `${sebanggo}_${TYPE}.pce` };
      const cur = await programs.findOne({ 背番号: sebanggo, machineType: TYPE, machine: null, isActive: true }, { projection: { _id: 1, fileName: 1 } });
      entry.replaces = cur ? { id: String(cur._id), fileName: cur.fileName } : null;
      if (APPLY) {
        const saved = await nc._ncSaveProgram(database, drive, {
          item, sebanggo, machineType: TYPE, machine: null, fileName: name, buffer,
          points: parsed.points, layers: parsed.layers, uploadedBy: BY,
        });
        entry.id = String(saved._id);
        console.log(`saved   ${name} -> ${entry.slot}  (${item.工場}, ${parsed.pointCount} points)`);
      }
      report.uploaded.push(entry);
    } catch (e) {
      report.failed.push({ name, error: e.message });
      console.log(`FAILED  ${name}: ${e.message}`);
    }
  }
  console.log(`${APPLY ? "uploaded" : "would upload"}: ${report.uploaded.length} · failed: ${report.failed.length} · skipped: ${report.skipped.length}`);
  report.skipped.forEach((s) => console.log(`  skip ${s.name}: ${s.reason}`));
  console.log(`replaces an existing program: ${report.uploaded.filter((u) => u.replaces).length} · new slot: ${report.uploaded.filter((u) => !u.replaces).length}`);
  const out = path.join(ROOT, "scripts", `nc-replace-${TYPE}-report-${report.mode}-${stamp}.json`);
  fs.writeFileSync(out, JSON.stringify(report, null, 1));
  console.log(`report: ${out}`);
  await client.close();
})().catch((e) => { console.error(e); process.exit(1); });
