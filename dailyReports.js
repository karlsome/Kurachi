"use strict";

/**
 * Daily Reports — finds the things that are easy to miss in one day's
 * submitted data (pressDB, kensaDB, slitDB, SRSDB + stop calls, checklist
 * bypasses, NG tickets) by comparing each item with its OWN last 30 days.
 *
 *   GET /api/reports/daily?date=YYYY-MM-DD[&refresh=1]
 *
 * Returns { date, days, factories, kpis, findings[] }. Findings carry
 * structured params only; the admin UI turns them into words (en/ja).
 *
 * Rules agreed with the admins (2026-11-19):
 *   - "Script Unlock / Console" stop calls are a system account → excluded.
 *   - Stop-call clock strings ("11:34" / "11:34 AM") are normalised to HH:MM.
 *   - Same report for every role.
 */

const PROCS = [
  { key: "press", col: "pressDB" },
  { key: "kensa", col: "kensaDB" },
  { key: "slit", col: "slitDB" },
  { key: "srs", col: "SRSDB" },
];
const DEFECT_FIELDS = {
  press: ["疵引不良", "加工不良", "その他", "非不良廃棄"],
  slit: ["疵引不良", "加工不良", "その他"],
  srs: ["くっつき・めくれ", "シワ", "転写位置ズレ", "転写不良", "文字欠け", "その他"],
};
const SPEED_PROCS = new Set(["press", "slit", "srs"]);
const SYSTEM_LEADER_RE = /script\s*unlock|console/i;
const BASELINE_DAYS = 30;
const TREND_POINTS = 13;
const CACHE_TTL_MS = 5 * 60 * 1000;
const SEV_RANK = { high: 0, medium: 1, info: 2, ongoing: 3, good: 4 };

