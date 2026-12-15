/**
 * Customer Management (freyaAdmin2) — customer detail, devices & software,
 * GitHub versions, change history with admin comments.
 *
 * Where data lives:
 *   Sasaki_Coating_MasterDB.masterUsers      login + devices[{name,uniqueId,brand}]
 *                                            (devices stay here: KSG server and Kinuura
 *                                            miniPC authenticate against them)
 *   Sasaki_Coating_MasterDB.softwareCatalog  our software: repo / branch / path / kind
 *   <customer dbName>.freya_customerProfile  address, contacts, admin links, notes (_id "profile")
 *   <customer dbName>.freya_devices          extra device details by uniqueId (serial, type, …)
 *   <customer dbName>.freya_software         which catalog software this customer has, on which devices
 *   <customer dbName>.freya_deviceStatus     what each device reports it runs (written by the
 *                                            customer's server from device heartbeats)
 *   <customer dbName>.freya_changeLog        every change + comments by admins
 *
 * GitHub: read-only token in env GITHUB_TOKEN (fine-grained, Contents + Metadata read).
 */
const { ObjectId } = require("mongodb");

const MASTER_DB = "Sasaki_Coating_MasterDB";
const RESERVED_DBS = new Set(["admin", "local", "config", MASTER_DB]);
const COMMENT_ROLES = new Set(["admin"]);
const PROFILE_ID = "profile";
const GITHUB_API = "https://api.github.com";
const GITHUB_TTL_MS = 5 * 60 * 1000;
const COMMITS_LOOKBACK = 30;

const SOFTWARE_KINDS = ["device-script", "web-app", "other"];
const DEVICE_TYPES = ["Raspberry Pi", "miniPC", "Tablet", "Server", "PLC", "Printer", "Other"];

// ─── small helpers ──────────────────────────────────────────────────────────
function str(value, max = 500) {
  if (value == null) return "";
  return String(value).trim().slice(0, max);
}

function cleanBy(by) {
  return { username: str(by?.username, 80) || "unknown", role: str(by?.role, 40) || "" };
}

function toObjectId(id) {
  try { return new ObjectId(String(id)); } catch { return null; }
}

function isEmptyValue(v) {
  return v == null || v === "" || (Array.isArray(v) && v.length === 0);
}

function sameValue(a, b) {
  if (isEmptyValue(a) && isEmptyValue(b)) return true; // missing, "" and [] all mean "nothing"
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Field-by-field diff of two flat objects (arrays/objects compared as a whole). */
function diffFields(before, after, fields) {
  const changes = [];
  for (const field of fields) {
    const from = before?.[field] ?? null;
    const to = after?.[field] ?? null;
    if (!sameValue(from, to)) changes.push({ field, from, to });
  }
  return changes;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validRepo(repo) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo);
}

// ─── GitHub (read-only, cached) ─────────────────────────────────────────────
const ghCache = new Map(); // key -> { at, data, immutable }

