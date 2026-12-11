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

### 3.4 Live inline link (memory + `ozeKensaSessionDB`)
Changed in P1: `/api/machine-assert` and `machine_state` are **not** used (SCNA kensa and every DCP tablet share them).
The inline link has its own memory store per unit and its own SSE message on `/sse/factory/<factory>`:
`{type:'oze_inline', factory, unit, live, kensa, inlineActive, handover, serverNow}` (TVs ignore unknown types).
- `unit` = the page's machines, upper-cased, unique, sorted: `OZNC04,OZNC06` / `OZNC02`.
- `live` (cutter): `{runId, 背番号, 品番, worker, pieces, cutterNG, good, source:'listener'|'manual'|'none', lots:[{machine, lotNumber, pieces}], at}`.
- `kensa` (open inline session): `{sessionId, workers, needsSai, status, startedAt, lastSeen, ageMs, stale, snapshot}`; `stale` after 90 s without a heartbeat.
- `inlineActive` = an open, non-stale session → the cutter hides 検査 and print.
- `handover` = the last teleport of this run `{by, at, toWorker, kensaRecordId, runId}` → DCP reveals 検査; cleared when a new run (`live.runId`) starts or live ends.
- `ozeKensaSessionDB`: `{sessionId, factory, unit, machines, workers, needsSai, status:'open'|'handingOver'|'handedOver'|'submitted'|'ended', startedAt, lastSeenAt, snapshot, handover, kensaRecordId, takeOvers[]}`. Snapshot written on change, `lastSeenAt` at most every 60 s. After a server restart the open session is reloaded from here.
- A server sweep (15 s) broadcasts when a session turns stale, so DCP can show 「検査の続きから再開」.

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

## 5. Server — API contract (as built in P1, `server.js` `// ==== OZE KENSA START/END` + `POST /api/oze-boxes`)
Every route refuses factory `SCNA` (400). Errors are `{error, ...}`.
- `GET /api/oze-kensa/unit?factory=&machines=` → the `oze_inline` view (3.4). Both tablets on load / as a poll fallback.
- `POST /api/oze-kensa/live` `{factory, machines, live:{…}|null}` (cutter; on every change + every 30 s; `null` = run ended) → unit view (so the cutter learns `inlineActive` from the reply). Broadcasts only when `live` really changed.
- `POST /api/oze-kensa/session` (kensa tablet), `sessionId` 8-64 `[A-Za-z0-9_-]`:
  - `start {workers, snapshot?}` → 201 view; same id again (reload) → 200; another fresh session on the unit → 409 `{conflict:'active'}`; a stale one → 409 `{conflict:'stale', session}`, resend with `takeOver:true` → 200 `{adoptedSessionId}` (the tablet continues THAT session id); a closed id → 409 `{closed:true, status}`. `needsSai` from the workers' flag.
  - `heartbeat {snapshot?}` (~20 s and on change) → view; closed (e.g. taken over) → 409 `{closed:true, status:'handedOver', handover}`.
  - `end {reason}` → reset without submit; status `ended`.
  - snapshot: `{runId, 背番号, 品番, モデル, workers[], timeStart, date, received, good, ngTotal, defects[{id,jp,en,count}], boxes[{boxId,qty,partial,layout}], spare, lots[], comment}`.
- `POST /api/oze-kensa/handover`:
  - `{by:'button', sessionId, toWorker?, record:{submit fields}}` from the kensa tablet;
  - `{by:'deadTablet', toWorker?}` from DCP, only when the session is stale (else 409 `{ageMs}`); the record is built from the snapshot.
  - Writes kensaDB `Kensa_Type:'inline'`, `Kensa_Handover:{by, at, toWorker, lastSeenAt}`, `Submit_UID:'handover-<sessionId>'`; session claimed atomically (`handingOver` → `handedOver`), so button + dead-tablet can never both write. → 201 `{handover, kensaRecordId}`; broadcast with `handover`.