// ─── small helpers ───────────────────────────────────────────────────────────
function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function jstToday() {
  return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
}
function weekdayOf(dateStr) {
  return new Date(`${dateStr}T00:00:00Z`).getUTCDay();
}
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function qtyOf(d) {
  return num(d.Process_Quantity ?? d.Total);
}
function ngOf(d) {
  return d._proc === "srs" ? num(d.SRS_Total_NG ?? d.Total_NG) : num(d.Total_NG);
}
function pct(ng, qty) {
  return qty > 0 ? (100 * ng) / qty : null;
}
function round(v, dp = 2) {
  if (v == null || !Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}
function median(values) {
  const a = values.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}
function parseClock(t) {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i.exec(String(t || "").trim());
  if (!m) return null;
  let h = Number(m[1]);
  const ap = m[3] ? m[3].toUpperCase() : null;
  if (ap === "PM" && h < 12) h += 12;
  if (ap === "AM" && h === 12) h = 0;
  return h * 60 + Number(m[2]);
}
function normalizeClock(t) {
  const m = parseClock(t);
  if (m == null) return t || "";
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}
function durationMin(d) {
  const a = parseClock(d.Time_start);
  const b = parseClock(d.Time_end);
  if (a == null || b == null) return null;
  return (b - a + 1440) % 1440;
}
function splitWorkers(name) {
  return String(name || "")
    .split(/[,、]/)
    .map((s) => s.trim())
    .filter(Boolean);
}
function pool(records) {
  let ng = 0;
  let qty = 0;
  for (const r of records) {
    ng += ngOf(r);
    qty += qtyOf(r);
  }
  return { ng, qty, rate: pct(ng, qty), n: records.length };
}
function groupBy(list, keyFn) {
  const m = new Map();
  for (const item of list) {
    const k = keyFn(item);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(item);
  }
  return m;
}
function mode(values) {
  const c = new Map();
  values.forEach((v) => c.set(v, (c.get(v) || 0) + 1));
  let best = null;
  let bestN = -1;
  c.forEach((n, v) => {
    if (n > bestN) {
      best = v;
      bestN = n;
    }
  });
  return best;
}
/** Only the fields the record modal / tables need — keeps the payload small. */
// A finding's id must stay the same while today's report grows (viewers' "checked" marks and
// ?open= links use it), so it is built from what the finding is about, never from its position.
const ID_KEYS = {
  qualityMultiPlace: ["seban", "process"],
  qualitySpike: ["factory", "machine", "worker", "process"],
  qualityOngoing: ["factory"],
  qualityFactoryRate: ["factory", "process"],
  qualityGood: ["factory", "process"],
  speedSlow: ["factory", "process"],
  leaderLoad: ["factory"],
  machineCalls: ["factory", "machine"],
  checklistBypass: ["factory"],
  dataTotalMismatch: ["factory"],
  dataTime: ["factory"],
  flowOutput: ["factory", "process"],
  flowNotInspected: ["factory"],
};
function stableId(f) {
  const key = [f.type, ...(ID_KEYS[f.type] || []).map((k) => String(f.params?.[k] ?? ""))].join("|");
  return `${f.type}-${require("crypto").createHash("sha1").update(key).digest("hex").slice(0, 10)}`;
}

function slim(d) {
  return {
    _id: d._id,
    _source: d._source,
    Date: d.Date,
    工場: d["工場"],
    設備: d["設備"],
    品番: d["品番"],
    背番号: d["背番号"],
    Worker_Name: d.Worker_Name,
    Time_start: d.Time_start,
    Time_end: d.Time_end,
    Process_Quantity: d.Process_Quantity,
    Total: d.Total,
    Total_NG: d.Total_NG ?? d.SRS_Total_NG,
    Cycle_Time: d.Cycle_Time,
    Comment: d.Comment,
    approvalStatus: d.approvalStatus,
    hanchoApprovedBy: d.hanchoApprovedBy,
    kachoApprovedBy: d.kachoApprovedBy,
  };
}

// ─── report builder ──────────────────────────────────────────────────────────
async function buildDailyReport(db, date) {
  const D = date;
  const FROM = addDays(D, -BASELINE_DAYS);

  const loaded = await Promise.all(
    PROCS.map(async (p) => {
      const docs = await db
        .collection(p.col)
        .find({ Date: { $gte: FROM, $lte: D } })
        .project({
          初物チェック画像: 0,
          終物チェック画像: 0,
          材料ラベル画像: 0,
          materialLabelImages: 0,
          defectImages: 0,
          Break_Time_Data: 0,
          Maintenance_Data: 0,
          Lot_Details: 0,
        })
        .toArray();
      docs.forEach((d) => {
        d._source = p.col;
        d._proc = p.key;
      });
      return docs;
    })
  );
  const all = loaded.flat();
  const today = all.filter((d) => d.Date === D);
  const base = all.filter((d) => d.Date < D);

  const workDays = [...new Set(all.map((d) => d.Date))].sort();
  if (!workDays.includes(D)) workDays.push(D);
  workDays.sort();
  const baseDays = workDays.filter((x) => x < D);
  const trendDays = workDays.filter((x) => x <= D).slice(-TREND_POINTS);
  const prevDay = baseDays[baseDays.length - 1] || null;

  const factories = [...new Set(all.map((d) => d["工場"]).filter(Boolean))].sort();
  const findings = [];
  // trendSrc (the records behind the trend chart) stays on the server: non-enumerable, so it is never
  // sent with the report; /api/reports/daily/trend-day reads it when a bar is clicked.
  const add = (f) => {
    const { trendSrc, ...rest } = f;
    let id = stableId(f);
    for (let n = 2; findings.some((x) => x.id === id); n += 1) id = `${stableId(f)}-${n}`;
    const item = { ...rest, id };
    if (trendSrc) Object.defineProperty(item, "_trendSrc", { value: trendSrc, enumerable: false });
    findings.push(item);
  };
  const series = (records, valueFn) => {
    const byDay = groupBy(records, (r) => r.Date);
    return trendDays.map((day) => ({ date: day, value: byDay.has(day) ? round(valueFn(byDay.get(day))) : null }));
  };
  const activeDays = (records) => new Set(records.map((r) => r.Date)).size || 1;

  // ── "how was this number calculated" payloads (compare item .calc) ──────
  const recLine = (r) => ({ date: r.Date, seban: r["背番号"], machine: r["設備"], worker: r.Worker_Name, ng: ngOf(r), qty: qtyOf(r) });
  const rateDays = (recs) =>
    [...groupBy(recs, (r) => r.Date)]
      .map(([date, l]) => {
        const p = pool(l);
        return { date, n: l.length, ng: p.ng, qty: p.qty, rate: round(p.rate) };
      })
      .sort((a, b) => a.date.localeCompare(b.date));
  /** NG % = all NG ÷ all pieces, today vs the 30 days before (per-day breakdown). */
  const rateCalc = (todayRecs, baseRecs, scope) => {
    const t = pool(todayRecs);
    const b = pool(baseRecs);
    return {
      method: "rate",
      scope,
      today: { value: round(t.rate), ng: t.ng, qty: t.qty, n: todayRecs.length, records: todayRecs.slice(0, 20).map(recLine) },
      normal: { value: round(b.rate), ng: b.ng, qty: b.qty, n: baseRecs.length, from: FROM, to: prevDay, days: rateDays(baseRecs) },
    };
  };
  /** Average per working day: total in the 30 days ÷ number of working days. */
  const perDayCalc = (scope, todayValue, dayList, valueOfDay, extra = {}) => {
    const perDay = dayList.map((date) => ({ date, value: valueOfDay(date) }));
    const total = perDay.reduce((s, x) => s + x.value, 0);
    return {
      method: "perDay",
      scope,
      today: { value: todayValue, ...(extra.today || {}) },
      normal: { value: dayList.length ? round(total / dayList.length, 1) : 0, total, days: dayList.length, from: FROM, to: prevDay, perDay },
    };
  };

  // ── baselines by part ───────────────────────────────────────────────────
  const partKey = (d) => `${d._proc}|${d["背番号"]}`;
  const basePart = new Map();
  for (const [k, list] of groupBy(base, partKey)) basePart.set(k, pool(list));
  const allPart = groupBy(all, partKey);

  // ── A. same part high in 2+ places, then single-record spikes ───────────
  const used = new Set();
  const scored = today
    .filter((d) => qtyOf(d) >= 50)
    .map((d) => {
      const b = basePart.get(partKey(d));
      return { d, r: pct(ngOf(d), qtyOf(d)), b: b && b.n >= 3 ? b.rate : null };
    })
    .filter((x) => x.b != null);

  const lastSpike = (pk, threshold) => {
    const days = groupBy((allPart.get(pk) || []).filter((r) => r.Date < D), (r) => r.Date);
    let found = null;
    days.forEach((list, day) => {
      const p = pool(list);
      // > 100% means NG was typed larger than the quantity: bad data, not a spike.
      if (p.qty >= 20 && p.rate >= threshold && p.rate <= 100 && (!found || day > found.date)) found = { date: day, rate: round(p.rate) };
    });
    return found;
  };

  const multiCand = scored.filter((x) => ngOf(x.d) >= 5 && x.r >= Math.max(2 * x.b, x.b + 3));
  for (const [pk, list] of groupBy(multiCand, (x) => partKey(x.d))) {
    const places = new Set(list.map((x) => `${x.d["工場"]}|${x.d["設備"]}`));
    if (places.size < 2) continue;
    list.forEach((x) => used.add(x.d));
    const todayAll = pool(today.filter((r) => partKey(r) === pk));
    const b = list[0].b;
    add({
      type: "qualityMultiPlace",
      cat: "quality",
      sev: "high",
      facs: [...new Set(list.map((x) => x.d["工場"]))],
      params: {
        seban: list[0].d["背番号"],
        process: list[0].d._proc,
        rate: round(todayAll.rate),
        base: round(b),
        places: list.map((x) => ({ factory: x.d["工場"], machine: x.d["設備"], worker: x.d.Worker_Name, ng: ngOf(x.d), qty: qtyOf(x.d), rate: round(x.r) })),
        prevHigh: lastSpike(pk, Math.max(2 * b, b + 3)),
      },
      trend: { unit: "%", points: series(allPart.get(pk) || [], (l) => pool(l).rate) },
      trendSrc: { kind: "rate", records: allPart.get(pk) || [] },
      compare: {
        unit: "%",
        items: list.map((x) => ({
          label: `${x.d["工場"]} · ${x.d["設備"]} (${x.d.Worker_Name})`,
          today: round(x.r),
          normal: round(b),
          calc: rateCalc([x.d], (allPart.get(pk) || []).filter((r) => r.Date < D), { kind: "part", seban: x.d["背番号"], process: x.d._proc, todayKind: "record" }),
        })),
      },
      rows: list.map((x) => ({ cells: [x.d["工場"], x.d["設備"], x.d.Worker_Name, `${ngOf(x.d)} / ${qtyOf(x.d)}`, `${round(x.r, 1)}%`], record: slim(x.d) })),
      columns: ["factory", "machine", "worker", "ngQty", "ngRate"],
    });
  }

  const spikeCand = scored.filter((x) => !used.has(x.d) && ngOf(x.d) >= 5 && x.r >= Math.max(3 * x.b, x.b + 5));
  for (const [, list] of groupBy(spikeCand, (x) => `${x.d._proc}|${x.d["工場"]}|${x.d["設備"]}|${x.d.Worker_Name}`)) {
    list.sort((a, b) => b.r - a.r);
    list.forEach((x) => used.add(x.d));
    const top = list[0];
    const pk = partKey(top.d);
    const topAll = pool(today.filter((r) => partKey(r) === pk));
    add({
      type: "qualitySpike",
      cat: "quality",
      sev: top.r >= 10 ? "high" : "medium",
      facs: [top.d["工場"]],
      params: {
        worker: top.d.Worker_Name,
        machine: top.d["設備"],
        factory: top.d["工場"],
        process: top.d._proc,
        rate: round(top.r),
        base: round(top.b),
        topPart: top.d["背番号"],
        topPartAllRate: round(topAll.rate),
        topPartOthers: topAll.n > 1,
        parts: list.map((x) => ({ seban: x.d["背番号"], ng: ngOf(x.d), qty: qtyOf(x.d), rate: round(x.r), base: round(x.b), comment: x.d.Comment || "" })),
        prevSpike: lastSpike(pk, Math.max(3 * top.b, top.b + 5)),
      },
      trend: { unit: "%", points: series(allPart.get(pk) || [], (l) => pool(l).rate) },
      trendSrc: { kind: "rate", records: allPart.get(pk) || [] },
      compare: {
        unit: "%",
        items: list.map((x) => ({
          label: x.d["背番号"],
          today: round(x.r),
          normal: round(x.b),
          calc: rateCalc([x.d], (allPart.get(partKey(x.d)) || []).filter((r) => r.Date < D), { kind: "part", seban: x.d["背番号"], process: x.d._proc, todayKind: "record" }),
        })),
      },
      rows: list.map((x) => ({ cells: [x.d["背番号"], x.d["設備"], x.d.Worker_Name, `${ngOf(x.d)} / ${qtyOf(x.d)}`, `${round(x.r, 1)}%`, x.d.Comment || ""], record: slim(x.d) })),
      columns: ["seban", "machine", "worker", "ngQty", "ngRate", "comment"],
    });
  }

  // ── B. chronic (always-high) parts → one "ongoing" card per factory ─────
  const chronic = scored.filter((x) => !used.has(x.d) && x.b >= 5 && x.r >= 5 && x.r >= 0.5 * x.b);
  for (const [fac, list] of groupBy(chronic, (x) => x.d["工場"])) {
    list.sort((a, b) => b.b - a.b);
    const keys = new Set(list.map((x) => partKey(x.d)));
    const top = list[0];
    add({
      type: "qualityOngoing",
      cat: "quality",
      sev: "ongoing",
      facs: [fac],
      params: {
        factory: fac,
        parts: [...groupBy(list, (x) => `${x.d["背番号"]}|${x.d["設備"]}`).values()].map((g) => ({
          seban: g[0].d["背番号"],
          machine: g[0].d["設備"],
          rate: round(pool(g.map((x) => x.d)).rate),
          base: round(g[0].b),
        })),
        rate: round(top.r),
        base: round(top.b),
      },
      trend: { unit: "%", points: series(all.filter((r) => keys.has(partKey(r))), (l) => pool(l).rate) },
      trendSrc: { kind: "rate", records: all.filter((r) => keys.has(partKey(r))) },
      compare: {
        unit: "%",
        items: [...groupBy(list, (x) => x.d["背番号"]).values()].map((g) => ({
          label: g[0].d["背番号"],
          today: round(pool(g.map((x) => x.d)).rate),
          normal: round(g[0].b),
          calc: rateCalc(
            g.map((x) => x.d),
            (allPart.get(partKey(g[0].d)) || []).filter((r) => r.Date < D),
            { kind: "part", seban: g[0].d["背番号"], process: g[0].d._proc, todayKind: "records" }
          ),
        })),
      },
      rows: list.map((x) => ({ cells: [x.d["背番号"], x.d["設備"], x.d.Worker_Name, `${ngOf(x.d)} / ${qtyOf(x.d)}`, `${round(x.r, 1)}%`], record: slim(x.d) })),
      columns: ["seban", "machine", "worker", "ngQty", "ngRate"],
    });
  }

  // ── C. factory × process NG rate vs its normal (+ good news) ────────────
  const fpKey = (d) => `${d["工場"]}|${d._proc}`;
  const allFp = groupBy(all, fpKey);
  for (const [k, list] of groupBy(today, fpKey)) {
    const [fac, proc] = k.split("|");
    const t = pool(list);
    const fpAll = allFp.get(k) || [];
    const b = pool(fpAll.filter((r) => r.Date < D));
    if (t.qty < 1000 || b.qty < 1000 || b.rate == null) continue;
    const trend = { unit: "%", points: series(fpAll, (l) => pool(l).rate) };

    if (t.rate >= Math.max(1.5 * b.rate, b.rate + 0.5)) {
      const threshold = Math.max(1.5 * b.rate, b.rate + 0.5);
      const spikeDays = [];
      groupBy(fpAll.filter((r) => r.Date < D), (r) => r.Date).forEach((l, day) => {
        const p = pool(l);
        if (p.qty >= 1000 && p.rate >= threshold) spikeDays.push(day);
      });
      spikeDays.sort();
      // A weekday that keeps coming back among the spike days (incl. today).
      const byWeekday = groupBy(spikeDays.concat([D]), (day) => weekdayOf(day));
      let pattern = null;
      byWeekday.forEach((dates, wd) => {
        if (dates.length >= 3 && (!pattern || dates.length > pattern.dates.length)) pattern = { weekday: wd, dates: dates.sort() };
      });
      let topDefect = null;
      const fields = DEFECT_FIELDS[proc];
      if (fields) {
        const sum = (recs, f) => recs.reduce((s, r) => s + num(r[f]), 0);
        const baseList = fpAll.filter((r) => r.Date < D);
        const tTot = fields.reduce((s, f) => s + sum(list, f), 0) || 1;
        const bTot = fields.reduce((s, f) => s + sum(baseList, f), 0) || 1;
        const best = fields.map((f) => ({ name: f, count: sum(list, f), share: round((100 * sum(list, f)) / tTot, 0), baseShare: round((100 * sum(baseList, f)) / bTot, 0) })).sort((a, b2) => b2.count - a.count)[0];
        if (best && best.count > 0) topDefect = best;
      }
      const topRecs = [...list].sort((a, b2) => ngOf(b2) - ngOf(a)).slice(0, 5);
      add({
        type: "qualityFactoryRate",
        cat: "quality",
        sev: "medium",
        facs: [fac],
        params: {
          factory: fac,
          process: proc,
          rate: round(t.rate),
          base: round(b.rate),
          ng: t.ng,
          qty: t.qty,
          topDefect,
          topRecord: topRecs[0] ? { seban: topRecs[0]["背番号"], ng: ngOf(topRecs[0]), qty: qtyOf(topRecs[0]) } : null,
          spikeDays,
          weekdayPattern: pattern,
        },
        trend,
        trendSrc: { kind: "rate", records: fpAll },
        compare: {
          unit: "%",
          items: [{ label: fac, today: round(t.rate), normal: round(b.rate), calc: rateCalc(list, fpAll.filter((r) => r.Date < D), { kind: "factoryProcess", factory: fac, process: proc, todayKind: "all" }) }].concat(
            topRecs.slice(0, 3).map((r) => ({
              label: r["背番号"],
              today: round(pct(ngOf(r), qtyOf(r))),
              normal: round(b.rate),
              calc: rateCalc([r], fpAll.filter((x) => x.Date < D), { kind: "factoryProcess", factory: fac, process: proc, todayKind: "record", seban: r["背番号"] }),
            }))
          ),
        },
        rows: topRecs.map((r) => ({ cells: [r["背番号"], r["設備"], r.Worker_Name, `${ngOf(r)} / ${qtyOf(r)}`, `${round(pct(ngOf(r), qtyOf(r)), 1)}%`], record: slim(r) })),
        columns: ["seban", "machine", "worker", "ngQty", "ngRate"],
      });
    } else if (b.rate >= 0.2 && t.rate <= 0.3 * b.rate) {
      add({
        type: "qualityGood",
        cat: "quality",
        sev: "good",
        facs: [fac],
        params: { factory: fac, process: proc, rate: round(t.rate), base: round(b.rate), ng: t.ng, qty: t.qty, baseQty: Math.round(b.qty / activeDays(fpAll.filter((r) => r.Date < D))) },
        trend,
        trendSrc: { kind: "rate", records: fpAll },
        compare: { unit: "%", items: [{ label: fac, today: round(t.rate), normal: round(b.rate), calc: rateCalc(list, fpAll.filter((r) => r.Date < D), { kind: "factoryProcess", factory: fac, process: proc, todayKind: "all" }) }] },
        rows: list.slice(0, 8).map((r) => ({ cells: [r["背番号"], r.Worker_Name, qtyOf(r), ngOf(r)], record: slim(r) })),
        columns: ["seban", "worker", "qty", "ng"],
      });
    }
  }

  // ── D. speed: same factory+machine+part, similar run size ───────────────
  const jobKey = (d) => `${d._proc}|${d["工場"]}|${d["設備"]}|${d["品番"]}`;
  const allJobs = groupBy(all.filter((d) => SPEED_PROCS.has(d._proc) && num(d.Cycle_Time) > 0), jobKey);
  const slowJobs = [];
  for (const [k, list] of groupBy(today.filter((d) => SPEED_PROCS.has(d._proc) && num(d.Cycle_Time) > 0), jobKey)) {
    const minutes = list.reduce((s, r) => s + (durationMin(r) || 0), 0);
    if (minutes < 20) continue;
    const runQty = median(list.map(qtyOf)) || 0;
    const baseList = (allJobs.get(k) || []).filter((r) => r.Date < D && (!runQty || (qtyOf(r) >= 0.5 * runQty && qtyOf(r) <= 2 * runQty)));
    if (baseList.length < 3) continue;
    const bCt = median(baseList.map((r) => num(r.Cycle_Time)));
    const tCt = median(list.map((r) => num(r.Cycle_Time)));
    if (!bCt || !tCt) continue;
    const ratio = tCt / bCt;
    if (ratio < 1.4) continue;
    const prevList = prevDay ? (allJobs.get(k) || []).filter((r) => r.Date === prevDay) : [];
    const prevCt = prevList.length ? median(prevList.map((r) => num(r.Cycle_Time))) : null;
    slowJobs.push({ k, list, baseList, runQty, tCt, bCt, ratio, n: baseList.length, slowPrev: prevCt != null && prevCt / bCt >= 1.4, prevCt });
  }
  for (const [, jobs] of groupBy(slowJobs, (j) => `${j.list[0]._proc}|${j.list[0]["工場"]}`)) {
    jobs.sort((a, b) => b.ratio - a.ratio);
    const worst = jobs[0];
    const w = worst.list[0];
    const machineNg = pool(today.filter((r) => r._proc === w._proc && r["工場"] === w["工場"] && r["設備"] === w["設備"]));
    add({
      type: "speedSlow",
      cat: "speed",
      sev: worst.ratio >= 2 ? "high" : "medium",
      facs: [w["工場"]],
      params: {
        factory: w["工場"],
        process: w._proc,
        count: jobs.length,
        machines: [...new Set(jobs.map((j) => j.list[0]["設備"]))],
        worst: { machine: w["設備"], hinban: w["品番"], today: round(worst.tCt, 1), base: round(worst.bCt, 1), ratio: round(worst.ratio, 2), slowPrev: worst.slowPrev, prevCt: round(worst.prevCt, 1) },
        machineNgRate: round(machineNg.rate),
      },
      trend: { unit: "s", points: series(allJobs.get(worst.k) || [], (l) => median(l.map((r) => num(r.Cycle_Time)))) },
      trendSrc: { kind: "median", records: allJobs.get(worst.k) || [] },
      compare: {
        unit: "s",
        items: jobs.slice(0, 6).map((j) => {
          const ctLine = (r) => ({ date: r.Date, start: normalizeClock(r.Time_start), worker: r.Worker_Name, ct: round(num(r.Cycle_Time), 2), qty: qtyOf(r) });
          const allSame = (allJobs.get(j.k) || []).filter((r) => r.Date < D);
          return {
            label: `${j.list[0]["品番"]} · ${j.list[0]["設備"]}`,
            today: round(j.tCt, 2),
            normal: round(j.bCt, 2),
            calc: {
              method: "median",
              scope: { kind: "job", factory: j.list[0]["工場"], machine: j.list[0]["設備"], hinban: j.list[0]["品番"], process: j.list[0]._proc },
              today: { value: round(j.tCt, 2), values: j.list.map(ctLine) },
              normal: {
                value: round(j.bCt, 2),
                values: j.baseList.map(ctLine).sort((a, b2) => a.date.localeCompare(b2.date)),
                runQty: j.runQty,
                lo: Math.round(0.5 * j.runQty),
                hi: Math.round(2 * j.runQty),
                excluded: allSame.length - j.baseList.length,
                from: FROM,
                to: prevDay,
              },
            },
          };
        }),
      },
      rows: jobs.slice(0, 8).map((j) => ({
        cells: [j.list[0]["品番"], j.list[0]["設備"], j.list[0].Worker_Name, `${round(j.tCt, 1)} s`, `${round(j.bCt, 1)} s`, `+${Math.round(100 * (j.ratio - 1))}%`],
        record: slim(j.list[0]),
      })),
      columns: ["hinban", "machine", "worker", "cycleToday", "cycleNormal", "change"],
    });
  }

  // ── E. stop calls (leaders + machines) ──────────────────────────────────
  const events = [];
  for (const d of all) {
    for (const r of d.StopCall?.records || []) {
      if (SYSTEM_LEADER_RE.test(r.leaderName || "") || /^system/i.test(r.leaderUsername || "")) continue;
      events.push({
        date: d.Date,
        factory: d["工場"],
        machine: d["設備"],
        leader: r.leaderName || r.leaderUsername || "?",
        wait: num(r.waitSeconds),
        calledAt: normalizeClock(r.calledAt),
        arrivedAt: normalizeClock(r.arrivedAt),
        record: d,
      });
    }
  }
  const stopKpi = {};
  for (const [fac, evs] of groupBy(events, (e) => e.factory)) {
    const facRecords = all.filter((d) => d["工場"] === fac && d.StopCall);
    const callDays = [...new Set(facRecords.filter((d) => d.Date < D).map((d) => d.Date))].sort();
    const nDays = callDays.length || 1;
    const tEv = evs.filter((e) => e.date === D);
    const bEv = evs.filter((e) => e.date < D);
    stopKpi[fac] = { today: tEv.length, base: round(bEv.length / nDays, 1) };
    if (!tEv.length && !bEv.length) continue;

    const leaders = [...new Set(evs.map((e) => e.leader))].map((name) => {
      const t = tEv.filter((e) => e.leader === name);
      const b = bEv.filter((e) => e.leader === name);
      return {
        name,
        today: t.length,
        base: round(b.length / nDays, 1),
        avgWait: t.length ? Math.round(t.reduce((s, e) => s + e.wait, 0) / t.length) : null,
        maxWait: t.length ? Math.max(...t.map((e) => e.wait)) : null,
        calc: perDayCalc({ kind: "leaderCalls", name, factory: fac }, t.length, callDays, (day) => b.filter((e) => e.date === day).length),
      };
    });
    const absent = leaders.filter((l) => l.base >= 5 && l.today === 0);
    const over = leaders.filter((l) => l.today >= 1.5 * l.base && l.today - l.base >= 8);
    if (tEv.length && (absent.length || over.length)) {
      const focus = absent[0] || over[0];
      const ranked = leaders.filter((l) => l.today > 0 || l.base >= 1).sort((a, b) => b.today - a.today || b.base - a.base);
      add({
        type: "leaderLoad",
        cat: "leaders",
        sev: absent.length && over.length ? "high" : "medium",
        facs: [fac],
        params: { factory: fac, absent: absent.map((l) => ({ name: l.name, base: l.base })), over: over.map((l) => ({ name: l.name, today: l.today, base: l.base })), focus: focus.name, total: tEv.length },
        trend: { unit: "", points: trendDays.map((day) => ({ date: day, value: evs.filter((e) => e.date === day && e.leader === focus.name).length })) },
        trendSrc: { kind: "events", events: evs.filter((e) => e.leader === focus.name) },
        compare: { unit: "", items: ranked.slice(0, 8).map((l) => ({ label: l.name, today: l.today, normal: l.base, calc: l.calc })) },
        rows: ranked.slice(0, 10).map((l) => ({ cells: [l.name, l.today, l.base, l.avgWait, l.maxWait], leader: l.name })),
        columns: ["leader", "callsToday", "callsNormal", "avgWait", "maxWait"],
      });
    }

    const machines = [...groupBy(tEv, (e) => e.machine)].map(([machine, list]) => {
      const bm = bEv.filter((e) => e.machine === machine);
      const b = bm.length / nDays;
      return {
        machine,
        today: list.length,
        base: round(b, 1),
        maxWait: Math.max(...list.map((e) => e.wait)),
        calc: perDayCalc({ kind: "machineCalls", machine, factory: fac }, list.length, callDays, (day) => bm.filter((e) => e.date === day).length),
      };
    }).sort((a, b) => b.today - a.today);
    const hot = machines[0];
    if (hot && hot.today >= 10 && hot.today >= 3 * hot.base) {
      add({
        type: "machineCalls",
        cat: "leaders",
        sev: "medium",
        facs: [fac],
        params: { factory: fac, machine: hot.machine, today: hot.today, base: hot.base, next: machines[1] ? { machine: machines[1].machine, today: machines[1].today } : null },
        trend: { unit: "", points: trendDays.map((day) => ({ date: day, value: evs.filter((e) => e.date === day && e.machine === hot.machine).length })) },
        trendSrc: { kind: "events", events: evs.filter((e) => e.machine === hot.machine) },
        compare: { unit: "", items: machines.slice(0, 8).map((m) => ({ label: m.machine, today: m.today, normal: m.base, calc: m.calc })) },
        rows: tEv.filter((e) => e.machine === hot.machine).map((e) => ({ cells: [e.calledAt, e.arrivedAt, e.leader, e.wait, e.record["背番号"]], record: slim(e.record) })),
        columns: ["calledAt", "arrivedAt", "leader", "waitSec", "seban"],
      });
    }
  }

  // ── F. checklist bypasses + open NG tickets ─────────────────────────────
  const dayStart = new Date(`${D}T00:00:00+09:00`);
  const dayEnd = new Date(dayStart.getTime() + 86400e3);
  const [bypassToday, bypass30, openTickets] = await Promise.all([
    db.collection("checklistBypassDB").find({ createdAt: { $gte: dayStart, $lt: dayEnd } }).toArray(),
    db.collection("checklistBypassDB").find({ createdAt: { $gte: new Date(`${FROM}T00:00:00+09:00`), $lt: dayEnd } }).project({ factory: 1, createdAt: 1 }).toArray(),
    db.collection("ngReportsDB").find({ status: { $ne: "closed" } }).project({ factory: 1 }).toArray(),
  ]);
  const openByFac = {};
  openTickets.forEach((tk) => {
    openByFac[tk.factory || "?"] = (openByFac[tk.factory || "?"] || 0) + 1;
  });
  for (const [fac, list] of groupBy(bypassToday, (b) => b.factory || "?")) {
    add({
      type: "checklistBypass",
      cat: "leaders",
      sev: "info",
      facs: [fac],
      params: { factory: fac, count: list.length, count30: bypass30.filter((b) => b.factory === fac).length, openTickets: openByFac[fac] || 0, first: { machine: list[0].machine, leader: list[0].leaderName, reason: list[0].reason } },
      trend: null,
      compare: {
        unit: "",
        items: [
          (() => {
            const jstDay = (t) => new Date(new Date(t).getTime() + 9 * 3600e3).toISOString().slice(0, 10);
            const past = bypass30.filter((b) => b.factory === fac && jstDay(b.createdAt) < D);
            const byDay = groupBy(past, (b) => jstDay(b.createdAt));
            return {
              label: fac,
              today: list.length,
              normal: round(bypass30.filter((b) => b.factory === fac).length / BASELINE_DAYS, 2),
              calc: {
                method: "perDay",
                scope: { kind: "bypass", factory: fac, calendar: true },
                today: { value: list.length },
                normal: {
                  value: round(bypass30.filter((b) => b.factory === fac).length / BASELINE_DAYS, 2),
                  total: bypass30.filter((b) => b.factory === fac).length,
                  days: BASELINE_DAYS,
                  from: FROM,
                  to: D,
                  perDay: [...byDay].map(([date, l]) => ({ date, value: l.length })).sort((a, b2) => a.date.localeCompare(b2.date)).concat([{ date: D, value: list.length }]),
                },
              },
            };
          })(),
        ],
      },
      rows: list.map((b) => ({
        cells: [b.machine, b.workerName || "—", b.leaderName, b.reason],
        bypass: { ...b, _id: String(b._id) },
      })),
      columns: ["machine", "worker", "leader", "reason"],
    });
  }

  // ── G. people ───────────────────────────────────────────────────────────
  const people = new Map();
  for (const d of all) {
    for (const name of splitWorkers(d.Worker_Name)) {
      if (!people.has(name)) people.set(name, { days: new Set(), facs: [], procs: [], todayRecs: 0 });
      const p = people.get(name);
      p.days.add(d.Date);
      p.facs.push(d["工場"]);
      p.procs.push(d._proc);
      if (d.Date === D) p.todayRecs += 1;
    }
  }
  const recentDays = workDays.filter((x) => x <= D).slice(-5);
  const todayWorkers = [...people.values()].filter((p) => p.days.has(D)).length;
  const avgWorkers = baseDays.length
    ? baseDays.reduce((s, day) => s + [...people.values()].filter((p) => p.days.has(day)).length, 0) / baseDays.length
    : 0;
  const normalDay = todayWorkers >= 0.5 * avgWorkers;
  const baseCount = (p) => [...p.days].filter((x) => x < D).length;
  const lastSeen = (p) => [...p.days].filter((x) => x < D).sort().pop() || null;
  const describe = (name, p) => ({ name, factory: mode(p.facs), process: mode(p.procs), lastSeen: lastSeen(p), days: baseCount(p) });

  // "長屋" and "長屋浩志" are the same person typed two ways: treat a name that
  // contains (or is contained in) someone who worked today as present.
  const todayNames = [...people].filter(([, p]) => p.days.has(D)).map(([n]) => n);
  const presentAs = (name) => todayNames.some((n) => n !== name && Math.min(n.length, name.length) >= 2 && (n.includes(name) || name.includes(n)));
  const absentLong = [];
  const missingToday = [];
  const newcomers = [];
  people.forEach((p, name) => {
    const n = baseCount(p);
    const regular = n >= Math.max(5, 0.4 * baseDays.length);
    const seenRecent = recentDays.some((x) => p.days.has(x));
    if (presentAs(name)) return;
    if (regular && !seenRecent && recentDays.length >= 5) absentLong.push(describe(name, p));
    else if (normalDay && n >= Math.max(5, 0.5 * baseDays.length) && !p.days.has(D) && seenRecent) missingToday.push(describe(name, p));
    if (p.days.has(D) && n <= 2) newcomers.push({ ...describe(name, p), records: p.todayRecs });
  });
  const peopleCard = (type, sev, list, sortFn) => {
    if (!list.length) return;
    list.sort(sortFn);
    add({
      type,
      cat: "people",
      sev,
      facs: [...new Set(list.map((w) => w.factory))],
      params: { count: list.length, workers: list.slice(0, 12) },
      trend: null,
      compare: { unit: type === "peopleNew" ? "" : "d", items: list.slice(0, 8).map((w) => ({ label: w.name, today: type === "peopleNew" ? w.records : w.days, normal: type === "peopleNew" ? 0 : w.days, worker: { name: w.name, factory: w.factory } })) },
      rows: list.map((w) => ({ cells: [w.name, w.factory, w.process, type === "peopleNew" ? w.records : w.lastSeen, w.days], worker: { name: w.name, factory: w.factory } })),
      columns: ["worker", "factory", "process", type === "peopleNew" ? "recordsToday" : "lastSeen", "daysIn30"],
    });
  };
  peopleCard("peopleAbsent", "medium", absentLong, (a, b) => (a.lastSeen || "").localeCompare(b.lastSeen || ""));
  peopleCard("peopleMissingToday", "info", missingToday, (a, b) => b.days - a.days);
  peopleCard("peopleNew", "info", newcomers, (a, b) => b.records - a.records);

  // ── H. data quality ─────────────────────────────────────────────────────
  for (const [fac, list] of groupBy(today, (d) => d["工場"])) {
    const mismatch = list.filter((d) => d._proc !== "kensa" && d.Total != null && d.Process_Quantity != null && num(d.Total) !== num(d.Process_Quantity) - ngOf(d));
    if (mismatch.length) {
      add({
        type: "dataTotalMismatch",
        cat: "data",
        sev: "medium",
        facs: [fac],
        params: { factory: fac, count: mismatch.length, diff: mismatch.reduce((s, d) => s + Math.abs(num(d.Process_Quantity) - ngOf(d) - num(d.Total)), 0) },
        trend: null,
        compare: { unit: "", items: mismatch.slice(0, 6).map((d) => ({
            label: d["背番号"],
            today: num(d.Total),
            normal: num(d.Process_Quantity) - ngOf(d),
            calc: { method: "formula", scope: { kind: "total", seban: d["背番号"], process: d._proc }, today: { value: num(d.Total) }, normal: { value: num(d.Process_Quantity) - ngOf(d), processQty: num(d.Process_Quantity), ng: ngOf(d) }, record: slim(d) },
          })),
        },
        rows: mismatch.map((d) => ({ cells: [d["背番号"], d.Worker_Name, qtyOf(d), ngOf(d), num(d.Total), num(d.Process_Quantity) - ngOf(d)], record: slim(d) })),
        columns: ["seban", "worker", "qty", "ng", "total", "expected"],
      });
    }
    const zero = list.filter((d) => qtyOf(d) > 0 && (durationMin(d) === 0 || num(d.Cycle_Time) === 0));
    const long = list.filter((d) => (durationMin(d) || 0) > 600);
    if (zero.length || long.length) {
      const bad = zero.concat(long);
      add({
        type: "dataTime",
        cat: "data",
        sev: "info",
        facs: [fac],
        params: { factory: fac, zero: zero.length, long: long.length, total: list.length, process: mode(bad.map((d) => d._proc)) },
        trend: null,
        compare: {
          unit: "",
          items: [
            { label: "0 min", today: zero.length, normal: list.length, calc: { method: "count", scope: { kind: "timeZero", factory: fac }, today: { value: zero.length, records: zero.map(recLine) }, normal: { value: list.length } } },
            { label: "> 10 h", today: long.length, normal: list.length, calc: { method: "count", scope: { kind: "timeLong", factory: fac }, today: { value: long.length, records: long.map(recLine) }, normal: { value: list.length } } },
          ],
        },
        rows: bad.map((d) => ({ cells: [d["背番号"], d.Worker_Name, normalizeClock(d.Time_start), normalizeClock(d.Time_end), durationMin(d), qtyOf(d)], record: slim(d) })),
        columns: ["seban", "worker", "start", "end", "minutes", "qty"],
      });
    }
  }
  {
    const rows = [];
    const approvers = new Map();
    for (const [k, list] of groupBy(today, (d) => `${d["工場"]}|${d._proc}`)) {
      const [fac, proc] = k.split("|");
      const approved = list.filter((d) => d.approvalStatus && !/pending|reject/i.test(d.approvalStatus));
      approved.forEach((d) => {
        const who = d.hanchoApprovedBy || d.kachoApprovedBy || (d.approvalHistory || []).slice(-1)[0]?.user;
        if (who) approvers.set(who, (approvers.get(who) || 0) + 1);
      });
      rows.push({ fac, proc, approved: approved.length, waiting: list.length - approved.length });
    }
    const waiting = rows.reduce((s, r) => s + r.waiting, 0);
    if (waiting > 0) {
      rows.sort((a, b) => b.waiting - a.waiting);
      add({
        type: "dataApprovals",
        cat: "data",
        sev: "info",
        facs: [...new Set(rows.filter((r) => r.waiting).map((r) => r.fac))],
        params: { waiting, total: today.length, approved: today.length - waiting, approvers: [...approvers].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count) },
        trend: null,
        compare: { unit: "", items: rows.slice(0, 8).map((r) => ({ label: `${r.fac} · ${r.proc}`, today: r.approved, normal: r.approved + r.waiting, group: { factory: r.fac, proc: r.proc } })) },
        rows: rows.map((r) => ({ cells: [r.fac, r.proc, r.approved, r.waiting], group: { factory: r.fac, proc: r.proc } })),
        columns: ["factory", "process", "approved", "waiting"],
      });
    }
  }

  // ── I. flow ─────────────────────────────────────────────────────────────
  for (const [k, list] of groupBy(today, fpKey)) {
    const [fac, proc] = k.split("|");
    const fpAll = allFp.get(k) || [];
    const baseList = fpAll.filter((r) => r.Date < D);
    const nDays = new Set(baseList.map((r) => r.Date)).size;
    if (nDays < 5) continue;
    const t = list.reduce((s, r) => s + qtyOf(r), 0);
    const b = baseList.reduce((s, r) => s + qtyOf(r), 0) / nDays;
    if (b < 500) continue;
    const ratio = t / b;
    if (ratio < 1.5 && ratio > 0.5) continue;
    add({
      type: "flowOutput",
      cat: "flow",
      sev: "info",
      facs: [fac],
      params: { factory: fac, process: proc, today: t, base: Math.round(b), ratio: round(ratio, 2), records: list.length },
      trend: { unit: "", points: series(fpAll, (l) => l.reduce((s, r) => s + qtyOf(r), 0)) },
      trendSrc: { kind: "sum", records: fpAll },
      compare: {
        unit: "",
        items: [
          (() => {
            const days = [...new Set(baseList.map((r) => r.Date))].sort();
            const c = perDayCalc({ kind: "output", factory: fac, process: proc }, t, days, (day) => baseList.filter((r) => r.Date === day).reduce((s, r) => s + qtyOf(r), 0), { today: { n: list.length } });
            c.normal.value = Math.round(b);
            return { label: `${fac} · ${proc}`, today: t, normal: Math.round(b), calc: c };
          })(),
        ],
      },
      rows: [...list].sort((a, b2) => qtyOf(b2) - qtyOf(a)).slice(0, 8).map((r) => ({ cells: [r["背番号"], r["設備"], r.Worker_Name, qtyOf(r)], record: slim(r) })),
      columns: ["seban", "machine", "worker", "qty"],
    });
  }
  {
    const inspected = new Set(today.filter((d) => d._proc === "kensa").map((d) => d["背番号"]));
    for (const [fac, list] of groupBy(today.filter((d) => d._proc === "press"), (d) => d["工場"])) {
      const items = [...groupBy(list, (d) => d["背番号"])]
        .map(([seban, recs]) => ({ seban, pressed: recs.reduce((s, r) => s + num(r.Total), 0), record: recs[0], recs }))
        .filter((x) => x.pressed >= 1000 && !inspected.has(x.seban))
        .sort((a, b) => b.pressed - a.pressed);
      const sum = items.reduce((s, x) => s + x.pressed, 0);
      if (sum < 10000) continue;
      add({
        type: "flowNotInspected",
        cat: "flow",
        sev: "info",
        facs: [fac],
        params: { factory: fac, count: items.length, pressed: sum, top: { seban: items[0].seban, pressed: items[0].pressed } },
        trend: null,
        compare: { unit: "", items: items.slice(0, 6).map((x) => ({
            label: x.seban,
            today: x.pressed,
            normal: 0,
            calc: { method: "count", scope: { kind: "notInspected", seban: x.seban, factory: fac }, today: { value: x.pressed, records: x.recs.map((r) => ({ ...recLine(r), qty: num(r.Total) })) }, normal: { value: 0 } },
          })),
        },
        rows: items.map((x) => ({ cells: [x.seban, x.pressed, 0], record: slim(x.record) })),
        columns: ["seban", "pressed", "inspected"],
      });
    }
  }

  // A day with no submissions (holiday) has nothing to report.
  if (!today.length) findings.length = 0;
  findings.sort((a, b) => SEV_RANK[a.sev] - SEV_RANK[b.sev]);

  // ── KPI tiles per factory (+ "All") ─────────────────────────────────────
  const kpiFor = (filterFn, stop) => {
    const recs = all.filter(filterFn);
    const processes = {};
    for (const p of PROCS) {
      const t = recs.filter((d) => d.Date === D && d._proc === p.key);
      if (!t.length) continue;
      const b = recs.filter((d) => d.Date < D && d._proc === p.key);
      const tp = pool(t);
      const bp = pool(b);
      processes[p.key] = { qty: tp.qty, rate: round(tp.rate), baseRate: round(bp.rate), baseQty: Math.round(bp.qty / activeDays(b)) };
    }
    return { records: recs.filter((d) => d.Date === D).length, processes, stopCalls: stop || null };
  };
  const kpis = { All: kpiFor(() => true, Object.keys(stopKpi).length ? Object.values(stopKpi).reduce((s, v) => ({ today: s.today + v.today, base: round(s.base + v.base, 1) }), { today: 0, base: 0 }) : null) };
  factories.forEach((f) => {
    kpis[f] = kpiFor((d) => d["工場"] === f, stopKpi[f]);
  });

  return {
    date: D,
    generatedAt: new Date().toISOString(),
    baselineFrom: FROM,
    days: trendDays,
    hasData: today.length > 0,
    factories: factories.filter((f) => today.some((d) => d["工場"] === f)),
    kpis,
    findings,
  };
}

