/* =============================================================================
   lbx preview.js (tablets): draws a Brother P-touch .lbx label in the browser, the same way the miniPC print
   script draws it. COPY of freyaAdmin2 src/utils/lbxPreview.js (renderer part, keep the two in step); changes here:
   plain script (window.LbxPreview), and the QR is the real code when qrcode.min.js is loaded.
   window.LbxPreview.renderLbx(arrayBuffer, { values, scale }) -> Promise({ canvas, issues, objectNames })
   window.LbxPreview.load(serverBase, name) -> Promise(ArrayBuffer)   (GET /api/label-templates/file, cached)
   ========================================================================== */
(function () {
"use strict";
if (window.LbxPreview) return;
// Draws a Brother P-touch .lbx label template in the browser (preview only), the same way the miniPC print
// script (ioT/brotherPrinterSend.py render()) draws it: text boxes fitted to their frame, white-on-black text,
// rectangles, images and the QR code. The QR here is a sample pattern of the right size, not a scannable code.
// Also reports whether the miniPC can print the template (same rules as parse_lbx in print script 1.5.0+) or the
// tablet must use Smooth Print.

// ---------------------------------------------------------------- zip (.lbx is a zip with label.xml + images)
async function unzip(buf) {
  const dv = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip file");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder("utf-8");
  const files = {};
  for (let k = 0; k < count; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    files[name] = { method, data: new Uint8Array(buf, start, csize) };
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

async function readEntry(entry) {
  if (!entry) return null;
  if (entry.method === 0) return entry.data;
  if (entry.method !== 8) throw new Error(`zip method ${entry.method}`);
  const stream = new Blob([entry.data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---------------------------------------------------------------- label.xml
const pt = (v, d = 0) => {
  const n = parseFloat(String(v ?? "").replace("pt", ""));
  return Number.isFinite(n) ? n : d;
};
const direct = (el, name) => (el ? Array.from(el.children).find((c) => c.localName === name) || null : null);
const deep = (el, name) => (el ? el.getElementsByTagNameNS("*", name)[0] || null : null);
const attr = (el, name, d = "") => (el && el.getAttribute(name) != null ? el.getAttribute(name) : d);

// A brush paints black when it is SOLID, or a PATTERN other than id 0 (pattern 0 = hollow, used by table cells).
const brushFills = (b) => {
  const style = attr(b, "style", "NULL");
  return style !== "NULL" && !(style === "PATTERN" && attr(b, "id", "0") === "0");
};

const DRAWN = new Set(["text", "rect", "image", "barcode", "ellipse", "line", "table", "poly", "frame"]);

function parseXml(xml) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("label.xml could not be read");
  const paper = deep(doc, "paper");
  const issues = new Set(); // why the miniPC cannot print it (then the tablet uses Smooth Print)
  if (!paper) issues.add("no paper settings");
  const pa = {};
  ["width", "height", "marginLeft", "marginTop", "orientation"].forEach((k) => { pa[k] = attr(paper, k); });
  const w = pt(pa.width);
  if (paper && !(w >= 170 && w <= 180)) issues.add(`paper ${Math.round(w / 2.835)} mm wide (miniPC: 62 mm roll only)`);
  if (paper && String(pa.orientation).toLowerCase() !== "landscape") issues.add("portrait paper");

  const objects = [];
  const walk = (parent) => {
    for (const el of Array.from(parent.children)) {
      const kind = el.localName;
      if (kind === "group") { issues.add("grouped objects"); walk(direct(el, "objects") || el); continue; }
      const st = direct(el, "objectStyle");
      if (!st) continue;
      const o = { kind, x: pt(attr(st, "x")), y: pt(attr(st, "y")), w: pt(attr(st, "width")), h: pt(attr(st, "height")) };
      const angle = ((pt(attr(st, "angle", "0")) % 360) + 360) % 360;
      if (angle % 90) issues.add(`objects turned ${angle}°`);
      o.angle = angle;
      o.name = attr(direct(st, "expanded"), "objectName");
      const pen = direct(st, "pen");
      o.pen = pen ? [attr(pen, "style", "NULL"), pt(attr(pen, "widthX"), 0.5)] : ["NULL", 0];
      o.fill = brushFills(direct(st, "brush"));
      if (kind === "text") {
        const lf = deep(el, "logFont");
        const fe = deep(el, "fontExt");
        const ta = deep(el, "textAlign");
        const vertical = attr(deep(el, "textStyle"), "vertical") === "true";
        Object.assign(o, {
          font: attr(lf, "name", "Meiryo") || "Meiryo",
          bold: Number(attr(lf, "weight", "400") || 400) >= 600,
          italic: attr(lf, "italic") === "true",
          size: pt(attr(fe, "size", "10pt"), 10),
          reverse: attr(fe, "effect") === "REVERSAL",
          color: attr(fe, "textColor", "#000000") || "#000000",
          control: (attr(deep(el, "textControl"), "control", "FREE") || "FREE").toUpperCase(),
          halign: (attr(ta, "horizontalAlignment", "LEFT") || "LEFT").toUpperCase(),
          valign: (attr(ta, "verticalAlignment", "TOP") || "TOP").toUpperCase(),
          vertical,
          text: direct(el, "data")?.textContent || "",
        });
      } else if (kind === "barcode") {
        const proto = attr(deep(el, "barcodeStyle"), "protocol");
        if (proto !== "QRCODE") issues.add(`${proto || "?"} barcode`);
        Object.assign(o, { protocol: proto, cell: pt(attr(deep(el, "qrcodeStyle"), "cellSize", "1.6pt"), 1.6), text: direct(el, "data")?.textContent || "" });
      } else if (kind === "image") {
        o.file = attr(deep(el, "imageStyle"), "fileName") || null;
        if (attr(deep(el, "trimming"), "flag") === "true") {
          // the bitmap is the whole picture placed at orgPos; the object shows only its own frame of it
          const op = deep(el, "orgPos");
          if (op) o.org = { x: pt(attr(op, "x")), y: pt(attr(op, "y")), w: pt(attr(op, "width")), h: pt(attr(op, "height")) };
        }
      } else if (kind === "table") {
        const gp = deep(el, "gridPosition");
        const xs = attr(gp, "x").trim().split(/\s+/).map((v) => pt(v));
        const ys = attr(gp, "y").trim().split(/\s+/).map((v) => pt(v));
        o.cells = Array.from(el.getElementsByTagNameNS("*", "cell")).map((c) => {
          const ax = Number(attr(c, "addressX", "1")) - 1, ay = Number(attr(c, "addressY", "1")) - 1;
          const sx = Number(attr(c, "spanX", "1")) || 1, sy = Number(attr(c, "spanY", "1")) || 1;
          const x0 = xs[ax] ?? 0, y0 = ys[ay] ?? 0;
          const x1 = xs[Math.min(xs.length - 1, ax + sx)] ?? x0, y1 = ys[Math.min(ys.length - 1, ay + sy)] ?? y0;
          const fill = brushFills(direct(c, "brush")) || /^#0{6}$/i.test(attr(c, "backColor"));
          return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, fill };
        });
      } else if (kind !== "rect") {
        issues.add(`${kind} objects`);
      }
      objects.push(o);
      // table cells hold their own text objects (frames in label coordinates), drawn over the table
      if (kind === "table") Array.from(el.getElementsByTagNameNS("*", "cell")).forEach(walk);
    }
  };
  const root = deep(doc, "objects");
  if (root) walk(root);
  else issues.add("no objects");
  return { paper: pa, objects, issues: [...issues] };
}

// ---------------------------------------------------------------- drawing
const FONT_FALLBACK = '"Meiryo", "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic", "Noto Sans JP", sans-serif';

function fontCss(o, px) {
  return `${o.italic ? "italic " : ""}${o.bold ? "700" : "400"} ${px}px "${o.font}", ${FONT_FALLBACK}`;
}

function inkBox(ctx, s) {
  const m = ctx.measureText(s || " ");
  const left = m.actualBoundingBoxLeft || 0;
  const asc = m.actualBoundingBoxAscent || 0;
  return { left, w: left + (m.actualBoundingBoxRight || m.width), asc, h: asc + (m.actualBoundingBoxDescent || 0) };
}

function drawText(ctx, o, text, X, Y, W, H, S) {
  if (o.reverse) { ctx.fillStyle = "#000"; ctx.fillRect(X, Y, W, H); }
  if (!text) return;
  const white = /^#f{6}$/i.test(o.color || "");
  const fg = o.reverse !== white ? "#fff" : "#000";
  ctx.fillStyle = fg;
  const fits = o.control === "FIXEDFRAME" || o.control === "LONGTEXTFIXED";
  if (o.vertical) {
    const chars = Array.from(text.replace(/\n/g, ""));
    let px = o.size * S;
    while (fits && px > 6 && chars.length * px > H) px -= S * 0.25;
    ctx.font = fontCss(o, px);
    let y = Y + (H - chars.length * px) / 2;
    for (const c of chars) {
      const b = inkBox(ctx, c);
      ctx.fillText(c, X + (W - b.w) / 2 + b.left, y + (px - b.h) / 2 + b.asc);
      y += px;
    }
    return;
  }
  const lines = text.split("\n");
  let px = o.size * S;
  let boxes, lh, th;
  for (;;) {
    ctx.font = fontCss(o, px);
    boxes = lines.map((l) => inkBox(ctx, l));
    lh = Math.max(...boxes.map((b) => b.h));
    const tw = Math.max(...boxes.map((b) => b.w));
    th = lh * lines.length + Math.floor(lh * 0.15) * (lines.length - 1);
    const tooWide = tw > W - 2;
    const tooTall = th > H - 1;
    if (px <= 7 || !fits || !(tooWide || (tooTall && o.control === "FIXEDFRAME"))) break;
    px -= S * 0.25;
  }
  let y = o.valign === "CENTER" ? Y + (H - th) / 2 : o.valign === "BOTTOM" ? Y + H - th : Y;
  lines.forEach((l, i) => {
    const b = boxes[i];
    const x = o.halign === "CENTER" ? X + (W - b.w) / 2 : o.halign === "RIGHT" ? X + W - b.w - 1 : X + 1;
    ctx.fillText(l, x + b.left, y + b.asc);
    y += lh + Math.floor(lh * 0.15);
  });
}

// The real QR of the text (qrcode.min.js, error level M like the Brother), centred in its frame.
function drawQrReal(ctx, o, text, X, Y, W, H, S) {
  if (typeof window.qrcode !== "function") return false;
  try {
    const q = window.qrcode(0, "M"); q.addData(String(text)); q.make();
    const n = q.getModuleCount();
    let cell = Math.max(1, o.cell * S);
    if (n * cell > Math.min(W, H)) cell = Math.min(W, H) / n;
    const side = n * cell, qx = X + (W - side) / 2, qy = Y + (H - side) / 2;
    ctx.fillStyle = "#fff"; ctx.fillRect(qx, qy, side, side);
    ctx.fillStyle = "#000";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) ctx.fillRect(qx + c * cell, qy + r * cell, cell + 0.4, cell + 0.4);
    return true;
  } catch (e) { return false; }
}
// A QR-looking pattern (finder squares + modules from the text): right size and place, not scannable.
function drawQrSample(ctx, o, text, X, Y, W, H, S) {
  if (drawQrReal(ctx, o, text, X, Y, W, H, S)) return;
  const n = Math.max(21, Math.min(57, 21 + 4 * Math.ceil(Math.max(0, String(text).length - 17) / 16)));
  let cell = Math.max(1, o.cell * S);
  if (n * cell > Math.min(W, H)) cell = Math.min(W, H) / n;
  const side = n * cell;
  const qx = X + (W - side) / 2;
  const qy = Y + (H - side) / 2;
  let h = 2166136261;
  for (const c of String(text || "qr")) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const rnd = () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return (h >>> 0) / 4294967296; };
  ctx.fillStyle = "#fff";
  ctx.fillRect(qx, qy, side, side);
  ctx.fillStyle = "#000";
  const inFinder = (r, c) => [[0, 0], [0, n - 7], [n - 7, 0]].some(([fr, fc]) => r >= fr - 1 && r <= fr + 7 && c >= fc - 1 && c <= fc + 7);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!inFinder(r, c) && rnd() < 0.5) ctx.fillRect(qx + c * cell, qy + r * cell, cell + 0.4, cell + 0.4);
  }
  for (const [fr, fc] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
    ctx.fillRect(qx + fc * cell, qy + fr * cell, 7 * cell, 7 * cell);
    ctx.fillStyle = "#fff"; ctx.fillRect(qx + (fc + 1) * cell, qy + (fr + 1) * cell, 5 * cell, 5 * cell);
    ctx.fillStyle = "#000"; ctx.fillRect(qx + (fc + 2) * cell, qy + (fr + 2) * cell, 3 * cell, 3 * cell);
  }
}

// bytes (ArrayBuffer) of a .lbx -> { canvas, issues, objectNames }. values = { objectName: text } like the tablet sends.
async function renderLbx(buf, { values = {}, scale = 3 } = {}) {
  const files = await unzip(buf);
  const xmlBytes = await readEntry(files["label.xml"]);
  if (!xmlBytes) throw new Error("label.xml missing");
  const tpl = parseXml(new TextDecoder("utf-8").decode(xmlBytes));
  const images = {};
  for (const o of tpl.objects) {
    if (o.kind === "image" && o.file && !(o.file in images)) {
      try {
        const bytes = await readEntry(files[o.file]);
        const type = /\.png$/i.test(o.file) ? "image/png" : /\.jpe?g$/i.test(o.file) ? "image/jpeg" : "image/bmp";
        images[o.file] = bytes ? await createImageBitmap(new Blob([bytes], { type })) : null;
      } catch { images[o.file] = null; }
    }
  }
  if (document.fonts?.ready) await document.fonts.ready;

  // The printed area: landscape labels run from the top margin along the roll, centred across the 62 mm print width.
  const S = scale;
  const objs = tpl.objects;
  const minX = objs.length ? Math.min(...objs.map((o) => o.x)) : 0;
  const minY = objs.length ? Math.min(...objs.map((o) => o.y)) : 0;
  const maxX = objs.length ? Math.max(...objs.map((o) => o.x + o.w)) : 100;
  const maxY = objs.length ? Math.max(...objs.map((o) => o.y + o.h)) : 60;
  const pad = 4;
  const ox = minX - pad;
  const oy = minY - pad;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(50, Math.round((maxX - ox + pad) * S));
  canvas.height = Math.max(30, Math.round((maxY - oy + pad) * S));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textBaseline = "alphabetic";

  for (const o of objs) {
    let X = (o.x - ox) * S, Y = (o.y - oy) * S, W = o.w * S, H = o.h * S;
    ctx.save();
    if (o.angle) {
      // the frame is the rotated box; draw the object unrotated around its centre (P-touch angles turn left)
      ctx.translate(X + W / 2, Y + H / 2);
      ctx.rotate((-o.angle * Math.PI) / 180);
      if (o.angle === 90 || o.angle === 270) [W, H] = [H, W];
      X = -W / 2; Y = -H / 2;
    }
    const value = o.name && Object.prototype.hasOwnProperty.call(values, o.name) ? values[o.name] : o.text;
    if (o.kind === "image") {
      const im = images[o.file];
      if (im && o.org && o.org.w > 0 && o.org.h > 0) {
        const kx = im.width / o.org.w, ky = im.height / o.org.h;
        const sx = Math.max(0, (o.x - o.org.x) * kx), sy = Math.max(0, (o.y - o.org.y) * ky);
        ctx.drawImage(im, sx, sy, Math.min(im.width - sx, o.w * kx), Math.min(im.height - sy, o.h * ky), X, Y, W, H);
      } else if (im) { ctx.imageSmoothingEnabled = true; ctx.drawImage(im, X, Y, W, H); }
    } else if (o.kind === "table" && o.cells?.length) {
      ctx.strokeStyle = "#000";
      ctx.lineWidth = Math.max(1, (o.pen[1] || 0.5) * S);
      for (const c of o.cells) {
        const cx = X + c.x * S, cy = Y + c.y * S, cw = c.w * S, ch = c.h * S;
        if (c.fill) { ctx.fillStyle = "#000"; ctx.fillRect(cx, cy, cw, ch); }
        ctx.strokeRect(cx, cy, cw, ch);
      }
    } else if (o.kind === "rect" || o.kind === "frame" || o.kind === "table") {
      if (o.fill) { ctx.fillStyle = "#000"; ctx.fillRect(X, Y, W, H); }
      else if (o.pen[0] !== "NULL" || o.kind !== "rect") {
        ctx.strokeStyle = "#000";
        ctx.lineWidth = Math.max(1, (o.pen[1] || 0.5) * S);
        ctx.strokeRect(X, Y, W, H);
      }
    } else if (o.kind === "ellipse") {
      ctx.beginPath(); ctx.ellipse(X + W / 2, Y + H / 2, W / 2, H / 2, 0, 0, Math.PI * 2);
      if (o.fill) { ctx.fillStyle = "#000"; ctx.fill(); }
      else { ctx.strokeStyle = "#000"; ctx.lineWidth = Math.max(1, (o.pen[1] || 0.5) * S); ctx.stroke(); }
    } else if (o.kind === "line") {
      ctx.beginPath(); ctx.moveTo(X, Y); ctx.lineTo(X + W, Y + H);
      ctx.strokeStyle = "#000"; ctx.lineWidth = Math.max(1, (o.pen[1] || 0.5) * S); ctx.stroke();
    } else if (o.kind === "text") {
      drawText(ctx, o, value, X, Y, W, H, S);
    } else if (o.kind === "barcode") {
      if (value) drawQrSample(ctx, o, value, X, Y, W, H, S);
    } else if (!DRAWN.has(o.kind)) {
      ctx.setLineDash([4, 3]); ctx.strokeStyle = "#999"; ctx.lineWidth = 1; ctx.strokeRect(X, Y, W, H); ctx.setLineDash([]);
    }
    ctx.restore();
  }
  return {
    canvas,
    issues: tpl.issues,
    objectNames: objs.filter((o) => o.name && (o.kind === "text" || o.kind === "barcode")).map((o) => o.name),
  };
}


const _files = new Map();
function load(serverBase, name) {
  const key = String(serverBase) + "|" + name;
  if (!_files.has(key)) {
    _files.set(key, (async () => {
      const res = await fetch(String(serverBase).replace(/\/+$/, "") + "/api/label-templates/file?name=" + encodeURIComponent(name), { cache: "no-store" });
      if (!res.ok) throw new Error(res.status === 404 ? "template not on the server" : "HTTP " + res.status);
      const j = await res.json();
      const bin = atob(j.data || "");
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes.buffer;
    })().catch((e) => { _files.delete(key); throw e; }));
  }
  return _files.get(key);
}

window.LbxPreview = { renderLbx, load };
})();
