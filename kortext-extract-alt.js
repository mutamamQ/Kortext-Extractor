(() => {
  "use strict";

  /*
   * Kortext personal-backup helper, ALTERNATIVE edition (no page walker).
   *
   * Use it for books you are entitled to read. It only makes requests the
   * reader page itself makes, using your own signed-in session.
   *
   * USAGE (DevTools console on https://read.na1.kortext.com/reader/epub/<id>):
   *   1. paste this whole file, press Enter (don't reload the page after this,
   *      because a reload clears pasted scripts)
   *   2. await __ktxAltExport()            -> downloads "<dc:title>.epub"
   *   If it logs "turn ONE page", turn one page in the reader; the export
   *   carries on by itself.
   *
   *   __ktxAltStatus()     names of the auth headers it has seen (never values)
   *   __ktxAltUninstall()  removes the fetch/XHR hooks again
   *   __ktxAltExport({ chapterConcurrency: 2, chapterDelayMs: 500 })
   *     options (defaults):
   *     chapterConcurrency 4     chapter .xhtml requests in flight (rate-limited)
   *     chapterDelayMs     250   pause per chapter worker between requests
   *     assetConcurrency   16    images/CSS/fonts in flight
   *     maxSpeedRetries    3     retries of one file after a speeding ticket
   *     maxTickets         6     stop the harvest after this many tickets
   *     penaltyPadMs       10000 added to the server's penaltyMinutes pause
   *     userWaitMs         300000  how long to wait for a manual page turn
   *     mint               true  allow the config.json token-endpoint strategy
   *     force              false export even if chapters still return 401
   *
   * Rate limit: reading too fast gets HTTP 400 {"errorMessage":"speedingticket",
   * "suspiciousAccess":{"penaltyMinutes":N}} and blocks the book for N minutes.
   * Any such response pauses ALL workers for N min + 10 s, halves both pools,
   * then retries that file (capped). The script only sends GETs; it never
   * sends /read progress POSTs.
   *
   * Chapter .xhtml files return 401 unless the request carries the reader's
   * headers (Authorization: Bearer, x-sessionid, x-client-sessionid,
   * x-drm-device-*, x-requested-with). It gets them like this, stopping at the
   * first set that passes a probe fetch of one chapter:
   *   0. cookies only (in case the server doesn't need the headers)
   *   1. headers already seen: our passive fetch/XHR header hooks, or
   *      window.__ktxAuthHeaders from kortext-extract.js
   *   2. the Angular app's own services: walk the root injector records
   *      (via window.ng in dev builds, or LView arrays in __ngContext__) for
   *      the token store (token$) and the content-session service
   *      (getCurrentContentSession), and rebuild the headers from them
   *   3. any app request seen by the hooks since paste (passive, short wait)
   *   4. cookies + token: X-SessionId / X-Client-SessionId are plain cookies
   *      (the app reads them from document.cookie); a Bearer token is
   *      requested from config.json's authTokenApiUrl, the same endpoint the
   *      app's token refresh uses (skip with {mint:false})
   *   5. fallback: ask you to turn ONE page and wait (Promise + timeout,
   *      no polling)
   * Then: container.xml -> OPF -> 24 parallel workers fetch every manifest item
   * plus every src/href/url() they reference, at their original paths, into
   * a stored ZIP (mimetype first).
   *
   * Footprint: header-only hooks (responses untouched, no clone), no
   * setInterval, no DOM clicking, every error is caught and logged with the
   * [ktx-alt] prefix. Token values are never printed.
   */

  const TAG = "[ktx-alt]";
  const log = (...a) => { try { console.log(TAG, ...a); } catch (_) {} };
  const warn = (...a) => { try { console.warn(TAG, ...a); } catch (_) {} };
  const quietly = (fn, fallback) => { try { return fn(); } catch (_) { return fallback; } };

  try {
    if (window.__ktxAltInstalled) {
      log("already installed; call await __ktxAltExport()");
      return;
    }

    const encoder = new TextEncoder();
    const AUTH_HEADER = /^(authorization|x-drm-[a-z-]+|x-sessionid|x-client-sessionid|x-requested-with)$/i;
    const DEVICE_HEADER = /^x-drm-/i;

    // unhooked fetch for the harvest (reuse kortext-extract.js's if present)
    const nativeFetch = (typeof window.__ktxNativeFetch === "function")
      ? window.__ktxNativeFetch
      : window.fetch.bind(window);

    const seen = {};          // header name (lower-case) -> value, from app requests
    let seenContent = false;  // saw a request to /api/content/ with authorization
    let waiters = [];         // resolve callbacks waiting for new headers
    let exporting = false;
    const restore = [];       // uninstall steps

    function isAppApi(url) {
      return quietly(() => {
        const u = new URL(String(url), location.href);
        return u.origin === location.origin && /\/api\//.test(u.pathname);
      }, false);
    }

    function record(url, headersLike) {
      try {
        if (!headersLike || !isAppApi(url)) return;
        let got = 0;
        const take = (k, v) => {
          if (k && v != null && AUTH_HEADER.test(String(k))) {
            seen[String(k).toLowerCase()] = String(v);
            got += 1;
          }
        };
        if (typeof headersLike.forEach === "function" && !Array.isArray(headersLike)) headersLike.forEach((v, k) => take(k, v));
        else if (Array.isArray(headersLike)) for (const pair of headersLike) take(pair[0], pair[1]);
        else if (typeof headersLike === "object") for (const k of Object.keys(headersLike)) take(k, headersLike[k]);
        if (!got) return;
        if (seen.authorization && /\/api\/content\//.test(String(url))) seenContent = true;
        const pending = waiters;
        waiters = [];
        for (const fn of pending) quietly(fn);
      } catch (_) {}
    }

    // ---- passive header hooks (top window only, responses never touched) ----

    function installHooks() {
      quietly(() => {
        const orig = window.fetch;
        if (typeof orig !== "function") return;
        const hooked = function ktxAltFetch(input, init) {
          try {
            const url = (input && typeof input === "object" && "url" in input) ? input.url : input;
            if (input && typeof input === "object" && input.headers) record(url, input.headers);
            if (init && init.headers) record(url, init.headers);
          } catch (_) {}
          return orig.apply(this, arguments);
        };
        window.fetch = hooked;
        restore.push(() => { if (window.fetch === hooked) window.fetch = orig; });
      });
      quietly(() => {
        const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
        if (!proto || typeof proto.open !== "function" || typeof proto.setRequestHeader !== "function") return;
        const origOpen = proto.open;
        const origSet = proto.setRequestHeader;
        const open = function ktxAltOpen(method, url) {
          try { this.__ktxAltUrl = String(url); } catch (_) {}
          return origOpen.apply(this, arguments);
        };
        const setRequestHeader = function ktxAltSetRequestHeader(name, value) {
          try { record(this.__ktxAltUrl || "", [[name, value]]); } catch (_) {}
          return origSet.apply(this, arguments);
        };
        proto.open = open;
        proto.setRequestHeader = setRequestHeader;
        restore.push(() => {
          if (proto.open === open) proto.open = origOpen;
          if (proto.setRequestHeader === setRequestHeader) proto.setRequestHeader = origSet;
        });
      });
    }

    function waitForHeaders(predicate, ms) {
      return new Promise((resolve) => {
        let done = false;
        let timer = null;
        const finish = (value) => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          resolve(value);
        };
        const check = () => {
          if (done) return;
          if (quietly(predicate, false)) finish(true);
          else waiters.push(check);
        };
        timer = setTimeout(() => finish(false), Math.max(0, ms | 0));
        check();
      });
    }

    // ---- helpers ----

    function bookRoot() {
      const id = (location.pathname.match(/\/reader\/epub\/([^/?#]+)/) || [])[1];
      return id ? `${location.origin}/api/content/v1/epub/epub-page/${id}/` : null;
    }

    function urlFor(base, path) {
      return base + path.split("/").map(encodeURIComponent).join("/");
    }

    function decodeText(bytes) {
      return quietly(() => new TextDecoder("utf-8").decode(bytes), "");
    }

    function xmlEscape(v) {
      return String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
    }

    function resolveInternal(fromPath, ref) {
      ref = String(ref || "").trim();
      if (!ref || /^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(ref)) return null;
      const raw = ref.split("#")[0].split("?")[0];
      const refPath = quietly(() => decodeURIComponent(raw), raw);
      if (!refPath) return null;
      const stack = refPath.startsWith("/") ? [] : fromPath.split("/").slice(0, -1);
      for (const part of refPath.split("/")) {
        if (part === "" || part === ".") continue;
        if (part === "..") { if (!stack.length) return null; stack.pop(); }
        else stack.push(part);
      }
      const path = stack.join("/");
      return path || null;
    }

    function attrOf(tag, name) {
      const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])([^"']*)\\1`, "i"));
      return m ? m[2] : null;
    }

    function parseOpf(opfPath, text) {
      const items = [];
      const re = /<(?:opf:)?item\b[^>]*>/gi;
      let m;
      while ((m = re.exec(text))) {
        const href = attrOf(m[0], "href");
        const path = href && resolveInternal(opfPath, href);
        if (path) items.push({ id: attrOf(m[0], "id"), path, type: attrOf(m[0], "media-type") || "" });
      }
      const t = text.match(/<dc:title\b[^>]*>([\s\S]{1,400}?)<\/dc:title>/i);
      const title = t ? t[1].replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").trim() : "";
      return { items, title };
    }

    function safeName(s) {
      return String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 120);
    }

    function readCookie(name) {
      return quietly(() => {
        for (const part of String(document.cookie || "").split(";")) {
          const i = part.indexOf("=");
          if (i < 0) continue;
          if (decodeURIComponent(part.slice(0, i).trim()).toLowerCase() === name.toLowerCase()) {
            return decodeURIComponent(part.slice(i + 1).trim());
          }
        }
        return null;
      }, null);
    }

    function download(blob, filename) {
      try {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.style.display = "none";
        (document.body || document.documentElement).appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => quietly(() => URL.revokeObjectURL(url)), 60000);
      } catch (e) {
        warn("download failed; the Blob is still returned by __ktxAltExport():", e && e.message);
      }
    }

    // ---- rate limit ("speedingticket") handling ----
    // Kortext answers too-fast reading with HTTP 400 and a body like
    // {"errorMessage":"speedingticket","suspiciousAccess":{"penaltyMinutes":1}}
    // and blocks the book for penaltyMinutes. Every request goes through get(),
    // which waits on one shared gate, so a ticket pauses ALL workers.
    const limits = { maxSpeedRetries: 3, extraPauseMs: 10000, maxTickets: 6 };
    const gate = { until: 0, tickets: 0, aborted: false };

    function sleep(ms) { return new Promise((r) => setTimeout(r, Math.max(0, ms))); }

    function speedingPenalty(text) {
      if (!text || !/speedingticket/i.test(text)) return null;
      const j = quietly(() => JSON.parse(text), null);
      const m = quietly(() => Number(j.suspiciousAccess.penaltyMinutes), NaN);
      const fromText = Number((text.match(/penaltyMinutes"?\s*:\s*(\d+(?:\.\d+)?)/i) || [])[1]);
      const minutes = Number.isFinite(m) && m > 0 ? m : (Number.isFinite(fromText) && fromText > 0 ? fromText : 1);
      return Math.min(minutes, 60);
    }

    async function waitGate() {
      while (!gate.aborted && Date.now() < gate.until) await sleep(gate.until - Date.now());
    }

    async function get(url, headers) {
      for (let attempt = 0; ; attempt += 1) {
        await waitGate();
        if (gate.aborted) return { status: 0, bytes: null, speeding: true };
        let r;
        try {
          r = await nativeFetch(url, { credentials: "include", headers: headers || {} });
        } catch (e) {
          return { status: 0, bytes: null };
        }
        try {
          // tickets come as 400 (seen live); also check other errors and small JSON 200s
          const type = quietly(() => r.headers.get("content-type"), "") || "";
          const suspicious = !r.ok || /json/i.test(type);
          const buf = await r.arrayBuffer();
          const bytes = new Uint8Array(buf);
          const minutes = suspicious && bytes.length < 4096 ? speedingPenalty(decodeText(bytes)) : null;
          if (minutes == null) return r.ok ? { status: r.status, bytes } : { status: r.status, bytes: null };

          // tickets for requests already in flight belong to the same episode
          const newEpisode = Date.now() >= gate.until;
          const pauseMs = minutes * 60000 + limits.extraPauseMs;
          if (newEpisode) {
            gate.tickets += 1;
            gate.until = Date.now() + pauseMs;
            gate.slowdown = Math.min(8, (gate.slowdown || 1) * 2);
            warn(`rate limited (speedingticket #${gate.tickets}, ${minutes} min): pausing ALL requests for ${Math.round(pauseMs / 1000)}s, then retrying slower`);
          }
          if (gate.tickets >= limits.maxTickets) {
            gate.aborted = true;
            warn(`${gate.tickets} speeding tickets; stopping the harvest. Lower concurrency and try later.`);
            return { status: r.status, bytes: null, speeding: true };
          }
          if (attempt >= limits.maxSpeedRetries) return { status: r.status, bytes: null, speeding: true };
        } catch (e) {
          return { status: r && r.status || 0, bytes: null };
        }
      }
    }

    // ---- auth strategies ----

    function headerSet(extra) {
      const h = { "x-requested-with": "XMLHttpRequest" };
      const sid = readCookie("X-SessionId");
      const csid = readCookie("X-Client-SessionId");
      if (sid) h["x-sessionid"] = sid;
      if (csid) h["x-client-sessionid"] = csid;
      for (const k of Object.keys(extra || {})) if (extra[k] != null && extra[k] !== "") h[k.toLowerCase()] = String(extra[k]);
      return h;
    }

    function fromKtxV4() {
      const h = window.__ktxAuthHeaders;
      return (h && typeof h === "object" && h.authorization) ? Object.assign({}, h) : null;
    }

    function readObservableSync(obs) {
      let value;
      quietly(() => {
        if (obs && typeof obs.getValue === "function") { value = obs.getValue(); return; }
        if (obs && "value" in obs && obs.value !== undefined) { value = obs.value; return; }
        if (obs && typeof obs.subscribe === "function") {
          const sub = obs.subscribe((v) => { value = v; });
          quietly(() => sub && sub.unsubscribe && sub.unsubscribe());
        }
      });
      return value;
    }

    // Look through Angular's own objects for the token store and content-session
    // service (see main-*.js: DeviceIdInterceptor uses getCurrentContentSession(),
    // the token store exposes token$). Returns a header set or null.
    function fromAngular() {
      try {
        const found = { token: null, session: null };
        const visited = new Set();
        let budget = 20000;
        const consider = (o, depth) => {
          if (!o || typeof o !== "object" || visited.has(o) || budget-- <= 0) return;
          visited.add(o);
          quietly(() => {
            if (!found.session && typeof o.getCurrentContentSession === "function") {
              const s = o.getCurrentContentSession();
              if (s && s.contentSession && s.contentSession.sessionId) found.session = s;
            }
            if (!found.token && o.token$ && typeof o.token$ === "object") {
              const v = readObservableSync(o.token$);
              const tok = typeof v === "string" ? v : (v && v.token);
              if (tok && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(tok)) found.token = tok;
            }
          });
          if (found.token && found.session) return;
          if (o.records instanceof Map) { // R3Injector
            for (const rec of o.records.values()) consider(rec && rec.value, depth);
            consider(o.parent, depth);
          }
          if (depth <= 0) return;
          if (Array.isArray(o)) { for (const x of o) consider(x, depth - 1); return; }
          for (const k of quietly(() => Object.keys(o), [])) {
            const v = quietly(() => o[k]);
            if (v && typeof v === "object" && !(typeof Node === "function" && v instanceof Node) && v !== window) consider(v, depth - 1);
          }
        };
        quietly(() => {
          const ng = window.ng;
          if (!ng || typeof ng.getComponent !== "function") return;
          for (const el of Array.from(document.querySelectorAll("*")).slice(0, 2000)) {
            const c = quietly(() => ng.getComponent(el));
            if (c) consider(c, 2);
            if (found.token && found.session) break;
          }
        });
        if (!(found.token && found.session)) {
          const els = quietly(() => Array.from(document.querySelectorAll("*")).slice(0, 3000), []);
          for (const el of els) {
            const ctx = quietly(() => el.__ngContext__);
            if (Array.isArray(ctx)) consider(ctx, 2); // older Angular stores the LView itself
            if (found.token && found.session) break;
          }
        }
        if (!found.token) return null;
        const extra = { authorization: `Bearer ${found.token}` };
        if (found.session) {
          const s = found.session;
          extra["x-drm-device-id"] = s.contentSession.sessionId;
          if (s.displayLabel) extra["x-drm-device-label"] = s.displayLabel;
          const os = quietly(() => s.deviceId.systemInfo.operatingSystem);
          if (os) extra["x-drm-device-platform"] = os;
        }
        return headerSet(extra);
      } catch (_) {
        return null;
      }
    }

    async function mintToken() {
      try {
        const cfg = await get(`${location.origin}/api/web/v1/assets/config/config.json`);
        if (!cfg.bytes) return null;
        const conf = JSON.parse(decodeText(cfg.bytes));
        const tokenUrl = conf && conf.authTokenApiUrl;
        if (!tokenUrl || typeof tokenUrl !== "string") return null;
        const abs = new URL(tokenUrl, location.href);
        if (abs.origin !== location.origin) return null; // stay first-party
        const r = await get(abs.href, Object.assign(headerSet(), { accept: "application/json" }));
        if (!r.bytes) { log(`token endpoint answered ${r.status}`); return null; }
        const j = quietly(() => JSON.parse(decodeText(r.bytes)), null);
        const tok = j && (j.token || j.access_token || j.accessToken || (j.data && j.data.token));
        if (!tok || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(String(tok))) return null;
        return headerSet({ authorization: `Bearer ${tok}` });
      } catch (_) {
        return null;
      }
    }

    function names(h) { return Object.keys(h || {}).sort().join(", ") || "(none)"; }

    async function obtainAuth(probeUrl, opts) {
      const tries = [];
      const probe = async (label, h) => {
        if (!h) return null;
        const r = await get(probeUrl, h);
        tries.push(`${label}:${r.status}`);
        if (r.bytes) { log(`auth ok via ${label} [headers: ${names(h)}]`); return h; }
        return null;
      };
      const seenSet = () => (seen.authorization ? headerSet(seen) : null);

      let h = await probe("cookies", {});
      if (h) return h;
      h = await probe("seen-headers", seenSet()) || await probe("ktx-v4-headers", fromKtxV4());
      if (h) return h;
      h = await probe("angular-services", fromAngular());
      if (h) return h;
      // an app request may have happened since paste (passive hooks only)
      if (await waitForHeaders(() => seen.authorization, opts.passiveWaitMs)) {
        h = await probe("app-request-headers", seenSet());
        if (h) return h;
      }
      if (opts.mint !== false) {
        h = await probe("cookie+token-endpoint", await mintToken());
        if (h) return h;
      }
      // fallback: wait for the user to turn one page (resolved by the hooks)
      log(`could not get the reader's headers automatically (${tries.join(" ")}).`);
      log(`turn ONE page in the reader now; waiting up to ${Math.round(opts.userWaitMs / 1000)}s...`);
      const before = seen.authorization;
      const ok = await waitForHeaders(() => seen.authorization && (seenContent || seen.authorization !== before), opts.userWaitMs);
      if (ok) {
        // device headers may arrive on the following request; give it a moment
        if (!Object.keys(seen).some((k) => DEVICE_HEADER.test(k))) {
          await waitForHeaders(() => Object.keys(seen).some((k) => DEVICE_HEADER.test(k)), 1500);
        }
        h = await probe("page-turn-headers", seenSet());
        if (h) return h;
      }
      warn(`no working auth headers (${tries.join(" ")})`);
      return null;
    }

    // ---- stored ZIP writer ----

    const crcTable = (() => {
      const t = new Uint32Array(256);
      for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
      }
      return t;
    })();

    function crc32(b) {
      let c = 0xffffffff;
      for (let i = 0; i < b.length; i += 1) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    }

    function storedZip(files) {
      const d = new Date();
      const time = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
      const date = (((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
      const parts = [];
      const central = [];
      let offset = 0;
      let centralSize = 0;
      if (files.length > 0xffff) throw new Error("too many files for a non-ZIP64 archive");
      for (const f of files) {
        const name = encoder.encode(f.name);
        const data = f.bytes;
        const crc = crc32(data);
        if (offset + 30 + name.length + data.length > 0xffffffff) throw new Error("archive exceeds 4 GB (ZIP64 needed)");
        const lh = new DataView(new ArrayBuffer(30));
        lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
        lh.setUint16(8, 0, true); lh.setUint16(10, time, true); lh.setUint16(12, date, true);
        lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
        lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
        parts.push(new Uint8Array(lh.buffer), name, data);
        const ch = new DataView(new ArrayBuffer(46));
        ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
        ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true); ch.setUint16(12, time, true);
        ch.setUint16(14, date, true); ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true);
        ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
        central.push(new Uint8Array(ch.buffer), name);
        centralSize += 46 + name.length;
        offset += 30 + name.length + data.length;
      }
      const end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
      end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
      return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/epub+zip" });
    }

    // ---- harvest ----

    const TEXTY = /\.(xhtml|html|htm|css|opf|ncx|svg|xml|smil)$/i;
    const REF_ATTR = /(?:src|href|xlink:href|poster|data)\s*=\s*["']([^"']+)["']/gi;
    const CSS_URL = /url\(\s*['"]?([^'")]+)['"]?\s*\)|@import\s+["']([^"']+)["']/gi;

    function collectRefs(path, text) {
      const out = [];
      let m;
      REF_ATTR.lastIndex = 0;
      while ((m = REF_ATTR.exec(text))) { const p = resolveInternal(path, m[1]); if (p) out.push(p); }
      CSS_URL.lastIndex = 0;
      while ((m = CSS_URL.exec(text))) { const p = resolveInternal(path, m[1] || m[2]); if (p) out.push(p); }
      return out;
    }

    const CHAPTER = /\.(xhtml|html|htm)$/i;

    // Two lanes: chapters (the rate-limited part) go through a small pool
    // with a pause between requests; images/CSS/fonts use a bigger pool.
    // After a speeding ticket both pools shrink (gate.slowdown doubles).
    async function harvest(base, seeds, headers, already, opts) {
      const files = new Map(already);
      const lanes = {
        chapter: { queue: [], size: Math.max(1, opts.chapterConcurrency | 0), delay: Math.max(0, opts.chapterDelayMs | 0) },
        asset: { queue: [], size: Math.max(1, opts.assetConcurrency | 0), delay: 0 }
      };
      const queued = new Set(files.keys());
      const failed = new Map(); // path -> status
      const MAX = 6000;
      const enqueue = (p) => {
        if (!p || queued.has(p) || /^META-INF\//i.test(p) || queued.size >= MAX) return;
        queued.add(p);
        (CHAPTER.test(p) ? lanes.chapter : lanes.asset).queue.push(p);
      };
      for (const p of seeds) enqueue(p);
      for (const [p, bytes] of files) if (TEXTY.test(p)) for (const r of collectRefs(p, decodeText(bytes))) enqueue(r);

      let done = 0;
      const worker = async (lane, index) => {
        while (lane.queue.length && !gate.aborted) {
          // shrink the pool after a ticket: surplus workers stop
          if (index >= Math.max(1, Math.ceil(lane.size / (gate.slowdown || 1)))) return;
          const p = lane.queue.shift();
          try {
            const r = await get(urlFor(base, p), headers.current);
            if (!r.bytes) failed.set(p, r.speeding ? "speedingticket" : r.status);
            else {
              files.set(p, r.bytes);
              failed.delete(p);
              if (TEXTY.test(p)) for (const ref of collectRefs(p, decodeText(r.bytes))) enqueue(ref);
              done += 1;
              if (done % 200 === 0) log(`harvesting... ${files.size} files`);
            }
          } catch (e) {
            failed.set(p, 0);
          }
          if (lane.delay) await sleep(lane.delay * (gate.slowdown || 1));
        }
      };
      const drain = async () => {
        while (!gate.aborted && (lanes.chapter.queue.length || lanes.asset.queue.length)) {
          const all = [];
          for (const lane of [lanes.chapter, lanes.asset]) {
            for (let i = 0; i < lane.size; i += 1) all.push(worker(lane, i));
          }
          await Promise.all(all);
        }
      };
      await drain();

      // one retry for 401/403s (token may have rotated meanwhile; the hooks
      // keep recording the app's newest headers)
      const denied = Array.from(failed).filter(([, s]) => s === 401 || s === 403).map(([p]) => p);
      if (denied.length && seen.authorization && !gate.aborted) {
        headers.current = Object.assign({}, headers.current, headerSet(seen));
        log(`retrying ${denied.length} denied file(s) with the newest headers`);
        for (const p of denied) { queued.delete(p); enqueue(p); }
        await drain();
      }
      return { files, failed };
    }

    // ---- export ----

    async function exportEpub(options) {
      const opts = Object.assign({
        userWaitMs: 300000, passiveWaitMs: 1500, mint: true, force: false, download: true,
        chapterConcurrency: 4, chapterDelayMs: 250, assetConcurrency: 16,
        maxSpeedRetries: 3, maxTickets: 6, penaltyPadMs: 10000
      }, options || {});
      limits.maxSpeedRetries = Math.max(0, opts.maxSpeedRetries | 0);
      limits.maxTickets = Math.max(1, opts.maxTickets | 0);
      limits.extraPauseMs = Math.max(0, Number(opts.penaltyPadMs) || 0);
      gate.until = 0; gate.tickets = 0; gate.aborted = false; gate.slowdown = 1;
      const base = bookRoot();
      if (!base) { warn("not on a /reader/epub/<id> page"); return null; }
      log("book root:", base);

      const files = new Map();
      const container = await get(base + "META-INF/container.xml");
      let opfPath = container.bytes &&
        (decodeText(container.bytes).match(/<rootfile\b[^>]*\bfull-path\s*=\s*["']([^"']+)["']/i) || [])[1];
      const candidates = [opfPath, "OEBPS/content.opf", "EPUB/package.opf", "OEBPS/package.opf", "EPUB/content.opf", "content.opf", "package.opf"].filter(Boolean);
      opfPath = null;
      let opfBytes = null;
      for (const c of new Set(candidates)) {
        const r = await get(urlFor(base, c));
        if (r.bytes && /<package\b/i.test(decodeText(r.bytes).slice(0, 4096))) { opfPath = c; opfBytes = r.bytes; break; }
      }
      if (!opfPath) { warn("could not load META-INF/container.xml or the OPF; nothing to export"); return null; }
      files.set(opfPath, opfBytes);
      const { items, title } = parseOpf(opfPath, decodeText(opfBytes));
      log(`package document: ${opfPath} (${items.length} manifest items)`);

      const probeItem = items.find((i) => /x?html/i.test(i.type) || /\.x?html?$/i.test(i.path));
      let headers = {};
      if (probeItem) {
        headers = await obtainAuth(urlFor(base, probeItem.path), opts);
        if (!headers) {
          if (!opts.force) {
            warn("chapters would 401, so nothing was exported. Turn a page, then run await __ktxAltExport() again (or pass {force:true}).");
            return null;
          }
          warn("force: exporting without working auth headers; chapters will be missing");
          headers = headerSet();
        }
      }
      // share with kortext-extract-pdf.js, which reads these globals
      quietly(() => {
        if (!window.__ktxAuthHeaders || !window.__ktxAuthHeaders.authorization) window.__ktxAuthHeaders = Object.assign({}, headers);
        if (typeof window.__ktxNativeFetch !== "function") window.__ktxNativeFetch = nativeFetch;
      });

      const t0 = Date.now();
      const holder = { current: headers };
      const { files: all, failed } = await harvest(base, items.map((i) => i.path), holder, files, opts);
      const missing = items.filter((i) => !all.has(i.path)).map((i) => `${i.path} (${failed.get(i.path) || "?"})`);
      log(`harvest: ${all.size} files in ${((Date.now() - t0) / 1000).toFixed(1)}s; manifest items missing: ${missing.length}`);
      if (gate.tickets) warn(`${gate.tickets} speeding ticket(s) during harvest${gate.aborted ? " - harvest stopped early, export is partial" : ""}`);
      if (missing.length) warn("missing:", missing.slice(0, 25).join(", ") + (missing.length > 25 ? ", ..." : ""));

      const zipFiles = [
        { name: "mimetype", bytes: encoder.encode("application/epub+zip") },
        {
          name: "META-INF/container.xml",
          bytes: encoder.encode(`<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n  <rootfiles>\n    <rootfile full-path="${xmlEscape(opfPath)}" media-type="application/oebps-package+xml"/>\n  </rootfiles>\n</container>\n`)
        }
      ];
      for (const [name, bytes] of all) if (name !== "mimetype" && !/^META-INF\//i.test(name)) zipFiles.push({ name, bytes });

      const blob = storedZip(zipFiles);
      const filename = `${safeName(title) || safeName((location.pathname.match(/\/reader\/epub\/([^/?#]+)/) || [])[1]) || "book"}.epub`;
      if (opts.download) download(blob, filename);
      log(`exported ${filename} (${zipFiles.length} files, ${(blob.size / 1048576).toFixed(1)} MB)`);
      window.__ktxAltLast = { filename, files: zipFiles.length, bytes: blob.size, missing, speedingTickets: gate.tickets, stoppedEarly: gate.aborted };
      return blob;
    }

    window.__ktxAltExport = async function ktxAltExport(options) {
      if (exporting) { log("export already running"); return null; }
      exporting = true;
      try {
        return await exportEpub(options);
      } catch (e) {
        warn("export failed:", (e && e.message) || e);
        return null;
      } finally {
        exporting = false;
      }
    };

    window.__ktxAltStatus = function ktxAltStatus() {
      const s = {
        bookRoot: bookRoot(),
        headersSeen: Object.keys(seen).sort(),
        seenOnContentRequest: seenContent,
        cookieSession: { "X-SessionId": !!readCookie("X-SessionId"), "X-Client-SessionId": !!readCookie("X-Client-SessionId") },
        last: window.__ktxAltLast || null
      };
      log("status:", JSON.stringify(s));
      return s;
    };

    window.__ktxAltUninstall = function ktxAltUninstall() {
      for (const fn of restore.splice(0)) quietly(fn);
      waiters = [];
      window.__ktxAltInstalled = false;
      log("hooks removed");
    };

    installHooks();
    window.__ktxAltInstalled = true;
    log("ready (no page walker). Run:  await __ktxAltExport()");
    log("if it asks, turn ONE page. Also: __ktxAltStatus(), __ktxAltUninstall()");
  } catch (e) {
    try { console.warn(TAG, "install failed:", (e && e.message) || e); } catch (_) {}
  }
})();