async function ghGet(path, { immutable = false } = {}) {
  const cached = ghCache.get(path);
  if (cached && (cached.immutable || Date.now() - cached.at < GITHUB_TTL_MS)) return cached.data;

  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    const err = new Error("GITHUB_TOKEN is not set on the server");
    err.code = "NO_TOKEN";
    throw err;
  }
  const res = await fetch(GITHUB_API + path, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "freya-customer-admin",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`GitHub ${res.status}: ${text.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  ghCache.set(path, { at: Date.now(), data, immutable });
  if (ghCache.size > 5000) ghCache.delete(ghCache.keys().next().value);
  return data;
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function shortCommit(c) {
  return {
    sha: c.sha,
    date: c.commit?.committer?.date || c.commit?.author?.date || null,
    message: (c.commit?.message || "").split("\n")[0].slice(0, 200),
    author: c.commit?.author?.name || c.author?.login || "",
    url: c.html_url,
  };
}

/** Recent commits on a branch (optionally only those touching `path`), newest first. */
async function recentCommits(repo, branch, path) {
  const q = new URLSearchParams({ sha: branch, per_page: String(COMMITS_LOOKBACK) });
  if (path) q.set("path", path);
  const list = await ghGet(`/repos/${repo}/commits?${q}`);
  return Array.isArray(list) ? list.map(shortCommit) : [];
}

/** Git blob SHA of `path` at `ref` (null if the file does not exist there). */
async function blobAt(repo, path, ref, immutable) {
  try {
    const data = await ghGet(`/repos/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`, { immutable });
    return data?.sha || null;
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

/** Latest version info for a catalog entry. */
async function latestFor(entry) {
  const branch = entry.branch || "main";
  const commits = await recentCommits(entry.repo, branch, entry.kind === "device-script" ? entry.path : null);
  const head = commits[0] || null;
  let blobSha = null;
  if (entry.kind === "device-script" && entry.path) blobSha = await blobAt(entry.repo, entry.path, branch, false);
  return { branch, head, blobSha, commits };
}

/** Which recent commit a device's script blob matches; index 0 = latest. */
async function matchBlob(entry, commits, runningBlob) {
  for (let i = 0; i < commits.length; i += 1) {
    const sha = await blobAt(entry.repo, entry.path, commits[i].sha, true);
    if (sha === runningBlob) return { index: i, commit: commits[i] };
  }
  return null;
}

async function fetchServerVersion(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return { commit: data?.commit || null, branch: data?.branch || null, startedAt: data?.startedAt || null };
}

// ─── Mongo helpers ──────────────────────────────────────────────────────────
async function loadCustomer(client, id) {
  const _id = toObjectId(id);
  if (!_id) return null;
  const mu = await client.db(MASTER_DB).collection("masterUsers").findOne({ _id }, { projection: { password: 0 } });
  if (!mu || !mu.dbName || RESERVED_DBS.has(mu.dbName)) return null;
  return mu;
}

async function addLog(db, entry) {
  const doc = {
    type: entry.type || "change",
    source: entry.source || "admin",
    target: entry.target || null,
    summary: str(entry.summary, 300),
    changes: entry.changes || [],
    by: entry.by,
    at: new Date(),
    comments: [],
  };
  const r = await db.collection("freya_changeLog").insertOne(doc);
  return { ...doc, _id: r.insertedId };
}

const PROFILE_FIELDS = ["companyName", "address", "phone", "website", "contacts", "adminLinks", "notes"];
const DEVICE_FIELDS = ["type", "serial", "mac", "hostname", "ip", "location", "installedAt", "notes"];
const SOFTWARE_FIELDS = ["catalogKey", "deviceIds", "url", "versionUrl", "notes"];
const ACCOUNT_FIELDS = ["company", "email", "validUntil", "dbName", "devices"];

function cleanProfile(input = {}) {
  return {
    companyName: str(input.companyName, 200),
    address: str(input.address, 500),
    phone: str(input.phone, 60),
    website: str(input.website, 300),
    contacts: (Array.isArray(input.contacts) ? input.contacts : []).slice(0, 50).map((c) => ({
      name: str(c?.name, 120),
      role: str(c?.role, 120),
      phone: str(c?.phone, 60),
      email: str(c?.email, 200),
      notes: str(c?.notes, 500),
    })).filter((c) => c.name || c.phone || c.email),
    adminLinks: (Array.isArray(input.adminLinks) ? input.adminLinks : []).slice(0, 30).map((l) => ({
      label: str(l?.label, 120),
      url: str(l?.url, 500),
    })).filter((l) => l.url),
    notes: str(input.notes, 5000),
  };
}

function cleanDevice(input = {}) {
  const type = str(input.type, 40);
  return {
    type: DEVICE_TYPES.includes(type) ? type : (type ? "Other" : ""),
    serial: str(input.serial, 120),
    mac: str(input.mac, 60),
    hostname: str(input.hostname, 120),
    ip: str(input.ip, 60),
    location: str(input.location, 200),
    installedAt: str(input.installedAt, 20),
    notes: str(input.notes, 2000),
  };
}

function cleanSoftware(input = {}) {
  return {
    catalogKey: str(input.catalogKey, 80),
    deviceIds: (Array.isArray(input.deviceIds) ? input.deviceIds : []).map((d) => str(d, 40)).filter(Boolean).slice(0, 500),
    url: str(input.url, 500),
    versionUrl: str(input.versionUrl, 500),
    notes: str(input.notes, 2000),
  };
}

function cleanCatalog(input = {}) {
  const kind = SOFTWARE_KINDS.includes(input.kind) ? input.kind : "other";
  return {
    key: str(input.key, 80).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, ""),
    name: str(input.name, 200),
    kind,
    repo: str(input.repo, 200),
    branch: str(input.branch, 120) || "main",
    path: str(input.path, 300),
    runsOn: str(input.runsOn, 60),
    description: str(input.description, 2000),
  };
}

// ─── routes ─────────────────────────────────────────────────────────────────
function registerCustomerAdminRoutes(app, client) {
  const base = "/api/customer-admin";
  const master = () => client.db(MASTER_DB);

  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      console.error(`[customer-admin] ${req.method} ${req.path}:`, err);
      res.status(500).json({ error: err.message || "Server error" });
    }
  };

  const withCustomer = (fn) => wrap(async (req, res) => {
    const customer = await loadCustomer(client, req.params.id);
    if (!customer) return res.status(404).json({ error: "Customer not found" });
    return fn(req, res, customer, client.db(customer.dbName));
  });

  // List — server-side search, sort, paging (for 1000+ customers)
  app.get(`${base}/customers`, wrap(async (req, res) => {
    const q = str(req.query.q, 100);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const sortable = new Set(["username", "company", "email", "validUntil", "dbName", "createdAt"]);
    const sortKey = sortable.has(req.query.sort) ? req.query.sort : "company";
    const dir = req.query.dir === "desc" ? -1 : 1;
    const filter = q
      ? { $or: ["username", "company", "email", "dbName", "devices.uniqueId", "devices.name"].map((f) => ({ [f]: { $regex: escapeRegex(q), $options: "i" } })) }
      : {};
    const col = master().collection("masterUsers");
    const [rows, total] = await Promise.all([
      col.find(filter, { projection: { password: 0 } }).sort({ [sortKey]: dir, _id: 1 }).skip((page - 1) * limit).limit(limit).toArray(),
      col.countDocuments(filter),
    ]);
    res.json({ rows, total, page, limit });
  }));

  // Detail
  app.get(`${base}/customers/:id`, withCustomer(async (req, res, customer, db) => {
    const [profile, deviceDocs, statusDocs, software, catalog] = await Promise.all([
      db.collection("freya_customerProfile").findOne({ _id: PROFILE_ID }),
      db.collection("freya_devices").find().toArray(),
      db.collection("freya_deviceStatus").find().toArray(),
      db.collection("freya_software").find().sort({ createdAt: 1 }).toArray(),
      master().collection("softwareCatalog").find().sort({ name: 1 }).toArray(),
    ]);
    const detailById = new Map(deviceDocs.map((d) => [d.uniqueId, d]));
    const devices = (customer.devices || []).map((d) => ({
      ...d,
      details: detailById.get(d.uniqueId) || null,
      status: statusDocs.filter((s) => s.uniqueId === d.uniqueId),
    }));
    res.json({
      customer,
      profile: profile || null,
      devices,
      software,
      catalog,
      deviceTypes: DEVICE_TYPES,
    });
  }));

  // Account fields (same as legacy /updateMasterUser, but logged)
  app.put(`${base}/customers/:id/account`, withCustomer(async (req, res, customer, db) => {
    const body = req.body || {};
    const devices = (Array.isArray(body.devices) ? body.devices : []).map((d) => ({
      name: str(d?.name, 120), uniqueId: str(d?.uniqueId, 40), brand: str(d?.brand, 120),
    })).filter((d) => d.uniqueId);
    const ids = devices.map((d) => d.uniqueId);
    if (new Set(ids).size !== ids.length) return res.status(400).json({ error: "Duplicate device ID" });
    const next = {
      company: str(body.company, 200),
      email: str(body.email, 200),
      validUntil: body.validUntil ? new Date(body.validUntil) : null,
      dbName: customer.dbName, // the database cannot be renamed from here
      devices,
    };
    if (next.validUntil && Number.isNaN(next.validUntil.getTime())) return res.status(400).json({ error: "Invalid date" });
    const before = { ...customer, validUntil: customer.validUntil ? new Date(customer.validUntil).toISOString().slice(0, 10) : null };
    const after = { ...next, validUntil: next.validUntil ? next.validUntil.toISOString().slice(0, 10) : null };
    const changes = diffFields(before, after, ACCOUNT_FIELDS);
    if (!changes.length) return res.json({ ok: true, changed: false });
    await master().collection("masterUsers").updateOne({ _id: customer._id }, { $set: next });
    const entry = await addLog(db, {
      target: { kind: "account" }, summary: "Account updated", changes, by: cleanBy(body.by),
    });
    res.json({ ok: true, changed: true, entry });
  }));

  // Profile
  app.put(`${base}/customers/:id/profile`, withCustomer(async (req, res, customer, db) => {
    const col = db.collection("freya_customerProfile");
    const before = await col.findOne({ _id: PROFILE_ID });
    const next = cleanProfile(req.body?.profile);
    const changes = diffFields(before, next, PROFILE_FIELDS);
    if (!changes.length) return res.json({ ok: true, changed: false });
    const by = cleanBy(req.body?.by);
    await col.updateOne(
      { _id: PROFILE_ID },
      { $set: { ...next, updatedAt: new Date(), updatedBy: by }, $setOnInsert: { createdAt: new Date() } },
      { upsert: true },
    );
    const entry = await addLog(db, { target: { kind: "profile" }, summary: "Profile updated", changes, by });
    res.json({ ok: true, changed: true, entry });
  }));

  // Device details (device must exist in masterUsers.devices)
  app.put(`${base}/customers/:id/devices/:uniqueId`, withCustomer(async (req, res, customer, db) => {
    const uniqueId = str(req.params.uniqueId, 40);
    if (!(customer.devices || []).some((d) => d.uniqueId === uniqueId)) {
      return res.status(404).json({ error: "Device not registered for this customer" });
    }
    const col = db.collection("freya_devices");
    const before = await col.findOne({ uniqueId });
    const next = cleanDevice(req.body?.device);
    const changes = diffFields(before, next, DEVICE_FIELDS);
    if (!changes.length) return res.json({ ok: true, changed: false });
    const by = cleanBy(req.body?.by);
    await col.updateOne(
      { uniqueId },
      { $set: { uniqueId, ...next, updatedAt: new Date(), updatedBy: by }, $setOnInsert: { createdAt: new Date() } },
      { upsert: true },
    );
    const entry = await addLog(db, { target: { kind: "device", uniqueId }, summary: `Device ${uniqueId} details updated`, changes, by });
    res.json({ ok: true, changed: true, entry });
  }));

  // Customer software
  app.post(`${base}/customers/:id/software`, withCustomer(async (req, res, customer, db) => {
    const item = cleanSoftware(req.body?.item);
    const entry = await master().collection("softwareCatalog").findOne({ key: item.catalogKey });
    if (!entry) return res.status(400).json({ error: "Unknown software (catalog key)" });
    const by = cleanBy(req.body?.by);
    const r = await db.collection("freya_software").insertOne({ ...item, createdAt: new Date(), createdBy: by });
    const log = await addLog(db, {
      target: { kind: "software", softwareId: String(r.insertedId), catalogKey: item.catalogKey },
      summary: `Software added: ${entry.name}`,
      changes: diffFields({}, item, SOFTWARE_FIELDS),
      by,
    });
    res.json({ ok: true, id: r.insertedId, entry: log });
  }));

  app.put(`${base}/customers/:id/software/:sid`, withCustomer(async (req, res, customer, db) => {
    const _id = toObjectId(req.params.sid);
    if (!_id) return res.status(400).json({ error: "Bad id" });
    const col = db.collection("freya_software");
    const before = await col.findOne({ _id });
    if (!before) return res.status(404).json({ error: "Not found" });
    const next = { ...cleanSoftware(req.body?.item), catalogKey: before.catalogKey };
    const changes = diffFields(before, next, SOFTWARE_FIELDS);
    if (!changes.length) return res.json({ ok: true, changed: false });
    const by = cleanBy(req.body?.by);
    await col.updateOne({ _id }, { $set: { ...next, updatedAt: new Date(), updatedBy: by } });
    const entry = await addLog(db, {
      target: { kind: "software", softwareId: String(_id), catalogKey: before.catalogKey },
      summary: `Software updated: ${before.catalogKey}`,
      changes,
      by,
    });
    res.json({ ok: true, changed: true, entry });
  }));

  app.delete(`${base}/customers/:id/software/:sid`, withCustomer(async (req, res, customer, db) => {
    const _id = toObjectId(req.params.sid);
    if (!_id) return res.status(400).json({ error: "Bad id" });
    const col = db.collection("freya_software");
    const before = await col.findOne({ _id });
    if (!before) return res.status(404).json({ error: "Not found" });
    await col.deleteOne({ _id });
    const entry = await addLog(db, {
      target: { kind: "software", softwareId: String(_id), catalogKey: before.catalogKey },
      summary: `Software removed: ${before.catalogKey}`,
      changes: diffFields(before, {}, SOFTWARE_FIELDS),
      by: cleanBy(req.body?.by),
    });
    res.json({ ok: true, entry });
  }));

  // Versions: GitHub latest vs what each device / server runs
  app.get(`${base}/customers/:id/versions`, withCustomer(async (req, res, customer, db) => {
    const [software, statusDocs, catalog] = await Promise.all([
      db.collection("freya_software").find().toArray(),
      db.collection("freya_deviceStatus").find().toArray(),
      master().collection("softwareCatalog").find().toArray(),
    ]);
    const catalogByKey = new Map(catalog.map((c) => [c.key, c]));
    const results = [];

    for (const item of software) {
      const entry = catalogByKey.get(item.catalogKey);
      const out = { softwareId: String(item._id), catalogKey: item.catalogKey, latest: null, error: null, devices: [], server: null };
      results.push(out);
      if (!entry || !entry.repo || !validRepo(entry.repo)) {
        out.error = entry ? "No GitHub repo set in the catalog" : "Unknown software";
        continue;
      }
      let latest;
      try {
        latest = await latestFor(entry);
        out.latest = { branch: latest.branch, head: latest.head, blobSha: latest.blobSha, repoUrl: `https://github.com/${entry.repo}` };
      } catch (err) {
        out.error = err.code === "NO_TOKEN" ? "GitHub token not set on the server" : err.message;
        continue;
      }

      if (entry.kind === "device-script") {
        const deviceIds = item.deviceIds?.length ? item.deviceIds : (customer.devices || []).map((d) => d.uniqueId);
        for (const uniqueId of deviceIds) {
          const st = statusDocs.find((s) => s.uniqueId === uniqueId && s.path === entry.path && (!s.repo || s.repo === entry.repo));
          const row = { uniqueId, state: "not-reporting", lastSeen: st?.lastSeen || null, blobSha: st?.blobSha || null, running: null, behindBy: null, hostname: st?.hostname || null, ip: st?.ip || null };
          if (st?.blobSha) {
            if (latest.blobSha && st.blobSha === latest.blobSha) {
              row.state = "up-to-date";
              row.running = latest.head;
              row.behindBy = 0;
            } else {
              try {
                const match = await matchBlob(entry, latest.commits, st.blobSha);
                if (match) {
                  row.state = match.index === 0 ? "up-to-date" : "behind";
                  row.running = match.commit;
                  row.behindBy = match.index;
                } else {
                  row.state = "unknown-version"; // edited on the device, or older than the lookback
                }
              } catch (err) {
                row.state = "error";
                row.error = err.message;
              }
            }
          }
          out.devices.push(row);
        }
      } else if (entry.kind === "web-app" && item.versionUrl) {
        const server = { url: item.versionUrl, state: "unreachable", running: null, behindBy: null };
        try {
          const v = await fetchServerVersion(item.versionUrl);
          if (!v.commit) {
            server.state = "no-version";
          } else {
            const index = latest.commits.findIndex((c) => c.sha === v.commit);
            server.running = index >= 0 ? latest.commits[index] : { sha: v.commit };
            server.behindBy = index >= 0 ? index : null;
            server.state = index === 0 ? "up-to-date" : index > 0 ? "behind" : "unknown-version";
          }
          server.startedAt = v.startedAt;
        } catch (err) {
          server.error = err.message;
        }
        out.server = server;
      }
    }
    res.json({ results, checkedAt: new Date() });
  }));

  // History + comments
  app.get(`${base}/customers/:id/history`, withCustomer(async (req, res, customer, db) => {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const filter = {};
    if (req.query.type) filter.type = str(req.query.type, 40);
    if (req.query.before) {
      const before = new Date(req.query.before);
      if (!Number.isNaN(before.getTime())) filter.at = { $lt: before };
    }
    if (req.query.uniqueId) filter["target.uniqueId"] = str(req.query.uniqueId, 40);
    const rows = await db.collection("freya_changeLog").find(filter).sort({ at: -1 }).limit(limit + 1).toArray();
    res.json({ rows: rows.slice(0, limit), hasMore: rows.length > limit });
  }));

  app.post(`${base}/customers/:id/history/:entryId/comments`, withCustomer(async (req, res, customer, db) => {
    const _id = toObjectId(req.params.entryId);
    const by = cleanBy(req.body?.by);
    const text = str(req.body?.text, 4000);
    if (!_id) return res.status(400).json({ error: "Bad id" });
    if (!COMMENT_ROLES.has(by.role)) return res.status(403).json({ error: "Only admins can comment" });
    if (!text) return res.status(400).json({ error: "Comment is empty" });
    const comment = { _id: new ObjectId(), text, by, at: new Date() };
    const r = await db.collection("freya_changeLog").updateOne({ _id }, { $push: { comments: comment } });
    if (!r.matchedCount) return res.status(404).json({ error: "Entry not found" });
    res.json({ ok: true, comment });
  }));

  app.delete(`${base}/customers/:id/history/:entryId/comments/:commentId`, withCustomer(async (req, res, customer, db) => {
    const _id = toObjectId(req.params.entryId);
    const commentId = toObjectId(req.params.commentId);
    const by = cleanBy(req.body?.by);
    if (!_id || !commentId) return res.status(400).json({ error: "Bad id" });
    // Only the author can remove their own comment
    const r = await db.collection("freya_changeLog").updateOne(
      { _id },
      { $pull: { comments: { _id: commentId, "by.username": by.username } } },
    );
    if (!r.modifiedCount) return res.status(404).json({ error: "Comment not found (or not yours)" });
    res.json({ ok: true });
  }));

  // Software catalog (shared by all customers)
  app.get(`${base}/catalog`, wrap(async (req, res) => {
    const rows = await master().collection("softwareCatalog").find().sort({ name: 1 }).toArray();
    res.json({ rows, kinds: SOFTWARE_KINDS, deviceTypes: DEVICE_TYPES, githubConfigured: Boolean(process.env.GITHUB_TOKEN) });
  }));

  app.post(`${base}/catalog`, wrap(async (req, res) => {
    const item = cleanCatalog(req.body?.item);
    if (!item.key || !item.name) return res.status(400).json({ error: "Key and name are required" });
    if (item.repo && !validRepo(item.repo)) return res.status(400).json({ error: "Repo must look like owner/name" });
    if (item.kind === "device-script" && !item.path) return res.status(400).json({ error: "A device script needs a file path" });
    const col = master().collection("softwareCatalog");
    if (await col.findOne({ key: item.key })) return res.status(400).json({ error: "Key already exists" });
    const by = cleanBy(req.body?.by);
    await col.insertOne({ ...item, createdAt: new Date(), createdBy: by });
    res.json({ ok: true });
  }));

  app.put(`${base}/catalog/:key`, wrap(async (req, res) => {
    const col = master().collection("softwareCatalog");
    const before = await col.findOne({ key: str(req.params.key, 80) });
    if (!before) return res.status(404).json({ error: "Not found" });
    const item = { ...cleanCatalog(req.body?.item), key: before.key };
    if (item.repo && !validRepo(item.repo)) return res.status(400).json({ error: "Repo must look like owner/name" });
    if (item.kind === "device-script" && !item.path) return res.status(400).json({ error: "A device script needs a file path" });
    await col.updateOne({ _id: before._id }, { $set: { ...item, updatedAt: new Date(), updatedBy: cleanBy(req.body?.by) } });
    res.json({ ok: true });
  }));

  app.delete(`${base}/catalog/:key`, wrap(async (req, res) => {
    const key = str(req.params.key, 80);
    // Refuse while any customer still uses it
    const users = await master().collection("masterUsers").find({}, { projection: { dbName: 1 } }).toArray();
    for (const u of users) {
      if (!u.dbName || RESERVED_DBS.has(u.dbName)) continue;
      const used = await client.db(u.dbName).collection("freya_software").countDocuments({ catalogKey: key }, { limit: 1 });
      if (used) return res.status(400).json({ error: `Still used by ${u.dbName}` });
    }
    await master().collection("softwareCatalog").deleteOne({ key });
    res.json({ ok: true });
  }));
}

module.exports = { registerCustomerAdminRoutes, diffFields, cleanProfile, MASTER_DB };
