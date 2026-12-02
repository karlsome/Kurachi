# Chatwork panel in freyaAdmin2 — setup

A Chatwork bubble sits at the bottom right of freyaAdmin2. Clicking it opens a side panel where each admin
reads and sends their own Chatwork chats. Code: `chatwork.js` (this repo) and
`src/components/chatwork/` + `src/services/chatworkApi.js` (freyaAdmin2).

## How it works

- Each admin clicks "Log in with Chatwork" once. Chatwork's OAuth login opens in a popup; the admin allows access.
- Chatwork sends the admin back to Kurachi (`/api/chatwork/oauth/callback`). Kurachi stores that admin's tokens
  **encrypted** in `Sasaki_Coating_MasterDB.chatworkConnections` and renews them itself, so the admin stays
  connected across reloads until they press Disconnect (or revoke the app in Chatwork).
- The browser never sees a Chatwork token. All Chatwork calls go through Kurachi (Chatwork's API does not allow
  browser calls anyway).
- To know which admin is calling, `/login` now also returns `token` (signed with `JWT_SECRET`, 30 days).
  Only the `/api/chatwork/*` routes check it. **Admins already signed in must sign out and in once**; the
  panel tells them so.
- Until every setting below is in place, `/api/chatwork/config` says `configured: false` and the bubble does not
  show at all.

## One-time setup

### 1. Register the OAuth client in Chatwork

Done by someone who can manage Chatwork for the company (Business plan admin, if API use is restricted):

1. Open https://www.chatwork.com/service/packages/chatwork/subpackages/oauth/client_create.php
2. Client name: `freyaAdmin` (it is shown on the consent screen).
3. Client type: **コンフィデンシャル (confidential)**.
4. Redirect URI: `https://<kurachi host>/api/chatwork/oauth/callback`, e.g.
   `https://kurachi.onrender.com/api/chatwork/oauth/callback`. Must be https.
5. Scopes (tick exactly these):
   `users.profile.me:read`, `users.status.me:read`, `rooms.info:read`, `rooms.members:read`,
   `rooms.messages:read`, `rooms.messages:write`, `rooms.files:read`, `rooms.files:write`, `offline_access`.
6. Copy the client ID and client secret.

If the company's Chatwork admin has turned off API/OAuth use for members, they must allow it, or the consent
screen will refuse.

### 2. Kurachi environment (Render › Environment)

| Name | Value |
|---|---|
| `CHATWORK_CLIENT_ID` | from step 1 |
| `CHATWORK_CLIENT_SECRET` | from step 1 |
| `CHATWORK_REDIRECT_URI` | exactly the redirect URI registered in step 1 |
| `CHATWORK_TOKEN_KEY` | 64 hex chars: run `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Keep it; changing it disconnects everyone. |
| `JWT_SECRET` | any long random string. It must exist and must not be the code's default. Changing it signs everyone out of the panel. |

The existing `CHATWORK_API_KEY` (ticket bot) is separate and unchanged.

### 3. Deploy both

Kurachi first, then freyaAdmin2. Then each admin signs out and in once, opens the bubble and connects.

## Limits (from Chatwork)

- Messages: the newest 100 per chat. Older ones are only in Chatwork ("Open in Chatwork" button).
- No live push: the panel checks for new messages every 6 s in the open chat, the room list every 20 s, and the
  unread count every 20 s (panel open) or 60 s (closed). Kurachi caches briefly so several tabs share calls.
  Chatwork allows 300 calls / 5 min per user.
- Files: upload up to 5 MB each (Chatwork's limit), one request per file; download links last 30 s.
- Not available through the API: calls, editing/deleting messages, reactions (adding or seeing them). The panel
  offers one-click quick replies (sent as a reply) and an "Open in Chatwork" link on every message instead.

## Local testing

The OAuth redirect must be https, so the real login only works against the deployed Kurachi. For local tests,
`CHATWORK_API_BASE`, `CHATWORK_TOKEN_URL` and `CHATWORK_AUTHORIZE_URL` can point at a fake Chatwork server.
