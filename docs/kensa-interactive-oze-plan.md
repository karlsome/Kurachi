# Kensa interactive OZE (小瀬 inspection) — plan

Started 2026-12-02. PLAN ONLY — nothing built. Tick boxes and fill the change log as phases land.
Decisions come from three Q&A rounds with the user on 2026-12-02.

## 0. Hard rules

| # | Rule |
|---|---|
| R1 | **SCNA kensa is never touched.** No change to `Kensa interactive.html`, `Kensa interactive SCNA.js`, `Kensa interactive i18n.js`, `kensa-bt-print.js`, `/submitToKensaDBInteractive`, `/api/kensa-boxes*`, `/api/kensa-inputs*`, `kensaBoxDB`, or any `?filter=SCNA` path. SCNA is a different system in production. |
| R2 | Legacy 小瀬 kensa pages stay as they are: `newKensa iReporter*`, `saiKensa*`, `saikiKensaRecovery*`, `/submitToKensaDBiReporter`. |
| R3 | DCP interactive changes are OZE-only (`filter` ≠ SCNA), preferably in `DCP interactive OZE.js` or a new OZE add-on file, not in shared code paths. |
| R4 | Server changes are additive: new routes and new fields only. Old `kensaDB` fields stay filled, so existing dashboards keep working. |
| R5 | Label QR stays `品番,収容数,<boxId>`. It may only be **appended** to, never changed (customers may scan it). |

## 1. Goal

One new tablet page for 小瀬 inspection with three modes, all tied to the OZE box ID, so one QR scan in freyaAdmin2 shows the box's whole chain:
PSA (material lot) → press/cut → kensa → (sai kensa) → done, with who / when / quantity / defects for every process.

| Mode | Where | Link |
|---|---|---|
| **Inline** | Next to a cutter, follows the cutter's running session | `Kensa interactive OZE.html?filter=小瀬&machine=OZNC02` (single) or `&machine=OZNC04,OZNC06` (pair) |
| **Solo** | Inspection table; picks any box | `?filter=小瀬&machine=検査テーブル1` |
| **Sai** (再検査) | Second check of boxes inspected by new staff | `?filter=小瀬&machine=検査テーブル1&mode=sai` |

The mode comes from the link: a cutter machine id (OZNC.., NCC01, OZMANAS) means inline, any other machine means solo, and `mode=sai` means sai kensa.

## 2. Decisions