- `POST /api/oze-kensa/submit` — required `品番 背番号 工場 Worker_Name Date Kensa_Type(inline|solo|sai|dcp) Submit_UID Session_ID`. Legacy fields kept (Total, Process_Quantity, Remaining_Quantity, Time_start/end, 設備, Total_NG, Cycle_Time, 製造ロット, Comment, Spare); no `Counters`. `Total_NG` = sum of `Defects` when given. New: `Defects, Box_IDs, Session_ID, Source_Run_ID, Source_Press_ID, Lot_Details, Kensa_Handover`, server-set `Needs_SaiKensa` (workerDB flag; false for sai). Sai: server adds `Parent_Kensa_IDs[]`, `Parent_Kensa_ID`, `Missed_By:[{worker, kensaRecordId, ng, boxes}]` from the boxes' stages. Optional `images:[{label:'初物チェック', base64}]` (failed upload = skipped). Links the record into the boxes' stages of this session (`stages[].kensaRecordId`, `kensaRecordIds`). Inline: closes the session (`submitted`). → 201 `{insertedId, Needs_SaiKensa}`; same `Submit_UID` → 200 `{existing:true}`.
- `POST /api/oze-boxes` (existing route, additive): every new box gets `stages:[{process:'press', machines, worker, runId, qty, lots, at}]`, `kensaStatus:'none'`, `labelVersion:1`, `layout:'press'`. Optional `stage` (process `kensa` only) for a box the kensa prints: stage appended, `layout` / `kensaStatus` from the server (`final`/`done`, or `saiPending` when the inspector is flagged). **The tablet prints the `layout` the reply gives.**
- `POST /api/oze-boxes/:boxId/stage {stage}` — solo / sai reprint, same box ID, `labelVersion+1` (old label superseded), `qtyLabel = qtyOut`. `kensa`: only `kensaStatus none` → `done|saiPending`. `saiKensa`: only `saiPending` → `done` (full, `final`) or `spare` (short, `spare`, `partial:true`); `full` from the tablet, else `qtyOut >= qtyFull`. `spareAdded:[{lotNumber|sourceBoxId, qty}]`; a source box gets `usedAsSpare`. 409 `{kensaStatus}` otherwise; guarded update, so two tablets at once → one 201, one 409. Same `stageUid` → 200 `{existing:true}`. A box from before stages existed gets its press stage first.
  - stage: `{stageUid, process:'kensa'|'saiKensa', kind:'inline'|'solo'|'dcp' (sai for saiKensa), workers[], sessionId, machine, qtyIn, ngTotal, defects[], qtyOut, full?, spareAdded[]}`; server adds `needsSai`, `layout`, `at`, `qtyBefore`.
- `GET /api/oze-kensa/pending-sai?factory=` → saiPending boxes, oldest first.
- `GET /api/oze-kensa/workers?factory=` → `[{name, needsSaiKensa}]` (`/getWorkerNames` left alone).
- Indexes: `ozeKensaSessionDB.sessionId` unique, `{factory, unit, status}`; `ozeBoxDB {factory, kensaStatus}`; kensaDB `Submit_UID` (same spec as the SCNA route = no-op), `Box_IDs`, `Source_Run_ID`.

## 6. Phases
- [x] **P0 Plan** — this doc (2026-12-02).
- [x] **P1 Server** — routes in section 5, `stages[]` on `ozeBoxDB`, `ozeKensaSessionDB`, own `oze_inline` SSE; 71 checks on a temporary mongod incl. a restart (2026-12-02).
- [x] **P2 Worker flag** — `workerDB.needsSaiKensa`; `/createWorker` + `/updateWorker` accept it (boolean only, omitted = unchanged); freyaAdmin2 user management column 新人（再検査）, edit + create checkbox (freyaAdmin2 branch `feature/oze-kensa`, 2026-12-02).
- [x] **P3 Inline kensa page** — `Kensa interactive OZE.html` + `Kensa interactive OZE.js` (ja/en text inside the JS; shared i18n.js untouched); worker step (new-staff badge, up to 2), session start/reload/busy/stale-continue/taken-over lock, live numbers over SSE + 15 s poll, product fallback from `machine_state` + typed 受入数 until P4, run-changed / run-ended banners, dynamic kensa defects, optional 初物, submit, reset (2026-12-02).
  - Carried to P4: DCP must put `Run_ID` into EVERY OZE press record (today only when labels were printed), so kensa can read the cutter's final numbers (`pressDB` by `Run_ID`; until then the last live value is used).
  - Not in P3 (later, with P6/P7): break, maintenance, call leader, factory TV tile, ?server= is only for testing.
- [x] **P4 Live link from DCP** — new add-on `DCP interactive OZE kensa.js` (one `document.write` line in `DCP interactive.html`, non-SCNA only; backend file unchanged) (2026-12-02):
  - run created as soon as the 背番号 is known (same `<prefix>ozeRun` the box print uses, so DCP prints join it); a run cleared by submit/reset is not re-created for the same 背番号 until the item changes;
  - live = Process Quantity / Total_NG / Final Quantity / lots / worker, sent on change (checked every 2 s) + every 30 s, `null` at submit/reset; source `listener` when the NC add-on has a live counter, else `manual`/`none`;
  - `Run_ID` in EVERY press record (wraps `getOzeRunPayload`) + `Inline_Kensa {sessionId, workers, since}`;
  - while a kensa session (open, fresh or stale) exists on the unit: print buttons hidden, 検査 card/tab hidden (unless 検査 is already ticked), note 「ラベルは検査が印刷します・インライン検査: name」 in the print button's place (amber 「検査タブレットが止まっています」 when stale), `printLabel()` refuses; normal again (with a toast) once no session exists.
  - Deviation from D6 "decided once per run": it follows the session, not the run start, so a cutter is never left without printing; the box stages still record who printed each box.