// ─── route ───────────────────────────────────────────────────────────────────
/** Inputs behind one trend bar (see trendSrc in buildDailyReport). */
function trendDayDetail(src, day) {
  if (src.kind === "events") {
    const ev = src.events.filter((e) => e.date === day).sort((a, b) => String(a.calledAt).localeCompare(String(b.calledAt)));
    return {
      method: "events",
      value: ev.length,
      events: ev.map((e) => ({ calledAt: e.calledAt, arrivedAt: e.arrivedAt, leader: e.leader, machine: e.machine, wait: e.wait, seban: e.record["背番号"], record: slim(e.record) })),
    };
  }
  const recs = src.records.filter((r) => r.Date === day);
  const line = (r) => ({ seban: r["背番号"], machine: r["設備"], worker: r.Worker_Name, start: normalizeClock(r.Time_start), ng: ngOf(r), qty: qtyOf(r), ct: round(num(r.Cycle_Time), 2), record: slim(r) });
  const lines = recs.map(line).sort((a, b) => String(a.start).localeCompare(String(b.start)));
  if (src.kind === "rate") {
    const p = pool(recs);
    return { method: "rate", value: round(p.rate), ng: p.ng, qty: p.qty, n: recs.length, records: lines };
  }
  if (src.kind === "median") {
    return { method: "median", value: round(median(recs.map((r) => num(r.Cycle_Time))), 2), n: recs.length, records: lines };
  }
  return { method: "sum", value: recs.reduce((s, r) => s + qtyOf(r), 0), n: recs.length, records: lines };
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Records behind a people / approvals row (opened from the report's detail modals).
 *   ?date=D&worker=NAME        → that worker's records for D−30..D
 *   ?date=D&factory=F&proc=P   → that factory + process's records for D
 */
async function findReportRecords(db, { date, worker, factory, proc }) {
  const procs = proc ? PROCS.filter((p) => p.key === proc) : PROCS;
  const from = worker ? addDays(date, -BASELINE_DAYS) : date;
  const q = { Date: { $gte: from, $lte: date } };
  if (worker) q.Worker_Name = { $regex: escapeRe(worker) };
  if (factory) q["工場"] = factory;
  const lists = await Promise.all(
    procs.map(async (p) => {
      const docs = await db
        .collection(p.col)
        .find(q)
        .project({ 初物チェック画像: 0, 終物チェック画像: 0, 材料ラベル画像: 0, materialLabelImages: 0, defectImages: 0, Break_Time_Data: 0, Maintenance_Data: 0, Lot_Details: 0 })
        .limit(500)
        .toArray();
      return docs.map((d) => ({ ...slim({ ...d, _source: p.col }), _proc: p.key }));
    })
  );
  let records = lists.flat();
  // "長屋" must not match "長屋浩志" unless that is how the name was typed: prefer exact names.
  if (worker) {
    const exact = records.filter((r) => splitWorkers(r.Worker_Name).includes(worker));
    if (exact.length) records = exact;
  }
  records.sort((a, b) => String(b.Date).localeCompare(String(a.Date)) || String(normalizeClock(b.Time_start)).localeCompare(String(normalizeClock(a.Time_start))));
  return records;
}

function registerDailyReportRoutes(app, client) {
  const cache = new Map();

  app.get("/api/reports/records", async (req, res) => {
    try {
      const date = String(req.query.date || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "date required" });
      const worker = req.query.worker ? String(req.query.worker) : "";
      const factory = req.query.factory ? String(req.query.factory) : "";
      const proc = req.query.proc ? String(req.query.proc) : "";
      if (!worker && !(factory && proc)) return res.status(400).json({ error: "worker, or factory + proc, required" });
      await client.connect();
      const records = await findReportRecords(client.db("submittedDB"), { date, worker, factory, proc });
      res.json({ date, from: worker ? addDays(date, -BASELINE_DAYS) : date, records });
    } catch (err) {
      console.error("reports/records failed:", err);
      res.status(500).json({ error: err.message });
    }
  });

  const getReport = async (date, refresh) => {
    const hit = cache.get(date);
    if (!refresh && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;
    await client.connect();
    const data = await buildDailyReport(client.db("submittedDB"), date);
    cache.set(date, { at: Date.now(), data });
    if (cache.size > 40) cache.delete(cache.keys().next().value);
    return data;
  };

  // One bar of a card's trend chart: the records / calls that made that day's value.
  app.get("/api/reports/daily/trend-day", async (req, res) => {
    try {
      const date = String(req.query.date || "");
      const day = String(req.query.day || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: "date and day required" });
      const data = await getReport(date, false);
      const f = data.findings.find((x) => x.id === req.query.id);
      if (!f || !f._trendSrc) return res.status(404).json({ error: "finding not found (report may have changed; refresh)" });
      res.json({ date, day, id: f.id, unit: f.trend?.unit || "", ...trendDayDetail(f._trendSrc, day) });
    } catch (error) {
      console.error("❌ Error in /api/reports/daily/trend-day:", error);
      res.status(500).json({ error: "Failed to load trend day" });
    }
  });

  app.get("/api/reports/daily", async (req, res) => {
    try {
      const raw = String(req.query.date || "");
      const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : jstToday();
      const data = await getReport(date, Boolean(req.query.refresh));
      // ?exclude=id,id… — the viewer's checked findings (bell shows unchecked only).
      const exclude = new Set(String(req.query.exclude || "").split(",").filter(Boolean));
      const open = data.findings.filter((f) => !exclude.has(f.id));
      if (req.query.list) {
        // Top-bar bell popup: one page of compact findings (no trend/rows/records).
        const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 15));
        const items = open.slice(offset, offset + limit).map((f) => ({ id: f.id, type: f.type, cat: f.cat, sev: f.sev, facs: f.facs, params: f.params }));
        return res.json({ date: data.date, total: open.length, offset, items, hasMore: offset + items.length < open.length });
      }
      if (req.query.summary) {
        // Top-bar bell: same number as the page's "All" tab.
        const bySeverity = {};
        open.forEach((f) => {
          bySeverity[f.sev] = (bySeverity[f.sev] || 0) + 1;
        });
        // ids = every finding of the day (checked or not), so the bell can tell a NEW finding from an un-check.
        return res.json({ date: data.date, count: open.length, bySeverity, ids: data.findings.map((f) => f.id) });
      }
      res.json(data);
    } catch (error) {
      console.error("❌ Error in /api/reports/daily:", error);
      res.status(500).json({ error: "Failed to build daily report" });
    }
  });

  registerReportActivityRoutes(app, client);
}