| # | Decision |
|---|---|
| D1 | One inline inspector per cutter unit: one per pair (OZNC04,OZNC06) and one per single machine. |
| D2 | Inline has no kanban scan. It follows the cutter's session (背番号, 品番, `Run_ID`) live. When the cutter starts a new 背番号 or resets, kensa is told to finish and submit. |
| D3 | **Live count:** received = cutter good = cycles × pcPerCycle − cutter NG (live), and kensa good = received − kensa NG. The live value is for display only. The **final** numbers come from the cutter's submitted `pressDB` record (matched by `Run_ID`). With no live counter (OZMANAS, listener offline), kensa waits for the cutter's submit or the inspector types the number. |
| D4 | **Defects:** the 不良管理 dynamic kensa list (`/resolvedDefectList`, process `kensaDB`), submitted as `Defects:[{id, jp, en, count}]` + `Total_NG`. No `counter-1..12`. Old kensa reports showing 0 NG for these records is accepted; freyaAdmin2 learns the new format later. |
| D5 | **Two label stages, one box ID.** Pre-kensa processes (press etc.) will print a "not inspected" layout. Kensa prints the final customer layout (e.g. sample6.lbx) with a 検査済 mark. The box ID never changes; the final label is stuck over the old one, and the old label is marked superseded on the server. |
| D6 | **Inline prints.** While an inline kensa is in session for a machine, kensa prints every box (complete, partial/spare); DCP interactive does not. Kensa creates the box ID (`/api/oze-boxes`, tied to the cutter's `Run_ID`), so 収容数 on the label already counts both cutter NG and kensa NG. |
| D7 | **New staff → sai kensa.** A flag on the worker (`workerDB`, edited in freyaAdmin2 user management). Any print by a flagged inspector uses the **再検査待ち** layout instead of the final one, wherever it is printed (inline, solo, or DCP after teleport or with the 検査 checkbox). Sai kensa prints the final label. |
| D8 | **Sai kensa checks every piece.** Scanning the box QR loads qty, lots, run, and the first inspector. Found NG is refilled from spare by typing spare qty + lot, or by scanning a spare box into the pool (same pattern as the DCP spare scan). If no spare is left, the box is **not** finished: it becomes a new spare (partial box, spare label) to complete later. |
| D9 | **DCP 検査 checkbox:** visible by default (also on pair pages, where it is hidden today). It hides automatically while an inline kensa is in session for that machine. Only a teleport reveals it again during that session. |
| D10 | **Teleport (inline → DCP Kensa tab):** (a) the inline inspector presses 「切断者に引き継ぐ」, or (b) the kensa tablet is dead: DCP shows a bottom button 「検査の続きから再開」. Either way the inline kensa's work so far becomes its **own partial kensaDB record** (`Kensa_Handover`), and DCP's Kensa tab covers only the rest of the run (two records, one per person). After a teleport, DCP prints with the kensa rules (final layout or 再検査待ち, same box IDs). |
| D11 | The 検査 checkbox in a normal run (one person cuts and inspects) uses the same print rules as D5 and D7. |
| D12 | **初物 photo is optional**: offered on the page, never required for submit. |
| D13 | Solo and sai tables are added to setsubiDB (検査テーブルN) with `labelPrinterIP` and print through `brotherPrinterSend.py` like the OZE cutters. Inline uses the cutter's miniPC and printer. |
| D14 | Parity with DCP interactive: worker step, break, maintenance, call leader, `i` sidebar, ja/en (pt if the i18n file has it), factory TV tile through `/api/machine-assert` (mode running/break/…). |

## 3. Data model (all additive)

### 3.1 `workerDB` (existing)
New field `needsSaiKensa: true|false` (default false). `/updateWorker` must accept it (check its field whitelist). New route `GET /api/oze-kensa/workers?factory=小瀬` returns names + the flag (do not change `/getWorkerNames`, many pages use it).

### 3.2 `ozeBoxDB` (existing, from the OZE box-ID work)
Append a `stages[]` list; never rewrite old fields.
```
stages: [
  { process:'press', machine, worker, at, qty, lots:[…], runId, ngTotal },
  { process:'kensa', kind:'inline'|'solo'|'teleport', machine, worker, at, qtyIn, ngTotal, qtyOut,
    defects:[{id,jp,en,count}], kensaRecordId, layout:'final'|'saiPending', needsSai:bool },
  { process:'saiKensa', machine, worker, at, qtyIn, ngTotal, spareAdded:[{lot|sourceBoxId, qty}], qtyOut,
    result:'final'|'spare', kensaRecordId }
]
kensaStatus: 'none'|'inspected'|'saiPending'|'done'|'spare'
labelVersion: n   (each reprint in a new layout bumps it; older label versions = superseded)
```

### 3.3 `kensaDB` (existing)
Legacy fields as written today (品番, 背番号, 工場=小瀬, Total, Worker_Name, Process_Quantity, Remaining_Quantity, Date, Time_start/end, 設備, Total_NG, Cycle_Time, 製造ロット, Comment, Spare) **plus**:
`Kensa_Type` (inline|solo|sai|teleport), `Defects[]`, `Box_IDs[]`, `Source_Run_ID`, `Source_Press_ID`, `Parent_Kensa_ID` (sai → first kensa), `Needs_SaiKensa`, `Kensa_Handover` ({by:'button'|'deadTablet', at, toWorker}), `Missed_By` (sai NG credited to the first inspector), `初物チェック画像` (optional), `Submit_UID` (retry-safe).

### 3.4 Live inline link (memory, not Mongo)
Machine state on the server gets two optional blocks, shown in `machineStateView` only when present (other factories are unaffected):
- `live` from the cutter tablet: `{runId, 背番号, pieces, cutterNG, good, lots, source:'listener'|'manual', at}`
- `inlineKensa` from the kensa tablet: `{sessionId, worker, needsSai, startedAt, lastSeen, good, ngTotal, boxes:[…]}`

Both are pushed over the existing `/sse/factory/小瀬` stream. A kensa session counts as **in session** while `lastSeen` is less than ~90 s old. A copy of the kensa snapshot is also saved to Mongo (`ozeKensaSessionDB`) on each change so a dead-tablet teleport can still be rebuilt after a server restart.

## 4. Flows

### 4.1 Inline
1. Open link → worker step (flag read) → wait for the cutter's session on the link's machines (shows "waiting for cutter" while idle).
2. Session found → kensa announces itself (`POST /api/oze-kensa/session` + heartbeat). The DCP tablet hides its 検査 checkbox and print buttons for this run, showing 「ラベルは検査が印刷します」.
3. Live numbers via SSE; defect buttons from the dynamic list; optional 初物 photo.
4. **Print** (complete / partial): dialog like the OZE box dialog (full / not full, spare). `POST /api/oze-boxes` with `Run_ID`, stage `kensa` → print `final` or `saiPending` layout via the cutter's miniPC.
5. **Submit**: after the cutter submits, kensa reads the press record by `Run_ID` for final quantities, checks leftovers (unprinted good pieces → partial box or spare), then calls `POST /api/oze-kensa/submit`.
6. Cutter changes 背番号 / resets while kensa still has open pieces → kensa gets a "finish this run" banner; the new run waits until kensa submits.

### 4.2 Teleport
- Button 「切断者に引き継ぐ」 on kensa: confirm → kensa submits its partial record (`Kensa_Type:'inline'`, `Kensa_Handover.by:'button'`) → session closed → DCP gets an SSE event → 検査 checkbox ON, Kensa tab opened, inspector = cutter (or chosen), counting starts from zero for the rest of the run.
- Dead tablet: DCP sees the kensa session's `lastSeen` go stale and shows 「検査の続きから再開」 at the bottom. On press: the server closes the session from the last saved snapshot (`ozeKensaSessionDB`) as a partial record (`Kensa_Handover.by:'deadTablet'`), then the same as above.
- If the dead tablet comes back after a teleport, it sees "taken over by DCP at hh:mm" and can only reset.

### 4.3 Solo
Scan a box (OZE box QR, or legacy `品番,収容数` / kanban for old stock) → qty, lots, press stage shown → inspect → print (final or 再検査待ち, same box ID; legacy stock gets a new box ID) → submit. One product per session; several boxes per session allowed.

### 4.4 Sai
Scan a box in `saiPending` (other boxes are refused with a reason) → shows first inspector, qty, lots → inspect every piece → refill NG from spare (typed lot + qty, or scan spare box) → full: final label; short with no spare: spare label, box `kensaStatus:'spare'` → submit with `Parent_Kensa_ID`, `Missed_By`.

### 4.5 DCP interactive (OZE only)
- 検査 checkbox visible on single and pair pages; auto-hidden while an inline kensa session is live; revealed by teleport.
- Kensa tab defects switch from `counter-1..12` to the dynamic kensa list (OZE only).
- Printing: no inline session → as today (pre-kensa layout once that layout exists); 検査 checkbox ON → final or 再検査待ち by the inspector's flag (D7, D11); inline session live → no print from DCP.

## 5. Server (additive, `server.js` new section `// ==== OZE KENSA START/END`)
- `GET  /api/oze-kensa/workers?factory=` — names + `needsSaiKensa`.
- `POST /api/oze-kensa/session` — start / heartbeat / end of an inline session (snapshot saved to `ozeKensaSessionDB`, state broadcast on SSE).
- `POST /api/oze-kensa/handover` — button or dead-tablet teleport; writes the partial kensaDB record, closes the session, broadcasts.
- `POST /api/oze-kensa/live` — or extend the DCP heartbeat body with `live` (decide in phase 1; the heartbeat is already sent every 30 s, plus on every count/NG change).
- `GET  /api/oze-boxes/:id` — extend the existing route with `stages`, `kensaStatus` (read only).
- `POST /api/oze-boxes` — accept `stage` (kensa / saiKensa) and `layout`; existing callers unchanged.
- `POST /api/oze-boxes/:id/stage` — append a stage to an existing box (solo / sai reprint, same ID, labelVersion+1).
- `POST /api/oze-kensa/submit` — writes `kensaDB` (legacy + new fields), links `kensaRecordId` into each box stage, `Submit_UID` idempotent. Photos (optional) through the same helper as `/submitToDCP`.
- `GET  /api/oze-kensa/pending-sai?factory=` — boxes waiting for 再検査 (list on the sai page).

## 6. Phases
- [ ] **P0 Plan** — this doc (2026-12-02).
- [ ] **P1 Server** — routes in section 5, `stages[]` on `ozeBoxDB`, `ozeKensaSessionDB`, machine state `live` / `inlineKensa` + SSE; tested on a temporary mongod.
- [ ] **P2 Worker flag** — `workerDB.needsSaiKensa`, `/updateWorker` accepts it, freyaAdmin2 user management checkbox.
- [ ] **P3 Inline kensa page** — new `Kensa interactive OZE.html` + `Kensa interactive OZE.js` (+ OZE i18n file); session, live numbers, dynamic defects, optional 初物, submit.
- [ ] **P4 Live link from DCP** — cutter sends `live` on every change; DCP hides 検査 checkbox and print while an inline session is live (OZE add-on).
- [ ] **P5 Printing** — kensa print dialog, box ID via `/api/oze-boxes`, final / 再検査待ち layouts, same-ID reprint, DCP print rules D7/D11.
- [ ] **P6 Teleport** — handover button, dead-tablet button, DCP Kensa tab reveal, Kensa tab dynamic defects (OZE only), checkbox on pair pages.
- [ ] **P7 Solo + Sai** — box scan, legacy stock, sai pending list, spare refill, spare outcome.
- [ ] **P8 freyaAdmin2** — box chain view (stages), new kensa defect format in reports (later, per user).
- [ ] **P9 Tests** — headless page tests with mocked fetch/SSE; real tablets + printer at 小瀬 (needs the user).

## 7. Open / assumptions (not blocking, confirm during build)
1. Layout files: the 再検査待ち, pre-kensa, and spare layouts don't exist yet; until they do, the final template is used with a big text overlay printed by `brotherPrinterSend.py`.
2. When the cutter changes 背番号 while kensa is still open, the cutter is blocked until kensa submits (assumed; otherwise kensa would mix two runs).
3. Kensa session freshness ~90 s before the dead-tablet button appears (assumed).
4. Legacy stock (no box ID) scanned in solo gets a new box ID when the final label prints (assumed).
5. A spare box made by sai kensa is filled later through the normal spare scan in DCP or kensa.
6. Inline kensa without a printer reachable: print blocked with a clear error (no silent fallback to DCP).

## 8. Change log
| Date | Phase | Change |
|---|---|---|
| 2026-12-02 | 0 | Plan written from Q&A rounds 1–3 |