- [x] **P5 Printing** — kensa print dialog, box ID via `/api/oze-boxes`, final / 再検査待ち layouts, same-ID reprint, DCP print rules D7/D11. As built:
  - Kensa page: ラベル card (print button + printed boxes with 検査済 / 再検査待ち / IDなし chips). Dialog: 満箱 (収容数) / 部分箱 (qty, pre-filled with the unboxed rest) / 再印刷 (same query, same ID, `reprints`+1). Warns when boxes would exceed the good count.
  - Each box: `POST /api/oze-boxes` with the cutter's run, lots and worker + `stage {process:'kensa', kind:'inline', workers, sessionId, machine, qtyIn = qty + NG since the previous box, ngTotal, defects (since the previous box), qtyOut = qty}`; the server answers the layout.
  - Label = DCP's own template and fields (masterDB `labelTemplate`, else SRS3 / NC21 / 311BPlr2 / sample6.lbx; 品番 車型 収容数 背番号 RL 材料 色 DateT). Mark: `text_setsubi = "検査済 <boxId>"` / `"再検査待ち <boxId>"`; QR `品番,qty,boxId`. No box ID (server down): QR `品番,qty`, mark from the local newbie flag, toast.
  - Print route = DCP's: machine's miniPC `:5002/print` (printer = setsubiDB `labelPrinterIP` of the unit's machines, print PC = machine IP from the Apps Script lookup, cached) → Smooth Print; not after a printer error.
  - Submit: unboxed good → 「部分箱 N 個を印刷」 / 「在庫として残す」 (→ `Spare`) / back; more labelled than good → warn. Record gets `Box_IDs` + `Printed_Boxes[{boxId|null, qty, partial, layout, at, reprints}]`. Worker change blocked once labels exist; reset keeps printed boxes valid.
  - Same run after a submit: kensa counts only the rest (per-run offset kept on the tablet); a session with nothing left follows the cutter to its next run.
  - DCP (D7/D11, in the add-on, `DCP interactive backend.js` untouched): 検査 checkbox ON + 検査者 filled + no inline kensa → the box gets a kensa stage (`kind:'dcp'`, `sessionId 'dcp-<runId>'`, NG 0 until P6 dynamic defects) and the label mark 検査済 / 再検査待ち from the server's layout; reprints keep the mark (kept per box ID on the tablet). Checkbox OFF, no 検査者, or server down → plain press label as before.
- [x] **P6 Teleport** — handover button, dead-tablet button, DCP Kensa tab reveal, Kensa tab dynamic defects (OZE only), checkbox on pair pages. As built:
  - Kensa page 「🤝 切断者に引き継ぐ」: confirm (received / NG / boxes / good not boxed that go to the cutter) → `POST /api/oze-kensa/handover {by:'button', record}` (same record as submit, `Spare` 0) → locked 🤝 screen. Server's `handover` now also carries `qtyTaken, ngTaken, workers, boxes[{boxId, qty}]`.
  - DCP add-on, on a `handover` for its run: 検査 ticked (via the page's own `toggleInputs()` → Kensa tab opens), 検査者 = `toWorker` or the operator, 検査開始 = now; kensa's boxes join the run's prints (no query = not reprintable here, `lastQuery` cleared); toast. Applied once per handover (`<prefix>ozeKensaDcp`, cleared with the run).
  - Dead tablet: bottom button 「▶ 検査の続きから再開」 while the session is stale → dialog (inspector, received, NG from the last snapshot) → `{by:'deadTablet', toWorker: operator}` → same reveal.
  - Kensa tab defects (OZE pages): tiles from `/resolvedDefectList?process=kensaDB&model=|背番号=`; counter-1..12 hidden and left at 0, so `Total_NG` / Final Quantity stay the press numbers. Falls back to the old counters when the list cannot be loaded.
  - Boxing: `ozeGoodNow()` wrapped = cutter good − DCP kensa NG − NG taken over, so the box dialog and the submit check do not ask to box NG pieces. DCP box kensa stage carries the NG since the previous box.
  - Submit: press payload gets `Oze_Kensa {runId, defects, handover}`; `/submitToDCP` (only when that is present and 工場 ≠ SCNA; pressDB copy drops it) rewrites the kensaDB doc: `Process_Quantity = Total − Σ inline kensa Process_Quantity of the run`, `Total_NG`/`Defects` dynamic, no `Counters`, `Kensa_Type teleport|dcp`, `Inline_Kensa_Taken/IDs`, `Kensa_Handover_From`, `Needs_SaiKensa` (inspector flag), `Box_IDs` (run boxes with a dcp stage), `Worker_Name = Inspection_Name` (the shared code reads `Inspector_Name`, which DCP never sends — left as is for non-OZE).
  - Pair pages: the add-on shows the 検査 card / Kensa tab (the page hides them on grouped machines), except while inline kensa is live.
  - `OZE_KENSA_STALE_MS` env override (tests only; default 90 s).
- [x] **P7 Solo + Sai** — box scan, legacy stock, sai pending list, spare refill, spare outcome. As built (same page, `Kensa interactive OZE.html`):
  - Mode: `&mode=sai` → sai; `&mode=solo` or a machine name containing 検査 (検査テーブルN) → solo; else inline. Own localStorage key per mode. No cutter link in solo / sai (the session is still used: one tablet per table, heartbeat, take-over).
  - Box card: camera scan (`html5-qrcode.min.js`, same file as DCP) with typed fallback, plus a scan field for keyboard scanners. QR `品番,qty,boxId` → `GET /api/oze-boxes/:id` (shows qty, lots, chain: made by / inspected by); `品番,収容数` = old stock (solo only, 背番号 from masterDB by 品番); a typed box ID works too. Refused with the reason: wrong status (solo needs not-inspected, sai needs 再検査待ち), other factory, a second product before submit, a second box while one is open.
  - Defects count per box. 「検査完了・ラベル印刷」 → confirm (in / NG / spare / box qty / which label) → `POST /api/oze-boxes/:id/stage` (solo `kind:'solo'`, sai `saiKensa` with `full`, `spareAdded`), same `stageUid` on retry; old stock → `POST /api/oze-boxes` with `legacyStock:true` + the solo stage (server: chain starts with `stock`, not a fake press print). Label = same template, same box ID, qty = box qty after kensa, production date of the box, mark from the server layout (検査済 / 再検査待ち / 予備), the table's printer (setsubiDB `labelPrinterIP`). Finished boxes listed with 再印刷.
  - Sai: pending list (`/api/oze-kensa/pending-sai`, every 30 s, tap = load); target = the box's labelled qty; refill by lot + qty (pre-filled with what is missing) or by scanning a spare box (same product, not itself; that box gets `usedAsSpare`); short → `spare` (予備 label, `partial`). Server: a box that was partial stays partial after sai.
  - Submit: one kensaDB record per session (`Kensa_Type solo|sai`, Σ in / NG, merged Defects, `Box_IDs`, `Printed_Boxes` with qtyIn/ng/spareAdded, sai `Spare_Added`); server adds new-staff flag (solo), `Parent_Kensa_ID(s)` + `Missed_By` (sai) and links the stages.
  - Not done: filling a 予備 box later (open item 5), taking pieces out of a spare box does not lower its qty on the server (only `usedAsSpare` is recorded).
- [x] **P8 freyaAdmin2** — box chain view (stages). Built in the freyaAdmin2 worktree `../freyaAdmin2-ozekensa`,
  branch `feature/oze-kensa`, commit 7081c2c (local, not pushed). No server change: it reads the P1 routes
  (`GET /api/oze-boxes/:boxId`, `GET /api/oze-boxes?背番号=|runId=`, `GET /api/oze-kensa/pending-sai`) and `/queries`.
  - 小瀬 factory page: 「ボックス検索」 button → `components/oze/OzeBoxLookupModal.jsx`. Box ID or the whole label QR,
    背番号 list, 再検査待ち list, Run ID → boxes of the run. Box header (status, partial, old stock, label qty,
    label version + layout, lots with source spare boxes) and the chain press | stock → kensa (inline / solo / DCP /
    teleport, new staff flag, label layout) → 再検査 (spare refill, short → spare box), each with who / when /
    machine / in → out / NG / defects, and a button that opens the press record (by Run_ID) or kensa record (by ID).
    「この箱から予備として使用」 links; Back history.
  - `RecordDetailModal`: `OzeKensaSection` only for records with `Kensa_Type` (type, new staff, hand-over to the
    cutter / continued from, inline taken, spare added, sai parents, Missed_By table, labelled boxes). Defects were
    already shown from `Defects[]`. SCNA components not touched.
  - Reports (done 2026-12-03 after P8): `/api/analytics-data` facet `dynamicDefects` (Kurachi c5881a4) sums Defects[]
    per defect id; freyaAdmin2 8adbba8 merges it with the fixed counters by name in the defect bar / distribution
    charts and Top Defect Mode, approvals list kensa Defects[], export gives one `不良: <name>` column per defect.
  - Inspector name (Kurachi 8649f91): /submitToDCP kensaDB Worker_Name = Inspector_Name || Inspection_Name ||
    Worker_Name, so the 検査 checkbox records of every non-SCNA DCP page get the inspector; SCNA unchanged.
- [ ] **P9 Tests** — headless page tests with mocked fetch/SSE; real tablets + printer at 小瀬 (needs the user).

## 7. Open / assumptions (not blocking, confirm during build)
1. Layout files: the 再検査待ち, pre-kensa, and spare layouts don't exist yet. As built (P5): same template as today, the mark (検査済 / 再検査待ち) is written in front of the box ID in the `setsubi` text field — no change to `brotherPrinterSend.py`. When the real layouts exist, switch `filename` by `layout` (one place in each page).
2. When the cutter changes 背番号 while kensa is still open, the cutter is blocked until kensa submits (assumed; otherwise kensa would mix two runs).
3. Kensa session freshness ~90 s before the dead-tablet button appears (assumed).
4. Legacy stock (no box ID) scanned in solo gets a new box ID when the final label prints (assumed).
5. A spare box made by sai kensa is filled later through the normal spare scan in DCP or kensa.
6. Inline kensa without a printer reachable: print blocked with a clear error (no silent fallback to DCP).

## 8. Change log
| Date | Phase | Change |
|---|---|---|
| 2026-12-02 | 0 | Plan written from Q&A rounds 1–3 |
| 2026-12-02 | 1 | Server built (section 5). Real server.js on a temporary mongod 7.0, 71 checks pass: SCNA refused on every route; unit normalisation; live save/broadcast/no-dup; session start/conflict/reload/heartbeat/end/takeOver; restart reload of an open session; handover button + dead tablet (record from snapshot, atomic claim, second press refused); inline box create (final / saiPending by flag), legacy press box, stage reprint (idempotent, wrong status 409, parallel sai one wins, short → spare, spare source marked), legacy box without stages; submit (Total_NG from Defects, idempotent, inline closes session, sai Parent/Missed_By, box links). Not tested: the 15 s stale-sweep broadcast timing, 初物 photo upload (real Firebase). Design change: no machine-assert / machine_state, own `oze_inline` SSE (3.4). |
| 2026-12-02 | 2 | `needsSaiKensa` on `/createWorker` / `/updateWorker` (only a real boolean is stored; requests without it behave as before). freyaAdmin2 `UserManagementPage.jsx`: 新人（再検査） column (badge), checkbox in row edit and in the create form; lint + build OK. 12 server checks on a temporary mongod (create/update on/off, old-style update keeps the flag, non-boolean ignored, `/api/oze-kensa/workers` sees it, `/getWorkerNames` unchanged). Page not opened in a browser (needs login). |
| 2026-12-02 | 3 | Inline page built. Headless Chrome against the real server.js on a temporary mongod, 42 checks pass: SCNA / missing-machine links blocked; worker list + newbie badge; unit normalised; session active on server; live count over SSE (116 → 130), masterDB product, defect tiles from /resolvedDefectList, +/− counts, snapshot reaches the server; reload keeps state + session; cutter moves to the next run → banner, old run frozen; submit → kensaDB (inline, Total/Process_Quantity, Defects by id+name, Source_Run_ID, lots, comment, no Counters), session `submitted`, new session follows the next run; second tablet → busy screen; handover → taken-over lock, start again; newbie on OZNC02 with no live: product from machine_state, typed 受入数, optional photo add/remove, confirm warns 再検査待ち, record Needs_SaiKensa; reset ends session; English labels; no page errors. Not on a real tablet yet. |
| 2026-12-02 | 4 | DCP add-on built. Real `DCP interactive.html` (served copy, server URL swapped in the test only, external requests blocked) + the P3 kensa page against server.js on a temporary mongod, 24 checks pass: live reaches the server (pieces/NG/good/worker/run), run stored where the box print reads it, same item keeps its run; kensa starts → DCP inline mode over SSE, print hidden, note names the inspector, 検査 card hidden, printLabel refused (bare global name guarded too), kensa follows the count; press payload has Run_ID + Inline_Kensa; submit → live null, kensa takes the final number from the press record by Run_ID + banner, no new run for the same 背番号; next item → new run + kensa banner; kensa session ends → DCP normal again; pair unit normalised and independent; SCNA page does not load the add-on; no page errors. Not on a real tablet yet. |
| 2026-12-02 | 5 | Printing built (P5 in section 6). Headless Chrome + fake print PC (:5002) and Smooth Print (:8088), real server.js on a temporary mongod. Kensa page 31 checks: printer from setsubiDB + print PC lookup; full box → box with kensa stage (final), label fields/template/QR/検査済 mark; per-box NG on box 2; partial pre-filled, real count on label + QR; over-good warning + cancel; reprint same ID; printer error → no Smooth Print; print PC failure → Smooth Print; submit with 3 boxes → Box_IDs/Printed_Boxes, stages linked; same run after submit counts 0; empty session follows to the next run; newbie → 再検査待ち label + status; server down → no-ID label, toast; leftover → 在庫 5 in Spare. Real DCP page 9 checks: OFF → press; ON + 田中 → final 検査済; ON + 新人 → 再検査待ち; reprint keeps mark; no inspector → press; inline active → no stage. P1/P3/P4 suites rerun green. Not on a real printer yet. |
| 2026-12-03 | 6 | Teleport built (P6 in section 6). Real DCP page (single + pair) + kensa page + real server.js on a temporary mongod, stale 25 s, 38 checks: dynamic kensa tiles, counters hidden; kensa prints a box, hand-over dialog (18 to the cutter), partial record 30/2/box, tablet locked, session handedOver; DCP 検査 ticked, inspector + start time, Kensa tab, note, kensa box in the run not reprintable, good to box 28 → 47 after a DCP dent, Total_NG/Final Quantity unchanged; DCP box stage with the dent, 検査済; /submitToDCP teleport record (rest 20, NG 1, its box, link, inspector), press record without Oze_Kensa; run clear clears handover + state; checkbox-only record (whole run, newbie flagged); pair page card visible, hidden while kensa live, resume button only when stale, dialog, dead-tablet record from snapshot, 検査 ON, good to box 19. Regression: P1 71, P3 42, P4 24, P5 31 + 9 all pass. Not on real tablets yet. |
| 2026-12-03 | 7 | Solo + sai built (P7 in section 6). Headless Chrome + fake print PC, real server.js on a temporary mongod, 41 checks: solo by machine name, box card, defects wait for a box; box with ID → history + lots, 2 NG → confirm 再検査待ち (new staff) → stage solo, saiPending, qty 8, label same ID / 再検査待ち / table printer / production date; same box refused; other product refused; old stock → new ID with stock + solo stages; reprint; solo record (20 in, 2 NG, newbie, links). Sai: pending list (2, first inspector), uninspected box refused, box from the list, 1 NG + lot spare pre-filled → full → final 検査済 on the sai printer; old-stock box 2 NG + 1 from a scanned spare box → short → 予備 label qty 9, source box usedAsSpare; list empties; sai record (18 in, 3 NG, 2 spare, parent = solo record, Missed_By 新人 3 in 2 boxes). Regression P1 71, P3 42, P4 24, P5 31 + 9, P6 38 pass. |
| 2026-12-03 | 8 | freyaAdmin2 box lookup built (P8 in section 6). Production build against real server.js on a temporary mongod seeded by the P7 run, headless Chrome, 16 checks: button on 小瀬 page, box from label QR text with 3 stages and workers/lots, kensa record opens with the OZE kensa section, Escape closes only the record, old-stock spare box with source box link, source box shows used-as-spare, Back, 背番号 list (3), row opens the box, Run ID list, empty 再検査待ち list, unknown box message, no page errors. Lint: new files clean, edited files no new errors. |
| 2026-12-03 | 8+ | Reports + inspector name. Temporary mongod: P7 data (Defects[]) + 3 old Counters records → analytics dynamicDefects キズ 5, counter-1 3, total NG 8; quality page charts + Top Defect Mode show Scratch 5 / Counter 1 3, total 8, no page errors. /submitToDCP 倉知 with Inspection_Name → Worker_Name 田中; SCNA Inspector_Name → 鈴木; none → operator. |
| 2026-12-04 | UI | Kensa page made consistent with DCP interactive (user request, before P9 tablet tests). fbd4ff5 progressive tabs (locked 🔒 until the step before is done, auto-advance, slide): inline 検査者 → 検査 → ラベル → 画像 → 提出, solo / sai 検査者 → 箱 → 検査 → ラベル → 画像 → 提出; 提出 open after start (reset reachable); toast lets taps through. 1d6d1da inspector step = DCP 作業者確認 card (…ですか？ 変更 / はい, tap rows, + add max 2, 次へ) + DCP-style picker (最近使用 / すべての作業者, 手動入力, 閉じる, 新人 badge). 14f9b32 DCP header (title + machine tag, FREYA SYSTEM V4, link tag, 日本語 / English / Português on appLanguage, i → 製品情報 sidebar), DCP flask icon on 検査, 画像 tab (初物 photo), DCP-style 提出 (check card, data summary with 編集, date / start, comment, 提出 / 引き継ぐ / リセット); full Portuguese texts. Headless: tabs 20, UI 45, P5 31, P7 41, P6 38 pass. Not on a real tablet yet. |
| 2026-12-04 | live | Kensa counts on while the cutter tablet sleeps (user rule: DCP is the real count, the miniPC only fills the gap). DCP interactive OZE.js keeps `NC.liveBasis` = the listener readings (`cycles_total`, pcPerCycle, ip, port per counting machine) its 加工数 was made from; the add-on sends them as `live.cycles`; `_ozeSanitizeLive` keeps them (max 4, bad values dropped; an old server drops them = no fallback, nothing breaks). Kensa reads those listeners' `/state` every 3 s; when a machine is ahead of DCP's reading for 10 s with no new count from DCP, 受入数 = DCP good + Σ(reading now − DCP reading) × pcPerCycle, shown 「機械から（カッターのタブレット休止中）」. A new DCP count resets it (same math, no double count; DCP wins if lower). Only while DCP's run is the live one (submit / reset / other run = off). Counter backwards, CNC offline, listener unreachable, manual 加工数 = nothing added. Tests: kensa page + fake listeners (single, pair, wake, heartbeat, lower DCP, backwards, offline, unreachable, manual, run end) 16/16; sanitizer on server.js's own code; real DCP page + fake listener: basis 1003→30 pcs, 1005→50 pcs, POST carries cycles. Not tested on tablets / real listener. |
| 2026-12-08 | 6+ | Hand-over both ways (user decisions: keep one record per inspector, DCP part = own record, kensa picks up automatically). Kensa → DCP: the hand-over carries `runTaken` (all kensa records of the run: qty, NG, defects by id); DCP tiles show carried + own (− only takes back own, 「引継 n」), header = whole run, record = own defects only. DCP → kensa: 「検査タブレットに戻す」 on the Kensa tab → `POST /api/oze-kensa/handback` writes DCP's part now (Kensa_Type teleport/dcp, Process_Quantity = DCP good − earlier parts, Kensa_Handback, retry-safe Submit_UID handback-<uid>), 検査 unticked; unit gets `handback {runId, runTaken, unboxed}`, taken once by the next kensa session start (`handbackForYou`). Kensa start while DCP holds the run → 409 `conflict:'dcp'` (lock screen, retry / start anyway = `force`); that screen and the hand-over lock screen restart by themselves on a handback. Kensa: received offset = max(local, server `GET /api/oze-kensa/run-taken`), carried tiles, DCP's unboxed good added to boxable (kept in the snapshot). `/submitToDCP` now subtracts inline + teleport + dcp parts of the run. Headless: API 16/16, UI (kensa page + DCP stub) 25/25. Not on real tablets. |
| 2026-12-08 | 6+ | Carried defects can be corrected (user chose option 2 after trying "own count big, earlier small", reverted). − works down to 0 on a carried tile, on both tablets; the part below this tablet's own count is a correction (「訂正 −n」), sent as `Carried_Corrections` (kensa submit / hand-over / snapshot for dead tablet, DCP give-back) or `Oze_Kensa.corrections` (/submitToDCP). Server `_ozeApplyCorrections`: lowers that defect in the earlier records of the run, newest first (Defects count, Total_NG −n, Total +n, zero entries pulled), audit `Defect_Corrections {id, jp, count:-n, by, at, byRecordId}` on that record, `Carried_Corrections` (applied, with recordId) on the new one; retries never apply twice; capped at what exists. Corrected pieces count as good to box (kensa boxable, DCP ozeGoodNow). Box stages (ozeBoxDB) keep their original per-box defects. Kensa v=16, add-on k9. Headless: corrections API 9/9, API 16/16, UI 30/30. |
| 2026-12-08 | 6+ | Kensa cards for a run inspected in parts show the WHOLE run (user bug: received 0 / NG 2 next to tiles carrying 16): received = DCP's good so far (own part + earlier parts), Kensa NG = sum of the tiles (carried + own − corrections), good = received − NG; same in the 提出 summary, plus a row 「この提出分」 with what this record holds (own received / NG / good, 訂正). Records unchanged. Kensa v=17. UI 32/32. |
| 2026-12-08 | 6+ | DCP Kensa tab UI = kensa tablet: three cards for the whole run (受入数 = cutter good / Final Quantity, 検査不良 = tiles carried + own − corrections, 良品), tiles in the kensa tablet's style (red when counted, − top right, long names wrap). The cutter's NG Quantity / 良品合計 fields under the tiles are hidden while the dynamic tiles show (body.oze-k-dyn; inputs stay in the form, submit unchanged). Add-on k10. UI 33/33. |
| 2026-12-08 | 6+ | NG can never be more than the pieces (user rule; the only real cause is spare used but not entered). Hard stop, no override: kensa submit + hand-over (whole run: tile NG > received + spare used + spare waiting), DCP give-back + DCP submit (wraps `ozeCheckBoxesBeforeSubmit`; tile NG > cutter good + all spare of the run). Dialog says to enter the spare or correct the defects, one 戻る button. Was a confirm with OK on kensa (own part only). Kensa v=18, add-on k11. UI 38/38. |
| 2026-12-08 | live | Fallbacks when kensa gets nothing from DCP (user: a + b, 5 min). (a) After 5 min with no DCP count for our run (server stamp live.at; or since the session began), the 検査 tab shows 「受入数を手入力（リーダー承認）」: leader QR (camera only, /verifyLeader roles 班長/admin/課長/部長) → 背番号 if unknown (masterDB check) → keypad. Source 'leader', used until DCP counts again after it (toast), never over the press record. Record: Received_Manual {qty, leader, at, reason}, Received_Source (always). (b) Count pending: a submit while DCP is silent, or with a leader / miniPC estimate, or our run no longer live and not proven submitted → Received_Pending. `_ozeReconcilePending` on /submitToDCP (Run_ID) and at kensa insert when the press record already exists: the NEWEST kensa record of the run, if pending, gets Process_Quantity = press Total − other parts (Total = − NG), Received_Estimate + Received_Reconciled kept; an older pending one (later part exists) only gets Received_Reconcile_Skipped. Gap left: no run at all (DCP never sent) → manual stays final. `?silentMs=` for tests (min 10 s). Kensa v=19. Tests: pend.js 7/7, silent.js 18/18, api 16, corr 9, ui 38. |
| 2026-12-11 | live | One inline kensa for several DCP tablets (user: a kensa may serve OZNC04,OZNC06 + OZNC07,OZNC08). Link `machine=` with 3+ machines = multi: after the inspector step the inspector ticks the running machines (any 1–4, live ones pre-ticked); a DCP tablet counts when any of its machines is ticked. User decisions: always the same 背番号 (a DCP on another product shows a warning and is not counted); one kensaDB record per cutter run on submit (設備 = that DCP's machines, own Source_Run_ID / press id / lots / pending, kensa NG split by each run's pieces, shared `Kensa_Group {uid, part, parts, link, machines}`, Submit_UID `<uid>-n`, photos + 在庫 on the first record); a DCP that submits and starts its next run waits until the kensa submits (same rule as one DCP); hand-over / give-back not available (409 `multi`), a stale multi kensa = covered DCPs see no kensa (their 検査 + printing come back, no 「検査の続きから再開」). Server: session `multi`, `_ozeCover` (DCP view gets the covering session, snapshot.runId = its own lane run), `parts[]` in the kensa view, related-unit broadcasts, cover loaded from Mongo after a restart, overlapping sessions refused. Kensa v=23. Tests (headless, temp mongod): multi API 25, multi page 28; old suites api 16, corr 9, pend 7, ui 38, silent 18 still pass. Not tested on real tablets. |
| 2026-12-11 | live | Multi-cutter picker follow-up (user): ticked machines on different 背番号 = blocked with which pair cuts what; 5th button 単独検査（箱をスキャン） opens solo for the same link (same inspector, that link's printer); solo's 「インライン検査に戻る」 returns to the 4-machine link (inspector step → picker). Use case: pair 1 runs another product for a long time without kensa (its DCP prints its own labels: it is never covered), and its finished boxes get solo kensa later. Server: sessions carry `kind` (inline/solo/sai); only a multi INLINE session covers a DCP; solo/sai sessions are left out of the overlap check (a solo session on the link used to cover DCP A — fixed). Picker taps handled on the modal body (no lost tap on reopen). Kensa v=24. Tests: picker/solo 16, multi page 28, multi API 25, old suites 16/9/7/38/18. |