// ── Comments + shared "checked" on each report (finding) ──
// Stored in Sasaki_Coating_MasterDB.freyaAdmin2Logs: one log for freyaAdmin2 admin actions, told apart by `type`
// (defectAck = live NG alert acknowledged, see server.js /api/defects/ack):
//   { type: "reportComment", date, findingId, text, by, role, at, deletedAt? }
//   { type: "reportCheck",   date, findingId, checked, by, role, at }   (latest one per finding wins; older ones = history)
const ACTIVITY_DB = "Sasaki_Coating_MasterDB";
const ACTIVITY_COLLECTION = "freyaAdmin2Logs";

function registerReportActivityRoutes(app, client) {
  const coll = () => client.db(ACTIVITY_DB).collection(ACTIVITY_COLLECTION);
  const str = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
  const okDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  const pubComment = (c) => ({ id: String(c._id), findingId: c.findingId, text: c.text, by: c.by, role: c.role || "", at: c.at });
  const pubCheck = (c) => ({ checked: !!c.checked, by: c.by, role: c.role || "", at: c.at });

  // Whole day: checked state + comment count per finding (list badges)
  app.get("/api/reports/activity", async (req, res) => {
    try {
      const date = str(req.query.date, 10);
      if (!okDate(date)) return res.status(400).json({ error: "date required" });
      const docs = await coll()
        .find({ type: { $in: ["reportComment", "reportCheck"] }, date, deletedAt: { $exists: false } })
        .project({ type: 1, findingId: 1, checked: 1, by: 1, role: 1, at: 1 })
        .sort({ at: 1 })
        .toArray();
      const byFinding = {};
      docs.forEach((d) => {
        const e = byFinding[d.findingId] || (byFinding[d.findingId] = { comments: 0, check: null });
        if (d.type === "reportComment") e.comments += 1;
        else e.check = pubCheck(d);
      });
      res.json({ date, findings: byFinding });
    } catch (error) {
      console.error("❌ Error in /api/reports/activity:", error);
      res.status(500).json({ error: "Failed to load report activity" });
    }
  });

  // One finding: its comments (oldest first) and check history (newest first)
  app.get("/api/reports/comments", async (req, res) => {
    try {
      const date = str(req.query.date, 10);
      const findingId = str(req.query.findingId, 300);
      if (!okDate(date) || !findingId) return res.status(400).json({ error: "date and findingId required" });
      const docs = await coll()
        .find({ type: { $in: ["reportComment", "reportCheck"] }, date, findingId, deletedAt: { $exists: false } })
        .sort({ at: 1 })
        .toArray();
      const checks = docs.filter((d) => d.type === "reportCheck").map(pubCheck).reverse();
      res.json({
        comments: docs.filter((d) => d.type === "reportComment").map(pubComment),
        check: checks[0] || null,
        checkHistory: checks,
      });
    } catch (error) {
      console.error("❌ Error in GET /api/reports/comments:", error);
      res.status(500).json({ error: "Failed to load comments" });
    }
  });

  app.post("/api/reports/comments", async (req, res) => {
    try {
      const b = req.body || {};
      const date = str(b.date, 10);
      const findingId = str(b.findingId, 300);
      const text = str(b.text, 2000);
      const by = str(b.by, 80);
      if (!okDate(date) || !findingId || !text || !by) return res.status(400).json({ error: "date, findingId, text and by required" });
      const doc = { type: "reportComment", date, findingId, text, by, role: str(b.role, 40), title: str(b.title, 200), at: new Date() };
      const r = await coll().insertOne(doc);
      res.json({ comment: pubComment({ ...doc, _id: r.insertedId }) });
    } catch (error) {
      console.error("❌ Error in POST /api/reports/comments:", error);
      res.status(500).json({ error: "Failed to save comment" });
    }
  });

  // Only the writer can remove their comment; it is kept in the log with deletedAt (not erased)
  app.delete("/api/reports/comments/:id", async (req, res) => {
    try {
      const { ObjectId } = require("mongodb");
      const by = str(req.query.by || (req.body || {}).by, 80);
      if (!ObjectId.isValid(req.params.id) || !by) return res.status(400).json({ error: "id and by required" });
      const r = await coll().updateOne(
        { _id: new ObjectId(req.params.id), type: "reportComment", by, deletedAt: { $exists: false } },
        { $set: { deletedAt: new Date() } }
      );
      if (!r.matchedCount) return res.status(404).json({ error: "Comment not found (or not yours)" });
      res.json({ ok: true });
    } catch (error) {
      console.error("❌ Error in DELETE /api/reports/comments:", error);
      res.status(500).json({ error: "Failed to delete comment" });
    }
  });

  app.post("/api/reports/check", async (req, res) => {
    try {
      const b = req.body || {};
      const date = str(b.date, 10);
      const findingId = str(b.findingId, 300);
      const by = str(b.by, 80);
      if (!okDate(date) || !findingId || !by) return res.status(400).json({ error: "date, findingId and by required" });
      const doc = { type: "reportCheck", date, findingId, checked: !!b.checked, by, role: str(b.role, 40), title: str(b.title, 200), at: new Date() };
      await coll().insertOne(doc);
      res.json({ check: pubCheck(doc) });
    } catch (error) {
      console.error("❌ Error in POST /api/reports/check:", error);
      res.status(500).json({ error: "Failed to save check" });
    }
  });
}

module.exports = { registerDailyReportRoutes, buildDailyReport, normalizeClock };
