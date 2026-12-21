// Tablet update check (2026-12-21). Tablets keep the page open all day and Chrome caches the
// scripts (GitHub Pages: max-age=600), so new code often did not reach a tablet even after a
// reload. The pages now load their scripts with ?v=<time> (always fresh on load), and this file
// checks every 2 minutes whether the main script changed on the server (ETag / Last-Modified).
// When it did, a banner asks the worker to tap to update (never reloads by itself: a print or
// a photo could be in progress).
(function () {
    const CHECK_MS = 2 * 60 * 1000;
    const script = window.TABLET_UPDATE_SCRIPT; // e.g. 'firstKojoNippo2.js'
    if (!script) return;
    let first = null;

    async function stamp() {
        try {
            const res = await fetch(`${script}?_check=${Date.now()}`, { method: 'HEAD', cache: 'no-store' });
            if (!res.ok) return null;
            return res.headers.get('etag') || res.headers.get('last-modified') || null;
        } catch (e) {
            return null;
        }
    }

    function showBanner() {
        if (document.getElementById('tabletUpdateBanner')) return;
        const b = document.createElement('button');
        b.type = 'button';
        b.id = 'tabletUpdateBanner';
        b.textContent = '新しいバージョンがあります — タップして更新 (New version: tap to update)';
        b.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:200000;' +
            'padding:12px 20px;border-radius:999px;border:none;background:#2563EB;color:#fff;font-weight:800;' +
            'font-size:0.95rem;box-shadow:0 10px 24px -8px rgba(15,23,42,.5);cursor:pointer;max-width:94vw;';
        b.addEventListener('click', () => location.reload());
        document.body.appendChild(b);
    }

    async function check() {
        if (document.hidden) return;
        const s = await stamp();
        if (!s) return;
        if (first === null) { first = s; return; }
        if (s !== first) showBanner();
    }

    check();
    setInterval(check, CHECK_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
})();
