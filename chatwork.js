"use strict";

/**
 * Chatwork chat panel for freyaAdmin2 (bottom-right bubble → side panel).
 *
 * Every admin connects their OWN Chatwork account once with OAuth 2.0 (Authorization Code + PKCE,
 * confidential client). Kurachi keeps their tokens encrypted in Sasaki_Coating_MasterDB.chatworkConnections
 * and renews them on its own, so the admin stays connected across reloads until they disconnect.
 * The browser never sees a Chatwork token and never calls Chatwork directly (Chatwork's API allows no CORS).
 *
 * Who is calling: freyaAdmin2 sends "Authorization: Bearer <token>", the token /login now returns
 * (issueAdminToken below). Without a valid token no chat route answers — the rest of freyaAdmin2 is unchanged.
 *
 * Env:
 *   CHATWORK_CLIENT_ID, CHATWORK_CLIENT_SECRET  OAuth client (Chatwork › サービス連携 › OAuth)
 *   CHATWORK_REDIRECT_URI                       https://<kurachi>/api/chatwork/oauth/callback (registered in Chatwork)
 *   CHATWORK_TOKEN_KEY                          64 hex chars (32 bytes) — encrypts stored tokens (AES-256-GCM)
 *   JWT_SECRET                                  signs the freyaAdmin2 session token (must not be the default)
 *   CHATWORK_API_BASE / CHATWORK_TOKEN_URL / CHATWORK_AUTHORIZE_URL  optional overrides (tests)
 *
 * Routes (all under /api/chatwork):
 *   GET    /config                      { configured }                       (no auth)
 *   GET    /connection                  { connected, account }
 *   POST   /oauth/start                 { url }  → open in a popup
 *   GET    /oauth/callback              Chatwork redirects here; small HTML page that closes itself
 *   DELETE /connection                  forget this admin's tokens
 *   GET    /status                      /my/status (unread + mention counts for the bubble)
 *   GET    /rooms                       room list
 *   GET    /rooms/:roomId/messages      newest ≤100 messages (force=1)
 *   GET    /rooms/:roomId/members
 *   POST   /rooms/:roomId/messages      { body }
 *   PUT    /rooms/:roomId/read          { messageId }
 *   GET    /rooms/:roomId/files/:fileId { filename, filesize, download_url } (URL valid 30 s)
 *   GET    /rooms/:roomId/files/:fileId/content  image/PDF/video/PCE/DXF bytes for in-panel preview (≤ 20 MB, videos ≤ 100 MB; cached 30 min if ≤ 20 MB)
 *   POST   /rooms/:roomId/files         multipart: file (≤ 5 MB), filename, message (optional)
 */

const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const multer = require("multer");

const DEFAULT_JWT_SECRET = "your-secret-key-change-in-production";
const TOKEN_AUDIENCE = "freyaAdmin2";
const TOKEN_LIFETIME = "30d";
// Least privilege: read + post messages, read rooms/members/files, own profile + unread counts.
// offline_access = the refresh token does not expire until the admin revokes it.
const SCOPES = [
  "users.profile.me:read",
  "users.status.me:read",
  "rooms.info:read",
  "rooms.members:read",
  "rooms.messages:read",
  "rooms.messages:write",
  "rooms.files:read",
  "rooms.files:write",
  "offline_access",
];
const STATE_TTL_MS = 10 * 60 * 1000;
const CACHE_TTL = { status: 10_000, rooms: 15_000, messages: 4_000, members: 10 * 60_000 };
const USER_CHECK_TTL_MS = 5 * 60 * 1000;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // Chatwork's limit

function cfg() {
  return {
    clientId: process.env.CHATWORK_CLIENT_ID || "",
    clientSecret: process.env.CHATWORK_CLIENT_SECRET || "",
    redirectUri: process.env.CHATWORK_REDIRECT_URI || "",
    tokenKey: process.env.CHATWORK_TOKEN_KEY || "",
    jwtSecret: process.env.JWT_SECRET || "",
    apiBase: (process.env.CHATWORK_API_BASE || "https://api.chatwork.com/v2").replace(/\/$/, ""),
    tokenUrl: process.env.CHATWORK_TOKEN_URL || "https://oauth.chatwork.com/token",
    authorizeUrl: process.env.CHATWORK_AUTHORIZE_URL || "https://www.chatwork.com/packages/oauth2/login.php",
  };
}

function sessionSecret() {
  const s = cfg().jwtSecret;
  return s && s !== DEFAULT_JWT_SECRET ? s : "";
}

function missingConfig() {
  const c = cfg();
  const missing = [];
  if (!c.clientId) missing.push("CHATWORK_CLIENT_ID");
  if (!c.clientSecret) missing.push("CHATWORK_CLIENT_SECRET");
  if (!c.redirectUri) missing.push("CHATWORK_REDIRECT_URI");
  if (!/^[0-9a-f]{64}$/i.test(c.tokenKey)) missing.push("CHATWORK_TOKEN_KEY");
  if (!sessionSecret()) missing.push("JWT_SECRET");
  return missing;
}

/** Signed session token for a freyaAdmin2 admin (returned by /login). Null when JWT_SECRET is not set. */
function issueAdminToken(user) {
  const secret = sessionSecret();
  if (!secret || !user?.username) return null;
  return jwt.sign({ sub: String(user.username) }, secret, { audience: TOKEN_AUDIENCE, expiresIn: TOKEN_LIFETIME });
}

// ─── token encryption (AES-256-GCM) ─────────────────────────────────────────
function encrypt(plain) {
  const key = Buffer.from(cfg().tokenKey, "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ct].map((b) => b.toString("base64")).join(".");
}
function decrypt(blob) {
  const [iv, tag, ct] = String(blob).split(".").map((s) => Buffer.from(s, "base64"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(cfg().tokenKey, "hex"), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

class ChatworkError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function callbackPage(ok, detail = "") {
  const title = ok ? "Chatwork に接続しました / Chatwork connected" : "Chatwork に接続できませんでした / Could not connect Chatwork";
  const sub = ok
    ? "このウィンドウは自動で閉じます。/ This window closes by itself."
    : "このウィンドウを閉じて、もう一度お試しください。/ Close this window and try again.";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Chatwork</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:Inter,system-ui,-apple-system,"Hiragino Sans",sans-serif;background:#F8FAFC;color:#0F172A}
.card{max-width:420px;padding:28px 32px;border:1px solid #E2E8F0;border-radius:12px;background:#fff;text-align:center}
.icon{width:44px;height:44px;border-radius:50%;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;font-size:24px;color:#fff;background:${ok ? "#2563EB" : "#DC2626"}}
h1{font-size:16px;margin:0 0 8px}p{font-size:13px;color:#64748B;margin:0}code{display:block;margin-top:12px;font-size:12px;color:#94A3B8}</style></head>
<body><div class="card"><div class="icon">${ok ? "✓" : "!"}</div><h1>${title}</h1><p>${sub}</p>${detail ? `<code>${escapeHtml(detail)}</code>` : ""}</div>
${ok ? "<script>setTimeout(function(){window.close()},1200)</script>" : ""}</body></html>`;
}

function registerChatworkRoutes(app, client) {
  const db = () => client.db("Sasaki_Coating_MasterDB");
  const connections = () => db().collection("chatworkConnections");
  const states = () => db().collection("chatworkOAuthStates");
  const cache = new Map(); // `${username}|${key}` → { at, data }
  const refreshing = new Map(); // username → Promise (one refresh at a time per admin)
  const userSeen = new Map(); // username → last time we confirmed the admin account still exists
  let indexesReady = null;

  function ensureIndexes() {
    if (!indexesReady) {
      indexesReady = Promise.all([
        connections().createIndex({ username: 1 }, { unique: true }),
        states().createIndex({ createdAt: 1 }, { expireAfterSeconds: Math.round(STATE_TTL_MS / 1000) }),
      ]).catch((e) => {
        indexesReady = null;
        throw e;
      });
    }
    return indexesReady;
  }

  function clearCache(username, prefix = "") {
    const head = `${username}|${prefix}`;
    for (const k of cache.keys()) if (k.startsWith(head)) cache.delete(k);
  }

  async function cached(username, key, ttl, load) {
    const k = `${username}|${key}`;
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < ttl) return hit.data;
    const data = await load();
    cache.set(k, { at: Date.now(), data });
    return data;
  }

  // ── auth: freyaAdmin2 session token ──
  async function requireAdmin(req, res, next) {
    const secret = sessionSecret();
    if (!secret) return res.status(503).json({ error: "Chatwork is not set up on the server", code: "not_configured" });
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
    if (!m) return res.status(401).json({ error: "Sign in again to use Chatwork", code: "no_session" });
    let payload;
    try {
      payload = jwt.verify(m[1], secret, { audience: TOKEN_AUDIENCE });
    } catch {
      return res.status(401).json({ error: "Sign in again to use Chatwork", code: "no_session" });
    }
    const username = String(payload.sub || "");
    if (!username) return res.status(401).json({ error: "Sign in again to use Chatwork", code: "no_session" });
    try {
      const seen = userSeen.get(username);
      if (!seen || Date.now() - seen > USER_CHECK_TTL_MS) {
        await client.connect();
        const exists = await db().collection("users").findOne({ username }, { projection: { _id: 1 } });
        if (!exists) return res.status(401).json({ error: "Account not found", code: "no_session" });
        userSeen.set(username, Date.now());
      }
      await ensureIndexes();
    } catch (e) {
      console.error("[chatwork] auth check failed:", e.message);
      return res.status(500).json({ error: "Server error" });
    }
    req.chatworkUser = username;
    next();
  }

  /**
   * fetch with a time limit. Without one, a connection that dies mid-request (Wi-Fi drop, sleep) can leave a
   * request open forever, and the panel's poll waits on it. Network failures become a 503 "unreachable".
   */
  async function timedFetch(url, opts = {}, ms = 15_000) {
    try {
      return await fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
    } catch (e) {
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      throw new ChatworkError(503, timedOut ? "Chatwork did not answer in time" : "Chatwork can't be reached right now", { code: "unreachable" });
    }
  }

  // ── OAuth token endpoint ──
  async function tokenRequest(params) {
    const c = cfg();
    const res = await timedFetch(c.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams(params).toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new ChatworkError(res.status || 502, data.error_description || data.error || `token ${res.status}`, { oauthError: data.error || "" });
    }
    return data;
  }

  async function saveTokens(username, tok, extra = {}) {
    const set = {
      username,
      accessEnc: encrypt(tok.access_token),
      expiresAt: new Date(Date.now() + (Number(tok.expires_in) || 1800) * 1000),
      scope: tok.scope || "",
      updatedAt: new Date(),
      ...extra,
    };
    if (tok.refresh_token) set.refreshEnc = encrypt(tok.refresh_token);
    await connections().updateOne({ username }, { $set: set, $setOnInsert: { connectedAt: new Date() } }, { upsert: true });
  }

  async function refreshTokens(username, conn) {
    if (refreshing.has(username)) return refreshing.get(username);
    const p = (async () => {
      try {
        const tok = await tokenRequest({ grant_type: "refresh_token", refresh_token: decrypt(conn.refreshEnc) });
        await saveTokens(username, tok);
        return tok.access_token;
      } catch (e) {
        if (e.oauthError === "invalid_grant" || e.status === 400 || e.status === 401) {
          // Revoked in Chatwork (or expired): forget it so the panel asks to connect again.
          await connections().deleteOne({ username });
          clearCache(username);
          throw new ChatworkError(409, "Chatwork connection expired — connect again", { code: "not_connected" });
        }
        throw e;
      }
    })().finally(() => refreshing.delete(username));
    refreshing.set(username, p);
    return p;
  }

  async function accessToken(username, { force = false } = {}) {
    const conn = await connections().findOne({ username });
    if (!conn) throw new ChatworkError(409, "Chatwork is not connected", { code: "not_connected" });
    if (force || !conn.expiresAt || new Date(conn.expiresAt).getTime() - Date.now() < 60_000) {
      return refreshTokens(username, conn);
    }
    return decrypt(conn.accessEnc);
  }

  /** Calls the Chatwork API as this admin; renews the token once on 401. */
  async function cw(username, method, path, form) {
    const c = cfg();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await accessToken(username, { force: attempt > 0 });
      const res = await timedFetch(`${c.apiBase}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(form && !(form instanceof FormData) ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        body: !form ? undefined : form instanceof FormData ? form : new URLSearchParams(form).toString(),
      }, form instanceof FormData ? 120_000 : 15_000);
      if (res.status === 401 && attempt === 0) continue;
      if (res.status === 204) return null;
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (!res.ok) {
        const msg = (data && Array.isArray(data.errors) && data.errors.join(", ")) || `Chatwork ${res.status}`;
        const extra = {};
        if (res.status === 429) {
          const reset = Number(res.headers.get("x-ratelimit-reset"));
          extra.retryAfter = reset ? Math.max(1, reset - Math.floor(Date.now() / 1000)) : 10;
          extra.code = "rate_limited";
        }
        throw new ChatworkError(res.status === 401 ? 409 : res.status, msg, res.status === 401 ? { code: "not_connected" } : extra);
      }
      return data;
    }
    throw new ChatworkError(409, "Chatwork connection expired — connect again", { code: "not_connected" });
  }

  function sendError(res, e) {
    const status = Number(e.status) >= 400 && Number(e.status) < 600 ? Number(e.status) : 500;
    if (status >= 500) console.error("[chatwork]", e.message);
    if (e.retryAfter) res.set("Retry-After", String(e.retryAfter));
    res.status(status).json({ error: e.message || "Chatwork error", code: e.code || undefined, retryAfter: e.retryAfter || undefined });
  }

  const roomIdOk = (s) => /^\d{1,20}$/.test(String(s));
  const route = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      sendError(res, e);
    }
  };

  // ── routes ──
  app.get("/api/chatwork/config", (req, res) => {
    res.json({ configured: missingConfig().length === 0 });
  });

  app.get("/api/chatwork/connection", requireAdmin, route(async (req, res) => {
    const conn = await connections().findOne({ username: req.chatworkUser }, { projection: { account: 1, connectedAt: 1 } });
    res.json({ configured: missingConfig().length === 0, connected: Boolean(conn), account: conn?.account || null, connectedAt: conn?.connectedAt || null });
  }));

  app.post("/api/chatwork/oauth/start", requireAdmin, route(async (req, res) => {
    const missing = missingConfig();
    if (missing.length) {
      console.warn("[chatwork] not configured, missing:", missing.join(", "));
      return res.status(503).json({ error: "Chatwork is not set up on the server", code: "not_configured" });
    }
    const c = cfg();
    const state = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
    await states().insertOne({ _id: state, username: req.chatworkUser, verifier, createdAt: new Date() });
    const url = `${c.authorizeUrl}?${new URLSearchParams({
      response_type: "code",
      client_id: c.clientId,
      redirect_uri: c.redirectUri,
      scope: SCOPES.join(" "),
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    })}`;
    res.json({ url });
  }));

  app.get("/api/chatwork/oauth/callback", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const state = String(req.query.state || "");
    try {
      await client.connect();
      await ensureIndexes();
      const saved = state ? await states().findOneAndDelete({ _id: state }) : null;
      const st = saved && saved.value !== undefined ? saved.value : saved; // driver v4 returns { value }
      if (!st || Date.now() - new Date(st.createdAt).getTime() > STATE_TTL_MS) {
        return res.status(400).send(callbackPage(false, "Link expired — start again from freyaAdmin2"));
      }
      if (req.query.error) {
        return res.status(400).send(callbackPage(false, req.query.error === "access_denied" ? "Access was not allowed" : String(req.query.error)));
      }
      const code = String(req.query.code || "");
      if (!code) return res.status(400).send(callbackPage(false, "No code"));
      const tok = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: cfg().redirectUri, code_verifier: st.verifier });
      const meRes = await timedFetch(`${cfg().apiBase}/me`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
      const me = meRes.ok ? await meRes.json() : {};
      await saveTokens(st.username, tok, {
        account: {
          accountId: me.account_id || null,
          name: me.name || "",
          avatar: me.avatar_image_url || "",
          organization: me.organization_name || "",
          myRoomId: me.room_id || null,
        },
      });
      clearCache(st.username);
      res.send(callbackPage(true));
    } catch (e) {
      console.error("[chatwork] callback failed:", e.message);
      res.status(500).send(callbackPage(false, e.message));
    }
  });

  app.delete("/api/chatwork/connection", requireAdmin, route(async (req, res) => {
    await connections().deleteOne({ username: req.chatworkUser });
    clearCache(req.chatworkUser);
    res.json({ ok: true });
  }));

  app.get("/api/chatwork/status", requireAdmin, route(async (req, res) => {
    res.json(await cached(req.chatworkUser, "status", CACHE_TTL.status, () => cw(req.chatworkUser, "GET", "/my/status")));
  }));

  app.get("/api/chatwork/rooms", requireAdmin, route(async (req, res) => {
    const rooms = await cached(req.chatworkUser, "rooms", CACHE_TTL.rooms, () => cw(req.chatworkUser, "GET", "/rooms"));
    res.json({ rooms: Array.isArray(rooms) ? rooms : [] });
  }));

  app.get("/api/chatwork/rooms/:roomId/messages", requireAdmin, route(async (req, res) => {
    const { roomId } = req.params;
    if (!roomIdOk(roomId)) return res.status(400).json({ error: "bad room" });
    const msgs = await cached(req.chatworkUser, `messages:${roomId}`, CACHE_TTL.messages, () =>
      cw(req.chatworkUser, "GET", `/rooms/${roomId}/messages?force=1`)
    );
    res.json({ messages: Array.isArray(msgs) ? msgs : [] });
  }));

  app.get("/api/chatwork/rooms/:roomId/members", requireAdmin, route(async (req, res) => {
    const { roomId } = req.params;
    if (!roomIdOk(roomId)) return res.status(400).json({ error: "bad room" });
    const members = await cached(req.chatworkUser, `members:${roomId}`, CACHE_TTL.members, () => cw(req.chatworkUser, "GET", `/rooms/${roomId}/members`));
    res.json({ members: Array.isArray(members) ? members : [] });
  }));

  app.post("/api/chatwork/rooms/:roomId/messages", requireAdmin, route(async (req, res) => {
    const { roomId } = req.params;
    if (!roomIdOk(roomId)) return res.status(400).json({ error: "bad room" });
    const body = String(req.body?.body || "");
    if (!body.trim()) return res.status(400).json({ error: "Message is empty" });
    if (body.length > 65535) return res.status(400).json({ error: "Message is too long" });
    const r = await cw(req.chatworkUser, "POST", `/rooms/${roomId}/messages`, { body, self_unread: "0" });
    clearCache(req.chatworkUser, `messages:${roomId}`);
    clearCache(req.chatworkUser, "rooms");
    res.json({ messageId: r?.message_id || null });
  }));

  app.put("/api/chatwork/rooms/:roomId/read", requireAdmin, route(async (req, res) => {
    const { roomId } = req.params;
    const messageId = String(req.body?.messageId || "");
    if (!roomIdOk(roomId) || !/^\d{1,30}$/.test(messageId)) return res.status(400).json({ error: "bad request" });
    try {
      const r = await cw(req.chatworkUser, "PUT", `/rooms/${roomId}/messages/read`, { message_id: messageId });
      clearCache(req.chatworkUser, "status");
      clearCache(req.chatworkUser, "rooms");
      res.json({ unreadNum: r?.unread_num ?? 0, mentionNum: r?.mention_num ?? 0 });
    } catch (e) {
      if (e.status === 400) return res.json({ unreadNum: 0, mentionNum: 0, alreadyRead: true }); // already read
      throw e;
    }
  }));

  const messageIdOk = (s) => /^\d{1,30}$/.test(String(s));

  // Edit / delete one of your own messages (Chatwork refuses other people's).
  app.put("/api/chatwork/rooms/:roomId/messages/:messageId", requireAdmin, route(async (req, res) => {
    const { roomId, messageId } = req.params;
    if (!roomIdOk(roomId) || !messageIdOk(messageId)) return res.status(400).json({ error: "bad request" });
    const body = String(req.body?.body || "");
    if (!body.trim()) return res.status(400).json({ error: "Message is empty" });
    if (body.length > 65535) return res.status(400).json({ error: "Message is too long" });
    await cw(req.chatworkUser, "PUT", `/rooms/${roomId}/messages/${messageId}`, { body });
    clearCache(req.chatworkUser, `messages:${roomId}`);
    res.json({ ok: true });
  }));

  app.delete("/api/chatwork/rooms/:roomId/messages/:messageId", requireAdmin, route(async (req, res) => {
    const { roomId, messageId } = req.params;
    if (!roomIdOk(roomId) || !messageIdOk(messageId)) return res.status(400).json({ error: "bad request" });
    await cw(req.chatworkUser, "DELETE", `/rooms/${roomId}/messages/${messageId}`);
    clearCache(req.chatworkUser, `messages:${roomId}`);
    clearCache(req.chatworkUser, "rooms");
    res.json({ ok: true });
  }));

  // Mark this message and everything after it as unread.
  app.put("/api/chatwork/rooms/:roomId/unread", requireAdmin, route(async (req, res) => {
    const { roomId } = req.params;
    const messageId = String(req.body?.messageId || "");
    if (!roomIdOk(roomId) || !messageIdOk(messageId)) return res.status(400).json({ error: "bad request" });
    const r = await cw(req.chatworkUser, "PUT", `/rooms/${roomId}/messages/unread`, { message_id: messageId });
    clearCache(req.chatworkUser, "status");
    clearCache(req.chatworkUser, "rooms");
    res.json({ unreadNum: r?.unread_num ?? 0, mentionNum: r?.mention_num ?? 0 });
  }));

  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } }).single("file");
  app.post("/api/chatwork/rooms/:roomId/files", requireAdmin, (req, res) => {
    upload(req, res, async (err) => {
      try {
        if (err) {
          const tooBig = err.code === "LIMIT_FILE_SIZE";
          return res.status(tooBig ? 413 : 400).json({ error: tooBig ? "File is larger than 5 MB" : err.message, code: tooBig ? "too_large" : undefined });
        }
        const { roomId } = req.params;
        if (!roomIdOk(roomId)) return res.status(400).json({ error: "bad room" });
        if (!req.file) return res.status(400).json({ error: "No file" });
        // multer reads the multipart filename as latin1; the client also sends it as a plain UTF-8 field.
        const name = String(req.body?.filename || Buffer.from(req.file.originalname || "file", "latin1").toString("utf8"))
          .replace(/[\\/\r\n]/g, "_")
          .slice(0, 200) || "file";
        const message = String(req.body?.message || "");
        if (message.length > 65535) return res.status(400).json({ error: "Message is too long" });
        const form = new FormData();
        form.append("file", new Blob([req.file.buffer], { type: req.file.mimetype || "application/octet-stream" }), name);
        if (message.trim()) form.append("message", message);
        const r = await cw(req.chatworkUser, "POST", `/rooms/${roomId}/files`, form);
        clearCache(req.chatworkUser, `messages:${roomId}`);
        clearCache(req.chatworkUser, "rooms");
        res.json({ fileId: r?.file_id || null });
      } catch (e) {
        sendError(res, e);
      }
    });
  });

  app.get("/api/chatwork/rooms/:roomId/files/:fileId", requireAdmin, route(async (req, res) => {
    const { roomId, fileId } = req.params;
    if (!roomIdOk(roomId) || !/^\d{1,20}$/.test(fileId)) return res.status(400).json({ error: "bad request" });
    const f = await cw(req.chatworkUser, "GET", `/rooms/${roomId}/files/${fileId}?create_download_url=1`);
    res.json({ filename: f?.filename || "", filesize: f?.filesize || 0, download_url: f?.download_url || "" });
  }));

  // File bytes for in-panel thumbnails/preview (images and PDFs only). The browser cannot fetch Chatwork's
  // 30-second download URL itself with our auth, so Kurachi fetches it and keeps a small per-user memory cache.
  const fileCache = new Map(); // `${username}|${roomId}|${fileId}` → { buf, type, name, at }
  let fileCacheBytes = 0;
  const putFile = (key, entry) => {
    if (fileCache.has(key)) fileCacheBytes -= fileCache.get(key).buf.length;
    fileCache.set(key, entry);
    fileCacheBytes += entry.buf.length;
    for (const [k, v] of fileCache) {
      if (fileCacheBytes <= FILE_CACHE_MAX_BYTES && Date.now() - v.at < FILE_CACHE_TTL_MS) break;
      fileCache.delete(k);
      fileCacheBytes -= v.buf.length;
    }
  };
  app.get("/api/chatwork/rooms/:roomId/files/:fileId/content", requireAdmin, route(async (req, res) => {
    const { roomId, fileId } = req.params;
    if (!roomIdOk(roomId) || !/^\d{1,20}$/.test(fileId)) return res.status(400).json({ error: "bad request" });
    const key = `${req.chatworkUser}|${roomId}|${fileId}`;
    let hit = fileCache.get(key);
    if (hit && Date.now() - hit.at > FILE_CACHE_TTL_MS) hit = null;
    if (!hit) {
      const f = await cw(req.chatworkUser, "GET", `/rooms/${roomId}/files/${fileId}?create_download_url=1`);
      const name = String(f?.filename || "");
      const type = inlineFileType(name);
      if (!type) return res.status(415).json({ error: "Not a previewable file", code: "not_previewable" });
      if (Number(f?.filesize) > maxBytesFor(type)) return res.status(413).json({ error: "File too large to preview", code: "too_large" });
      const url = String(f?.download_url || "");
      if (!downloadUrlOk(url)) return res.status(502).json({ error: "Chatwork did not return a download link" });
      const r = await timedFetch(url, { redirect: "follow" }, 120_000);
      if (!r.ok) return res.status(502).json({ error: `Chatwork download failed (${r.status})` });
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > maxBytesFor(type)) return res.status(413).json({ error: "File too large to preview", code: "too_large" });
      hit = { buf, type, name, at: Date.now() };
      if (buf.length <= MAX_PREVIEW_BYTES) putFile(key, hit);
    }
    res.set({
      "Content-Type": hit.type,
      "Content-Length": String(hit.buf.length),
      "Cache-Control": "private, max-age=1800",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(hit.name || "file")}`,
    });
    res.send(hit.buf);
  }));
}

// Only types a browser shows safely inline (no SVG/HTML: they could run script).
// iPhone .mov is an MP4-family container; labelling it video/mp4 lets Chrome play it (video/quicktime is refused).
const INLINE_TYPES = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", pdf: "application/pdf",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm",
  // CAD files the panel draws itself (Xiao PCE, DXF): sent as plain bytes, never rendered by the browser.
  pce: "application/octet-stream", dxf: "application/octet-stream",
};
function inlineFileType(name) {
  const ext = /\.([a-z0-9]+)$/i.exec(String(name || ""))?.[1]?.toLowerCase();
  return (ext && INLINE_TYPES[ext]) || "";
}
const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024; // videos are streamed through but only cached when ≤ MAX_PREVIEW_BYTES
const maxBytesFor = (type) => (type.startsWith("video/") ? MAX_VIDEO_BYTES : MAX_PREVIEW_BYTES);
const FILE_CACHE_MAX_BYTES = 80 * 1024 * 1024;
const FILE_CACHE_TTL_MS = 30 * 60 * 1000;
function downloadUrlOk(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "https:") return true;
    // Local tests point CHATWORK_API_BASE at a fake server on http://localhost.
    return Boolean(process.env.CHATWORK_API_BASE) && ["localhost", "127.0.0.1"].includes(u.hostname);
  } catch {
    return false;
  }
}

module.exports = { registerChatworkRoutes, issueAdminToken, _test: { encrypt, decrypt, missingConfig, SCOPES } };
