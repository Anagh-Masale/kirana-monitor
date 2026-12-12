import { collect } from "./kirana.js";
import { dashboardPage, loginPage, emailHtml } from "./ui.js";
import { num, describe, countBy } from "./util.js";

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(env.GH_REPO ? cronTick(env) : runCheck(env, "auto"));
  },
  async fetch(req, env) {
    try {
      return await route(req, env);
    } catch (e) {
      return new Response("Error: " + e.message, { status: 500 });
    }
  },
};

// ---------------- routing ----------------
async function route(req, env) {
  const url = new URL(req.url);
  const p = url.pathname;
  const post = req.method === "POST";

  // Fallback collector (GitHub Actions / script) yahan data bhej sakta hai
  if (p === "/api/ingest" && post) {
    if (!env.INGEST_KEY || req.headers.get("authorization") !== `Bearer ${env.INGEST_KEY}`)
      return new Response("unauthorized", { status: 401 });
    const body = await req.json();
    if (body.state) {
      // ANTI-CLOBBER: naya state tabhi lo jab uska access-token purane se naya (ya barabar) ho.
      // Warna collector purane (expired) token se fresh token overwrite kar deta hai.
      const newExp = accessExpFromState(body.state);
      const curExp = accessExpFromState(await getSetting(env, "KC_STATE"));
      if (curExp == null || (newExp != null && newExp >= curExp)) {
        await setSetting(env, "KC_STATE", body.state);
        await setSetting(env, "GW_COOKIE", cookieHeaderFromState(body.state) || ""); // fresh cookie se fast-lane reset
      }
      delete body.state;
    }
    if (body.error) {
      if (body.shot) await setSetting(env, "last_error_shot", JSON.stringify({ ts: Date.now(), img: body.shot }));
      await recordFailure(env, "ingest", body.error_code || "ERROR", body.error);
      return Response.json({ ok: false });
    }
    return Response.json(await processSnapshot(env, body, "ingest"));
  }

  if (p === "/manifest.webmanifest")
    return new Response(JSON.stringify({
      name: "Kirana Club Tracker", short_name: "KC Tracker", start_url: "/", display: "standalone",
      background_color: "#FBF7F0", theme_color: "#C4623A",
      icons: [{ src: "/icon.png", sizes: "180x180", type: "image/png" }, { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }],
    }), { headers: { "content-type": "application/manifest+json" } });
  if (p === "/icon.png")
    return new Response(Uint8Array.from(atob(ICON_PNG), (c) => c.charCodeAt(0)),
      { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
  if (p === "/icon.svg")
    return new Response(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#C4623A"/><text x="256" y="320" font-size="210" text-anchor="middle" fill="#fff" font-family="Arial,sans-serif" font-weight="700">KC</text></svg>`,
      { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });

  if (p === "/sw.js")
    return new Response(SW_JS, { headers: { "content-type": "application/javascript", "cache-control": "no-cache" } });

  if (p === "/api/cleanup-log" && post) {
    if (!env.INGEST_KEY || req.headers.get("authorization") !== `Bearer ${env.INGEST_KEY}`)
      return new Response("unauthorized", { status: 401 });
    await ensureCleanupTable(env);
    const { items = [] } = await req.json();
    const now = Date.now();
    const st = items.slice(0, 500).map((it) =>
      env.DB.prepare("INSERT OR IGNORE INTO cleanup_log(msg_id,ts,mail_ts,subject) VALUES(?,?,?,?)")
        .bind(String(it.msgId), now, Number(it.date) || null, String(it.subject || "").slice(0, 200)));
    for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
    await setSetting(env, "last_cleanup", String(now));
    return Response.json({ ok: true, logged: st.length });
  }

  if (p === "/api/state") {
    if (!env.INGEST_KEY || req.headers.get("authorization") !== `Bearer ${env.INGEST_KEY}`)
      return new Response("unauthorized", { status: 401 });
    return Response.json({ state: await getSetting(env, "KC_STATE") });
  }

  if (p === "/login" && post) {
    const f = await req.formData();
    if (env.DASH_PASSWORD && f.get("password") === env.DASH_PASSWORD) {
      const exp = Date.now() + 365 * 864e5;
      const tok = `${exp}.${await sign(env, String(exp))}`;
      return new Response(null, {
        status: 303,
        headers: {
          location: "/",
          "set-cookie": `kc=${tok}; Path=/; Max-Age=${365 * 86400}; HttpOnly; Secure; SameSite=Lax`,
        },
      });
    }
    return redirect("/?e=1");
  }

  if (!(await authed(req, env))) return html(loginPage(url.searchParams.has("e")), 401);

  if (p === "/logout")
    return new Response(null, { status: 303, headers: { location: "/", "set-cookie": "kc=; Path=/; Max-Age=0" } });
  if (p === "/run" && post) {
    if (env.GH_REPO) await dispatch(env);
    else await runCheck(env, "manual");
    return redirect(env.GH_REPO ? "/?queued=1" : "/");
  }
  if (p === "/session" && post) {
    const f = await req.formData();
    const t = String(f.get("token") || "").trim();
    if (t) {
      await setSetting(env, "KC_STATE", t);
      await setSetting(env, "GW_COOKIE", cookieHeaderFromState(t) || "");
      await setSetting(env, "failing", "");
      if (env.GH_REPO) await dispatch(env);
      else await runCheck(env, "manual");
    }
    return redirect(env.GH_REPO ? "/?queued=1" : "/");
  }
  if (p === "/reset" && post) {
    await env.DB.batch(["runs", "orders", "events"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    await env.DB.prepare("DELETE FROM settings WHERE k IN ('demo_state','failing')").run();
    return redirect("/");
  }
  if (p === "/error-shot") {
    const j = JSON.parse((await getSetting(env, "last_error_shot")) || "null");
    if (!j) return new Response("Koi screenshot nahi", { status: 404 });
    return new Response(Uint8Array.from(atob(j.img), (c) => c.charCodeAt(0)), { headers: { "content-type": "image/jpeg" } });
  }
  if (p === "/api/push/key") return Response.json({ key: (await vapid(env)).pub });
  if (p === "/api/push/subscribe" && post) {
    const sub = await req.json();
    if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint)) return new Response("bad", { status: 400 });
    await env.DB.prepare("INSERT INTO push_subs(endpoint,sub,ua,created) VALUES(?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET sub=excluded.sub")
      .bind(sub.endpoint, JSON.stringify(sub), (req.headers.get("user-agent") || "").slice(0, 200), Date.now()).run();
    return Response.json({ ok: true });
  }
  if (p === "/api/push/test" && post)
    return Response.json(await pushNotify(env, "order", "🆕 Test: New order #123456 · ₹960", "Ramesh Kirana, Patna · COD\nNotifications sahi chal rahe hain ✅"));
  if (p === "/api/notify/latest")
    return Response.json(await env.DB.prepare("SELECT id,ts,kind,title,body FROM notifications ORDER BY id DESC LIMIT 1").first());
  if (p === "/api/fastpoll" && post) return Response.json(await directNewOrderPoll(env));
  if (p === "/api/login/start" && post) {
    const { email } = await req.json().catch(() => ({}));
    if (!email || !/@/.test(email)) return Response.json({ ok: false, error: "Sahi email daaliye" });
    return Response.json(await loginStart(env, String(email).trim()).catch((e) => ({ ok: false, error: String(e).slice(0, 120) })));
  }
  if (p === "/api/login/verify" && post) {
    const { email, code } = await req.json().catch(() => ({}));
    if (!email || !code) return Response.json({ ok: false, error: "Email aur OTP dono daaliye" });
    return Response.json(await loginVerify(env, String(email).trim(), String(code).trim()).catch((e) => ({ ok: false, error: String(e).slice(0, 120) })));
  }
  if (p === "/api/moq-debug") {
    const q = (url.searchParams.get("q") || "chicken").toLowerCase();
    const jp = await gwPost(env, "/dlg/auth/v1/b2b/get_products", { source: "B2B_EXTERNAL", data: { filters: { sellers: [], show_merged: true }, warehouse_id: Number(env.WAREHOUSE_ID) || 1534 } });
    const prods = (jp?.data?.products || []).filter((pr) => String(pr.name || "").toLowerCase().includes(q));
    const ids = prods.map((pr) => pr.id);
    const je = await gwPost(env, "/dlg/auth/v1/b2b/seller-products/edit/list", { data: { product_ids: ids.map(Number) } });
    const edits = (je?.data?.edits || []).filter((e) => ids.includes(e.product_id));
    return Response.json({ products: prods, edits });
  }
  if (p === "/api/ai-test") {
    if (!env.AI) return Response.json({ ok: false, reason: "env.AI binding missing" });
    const models = [env.AI_MODEL, "@cf/meta/llama-3.1-8b-instruct-fp8", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/qwen/qwen3-30b-a3b-fp8", "@cf/mistralai/mistral-small-3.1-24b-instruct", "@cf/meta/llama-3.2-3b-instruct"].filter(Boolean);
    const tried = [];
    for (const model of models) {
      try {
        const r = await env.AI.run(model, { messages: [{ role: "user", content: "Reply with exactly: AI OK" }], max_tokens: 20 });
        const resp = String((r && (r.response || r.result)) || "").trim();
        if (resp) { await setSetting(env, "ai_model_ok", model); return Response.json({ ok: true, working_model: model, response: resp, tried }); }
        tried.push({ model, note: "empty response" });
      } catch (e) { tried.push({ model, error: String(e && e.message || e) }); }
    }
    return Response.json({ ok: false, tried });
  }
  if (p === "/api/ask" && post) {
    const { q } = await req.json().catch(() => ({}));
    return Response.json({ answer: await askBot(env, q || "").catch(() => "Abhi jawab nahi de paya.") });
  }
  if (p === "/api/order") {
    const id = url.searchParams.get("id");
    if (!id) return new Response("no id", { status: 400 });
    await ensureDetailCol(env);
    const row = await env.DB.prepare("SELECT id,status,amount,customer,city,payment,placed_at,history,detail,repeat_of,prior_rto FROM orders WHERE id=?").bind(id).first();
    if (!row) return Response.json({ error: "not-found" });
    let extra = null;
    try { extra = await fetchOrderExtra(env, id); } catch (_) {}
    // repeat chain: isi buyer ke kitne pehle ke order (count) + turant pehle wala id
    let repeatCount = 0;
    if (row.repeat_of) {
      try {
        let cur = row.repeat_of, guard = 0;
        while (cur && guard++ < 50) { repeatCount++; const pr = await env.DB.prepare("SELECT repeat_of FROM orders WHERE id=?").bind(String(cur)).first(); cur = pr && pr.repeat_of; }
      } catch (_) {}
    }
    return Response.json({
      id: row.id, status: row.status, amount: row.amount, customer: row.customer, city: row.city,
      payment: row.payment, placed_at: row.placed_at, repeat_of: row.repeat_of || null, repeat_count: repeatCount, prior_rto: row.prior_rto || null,
      history: row.history ? JSON.parse(row.history) : [],
      detail: row.detail ? JSON.parse(row.detail) : null, extra,
    });
  }
  if (p === "/api/stock/set" && post) {
    const b = await req.json().catch(() => ({}));
    if (!b.product_id) return new Response("no product", { status: 400 });
    await ensureInventory(env);
    const cur = await env.DB.prepare("SELECT * FROM inventory WHERE product_id=?").bind(String(b.product_id)).first();
    if (!cur) return Response.json({ ok: false, error: "not-found" });
    const per_bundle = b.per_bundle != null ? Math.max(0, Math.round(Number(b.per_bundle))) : cur.per_bundle;
    // units bundles+loose se ya seedha units se
    let units;
    if (b.bundles != null || b.loose != null) {
      const pb = per_bundle || 1;
      units = Math.max(0, Math.round((Number(b.bundles) || 0) * pb + (Number(b.loose) || 0)));
    } else units = b.units != null ? Math.round(Number(b.units)) : cur.units;
    const min_qty = b.min_qty != null ? Math.max(1, Math.round(Number(b.min_qty))) : cur.min_qty;
    const threshold = b.threshold != null ? Math.max(0, Math.round(Number(b.threshold))) : cur.threshold;
    const tracking = b.tracking != null ? (b.tracking ? 1 : 0) : cur.tracking;
    const auto_oos = b.auto_oos != null ? (b.auto_oos ? 1 : 0) : cur.auto_oos;
    const newStatus = invStatus(units, threshold);
    await env.DB.prepare("UPDATE inventory SET units=?, min_qty=?, threshold=?, tracking=?, auto_oos=?, per_bundle=?, status=?, updated_at=? WHERE product_id=?")
      .bind(units, min_qty, threshold, tracking, auto_oos, per_bundle, newStatus, Date.now(), String(b.product_id)).run();
    // Single product ka portal sync (combo ka nahi — wo derived hai, recomputeCombos karega)
    let portal = null;
    if (!Number(cur.is_combo)) {
      if (tracking && auto_oos && units > 0 && Number(cur.portal_oos) === 1) portal = await updateProductOOS(env, b.product_id, false).catch(() => null);
      if (tracking && auto_oos && units <= 0 && Number(cur.portal_oos) === 0) portal = await updateProductOOS(env, b.product_id, true).catch(() => null);
    }
    // is product ke badalne se jude combos ka derived stock + portal recompute
    await recomputeCombos(env).catch(() => {});
    return Response.json({ ok: true, portal });
  }
  if (p === "/api/stock/combo" && post) {
    // Combo ka recipe set/update: { combo_id, is_combo, components:[{component_id, pcs}] }
    const b = await req.json().catch(() => ({}));
    if (!b.combo_id) return new Response("no combo", { status: 400 });
    await ensureInventory(env);
    const isCombo = b.is_combo ? 1 : 0;
    await env.DB.prepare("UPDATE inventory SET is_combo=? WHERE product_id=?").bind(isCombo, String(b.combo_id)).run();
    await env.DB.prepare("DELETE FROM combo_recipe WHERE combo_id=?").bind(String(b.combo_id)).run();
    if (isCombo && Array.isArray(b.components)) {
      for (const c of b.components) {
        if (!c || !c.component_id || String(c.component_id) === String(b.combo_id)) continue;
        await env.DB.prepare("INSERT OR REPLACE INTO combo_recipe(combo_id, component_id, pcs) VALUES(?,?,?)")
          .bind(String(b.combo_id), String(c.component_id), Math.max(1, Math.round(Number(c.pcs) || 1))).run();
      }
    }
    // combo ko track + auto-sync default ON (component OOS → combo portal OOS apne aap)
    if (isCombo) await env.DB.prepare("UPDATE inventory SET tracking=1, auto_oos=1 WHERE product_id=?").bind(String(b.combo_id)).run();
    await recomputeCombos(env).catch(() => {});
    const info = await comboInfo(env, b.combo_id);
    return Response.json({ ok: true, avail: info.avail, needSetup: info.needSetup });
  }
  if (p === "/api/notif/seen" && post) {
    const b = await req.json().catch(() => ({}));
    if (b.id != null) await setSetting(env, "notif_seen_id", String(Math.round(Number(b.id)) || 0));
    return Response.json({ ok: true });
  }
  // ===== Assets (logo + card artwork) — D1 me base64 slot; replace/remove purana row hata deta hai =====
  if (p === "/api/asset/list") {
    await ensureInventory(env);
    const r = await env.DB.prepare("SELECT slot, mime, w, h, bytes, updated_at FROM assets ORDER BY slot").all();
    return Response.json({ assets: r.results || [] });
  }
  if (p === "/api/asset/get") {
    await ensureInventory(env);
    const slot = url.searchParams.get("slot") || "";
    const row = await env.DB.prepare("SELECT data FROM assets WHERE slot=?").bind(slot).first();
    if (!row || !row.data) return new Response("not found", { status: 404 });
    return Response.json({ data: row.data });
  }
  if (p === "/api/asset/set" && post) {
    const b = await req.json().catch(() => ({}));
    const slot = String(b.slot || "").trim().slice(0, 40);
    if (!slot || !b.data) return new Response("no data", { status: 400 });
    const data = String(b.data);
    if (data.length > 1200000) return Response.json({ ok: false, error: "too_big" }, { status: 413 });
    await ensureInventory(env);
    // INSERT OR REPLACE: PRIMARY KEY slot, toh purana data+row apne aap overwrite (delete+insert) ho jaata hai
    await env.DB.prepare("INSERT OR REPLACE INTO assets(slot, mime, data, w, h, bytes, updated_at) VALUES(?,?,?,?,?,?,?)")
      .bind(slot, String(b.mime || ""), data, Math.round(Number(b.w) || 0), Math.round(Number(b.h) || 0), data.length, Date.now()).run();
    return Response.json({ ok: true, slot, bytes: data.length });
  }
  if (p === "/api/asset/del" && post) {
    const b = await req.json().catch(() => ({}));
    const slot = String(b.slot || "").trim();
    if (!slot) return new Response("no slot", { status: 400 });
    await ensureInventory(env);
    await env.DB.prepare("DELETE FROM assets WHERE slot=?").bind(slot).run();
    return Response.json({ ok: true });
  }
  if (p === "/api/stock/instock" && post) {
    const b = await req.json().catch(() => ({}));
    if (!b.product_id) return new Response("no product", { status: 400 });
    await ensureInventory(env);
    const portal = await updateProductOOS(env, b.product_id, false);
    await recomputeCombos(env, [String(b.product_id)]).catch(() => {});
    return Response.json({ ok: true, portal });
  }
  if (p === "/api/stock/oos" && post) {
    const b = await req.json().catch(() => ({}));
    if (!b.product_id) return new Response("no product", { status: 400 });
    await ensureInventory(env);
    const inv = await env.DB.prepare("SELECT * FROM inventory WHERE product_id=?").bind(String(b.product_id)).first();
    if (!inv) return Response.json({ ok: false });
    if (b.when === "now" || !b.when) {
      await env.DB.prepare("UPDATE inventory SET units=0, status='oos', oos_at=NULL, updated_at=? WHERE product_id=?").bind(Date.now(), String(b.product_id)).run();
      await alertInventory(env, [{ ...inv, units: 0, after: 0, to: "oos" }]);
      const portal = await markOOSOnPortal(env, inv);
      await recomputeCombos(env, [String(b.product_id)]).catch(() => {}); // component OOS → combos bhi update
      return Response.json({ ok: true, portal });
    }
    const when = Number(b.when);
    await env.DB.prepare("UPDATE inventory SET oos_at=?, updated_at=? WHERE product_id=?").bind(when > 0 ? when : null, Date.now(), String(b.product_id)).run();
    return Response.json({ ok: true, scheduled: when });
  }
  if (p === "/api/stock/link" && post) {
    // Naam + SKU dono change ho gaye (purana delist, naya SKU) → auto-match possible nahi.
    // User manually naye product ko purane se link karta hai: purane ka stock+settings naye me carry.
    const b = await req.json().catch(() => ({}));
    const from = String(b.from || ""), to = String(b.to || "");
    if (!from || !to || from === to) return new Response("need from+to", { status: 400 });
    await ensureInventory(env);
    const src = await env.DB.prepare("SELECT * FROM inventory WHERE product_id=?").bind(from).first();
    const dst = await env.DB.prepare("SELECT * FROM inventory WHERE product_id=?").bind(to).first();
    if (!src || !dst) return Response.json({ ok: false, error: "not-found" });
    const units = Math.max(0, Math.round(Number(src.units) || 0));
    const per_bundle = Math.max(0, Math.round(Number(src.per_bundle) || 0));
    const threshold = src.threshold != null ? Math.max(0, Math.round(Number(src.threshold))) : dst.threshold;
    const tracking = Number(src.tracking) ? 1 : 0;
    const auto_oos = Number(src.auto_oos) ? 1 : 0;
    const status = invStatus(units, threshold);
    // NOTE: min_qty naye product ka (dst) hi rakhte hain — wo portal ke naye pack size se aata hai, purana nahi.
    await env.DB.prepare("UPDATE inventory SET units=?, per_bundle=?, threshold=?, tracking=?, auto_oos=?, status=?, updated_at=? WHERE product_id=?")
      .bind(units, per_bundle, threshold, tracking, auto_oos, status, Date.now(), to).run();
    // map ho gaya → purana 'merged' (discontinued se alag), taaki link dropdown + list me dobara na dikhe (#1)
    await env.DB.prepare("UPDATE inventory SET status='merged', tracking=0, updated_at=? WHERE product_id=?").bind(Date.now(), from).run();
    // auto-sync on ho to portal bhi align
    let portal = null;
    if (tracking && auto_oos && units > 0 && Number(dst.portal_oos) === 1) portal = await updateProductOOS(env, to, false).catch(() => null);
    if (tracking && auto_oos && units <= 0 && Number(dst.portal_oos) === 0) portal = await updateProductOOS(env, to, true).catch(() => null);
    await env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)")
      .bind(Date.now(), "info", `Stock link: "${src.name || src.sku || from}" ka stock → "${dst.name || dst.sku || to}" (SKU change)`).run().catch(() => {});
    return Response.json({ ok: true, units, portal });
  }
  if (p === "/api/stock/discover" && post) {
    const r = await reconcileCatalog(env);
    if (!r.added && !r.merged && !(await env.DB.prepare("SELECT COUNT(*) n FROM inventory").first())?.n) {
      return Response.json({ ok: false, found: 0, total: 0, reason: "Portal se product list nahi mili — cookie/login shayad expire ho gaya. Settings me dubara Gmail login kijiye, phir try." });
    }
    const total = (await env.DB.prepare("SELECT COUNT(*) n FROM inventory WHERE status!='discontinued'").first())?.n || 0;
    return Response.json({ ok: true, found: r.added, updated: r.merged, removed: r.removed, total });
  }
  if (p === "/api/data") return Response.json(await loadDashboard(env));
  // Repeat-order flags abhi compute karo (manual trigger; warna 30-min sweep / naye order par auto hota hai)
  if (p === "/api/repeats") {
    await computeRepeats(env).catch(() => {});
    const n = (await env.DB.prepare("SELECT COUNT(*) c FROM orders WHERE repeat_of IS NOT NULL").first())?.c || 0;
    return Response.json({ ok: true, repeat_orders: n });
  }
  // WEIGHT backfill — abhi saare missing weight bhar do (10/tick ka wait nahi). ?n=200 tak
  if (p === "/api/enrich-weights") {
    const n = Math.min(300, Math.max(1, Number(url.searchParams.get("n")) || 100));
    let done = 0; for (let i = 0; i < n; i += 10) { const got = await enrichOrderItems(env, 10).catch(() => 0); done += got; if (!got) break; }
    const withW = (await env.DB.prepare("SELECT COUNT(*) c FROM orders WHERE weight>0").first())?.c || 0;
    const noW = (await env.DB.prepare("SELECT COUNT(*) c FROM orders WHERE weight IS NULL").first())?.c || 0;
    return Response.json({ ok: true, processed: done, orders_with_weight: withW, still_missing: noW });
  }
  // SETTLEMENT (C projection + B exact + A payout API merge) — live compute har request pe
  if (p === "/api/settlement") return Response.json(await computeSettlement(env));
  // REGIONS: demand/RTO geography
  if (p === "/api/regions") return Response.json(await computeRegions(env));
  // A: Kirana finance payouts API se exact weekly payout abhi sync karo (manual trigger; warna har ~2 ghante auto)
  if (p === "/api/settlement/sync") { const r = await fetchFinance(env).catch((e) => ({ ok: false, reason: String(e) })); return Response.json(r); }
  // DEBUG: ek order ka raw detail response — weight/zone field ka naam dhundhne ke liye
  if (p === "/api/order-raw") {
    const id = url.searchParams.get("id"); if (!id) return new Response("?id= do", { status: 400 });
    const cookie = (await getSetting(env, "GW_COOKIE")) || cookieHeaderFromState(await getSetting(env, "KC_STATE"));
    if (!cookie) return Response.json({ error: "no-cookie" });
    const base = env.GW_BASE || "https://gateway.kirana.club";
    const res = await fetch(base + "/dlg/auth/v1/b2b/orders", { method: "POST", headers: { ...GW_HEADERS, cookie }, body: JSON.stringify({ data: { order_id: String(id), warehouse: [] }, request_source: "B2B_EXTERNAL" }) }).catch(() => null);
    const j = res ? await res.json().catch(() => null) : null;
    const d = j && (Array.isArray(j.data) ? j.data[0] : j.data);
    if (!d) return Response.json({ error: "no-detail" });
    // weight/zone jaise fields ko surface karo (top-level + 1 level deep)
    const hits = {};
    const scan = (obj, pre) => { if (!obj || typeof obj !== "object" || pre.length > 120) return; if (Array.isArray(obj)) { obj.forEach((v, i) => scan(v, pre + "[" + i + "]")); return; } for (const k in obj) { const v = obj[k]; if (/weight|zone|wt|package/i.test(k)) hits[pre + k] = (v && typeof v === "object") ? JSON.stringify(v).slice(0, 400) : v; scan(v, pre ? pre + "." + k : k); } };
    try { scan(d, ""); } catch (_) {}
    let extracted = null; try { const l = await fetchOrderLines(env, id); extracted = l.weight; } catch (_) {}
    return Response.json({ topKeys: Object.keys(d), orderDetailsKeys: d.order_details ? Object.keys(d.order_details) : null, package_details: (d.order_details && d.order_details.package_details) ?? d.package_details ?? null, weightFieldsFound: hits, extractedByTracker: extracted });
  }
  // B: Kirana monthly report Excel client-side parse hoke yahan JSON rows aayenge → fin_orders upsert
  if (p === "/api/settlement/upload" && post) {
    await ensureInventory(env);
    const b = await req.json().catch(() => ({}));
    const rows = Array.isArray(b.orders) ? b.orders : [];
    const payouts = Array.isArray(b.payouts) ? b.payouts : [];
    const now = Date.now(); const st = [];
    for (const r of rows) {
      const id = String(r.order_id || r["Order ID"] || "").trim(); if (!id) continue;
      st.push(env.DB.prepare(`INSERT OR REPLACE INTO fin_orders(order_id,closed_date,settle_status,settle_date,payout_id,payout_date,final_amt,invoice_val,commission,shipping,cod_fee,late_penalty,early_rebate,gst_fees,rto,refund,unfulfilled,other_adj,weight_charged,zone,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, r.closed_date || null, r.settle_status || null, r.settle_date || null, r.payout_id || null, r.payout_date || null,
          nz(r.final_amt), nz(r.invoice_val), nz(r.commission), nz(r.shipping), nz(r.cod_fee), nz(r.late_penalty), nz(r.early_rebate), nz(r.gst_fees),
          nz(r.rto), nz(r.refund), nz(r.unfulfilled), nz(r.other_adj), nz(r.weight_charged), r.zone || null, now));
    }
    for (const w of payouts) {
      const key = String(w.week_start || "").trim(); if (!key) continue;
      st.push(env.DB.prepare(`INSERT OR REPLACE INTO fin_payouts(week_start,settlement,tds,tcs,cancel_fee,other,net_paid,pay_date,utr,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .bind(key, nz(w.settlement), nz(w.tds), nz(w.tcs), nz(w.cancel_fee), nz(w.other), nz(w.net_paid), w.pay_date || null, w.utr || null, now));
    }
    for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
    return Response.json({ ok: true, orders: rows.length, payouts: payouts.length });
  }
  // payout-level TDS/TCS/cancellation manual entry (ledger se) — ek week
  if (p === "/api/settlement/payout" && post) {
    await ensureInventory(env);
    const w = await req.json().catch(() => ({}));
    const key = String(w.week_start || "").trim(); if (!key) return new Response("no week", { status: 400 });
    await env.DB.prepare(`INSERT OR REPLACE INTO fin_payouts(week_start,settlement,tds,tcs,cancel_fee,other,net_paid,pay_date,utr,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .bind(key, nz(w.settlement), nz(w.tds), nz(w.tcs), nz(w.cancel_fee), nz(w.other), nz(w.net_paid), w.pay_date || null, w.utr || null, Date.now()).run();
    return Response.json({ ok: true });
  }
  if (p === "/api/settlement/clear" && post) {
    await env.DB.prepare("DELETE FROM fin_orders").run().catch(() => {});
    await env.DB.prepare("DELETE FROM fin_payouts").run().catch(() => {});
    return Response.json({ ok: true });
  }
  if (p === "/api/latest") {
    const after = Number(url.searchParams.get("after") || 0);
    const r = await env.DB.prepare("SELECT id,ts,type,title FROM events WHERE id > ? ORDER BY id ASC LIMIT 20").bind(after).all();
    return Response.json({ events: r.results });
  }
  if (p === "/lang") {
    const l = url.searchParams.get("set") === "en" ? "en" : "hi";
    return new Response(null, { status: 303, headers: { location: "/", "set-cookie": `lang=${l}; Path=/; Max-Age=${365 * 86400}; SameSite=Lax` } });
  }
  if (p === "/") {
    // cold start: pehle chhota animated splash (instant), phir asli dashboard (?full=1, fresh) swap
    if (!url.searchParams.has("full")) return html(SPLASH_HTML);
    const lang = /(?:^|;\s*)lang=en/.test(req.headers.get("cookie") || "") ? "en" : "hi";
    return html(dashboardPage({ ...(await loadDashboard(env)), queued: url.searchParams.has("queued") }, env, lang));
  }
  return new Response("Not found", { status: 404 });
}

// ---------------- core ----------------
export async function runCheck(env, source) {
  let snap;
  try {
    snap = await collect(env, { get: (k) => getSetting(env, k), set: (k, v) => setSetting(env, k, v) });
  } catch (e) {
    return recordFailure(env, source, e.code || "ERROR", e.message || String(e));
  }
  return processSnapshot(env, snap, source);
}

async function recordFailure(env, source, code, message) {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO runs(ts,source,ok,error_code,error) VALUES(?,?,0,?,?)")
    .bind(now, source, code, message)
    .run();
  const failing = await getSetting(env, "failing");
  if (failing !== code) {
    // Har failure streak par sirf ek mail, spam nahi
    await setSetting(env, "failing", code);
    await env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)")
      .bind(now, "error", code === "SESSION" ? "Portal login expire ho gaya" : `Check fail: ${message}`)
      .run();
    const subject =
      code === "SESSION"
        ? "[Kirana Club] ⚠ Login expired – action needed"
        : code === "CONFIG"
        ? "[Kirana Club] ⚠ Portal connection set nahi hai"
        : "[Kirana Club] ⚠ Monitor error";
    await sendMail(env, subject, emailHtml({ kind: "error", code, message, env, now }), "alert");
    await pushNotify(env, "alert", code === "SESSION" ? "⚠️ Kirana Club login expire" : "⚠️ Monitor error",
      code === "SESSION" ? "Dashboard kholiye aur naya cookie paste kariye" : String(message).slice(0, 140));
  }
  return { ok: false, code, message };
}

async function processSnapshot(env, snap, source) {
  const now = Date.now();
  const metrics = {};
  for (const [k, v] of Object.entries(snap.metrics || {})) metrics[k] = num(v) ?? String(v);
  const orders = (snap.orders || [])
    .filter((o) => o && o.id != null)
    .map((o) => ({ ...o, id: String(o.id), status: String(o.status || "Unknown") }));
  const statusCounts = snap.statusCounts || (orders.length ? countBy(orders, "status") : {});

  const prev = await env.DB.prepare("SELECT metrics,status_counts,order_count FROM runs WHERE ok=1 ORDER BY ts DESC LIMIT 1").first();
  const firstRun = !prev;
  const prevMetrics = prev ? JSON.parse(prev.metrics || "{}") : {};
  const prevCounts = prev ? JSON.parse(prev.status_counts || "{}") : {};
  const prevOrderCount = prev ? prev.order_count || 0 : 0;

  // Overview numbers na aaye (collector ne khaali metrics bheja) to pichhle good metrics rakho —
  // KPI cards aur average blank na ho, aur jhoothe "metric change" diff na banein.
  if (Object.keys(metrics).length === 0 && !firstRun) {
    for (const [k, v] of Object.entries(prevMetrics)) metrics[k] = v;
  }

  // Glitch guard: orders/counts kabhi ek saath 0 par nahi aate agar pehle data tha.
  // Aisa tabhi hota hai jab page theek se load na ho. Reject: na diff, na notification,
  // na purana data overwrite. Pichhle good numbers carry-forward, dashboard green rehta hai.
  const allNow = Number(statusCounts["All"] || 0);
  const collapsed = orders.length === 0 && allNow === 0;
  const hadData = prevOrderCount > 0 || Number(prevCounts["All"] || 0) > 0;
  if (!firstRun && collapsed && hadData) {
    await env.DB.prepare(
      "INSERT INTO runs(ts,source,ok,metrics,status_counts,changes,order_count) VALUES(?,?,1,?,?,?,?)"
    ).bind(now, source, JSON.stringify(prevMetrics), JSON.stringify(prevCounts), "[]", prevOrderCount).run();
    return { ok: true, skipped: true, reason: "partial-load glitch, carried forward" };
  }
  const existing = new Map(
    (await env.DB.prepare("SELECT id,status,history FROM orders").all()).results.map((r) => [r.id, r])
  );

  const changes = [];
  const stmts = [];

  if (!firstRun) {
    for (const [k, v] of Object.entries(metrics))
      if (k in prevMetrics && prevMetrics[k] !== v) changes.push({ type: "metric", label: k, from: prevMetrics[k], to: v });
    if (!orders.length) {
      // Sirf counts mile (orders list nahi) to counts compare karo
      const keys = new Set([...Object.keys(statusCounts), ...Object.keys(prevCounts)]);
      for (const k of keys)
        if ((prevCounts[k] || 0) !== (statusCounts[k] || 0))
          changes.push({ type: "count", label: k, from: prevCounts[k] || 0, to: statusCounts[k] || 0 });
    }
  }

  for (const o of orders) {
    const ex = existing.get(o.id);
    const items = typeof o.items === "string" ? o.items : o.items ? JSON.stringify(o.items) : null;
    if (!ex) {
      stmts.push(
        env.DB.prepare(
          "INSERT INTO orders(id,status,amount,customer,city,placed_at,items,payment,first_seen,updated_at,history) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
        ).bind(o.id, o.status, num(o.amount), o.customer || null, o.city || null, o.placedAt || null, items, o.payment || null, now, now,
          JSON.stringify([{ s: o.status, t: now }]))
      );
      if (!firstRun)
        changes.push({ type: "new_order", id: o.id, status: o.status, amount: num(o.amount), customer: o.customer, city: o.city, payment: o.payment });
    } else if (ex.status !== o.status) {
      const h = JSON.parse(ex.history || "[]");
      h.push({ s: o.status, t: now });
      stmts.push(
        env.DB.prepare("UPDATE orders SET status=?, amount=?, updated_at=?, history=? WHERE id=?")
          .bind(o.status, num(o.amount), now, JSON.stringify(h), o.id)
      );
      changes.push({ type: "status", id: o.id, from: ex.status, to: o.status, customer: o.customer, amount: num(o.amount) });
    }
  }

  stmts.push(
    env.DB.prepare(
      "INSERT INTO runs(ts,source,ok,metrics,status_counts,changes,order_count) VALUES(?,?,1,?,?,?,?)"
    ).bind(now, source, JSON.stringify(metrics), JSON.stringify(statusCounts), JSON.stringify(changes), orders.length)
  );
  if (firstRun) stmts.push(env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)").bind(now, "info", "Monitoring shuru – baseline snapshot liya"));
  for (const c of changes)
    stmts.push(env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)").bind(now, c.type, describe(c)));

  // D1 batch limit se bachne ke liye chunks
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));

  // Inventory: naye orders se stock ghatao (idempotent), cancel par units wapas
  const invNewIds = changes.filter((c) => c.type === "new_order").map((c) => c.id);
  if (invNewIds.length) await applyInventoryForNewOrders(env, invNewIds).catch(() => {});
  for (const c of changes) if (c.type === "status" && /cancel/i.test(c.to || "")) await restoreInventory(env, c.id).catch(() => {});

  await setSetting(env, "stale_alerted", "");
  const wasFailing = await getSetting(env, "failing");
  if (wasFailing) {
    await setSetting(env, "failing", "");
    await env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)").bind(now, "info", "Monitoring wapas chalu").run();
  }

  // Rules: mail sirf zaroori cheezon par; baaki sab sirf app notification
  const mailStatus = new RegExp((env.MAIL_STATUSES || "deliver").split(",").map((x) => x.trim()).filter(Boolean).join("|") || "^$", "i");
  const isSaleUp = (c) => c.type === "metric" && /^(this month sales|today's sales)$/i.test(c.label) &&
    typeof c.from === "number" && typeof c.to === "number" && c.to > c.from;
  const mailWorthy = changes.filter((c) => c.type === "new_order" || (c.type === "status" && mailStatus.test(c.to)) || isSaleUp(c));
  const newOnes = changes.filter((c) => c.type === "new_order");
  const time = new Date(now).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true });

  if (firstRun || mailWorthy.length || wasFailing) {
    const delivered = mailWorthy.filter((c) => c.type === "status");
    const sales = mailWorthy.filter(isSaleUp);
    const short = [
      ...newOnes.map((c) => `New order #${c.id}${c.amount != null ? " ₹" + c.amount.toLocaleString("en-IN") : ""}`),
      ...delivered.map((c) => `#${c.id} ${c.to}`),
      ...(!newOnes.length ? sales.map((c) => describe(c, true)) : []),
    ].slice(0, 3).join(", ");
    const subject = firstRun
      ? `[Kirana Club] Monitoring started – ${time}`
      : newOnes.length
      ? `[Kirana Club] 🆕 NEW ORDER: ${short} – ${time}`
      : delivered.length
      ? `[Kirana Club] ✅ ${short} – ${time}`
      : sales.length
      ? `[Kirana Club] 💰 Sale update: ${short} – ${time}`
      : `[Kirana Club] ✅ Monitoring wapas chalu – ${time}`;
    // Mail mein saare changes dikhte hain (context ke liye), trigger sirf zaroori wale
    await sendMail(env, subject, emailHtml({ kind: "report", firstRun, changes, metrics, prevMetrics, statusCounts, env, now }), newOnes.length ? "order" : "change");
  }

  if (changes.length) {
    const n = buildNotice(changes, metrics);
    await pushNotify(env, n.kind, n.title, n.body);
  } else if (!firstRun) {
    // Kuch nahi badla: bina sound ka notification, purane ko replace karta hai
    const today = metrics["Today's Sales"];
    const transit = statusCounts["In Transit"];
    await pushNotify(env, "quiet", `✓ Koi change nahi · ${time}`,
      [today != null ? `Aaj ki sale ${inr(today)}` : "", transit != null ? `In Transit ${transit}` : ""].filter(Boolean).join(" · "));
  }
  return { ok: true, changes: changes.length };
}

// ---------------- dashboard data ----------------
async function loadDashboard(env) {
  const now = Date.now();
  await ensureDetailCol(env).catch(() => {}); // repeat_of/detail column pakka ho — warna SELECT crash → blank screen
  const q = (sql, ...b) => env.DB.prepare(sql).bind(...b);
  const [lastRun, okRuns, events, orders, recentOrders, day, failing, hasToken] = await Promise.all([
    q("SELECT * FROM runs ORDER BY ts DESC LIMIT 1").first(),
    q("SELECT ts,metrics,status_counts FROM runs WHERE ok=1 ORDER BY ts DESC LIMIT 2").all(),
    q("SELECT id,ts,type,title FROM events ORDER BY id DESC LIMIT 150").all(),
    q("SELECT id,status,amount,customer,city,placed_at,payment,first_seen,updated_at,detail,items,repeat_of,prior_rto FROM orders ORDER BY CAST(id AS INTEGER) DESC LIMIT 300").all()
      .catch(async () => { const r = await q("SELECT id,status,amount,customer,city,placed_at,payment,first_seen,updated_at,detail,items FROM orders ORDER BY CAST(id AS INTEGER) DESC LIMIT 300").all(); r.results = (r.results || []).map((o) => ({ ...o, repeat_of: null, prior_rto: null })); return r; }),
    q("SELECT placed_at, first_seen FROM orders ORDER BY first_seen DESC LIMIT 3000").all(),
    q("SELECT ok FROM runs WHERE ts > ?", now - 864e5).all(),
    getSetting(env, "failing"),
    getSetting(env, "KC_STATE"),
  ]);
  await ensureCleanupTable(env);
  const cleanup = (await q("SELECT msg_id,ts,mail_ts,subject FROM cleanup_log WHERE ts > ? ORDER BY ts DESC LIMIT 2000", now - 30 * 864e5).all()).results;
  const lastEvent = d_lastEvent(events.results);
  const [cur, prv] = okRuns.results;
  // Daily average orders — pehle mahine (jab Anagh shuru hua) first-order wale din se; aage har mahine 1st se
  const istN = new Date(now + 5.5 * 3600000);
  const monthStart = Date.UTC(istN.getUTCFullYear(), istN.getUTCMonth(), 1);
  const todayStart = Date.UTC(istN.getUTCFullYear(), istN.getUTCMonth(), istN.getUTCDate());
  const ots = recentOrders.results.map((r) => placedTs(r.placed_at, now)).filter((x) => x != null);
  const firstEver = ots.length ? Math.min(...ots) : monthStart;
  const periodStart = Math.max(monthStart, firstEver);
  const ordersInPeriod = ots.filter((x) => x >= periodStart && x <= todayStart).length;
  const avgDays = Math.max(1, Math.round((todayStart - periodStart) / 864e5) + 1);
  const periodOrders = orders.results.filter((o) => { const x = placedTs(o.placed_at, now); return x != null && x >= periodStart && x <= todayStart; });
  const ownSale = periodOrders.reduce((a, o) => a + (Number(o.amount) || 0), 0);
  // IMPORTANT: average ko unhi "This Month" numbers se nikalo jo cards dikhate hain (Kirana ke apne metrics),
  // warna do alag source ho jate hain aur numbers reconcile nahi karte. Metric na mile to apni orders-table par fallback.
  const curMetrics = cur ? JSON.parse(cur.metrics || "{}") : {};
  const mget = (re) => { for (const [k, v] of Object.entries(curMetrics)) { if (re.test(k)) { const n = Number(v); if (Number.isFinite(n)) return n; } } return null; };
  const mSale = mget(/month.*sale/i);
  const mOrders = mget(/month.*order/i);
  const totalSale = mSale != null ? mSale : ownSale;
  const orderCount = mOrders != null ? mOrders : ordersInPeriod;
  const dailyAvg = { avg: Math.round((orderCount / avgDays) * 10) / 10, orders: orderCount, days: avgDays, since: periodStart, totalSale, avgSale: Math.round(totalSale / avgDays) };
  // ORDER STATS period-wise (order-date = placed_at ke hisaab se): total/delivered/transit/rto count+value
  const dow = istN.getUTCDay(); const weekStart = todayStart - ((dow + 6) % 7) * 864e5; const lastWeekStart = weekStart - 7 * 864e5;
  const yStart = todayStart - 864e5; const lmEnd = new Date(monthStart - 1); const lastMonthStart = Date.UTC(lmEnd.getUTCFullYear(), lmEnd.getUTCMonth(), 1);
  // Kirana jaisa: cancel alag; total/value me cancel NAHI (cancel = sale nahi). returned = rto only.
  const oClass = (s) => { s = String(s || ""); if (/cancel/i.test(s)) return "cancel"; if (/rto|return|reject|undeliver/i.test(s)) return "rto"; if (/deliver/i.test(s)) return "del"; return "tr"; };
  const dayMid = (ms) => { ms = Number(ms); if (!ms || isNaN(ms)) return null; const i = new Date(ms + 5.5 * 3600000); return Date.UTC(i.getUTCFullYear(), i.getUTCMonth(), i.getUTCDate()); };
  const keysFor = (x) => { const k = []; if (x == null) return k; k.push("all"); if (x === todayStart) k.push("today"); if (x === yStart) k.push("yest"); if (x >= weekStart && x <= todayStart) k.push("week"); if (x >= lastWeekStart && x < weekStart) k.push("lweek"); if (x >= monthStart) k.push("month"); if (x >= lastMonthStart && x < monthStart) k.push("lmonth"); return k; };
  const mkP = () => ({ placed: 0, pval: 0, del: 0, dval: 0, rto: 0, rval: 0, cancel: 0, cval: 0 });
  const oStats = { today: mkP(), yest: mkP(), week: mkP(), lweek: mkP(), month: mkP(), lmonth: mkP(), all: mkP() };
  let transitN = 0, transitV = 0; // abhi pipeline me (na deliver, na rto/cancel)
  for (const o of orders.results) {
    const amt = Number(o.amount) || 0, cls = oClass(o.status);
    if (cls === "tr") { transitN++; transitV += amt; }
    // "naye aaye" = order place hone ki date se (cancel alag)
    for (const k of keysFor(orderDayTs(o, now))) {
      if (cls === "cancel") { oStats[k].cancel++; oStats[k].cval += amt; } else { oStats[k].placed++; oStats[k].pval += amt; }
    }
    // Delivered / RTO = asli EVENT ki date se (updated_at = last status change ≈ delivery/RTO ka din)
    if (cls === "del" || cls === "rto") {
      for (const k of keysFor(dayMid(o.updated_at) ?? dayMid(o.first_seen))) {
        if (cls === "del") { oStats[k].del++; oStats[k].dval += amt; } else { oStats[k].rto++; oStats[k].rval += amt; }
      }
    }
  }
  return {
    orderStats: oStats,
    orderTransit: { n: transitN, val: transitV },
    now,
    dailyAvg,
    lastRun,
    latest: cur ? { ts: cur.ts, metrics: JSON.parse(cur.metrics || "{}"), counts: JSON.parse(cur.status_counts || "{}") } : null,
    previous: prv ? { metrics: JSON.parse(prv.metrics || "{}") } : null,
    events: events.results,
    orders: orders.results,
    orderDays: recentOrders.results.map((r) => placedDay(r.placed_at, now) || dayKeyIST(r.first_seen)),
    runs24h: { total: day.results.length, ok: day.results.filter((r) => r.ok).length },
    failing,
    demo: env.DEMO === "1",
    hasToken: !!hasToken,
    cleanup,
    lastEvent,
    pushDevices: (await env.DB.prepare("SELECT COUNT(*) n FROM push_subs").first())?.n || 0,
    fast: JSON.parse((await getSetting(env, "fast_status")) || "null"),
    insights: JSON.parse((await getSetting(env, "insights")) || "null"),
    ratings: JSON.parse((await getSetting(env, "ratings")) || "null"),
    lastCleanup: Number(await getSetting(env, "last_cleanup")) || null,
    errorShotTs: JSON.parse((await getSetting(env, "last_error_shot")) || "null")?.ts || null,
    inventory: await inventoryList(env),
    stockAlert: JSON.parse((await getSetting(env, "stock_alert")) || "null"),
    notifSeenId: Number(await getSetting(env, "notif_seen_id")) || 0,
    suggestions: JSON.parse((await getSetting(env, "home_cards")) || "[]"),
    chatHistory: ((await env.DB.prepare("SELECT role,content FROM chat_log WHERE ts>=? ORDER BY ts ASC").bind(Date.now() - 24 * 3600000).all().catch(() => ({ results: [] }))).results) || [],
    settlement: await computeSettlement(env).catch(() => null),
  };
}

// ================= INVENTORY — apna stock, apne app me (source of truth) =================
async function ensureInventory(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS inventory (product_id TEXT PRIMARY KEY, sku TEXT, name TEXT, units INTEGER DEFAULT 0, min_qty INTEGER DEFAULT 1, threshold INTEGER DEFAULT 5, status TEXT DEFAULT 'in_stock', oos_at INTEGER, auto_oos INTEGER DEFAULT 0, tracking INTEGER DEFAULT 0, per_bundle INTEGER DEFAULT 0, portal_oos INTEGER DEFAULT 0, portal_seen INTEGER DEFAULT 0, updated_at INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS inv_ledger (order_id TEXT, product_id TEXT, qty INTEGER, ts INTEGER, kind TEXT, PRIMARY KEY(order_id, product_id))`),
    // Combo BOM: ek combo ke andar kaunse single products, aur per combo kitne pcs
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS combo_recipe (combo_id TEXT, component_id TEXT, pcs INTEGER DEFAULT 1, PRIMARY KEY(combo_id, component_id))`),
    // Uploaded assets (logo, card artwork). 1 slot = 1 row; INSERT OR REPLACE purana apne aap hata deta hai.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS assets (slot TEXT PRIMARY KEY, mime TEXT, data TEXT, w INTEGER, h INTEGER, bytes INTEGER, updated_at INTEGER)`),
    // Finance: Kirana ke monthly report Excel se EXACT per-order charges (B). Settle hone par bharenge.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS fin_orders (order_id TEXT PRIMARY KEY, closed_date TEXT, settle_status TEXT, settle_date TEXT, payout_id TEXT, payout_date TEXT, final_amt REAL, invoice_val REAL, commission REAL, shipping REAL, cod_fee REAL, late_penalty REAL, early_rebate REAL, gst_fees REAL, rto REAL, refund REAL, unfulfilled REAL, other_adj REAL, weight_charged REAL, zone TEXT, updated_at INTEGER)`),
    // Finance: payout-level (TDS/TCS/cancellation) per week — Kirana payouts API (A) / Excel / manual
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS fin_payouts (week_start TEXT PRIMARY KEY, settlement REAL, tds REAL, tcs REAL, cancel_fee REAL, other REAL, net_paid REAL, pay_date TEXT, utr TEXT, order_count INTEGER, acct TEXT, status TEXT, updated_at INTEGER)`),
  ]);
  for (const col of ["order_count INTEGER", "acct TEXT", "status TEXT", "payout_code TEXT"]) { await env.DB.prepare(`ALTER TABLE fin_payouts ADD COLUMN ${col}`).run().catch(() => {}); }
  for (const col of ["per_bundle INTEGER DEFAULT 0", "portal_oos INTEGER DEFAULT 0", "portal_seen INTEGER DEFAULT 0", "parent_item_id TEXT", "is_combo INTEGER DEFAULT 0"]) {
    await env.DB.prepare(`ALTER TABLE inventory ADD COLUMN ${col}`).run().catch(() => {});
  }
}
// Combo availability derive karo: min over components of floor(component units / pcs-per-combo).
// Return: { avail, tracked, blockers:[{id,name,units,pcs,makes}], needSetup, components:[...] }
async function comboInfo(env, comboId, invMap) {
  const recipe = (await env.DB.prepare("SELECT * FROM combo_recipe WHERE combo_id=?").bind(String(comboId)).all()).results;
  if (!recipe.length) return { avail: 0, empty: true, components: [], blockers: [], needSetup: true };
  const comps = [];
  let avail = Infinity, needSetup = false;
  for (const r of recipe) {
    const c = invMap ? invMap[String(r.component_id)] : await env.DB.prepare("SELECT * FROM inventory WHERE product_id=?").bind(String(r.component_id)).first();
    const pcs = Math.max(1, Number(r.pcs) || 1);
    const tracked = c && Number(c.tracking) === 1;
    const units = c ? Number(c.units) || 0 : 0;
    const makes = tracked ? Math.floor(units / pcs) : null; // untracked = unknown
    if (!c || !tracked) needSetup = true; else avail = Math.min(avail, makes);
    comps.push({ id: String(r.component_id), name: c ? (c.name || c.sku) : r.component_id, pcs, units, tracked: !!tracked, makes, status: c ? c.status : null });
  }
  if (!isFinite(avail)) avail = 0;
  // blocker = wo components jo sabse kam combos bana paate (ya OOS)
  const blockers = comps.filter((x) => x.tracked && x.makes <= avail);
  return { avail, components: comps, blockers, needSetup, empty: false };
}
// Saare combos ka derived units/status recompute karo; auto-sync ON ho to portal OOS/in-stock bhi.
// Sirf un combos ko chhuo jinke component abhi badle (changedIds), warna saare.
async function recomputeCombos(env, changedIds) {
  const combos = (await env.DB.prepare("SELECT * FROM inventory WHERE is_combo=1").all()).results;
  if (!combos.length) return [];
  const allInv = (await env.DB.prepare("SELECT * FROM inventory").all()).results;
  const invMap = {}; for (const r of allInv) invMap[String(r.product_id)] = r;
  const changed = changedIds ? new Set(changedIds.map(String)) : null;
  const transitions = [];
  for (const combo of combos) {
    const info = await comboInfo(env, combo.product_id, invMap);
    if (changed) { // sirf tab recompute jab is combo ka koi component badla ho
      const touches = info.components.some((c) => changed.has(c.id));
      if (!touches) continue;
    }
    if (info.needSetup || info.empty) continue; // adhoora combo — status nahi badalte, UI warning dega
    const before = Number(combo.units) || 0, os = combo.status;
    const after = info.avail;
    const ns = after <= 0 ? "oos" : invStatus(after, combo.threshold);
    await env.DB.prepare("UPDATE inventory SET units=?, status=?, updated_at=? WHERE product_id=?").bind(after, ns, Date.now(), combo.product_id).run();
    if (ns !== os && (ns === "low" || ns === "oos")) transitions.push({ ...combo, before, after, to: ns, _combo: true });
    // auto-sync: combo OOS/in-stock portal par (component ki wajah se)
    if (Number(combo.tracking) === 1 && Number(combo.auto_oos) === 1) {
      const wantOos = after <= 0;
      if (wantOos && Number(combo.portal_oos) !== 1) await updateProductOOS(env, combo.product_id, true).catch(() => {});
      else if (!wantOos && Number(combo.portal_oos) === 1) await updateProductOOS(env, combo.product_id, false).catch(() => {});
    }
  }
  return transitions;
}
// Portal par product ko OOS (true) ya in-stock (false) mark karo — captured endpoint
async function updateProductOOS(env, productID, isOos) {
  const email = (await getSetting(env, "seller_email")) || env.SELLER_EMAIL || "anaghmasala@gmail.com";
  const j = await gwPost(env, "/dlg/auth/v1/b2b/update_product_details", {
    updated_by: email, request_source: "B2B_EXTERNAL",
    data: { seller: env.SELLER_ID || "anagh", productID: Number(productID), updates: [{ key: "is_oos", value: !!isOos }], warehouse_id: Number(env.WAREHOUSE_ID) || 1534 },
  });
  // Portal ka apna response hi authoritative: {"status":"OK","data":{"message":"Product details updated successfully"}}
  // (Alag se dubara padhna false-negative deta tha — warehouse view me propagation delay hota hai.)
  const msg = (j && (j.data?.message || j.status)) || "";
  const ok = !!j && (String(j.status).toUpperCase() === "OK" || /updated|success/i.test(msg)) && !/error|fail/i.test(String(j.status || ""));
  const nm = (await env.DB.prepare("SELECT name,sku FROM inventory WHERE product_id=?").bind(String(productID)).first());
  const label = (nm && (nm.name || nm.sku)) || String(productID);
  await env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)")
    .bind(Date.now(), ok ? "info" : "error", `${ok ? "✅ Portal updated" : "❌ Portal update fail"}: ${label} → ${isOos ? "OUT OF STOCK" : "IN STOCK"}`).run();
  if (ok) await env.DB.prepare("UPDATE inventory SET portal_oos=?, portal_seen=1 WHERE product_id=?").bind(isOos ? 1 : 0, String(productID)).run();
  return { ok };
}
// Two-way sync: portal ka is_oos padho, app me reflect karo, manual change + mismatch detect karo
async function syncPortalStatus(env) {
  await ensureInventory(env);
  // seller app ki suggestions bhi refresh karo (read-only dikhane ke liye)
  const cards = await fetchHomeCards(env).catch(() => null);
  if (cards) await setSetting(env, "home_cards", JSON.stringify(cards));
  // catalog reconcile: portal status + min-qty sync, SKU-change par merge, duplicate/delisted clean, change notifications
  await reconcileCatalog(env).catch(() => {});
}
function invStatus(units, threshold) {
  if (units <= 0) return "oos";
  if (units <= (Number(threshold) || 0)) return "low";
  return "in_stock";
}
// order ke line items: [{product_id, name, qty}]
async function fetchOrderLines(env, id) {
  const cookie = (await getSetting(env, "GW_COOKIE")) || cookieHeaderFromState(await getSetting(env, "KC_STATE"));
  if (!cookie) return [];
  const base = env.GW_BASE || "https://gateway.kirana.club";
  const res = await fetch(base + "/dlg/auth/v1/b2b/orders", {
    method: "POST", headers: { ...GW_HEADERS, cookie },
    body: JSON.stringify({ data: { order_id: String(id), warehouse: [] }, request_source: "B2B_EXTERNAL" }),
  }).catch(() => null);
  if (!res) return [];
  const j = await res.json().catch(() => null);
  const d = j && (Array.isArray(j.data) ? j.data[0] : j.data);
  const od = (d && d.order_details) || {};
  const cart = Array.isArray(od.cart) ? od.cart : [];
  const nameById = {};
  for (const c of cart) if (c && c.product_id != null) nameById[String(c.product_id)] = c.name;
  const pp = (od.bill_breakup && od.bill_breakup.products_pricing) || [];
  const lines = [];
  if (Array.isArray(pp) && pp.length) {
    for (const p of pp) {
      if (!p || p.id == null) continue;
      // asli pcs = pack_size × quantity (packet count × packets-per-order)
      const pcs = (Number(p.pack_size) || 1) * (Number(p.quantity) || 1);
      lines.push({ product_id: String(p.id), name: nameById[String(p.id)] || p.key || p.product_name || "", qty: pcs });
    }
  } else {
    for (const c of cart) if (c && c.product_id != null) lines.push({ product_id: String(c.product_id), name: c.name || "", qty: Number(c.quantity) || 1 });
  }
  // charged weight — order detail me jahaan bhi ho (path/array kuch bhi) deep-search; charged sabse pehle (shipping isi pe lagti hai)
  lines.weight = deepWeight(d, /^charged[_ ]?(weight|wt)$/i) ?? deepWeight(d, /chargeable[_ ]?(weight|wt)$/i)
    ?? deepWeight(d, /^(applied|billable)[_ ]?(weight|wt)$/i) ?? deepWeight(d, /^dead[_ ]?(weight|wt)$/i)
    ?? deepWeight(d, /volumetric/i) ?? deepWeight(d, /(^|_)weight$/i) ?? null;
  return lines;
}
// order-detail me kisi bhi depth/array me pehla matching numeric weight (kg) — "3.0 kg" string bhi parse
function parseKg(v) { if (v == null) return null; const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[^0-9.]/g, "")); return isFinite(n) && n > 0 && n < 200 ? n : null; }
function deepWeight(obj, keyRe, depth) {
  depth = depth || 0; if (!obj || typeof obj !== "object" || depth > 9) return null;
  if (Array.isArray(obj)) { for (const it of obj) { const r = deepWeight(it, keyRe, depth + 1); if (r != null) return r; } return null; }
  for (const k in obj) { if (keyRe.test(k)) { const n = parseKg(obj[k]); if (n != null) return n; } }
  for (const k in obj) { const v = obj[k]; if (v && typeof v === "object") { const r = deepWeight(v, keyRe, depth + 1); if (r != null) return r; } }
  return null;
}
// Har order ke products (items) enrich karo — bot "kis order me kya" bata sake
async function enrichOrderItems(env, limit) {
  await ensureDetailCol(env);
  const rows = (await env.DB.prepare("SELECT id FROM orders WHERE items IS NULL OR items='' OR weight IS NULL ORDER BY CAST(id AS INTEGER) DESC LIMIT ?").bind(limit || 8).all()).results;
  for (const o of rows) {
    const lines = await fetchOrderLines(env, o.id).catch(() => []);
    const s = lines.length ? lines.map((l) => `${l.name || "?"} ×${l.qty}`).join("; ") : "-";
    const w = (lines && lines.weight && lines.weight > 0) ? lines.weight : null;
    await env.DB.prepare("UPDATE orders SET items=?, weight=COALESCE(?, weight) WHERE id=?").bind(s, w, String(o.id)).run();
  }
  return rows.length;
}
// Naye orders aane par: product discover + (agar tracked ho to) stock ghatao
async function applyInventoryForNewOrders(env, ids) {
  if (!ids || !ids.length) return [];
  await ensureInventory(env);
  const already = new Set((await env.DB.prepare("SELECT DISTINCT order_id FROM inv_ledger").all()).results.map((r) => String(r.order_id)));
  const now = Date.now();
  const transitions = [];
  const changedComponents = new Set();
  for (const id of ids) {
    if (already.has(String(id))) continue;
    const lines = await fetchOrderLines(env, id).catch(() => []);
    // need map: ek order me har component ka total consume (combo = components me expand)
    const need = {};
    for (const ln of lines) {
      let inv = await env.DB.prepare("SELECT * FROM inventory WHERE product_id=?").bind(ln.product_id).first();
      if (!inv) {
        // naya product discover — bina tracking ke (user pehle units set karega), koi false OOS nahi
        await env.DB.prepare("INSERT OR IGNORE INTO inventory(product_id,sku,name,units,min_qty,threshold,status,tracking,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
          .bind(ln.product_id, ln.product_id, ln.name || "", 0, 1, 5, "in_stock", 0, now).run();
        continue;
      }
      if (inv.name !== ln.name && ln.name)
        await env.DB.prepare("UPDATE inventory SET name=? WHERE product_id=?").bind(ln.name, ln.product_id).run();
      if (Number(inv.is_combo) === 1) {
        // COMBO order: components me expand — har component = pcs-per-combo × combo qty
        const recipe = (await env.DB.prepare("SELECT * FROM combo_recipe WHERE combo_id=?").bind(ln.product_id).all()).results;
        for (const r of recipe) {
          const comp = await env.DB.prepare("SELECT tracking FROM inventory WHERE product_id=?").bind(String(r.component_id)).first();
          if (!comp || Number(comp.tracking) !== 1) continue; // untracked component ghatao mat
          need[String(r.component_id)] = (need[String(r.component_id)] || 0) + Math.max(1, Number(r.pcs) || 1) * (Number(ln.qty) || 1);
        }
      } else {
        if (!inv.tracking) continue; // jab tak user units set na kare, ghatao mat
        need[ln.product_id] = (need[ln.product_id] || 0) + (Number(ln.qty) || 0);
      }
    }
    // ab har component par ek baar decrement (combo + single dono isi pool se)
    for (const [pid, qty] of Object.entries(need)) {
      const inv = await env.DB.prepare("SELECT * FROM inventory WHERE product_id=?").bind(pid).first();
      if (!inv || !inv.tracking) continue;
      const before = Number(inv.units) || 0, after = before - qty;
      const os = invStatus(before, inv.threshold), ns = invStatus(after, inv.threshold);
      await env.DB.prepare("UPDATE inventory SET units=?, status=?, updated_at=? WHERE product_id=?").bind(after, ns, now, pid).run();
      await env.DB.prepare("INSERT OR IGNORE INTO inv_ledger(order_id,product_id,qty,ts,kind) VALUES(?,?,?,?,'consume')").bind(String(id), pid, qty, now).run();
      changedComponents.add(pid);
      if (ns !== os && (ns === "low" || ns === "oos")) transitions.push({ ...inv, before, after, to: ns });
    }
  }
  // component badle → un combos ko recompute jinme ye hain (derived stock + portal auto-sync)
  const comboTrans = await recomputeCombos(env, [...changedComponents]);
  const all = transitions.concat(comboTrans);
  if (all.length) await alertInventory(env, all);
  return all;
}
// Cancel hone par units wapas (maal dispatch nahi hua)
async function restoreInventory(env, id) {
  await ensureInventory(env);
  const rows = (await env.DB.prepare("SELECT product_id,qty FROM inv_ledger WHERE order_id=? AND kind='consume'").bind(String(id)).all()).results;
  const restored = [];
  for (const r of rows) {
    await env.DB.prepare("UPDATE inventory SET units=units+?, updated_at=? WHERE product_id=?").bind(Number(r.qty) || 0, Date.now(), r.product_id).run();
    await env.DB.prepare("UPDATE inv_ledger SET kind='restored' WHERE order_id=? AND product_id=?").bind(String(id), r.product_id).run();
    const inv = await env.DB.prepare("SELECT units,threshold FROM inventory WHERE product_id=?").bind(r.product_id).first();
    if (inv) await env.DB.prepare("UPDATE inventory SET status=? WHERE product_id=?").bind(invStatus(inv.units, inv.threshold), r.product_id).run();
    restored.push(r.product_id);
  }
  if (restored.length) await recomputeCombos(env, restored); // combo stock bhi wapas
}
// Scheduled OOS (user ne time set kiya) + threshold cross — cron me check
async function checkScheduledOOS(env) {
  await ensureInventory(env);
  const now = Date.now();
  const due = (await env.DB.prepare("SELECT * FROM inventory WHERE oos_at IS NOT NULL AND oos_at>0 AND oos_at<=? AND status!='oos'").bind(now).all()).results;
  const trans = [];
  for (const inv of due) {
    await env.DB.prepare("UPDATE inventory SET units=0, status='oos', oos_at=NULL, updated_at=? WHERE product_id=?").bind(now, inv.product_id).run();
    trans.push({ ...inv, before: inv.units, after: 0, to: "oos" });
    // scheduled OOS = explicit intent, portal par hamesha mark karo
    await updateProductOOS(env, inv.product_id, true).catch(() => {});
  }
  if (due.length) await recomputeCombos(env, due.map((x) => x.product_id)).catch(() => {});
  if (trans.length) await alertInventory(env, trans);
}
// Alert: mail + push + in-app banner + event; aur gated portal auto-OOS
async function alertInventory(env, transitions) {
  if (!transitions || !transitions.length) return;
  const now = Date.now();
  const oos = transitions.filter((t) => t.to === "oos");
  const low = transitions.filter((t) => t.to === "low");
  await env.DB.batch(transitions.map((t) => env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)")
    .bind(now, "error", `${t.to === "oos" ? "⛔ OUT OF STOCK" : "⚠️ Low stock"}: ${t.name || t.sku || t.product_id} (${t.after} bache)`)));
  // Phone push: dono ke liye turant (crossing pe hi aata hai, har order pe nahi)
  const pTitle = oos.length
    ? `⛔ ${oos.length > 1 ? oos.length + " products" : (oos[0].name || oos[0].sku)} OUT OF STOCK`
    : `⚠️ Low stock: ${low.length > 1 ? low.length + " products" : (low[0].name || low[0].sku)}`;
  await pushNotify(env, "alert", pTitle, transitions.slice(0, 6).map((t) => `${t.to === "oos" ? "⛔" : "⚠️"} ${t.name || t.sku}: ${t.after}`).join("\n"));
  // Mail: OOS turant; Low ko digest (din me 2-3 baar) pe chhodo
  if (oos.length) {
    const body = oos.map((t) => `⛔ ${t.name || t.sku}: ${t.after} bache`).join("\n");
    await sendMail(env, `[Anagh Stock] ${pTitle}`, emailHtml({ kind: "error", code: "OOS", message: body, env, now }), "alert");
  }
  await setSetting(env, "stock_alert", JSON.stringify({ ts: now, oos: oos.map((t) => t.name || t.sku), low: low.map((t) => t.name || t.sku) }));
  // Auto-sync ON ho to portal par bhi OOS mark karo (glitch-guard: ye sirf real order-decrement se aata hai)
  // _combo transitions ka portal sync recomputeCombos pehle hi kar chuka — yahan skip
  for (const t of oos) if (t.auto_oos && !t._combo) await updateProductOOS(env, t.product_id, true).catch(() => {});
}
// Low-stock DIGEST — din me 2-3 baar (10/15/20 IST), har order pe nahi
async function maybeSendLowDigest(env) {
  await ensureInventory(env);
  const istH = Number(new Date(Date.now() + 5.5 * 3600000).getUTCHours());
  const windows = [10, 15, 20];
  if (!windows.includes(istH)) return;
  const dayKey = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10) + "-" + istH;
  if ((await getSetting(env, "low_digest_sent")) === dayKey) return;
  const low = (await env.DB.prepare("SELECT * FROM inventory WHERE tracking=1 AND status IN('low','oos') ORDER BY status,name").all()).results;
  await setSetting(env, "low_digest_sent", dayKey);
  if (!low.length) return;
  const body = low.map((r) => `${r.status === "oos" ? "⛔" : "⚠️"} ${r.name || r.sku}: ${r.units} bache (alert <= ${r.threshold})`).join("\n");
  await sendMail(env, `[Anagh Stock] Stock digest — ${low.length} product dhyaan maangte hain`, emailHtml({ kind: "error", code: "DIGEST", message: body, env, now: Date.now() }), "alert");
}
// Portal par OOS mark (gated: endpoint capture hone tak sirf event; capture ke baad real)
async function markOOSOnPortal(env, product) {
  return updateProductOOS(env, product.product_id, true);
}
// Seller app ke "What to do next" / Grow suggestions — home API ke cards[]
async function fetchHomeCards(env) {
  const cookie = (await getSetting(env, "GW_COOKIE")) || cookieHeaderFromState(await getSetting(env, "KC_STATE"));
  if (!cookie) return [];
  const base = env.GW_BASE || "https://gateway.kirana.club";
  const res = await fetch(base + "/dlg/auth/v1/b2b/home", { method: "GET", headers: { ...GW_HEADERS, cookie } }).catch(() => null);
  if (!res) return [];
  const j = await res.json().catch(() => null);
  const cards = j?.data?.tips?.cards || j?.data?.cards;
  return Array.isArray(cards) ? cards : [];
}
// Seller ne portal par jo set kiya (pack_size = min order qty, mrp, rate) — edit/list se
async function fetchEditMeta(env, ids) {
  if (!ids || !ids.length) return {};
  const j = await gwPost(env, "/dlg/auth/v1/b2b/seller-products/edit/list", { data: { product_ids: ids.map(Number) } });
  const edits = j?.data?.edits;
  const groups = {};
  if (Array.isArray(edits)) for (const e of edits) {
    if (!e || e.product_id == null || !e.meta || e.meta.pack_size == null) continue;
    (groups[String(e.product_id)] ||= []).push(e);
  }
  const ts = (e) => Number(e.updated_at || e.modified_at || e.created_at || e.updated_on || e.id || 0);
  const map = {};
  for (const pid in groups) {
    const arr = groups[pid];
    const approved = arr.filter((e) => /approv/i.test(e.status || ""));
    const pool = approved.length ? approved : arr;
    pool.sort((a, b) => ts(b) - ts(a)); // latest edit = current MOQ
    const m = pool[0].meta;
    map[pid] = { pack_size: Number(m.pack_size) || 1, mrp: Number(m.mrp_number) || null, rate: Number(m.wholesale_rate) || null, grammage: m.grammage, unit: m.grammage_unit };
  }
  return map;
}
// Poora catalog ek call me (seed ke liye best) — get_products
async function fetchCatalog(env) {
  const wid = Number(env.WAREHOUSE_ID) || 1534;
  let j = await gwPost(env, "/dlg/auth/v1/b2b/get_products", { source: "B2B_EXTERNAL", data: { filters: { sellers: [], show_merged: true }, warehouse_id: wid } });
  let prods = j?.data?.products;
  if (!Array.isArray(prods) || !prods.length) {
    // warehouse_id ke bina dubara try
    j = await gwPost(env, "/dlg/auth/v1/b2b/get_products", { source: "B2B_EXTERNAL", data: { filters: { sellers: [], show_merged: true } } });
    prods = j?.data?.products;
  }
  if (!Array.isArray(prods)) return [];
  return prods.filter((p) => p && p.id != null).map((p) => {
    const m = p.meta || {};
    return {
      product_id: String(p.id), sku: p.sku_code || "", name: p.name || p.name_label || "", is_oos: !!p.is_oos,
      parent: p.parent_item_id != null ? String(p.parent_item_id) : (p.item_id != null ? String(p.item_id) : ""),
      // MOQ (min order, pcs) = pack_size × case_size — seedha catalog se (authoritative)
      pack: (Number(m.pack_size) || 1) * (Number(m.case_size) || 1),
      mrp: Number(m.mrp_number) || null,
    };
  });
}
// Product identity ke liye normalized naam (size tak) — SKU badalne par bhi same rahe
// Catalog reconcile: SKU change par purana row MODIFY ho (settings carry), duplicate hate, delisted discontinue ho
async function reconcileCatalog(env) {
  await ensureInventory(env);
  const cat = await fetchCatalog(env).catch(() => []);
  if (!cat.length) return { merged: 0, added: 0, removed: 0 };
  const rows = (await env.DB.prepare("SELECT * FROM inventory").all()).results;
  const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
  // rows ko naam-key AUR parent-key dono se index karo (purane rows me parent nahi hai)
  const byName = {}, byParent = {};
  for (const r of rows) { (byName[norm(r.name)] ||= []).push(r); if (r.parent_item_id) (byParent[String(r.parent_item_id)] ||= []).push(r); }
  const used = new Set();
  const notes = [], declareNeed = [];
  let merged = 0, added = 0, removed = 0;
  for (const c of cat) {
    const po = c.is_oos ? 1 : 0;
    const moq = c.pack || null; // MOQ seedha catalog se — hamesha overwrite
    // match: pehle parent, phir naam; already-used rows chhodo
    let group = ((c.parent && byParent[c.parent]) || byName[norm(c.name)] || []).filter((r) => !used.has(r.product_id));
    if (!group.length) {
      await env.DB.prepare("INSERT OR IGNORE INTO inventory(product_id,sku,name,parent_item_id,units,min_qty,threshold,status,tracking,portal_oos,portal_seen,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(c.product_id, c.sku, c.name, c.parent || null, 0, moq || 1, 5, "in_stock", 0, po, 1, Date.now()).run();
      added++;
      continue;
    }
    group.sort((a, b) => (Number(b.tracking) - Number(a.tracking)) || (Number(b.units) - Number(a.units)) || (Number(b.per_bundle) - Number(a.per_bundle)));
    const keep = group[0];
    group.forEach((g) => used.add(g.product_id));
    for (const g of group) if (g.product_id !== keep.product_id) { await env.DB.prepare("DELETE FROM inventory WHERE product_id=?").bind(g.product_id).run(); removed++; }
    // agar product configured hai (units/bundle/auto-sync/custom threshold) to tracking on rakho/wapas karo
    const configured = Number(keep.units) > 0 || Number(keep.per_bundle) > 0 || Number(keep.auto_oos) === 1 || (Number(keep.threshold) || 5) !== 5;
    const trk = (Number(keep.tracking) === 1 || configured) ? 1 : 0;
    const newStatus = trk ? invStatus(keep.units, keep.threshold) : "in_stock";
    if (String(keep.product_id) !== String(c.product_id)) {
      await env.DB.prepare("DELETE FROM inventory WHERE product_id=?").bind(c.product_id).run(); // target free karo (dup)
      await env.DB.prepare("UPDATE inventory SET product_id=?, sku=?, name=?, parent_item_id=?, min_qty=COALESCE(?,min_qty), portal_oos=?, portal_seen=1, tracking=?, status=?, updated_at=? WHERE product_id=?")
        .bind(c.product_id, c.sku, c.name, c.parent || null, moq, po, trk, newStatus, Date.now(), keep.product_id).run();
      merged++;
    } else {
      if (keep.portal_seen && Number(keep.portal_oos) !== po) {
        notes.push(`Portal: ${keep.name || c.name} ab ${po ? "OUT OF STOCK" : "IN STOCK"}`);
        if (!po && (!trk || Number(keep.units) <= 0)) declareNeed.push(keep.name || c.name);
      }
      await env.DB.prepare("UPDATE inventory SET sku=?, name=?, parent_item_id=?, min_qty=COALESCE(?,min_qty), portal_oos=?, portal_seen=1, tracking=?, status=?, updated_at=? WHERE product_id=?")
        .bind(c.sku, c.name, c.parent || null, moq, po, trk, newStatus, Date.now(), c.product_id).run();
    }
  }
  // jo rows kisi live product se match nahi hue (sach me delist) → discontinued
  for (const r of rows) if (!used.has(r.product_id)) { await env.DB.prepare("UPDATE inventory SET status='discontinued', tracking=0, updated_at=? WHERE product_id=?").bind(Date.now(), r.product_id).run(); removed++; }
  // portal-change notifications
  if (notes.length) await env.DB.batch(notes.map((t) => env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)").bind(Date.now(), "info", t)));
  if (declareNeed.length) {
    const body = declareNeed.map((n) => `• ${n}`).join("\n");
    await env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)").bind(Date.now(), "error", `⚠️ Portal IN STOCK par app me stock declare nahi: ${declareNeed.length}`).run();
    await pushNotify(env, "alert", `⚠️ Stock declare karo (${declareNeed.length})`, body).catch(() => {});
    await sendMail(env, `[Anagh Stock] Portal in-stock par app me declare nahi (${declareNeed.length})`, emailHtml({ kind: "error", code: "DECLARE", message: body, env, now: Date.now() }), "alert").catch(() => {});
  }
  return { merged, added, removed };
}

// Stock page ke liye low+oos count
async function inventoryList(env) {
  await ensureInventory(env);
  const rows = (await env.DB.prepare("SELECT * FROM inventory ORDER BY CASE status WHEN 'oos' THEN 0 WHEN 'low' THEN 1 WHEN 'discontinued' THEN 3 ELSE 2 END, tracking DESC, name").all()).results;
  const alerts = rows.filter((r) => r.tracking && r.status !== "discontinued" && (r.status === "oos" || r.status === "low")).length;
  // combo data: har combo ka derived info; aur har component ko batao wo kaunse combos me hai
  const invMap = {}; for (const r of rows) invMap[String(r.product_id)] = r;
  const recipes = (await env.DB.prepare("SELECT * FROM combo_recipe").all()).results;
  const byCombo = {}, inCombos = {};
  for (const r of recipes) {
    (byCombo[String(r.combo_id)] = byCombo[String(r.combo_id)] || []).push(r);
    (inCombos[String(r.component_id)] = inCombos[String(r.component_id)] || []).push(String(r.combo_id));
  }
  for (const row of rows) {
    if (Number(row.is_combo) === 1) row._combo = await comboInfo(env, row.product_id, invMap);
    const inc = inCombos[String(row.product_id)];
    if (inc) row._inCombos = inc.map((cid) => (invMap[cid] && (invMap[cid].name || invMap[cid].sku)) || cid);
  }
  return { rows, alerts };
}

const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const dayKeyIST = (ts) => new Date(ts).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
// "Nov 14 at 2:12pm" -> "2026-11-14"
function placedDay(s, now) {
  const m = /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})/.exec(s || "");
  if (!m || !(m[1].toLowerCase() in MON)) return null;
  let y = Number(dayKeyIST(now).slice(0, 4));
  const mo = MON[m[1].toLowerCase()], d = Number(m[2]);
  if (Date.UTC(y, mo, d) > now + 2 * 864e5) y -= 1;
  return `${y}-${String(mo + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// ---------------- GitHub collector trigger + watchdog ----------------
// ---------------- Fast lane: seedhe gateway API se real-time new orders ----------------
const GW_ORDERS = "/dlg/auth/v1/b2b/get_orders";

// State ke access-token ka exp (sabse jaldi expire hone wala JWT = access token).
// Anti-clobber me purane vs naye state ki freshness compare karne ke liye.
function accessExpFromState(stateStr) {
  if (!stateStr) return null;
  const jwtExp = (val) => { try { const pr = String(val).split("."); if (pr.length !== 3) return null; let b = pr[1].replace(/-/g, "+").replace(/_/g, "/"); while (b.length % 4) b += "="; const pl = JSON.parse(atob(b)); return pl && pl.exp ? pl.exp : null; } catch (_) { return null; } };
  let values = [];
  const s = String(stateStr).trim();
  if (s.startsWith("{")) {
    try { const st = JSON.parse(s); if (Array.isArray(st.cookies)) values = st.cookies.filter((c) => (c.domain || "").includes("kirana.club")).map((c) => c.value); } catch (_) {}
  } else {
    values = s.replace(/^cookie:\s*/i, "").split(/;\s*/).map((kv) => kv.slice(kv.indexOf("=") + 1));
  }
  const exps = values.map(jwtExp).filter((e) => e != null);
  return exps.length ? Math.min(...exps) : null;
}
function cookieHeaderFromState(stateStr) {
  if (!stateStr) return null;
  stateStr = stateStr.trim();
  if (stateStr.startsWith("{")) {
    try {
      const st = JSON.parse(stateStr);
      if (Array.isArray(st.cookies))
        return st.cookies
          .filter((c) => (c.domain || "").includes("kirana.club"))
          .map((c) => `${c.name}=${c.value}`)
          .join("; ");
    } catch (_) {}
    return null;
  }
  return stateStr.replace(/^cookie:\s*/i, "").trim();
}

let detailColReady = false;
async function ensureDetailCol(env) {
  if (detailColReady) return;
  try { await env.DB.prepare("ALTER TABLE orders ADD COLUMN detail TEXT").run(); } catch (_) {}
  try { await env.DB.prepare("ALTER TABLE orders ADD COLUMN repeat_of TEXT").run(); } catch (_) {}
  try { await env.DB.prepare("ALTER TABLE orders ADD COLUMN prior_rto TEXT").run(); } catch (_) {}
  try { await env.DB.prepare("ALTER TABLE orders ADD COLUMN weight REAL").run(); } catch (_) {}
  detailColReady = true;
}

function detailOf(o) {
  const addr = [o.address_line1, o.address_line2].filter(Boolean).join(", ") || o.address_line || "";
  return {
    customer: o.address_name || "",
    store: o.store_name || "",
    address: addr,
    area: [o.neighbourhood, o.village, o.landmark].filter(Boolean).join(", "),
    city: o.address_city || "",
    state: o.state || "",
    pincode: o.postal_code || "",
    district: (o.user && o.user.district) || "",
    amount: num(o.total),
    paid: num(o.paid_amount),
    payment: o.payment_mode === "COD" ? "COD" : o.advance_taken ? "Partially Paid" : o.payment_mode || "",
    processing: o.processing_status || "",
    note: o.note || "",
    courier: o.updated_by || "",
    date: o.order_date || "",
    weight: num(o.charged_weight) ?? num(o.chargeable_weight) ?? num(o.applied_weight) ?? num(o.billable_weight) ?? num(o.package_weight) ?? num(o.total_weight) ?? num(o.weight) ?? null,
    zone: o.zone || o.delivery_zone || o.shipping_zone || null,
  };
}

async function fetchOrderExtra(env, id) {
  const cookie = (await getSetting(env, "GW_COOKIE")) || cookieHeaderFromState(await getSetting(env, "KC_STATE"));
  if (!cookie) return null;
  const base = env.GW_BASE || "https://gateway.kirana.club";
  const res = await fetch(base + "/dlg/auth/v1/b2b/orders", {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/plain, */*",
      origin: "https://supplier.kirana.club", referer: "https://supplier.kirana.club/",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      cookie,
    },
    body: JSON.stringify({ data: { order_id: String(id), warehouse: [] }, request_source: "B2B_EXTERNAL" }),
  });
  const j = await res.json().catch(() => null);
  const d = j && (Array.isArray(j.data) ? j.data[0] : j.data);
  if (!d) return null;
  const od = d.order_details || {};
  const cart = Array.isArray(od.cart) ? od.cart : [];
  const nameById = {};
  for (const c of cart) if (c && c.product_id != null) nameById[String(c.product_id)] = c.name; // English naam
  const pp = od.bill_breakup && od.bill_breakup.products_pricing;
  const products = Array.isArray(pp)
    ? pp.filter((p) => p && (p.product_name || p.key)).map((p) => {
        const pcs = (Number(p.pack_size) || 1) * (Number(p.quantity) || 1);
        const en = nameById[String(p.id)];
        const base = en || p.product_name || p.key || "";
        const unit = num(p.offered_value);
        const total = num(p.total_value) ?? num(p.value);
        return { name: base, pcs, unit, total, price: total };
      })
    : [];
  // summary lines (delivery, discount, total) — English names
  const tp = od.bill_breakup && od.bill_breakup.total_pricing;
  const summary = Array.isArray(tp)
    ? tp.filter((r) => r && !r.is_internal).map((r) => ({ label: r.name || r.key || "", value: typeof r.value === "string" ? r.value.replace(/[̀-̶ͯ]/g, "") : r.value, num: num(r.total_value) }))
    : [];
  // charged/billable weight dhundho (field naam pakka nahi — kai jagah try) — pending shipping estimate ke liye
  const wsrc = [d, od, d.shipment, d.awb_details, d.package, od.package_details, od.shipment].filter(Boolean);
  let weight = null;
  for (const s of wsrc) { for (const k of ["charged_weight", "chargeable_weight", "applied_weight", "billable_weight", "charged_wt", "weight"]) { const v = num(s[k]); if (v && v > 0) { weight = v; break; } } if (weight) break; }
  const zone = d.zone || d.delivery_zone || (d.shipment && d.shipment.zone) || null;
  return { items: d.total_items, amountStr: d.total_amount_string, invoice: d.delivery_invoice, label: d.printing_label, tracking: d.tracking_link, note: d.note, products, summary, grandTotal: d.total_amount_string, weight, zone };
}

function niceStatus(s) {
  if (!s) return "Unknown";
  const map = {
    IN_TRANSIT: "In Transit", DELIVERED: "Delivered", CANCELLED: "Cancelled",
    SHIPMENT_CREATED: "Shipment Created", CONFIRMED: "Confirmed", NDR: "NDR",
    RTO_DELIVERED: "RTO Delivered", RTO_IN_TRANSIT: "RTO In Transit", RTO_OTHERS: "RTO",
    RETURNED: "Returned", OUT_FOR_DELIVERY: "Out For Delivery",
  };
  return map[s] || s.split("_").map((w) => w[0] + w.slice(1).toLowerCase()).join(" ");
}

function mergeSetCookies(header, setCookieArr) {
  const map = new Map();
  (header || "").split(";").forEach((p) => {
    const i = p.indexOf("="); if (i < 1) return;
    map.set(p.slice(0, i).trim(), p.slice(i + 1).trim());
  });
  for (const sc of setCookieArr || []) {
    const first = (sc || "").split(";")[0];
    const i = first.indexOf("="); if (i < 1) continue;
    const name = first.slice(0, i).trim(), val = first.slice(i + 1).trim();
    if (!val || val.toLowerCase() === "deleted") { map.delete(name); continue; }
    map.set(name, val);
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function directNewOrderPoll(env) {
  const now = Date.now();
  // GW_COOKIE: continuously-refreshed gateway cookie; har browser refresh par reset hoti hai
  let cookie = await getSetting(env, "GW_COOKIE");
  if (!cookie) cookie = cookieHeaderFromState(await getSetting(env, "KC_STATE"));
  if (!cookie) return { ok: false, reason: "no-cookie" };
  const cookieNames = cookie.split(";").map((c) => c.split("=")[0].trim()).filter(Boolean);
  const base = env.GW_BASE || "https://gateway.kirana.club";
  let res, text;
  try {
    res = await fetch(base + GW_ORDERS, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/plain, */*",
        origin: "https://supplier.kirana.club",
        referer: "https://supplier.kirana.club/",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        cookie,
      },
      body: JSON.stringify({
        status: [], limit: 50, offset: 0, from: now - 3 * 864e5, to: now + 6e5,
        user_id: "", order_amount: { min: 0, max: 10000000 }, courier: [], source: ["KC"], warehouse: [],
      }),
    });
    text = await res.text();
  } catch (e) {
    await setSetting(env, "fast_status", JSON.stringify({ ts: now, ok: false, err: "fetch-fail" }));
    return { ok: false, reason: "fetch-fail" };
  }
  // Rotated cookie capture — token ko continuously taaza rakhta hai
  const setC = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : [];
  let j = null;
  try { j = JSON.parse(text); } catch (_) {}
  if (res.status !== 200 || !j || j.status !== "OK" || !j.data) {
    // Server se block / login expire — chup-chaap, browser lane cover karega
    const snippet = String(text || "").replace(/eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/g, "<jwt>").slice(0, 250);
    await setSetting(env, "fast_status", JSON.stringify({ ts: now, ok: false, status: res.status, body: snippet }));
    return { ok: false, reason: "bad-response", status: res.status, body: snippet, cookieCount: cookieNames.length, cookieNames: cookieNames.slice(0, 25) };
  }
  // kaam karne wali cookie persist karo + rotation merge karo (continuously fresh)
  if (setC.length) cookie = mergeSetCookies(cookie, setC);
  await setSetting(env, "GW_COOKIE", cookie);
  await setSetting(env, "fast_status", JSON.stringify({ ts: now, ok: true }));
  // insights/ratings bhi taaza rakho (har ~25 min) — cookie yahan valid hai
  const insTs = JSON.parse((await getSetting(env, "insights")) || "null")?.ts || 0;
  if (now - insTs > 25 * 60000) { await fetchInsights(env).catch(() => {}); await fetchRatings(env).catch(() => {}); }
  const orders = j.data.data || [];
  await ensureDetailCol(env);
  const existing = new Set((await env.DB.prepare("SELECT id FROM orders").all()).results.map((r) => r.id));
  if (existing.size === 0) { await sweepOrdersWide(env).catch(() => {}); return { ok: true, seeded: 1 }; } // pehli baar: wide sweep se poora backfill (silent)

  // upsert: detail+amount refresh sabka, status change existing ka, naye insert — ek hi jagah
  const { newOrders, statusChanges } = await upsertOrders(env, orders, now);
  // recent-window status change (eg transit→delivered) par push + mail
  await notifyStatusChanges(env, statusChanges, now).catch(() => {});
  // naya order YA status change (eg transit→RTO) par repeat turant recompute — RTO hone par repeat flag hat jaaye
  if (newOrders.length || statusChanges.length) await computeRepeats(env).catch(() => {});
  if (!newOrders.length) return { ok: true, new: 0, status: statusChanges.length };

  const items = newOrders;
  // Notification + mail (new order = dono, aapke rule ke hisaab se)
  const title = items.length === 1
    ? `🆕 New order #${items[0].id} · ${inr(items[0].amount)}`
    : `🆕 ${items.length} naye orders · ${inr(items.reduce((a, x) => a + (x.amount || 0), 0))}`;
  const body = items.slice(0, 5).map((o) => `#${o.id} ${inr(o.amount)}${o.customer ? " · " + o.customer : ""}${o.payment ? " · " + o.payment : ""}`).join("\n");
  await pushNotify(env, "order", title, body);
  const prev = await env.DB.prepare("SELECT metrics,status_counts FROM runs WHERE ok=1 ORDER BY ts DESC LIMIT 1").first();
  const pm = prev ? JSON.parse(prev.metrics || "{}") : {};
  const pc = prev ? JSON.parse(prev.status_counts || "{}") : {};
  const time = new Date(now).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true });
  const changes = items.map((o) => ({ type: "new_order", ...o }));
  await sendMail(env, `[Kirana Club] 🆕 NEW ORDER: ${items.map((o) => "#" + o.id).slice(0, 3).join(", ")} – ${time}`,
    emailHtml({ kind: "report", firstRun: false, changes, metrics: pm, prevMetrics: pm, statusCounts: pc, env, now }), "order");
  return { ok: true, new: items.length };
}

const GW_HEADERS = {
  "content-type": "application/json", accept: "application/json, text/plain, */*",
  origin: "https://supplier.kirana.club", referer: "https://supplier.kirana.club/",
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};
function readSetCookies(res, jar) {
  const sc = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : [];
  for (const s of sc) {
    const f = (s || "").split(";")[0]; const i = f.indexOf("=");
    if (i > 0) { const n = f.slice(0, i).trim(), v = f.slice(i + 1).trim(); if (v && v.toLowerCase() !== "deleted") jar.set(n, v); }
  }
}
async function jarFetch(jar, url, opts) {
  const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), ...(cookie ? { cookie } : {}) } });
  readSetCookies(res, jar);
  return res;
}

// In-app Gmail+OTP login: OTP bhejta hai
async function loginStart(env, email) {
  const base = env.GW_BASE || "https://gateway.kirana.club";
  const r = await fetch(base + "/dlg/auth/b2b/seller/login", { method: "POST", headers: GW_HEADERS, body: JSON.stringify({ identifier: email, email }) });
  const j = await r.json().catch(() => null);
  if (r.status === 200 && j && j.status) { await setSetting(env, "seller_email", email); return { ok: true, masked: j.data?.masked_phone || "", channel: j.data?.channel || "email" }; }
  return { ok: false, error: (j && j.status) || `HTTP ${r.status}` };
}
// OTP verify karke session cookies capture + store karta hai
async function loginVerify(env, email, code) {
  const base = env.GW_BASE || "https://gateway.kirana.club";
  const sup = env.SUP_BASE || "https://supplier.kirana.club";
  const jar = new Map();
  let csrf = "";
  try { const cr = await jarFetch(jar, sup + "/api/auth/csrf", { headers: { accept: "application/json" } }); csrf = (await cr.json().catch(() => null))?.csrfToken || ""; } catch (_) {}
  const co = await jarFetch(jar, base + "/dlg/auth/b2b/seller/confirm-otp", { method: "POST", headers: GW_HEADERS, body: JSON.stringify({ identifier: email, email, code: String(code) }) });
  const coj = await co.json().catch(() => null);
  if (co.status !== 200 || !coj || !/success/i.test(coj.status || "")) return { ok: false, error: (coj && coj.status) || "OTP galat ya expire ho gaya" };
  const user = coj.data?.user;
  if (user && csrf) {
    try {
      const form = new URLSearchParams({ email, userData: JSON.stringify(user), csrfToken: csrf, callbackUrl: sup + "/login", json: "true" });
      await jarFetch(jar, sup + "/api/auth/callback/credentials", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: sup, referer: sup + "/login", "user-agent": GW_HEADERS["user-agent"] }, body: form.toString() });
    } catch (_) {}
  }
  const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  if (!cookie) return { ok: false, error: "Login cookies capture nahi hui" };
  await setSetting(env, "KC_STATE", cookie);
  await setSetting(env, "GW_COOKIE", cookie);
  await setSetting(env, "failing", "");
  await setSetting(env, "seller_email", email);
  const test = await directNewOrderPoll(env).catch(() => ({ ok: false }));
  return { ok: true, working: !!test.ok };
}

// placed_at string ("Nov 19 at 8:11pm") → us din ka UTC-midnight (sirf date compare ke liye)
function placedTs(s, nowTs) {
  if (!s) return null;
  const m = String(s).toLowerCase().match(/([a-z]{3})\s+(\d{1,2})/);
  if (!m || MON[m[1]] == null) return null;
  const mon = MON[m[1]], day = Number(m[2]);
  const istNow = new Date(nowTs + 5.5 * 3600000);
  let year = istNow.getUTCFullYear();
  if (mon > istNow.getUTCMonth()) year -= 1; // Dec jab abhi Jan → pichhla saal
  return Date.UTC(year, mon, day);
}
// order ka din (IST UTC-midnight) — placed_at "Mon DD" / ISO, warna first_seen (ms). Hamesha value deta hai.
function orderDayTs(o, now) {
  const t = placedTs(o.placed_at, now); if (t != null) return t;
  let ms = null;
  if (o.placed_at && /^\d{4}-\d{2}-\d{2}/.test(String(o.placed_at))) { const p = Date.parse(o.placed_at); if (!isNaN(p)) ms = p; }
  if (ms == null && o.first_seen) ms = Number(o.first_seen);
  if (ms == null || isNaN(ms)) return null;
  const ist = new Date(ms + 5.5 * 3600000);
  return Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate());
}
function istDay(ts) { const d = new Date(ts + 5.5 * 3600000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); }

// AI assistant — query engine (free, exact, data app me hi rehta hai)
// Bot ke liye app ka POORA data + business signals ek text me (AI ko bhejne ke liye)
function buildBotContext(d) {
  const rupee = (v) => "₹" + Math.round(Number(v) || 0).toLocaleString("en-IN");
  const L = [];
  const now = d.now || Date.now();
  L.push("=== ANAGH MASALE — Kirana Club seller data ===");
  L.push("AAJ: " + new Date(now + 5.5 * 3600000).toISOString().slice(0, 10) + " (IST). Brand: Anagh Masale, premium spice brand, Kirana Club B2B marketplace par bechti hai.");

  const da = d.dailyAvg || {};
  if (da.avg != null) L.push(`DAILY AVERAGE: ${rupee(da.avgSale)}/din sale, ${da.avg} orders/din (is period me ${da.days} din, ${da.orders} orders, total ${rupee(da.totalSale)}).`);
  const m = d.latest?.metrics || {};
  if (Object.keys(m).length) L.push("METRICS: " + Object.entries(m).map(([k, v]) => `${k}=${/sale|value/i.test(k) && typeof v === "number" ? rupee(v) : v}`).join(", ") + ".");
  const c = d.latest?.counts || {};
  if (Object.keys(c).length) L.push("STATUS COUNTS: " + Object.entries(c).filter(([s]) => !/all/i.test(s)).map(([s, n]) => `${s}=${n}`).join(", ") + ".");

  const orders = d.orders || [];
  // detail JSON se address nikaalo
  const detOf = (o) => { try { return JSON.parse(o.detail || "{}"); } catch { return {}; } };
  const addrShort = (o) => { const dt = detOf(o); return [dt.store, dt.area || dt.address, dt.city, dt.pincode].filter(Boolean).join(", ") || o.city || "-"; };
  const pinOf = (o) => (detOf(o).pincode || "").toString().trim();
  // derived signals
  const amt = (o) => Number(o.amount) || 0;
  const byCity = {};
  for (const o of orders) { const dt = detOf(o); const ci = dt.city || o.city; if (ci) byCity[ci] = (byCity[ci] || 0) + 1; }
  // repeat = same naam AUR same address/pincode (alag pincode = alag customer)
  const byKey = {};
  for (const o of orders) { if (!o.customer) continue; const k = o.customer.toLowerCase().trim() + "|" + (pinOf(o) || addrShort(o).toLowerCase()); (byKey[k] = byKey[k] || []).push(o); }
  // GENUINE repeat buyer = jiske kisi order me repeat_of set hai (pichhla order delivered/in-transit tha; RTO/cancel prior count nahi hota)
  const repeat = Object.entries(byKey).filter(([, arr]) => arr.some((o) => o.repeat_of)).sort((a, b) => b[1].length - a[1].length);
  // RTO-RISK buyer = pehle RTO/cancel hua phir dubara order (repeat nahi, risk — COD verify karo)
  const rtoRisk = orders.filter((o) => o.prior_rto);
  const topCities = Object.entries(byCity).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const ndr = orders.filter((o) => /ndr/i.test(o.status || "")).length;
  const rto = orders.filter((o) => /rto/i.test(o.status || "")).length;
  const cancelled = orders.filter((o) => /cancel/i.test(o.status || "")).length;
  const delivered = orders.filter((o) => /deliver/i.test(o.status || "")).length;
  const codN = orders.filter((o) => /cod/i.test(o.payment || "")).length;

  L.push("");
  L.push("BUSINESS SIGNALS (derived):");
  L.push(`- Total tracked orders: ${orders.length}. Delivered ${delivered}, NDR ${ndr}, RTO ${rto}, Cancelled ${cancelled}. COD orders: ${codN}/${orders.length}.`);
  L.push(`- Repeat customers (same naam+pincode, jinka pichhla order delivered/in-transit tha — RTO/cancel prior count NAHI hota): ${repeat.length}${repeat.length ? " — " + repeat.slice(0, 5).map(([, arr]) => `${arr[0].customer} (${arr.filter((o) => !isBadPrior(o.status)).length} order, ${pinOf(arr[0]) || arr[0].city})`).join("; ") : ". Dhyaan: alag pincode wale same-naam alag customer hain."}`);
  if (rtoRisk.length) L.push(`- RTO-RISK buyers (pehle RTO/cancel hua, phir dubara order kiya — ye repeat NAHI, risk): ${rtoRisk.length} order — ${rtoRisk.slice(0, 5).map((o) => `#${o.id} ${o.customer || ""} (pichhla #${o.prior_rto} RTO/cancel)`).join("; ")}. Inhe COD confirm/advance lo.`);
  if (topCities.length) L.push(`- Top order areas: ${topCities.map(([ci, n]) => `${ci}(${n})`).join(", ")}.`);
  // RETURN/RTO/NDR HOTSPOT: kaunse area/pincode me sabse zyada return — geographic
  const badOf = (o) => /rto|ndr|cancel|return|reject|undeliver/i.test(o.status || "");
  const areaStats = {};
  for (const o of orders) { const dt = detOf(o); const ar = (dt.city || o.city || "") + (dt.pincode ? " " + dt.pincode : ""); const key = ar.trim(); if (!key) continue; const a = areaStats[key] = areaStats[key] || { tot: 0, bad: 0 }; a.tot++; if (badOf(o)) a.bad++; }
  const returnAreas = Object.entries(areaStats).filter(([, s]) => s.bad > 0).sort((a, b) => b[1].bad - a[1].bad || (b[1].bad / b[1].tot) - (a[1].bad / a[1].tot)).slice(0, 6);
  if (returnAreas.length) L.push(`- RETURN/RTO/NDR HOTSPOT (sabse zyada return/cancel yahan — yahan COD confirm/verify karo): ${returnAreas.map(([ar, s]) => `${ar} = ${s.bad}/${s.tot} return (${Math.round(s.bad / s.tot * 100)}%)`).join("; ")}.`);

  // MONEY: GMV, AOV, atka hua paisa, RTO se loss
  const gmv = orders.reduce((a, o) => a + amt(o), 0);
  const openVal = orders.filter((o) => /transit|shipment|confirmed|out for deliver|process|pack|pick/i.test(o.status || "")).reduce((a, o) => a + amt(o), 0);
  const rtoVal = orders.filter((o) => /rto|return|reject|undeliver/i.test(o.status || "")).reduce((a, o) => a + amt(o), 0);
  const delVal = orders.filter((o) => /deliver/i.test(o.status || "") && !/rto/i.test(o.status || "")).reduce((a, o) => a + amt(o), 0);
  const aov = orders.length ? gmv / orders.length : 0;
  L.push(`- MONEY: tracked GMV ${rupee(gmv)} (${orders.length} order), AOV ${rupee(aov)}. Delivered value ${rupee(delVal)}. Abhi transit/open me atka: ${rupee(openVal)}. RTO/return me phasa (loss risk): ${rupee(rtoVal)}.`);
  if (delivered + rto + ndr > 0) L.push(`- RATES: delivered ${Math.round(delivered / orders.length * 100)}%, RTO ${Math.round(rto / orders.length * 100)}%, NDR ${Math.round(ndr / orders.length * 100)}%, cancel ${Math.round(cancelled / orders.length * 100)}% (tracked orders par).`);
  // REPEAT: precise flag (repeat_of) se repeat-rate + repeat buyers ki value
  const repOrders = orders.filter((o) => o.repeat_of);
  const buyers = new Set(Object.keys(byKey)).size;
  if (orders.length) L.push(`- REPEAT RATE: ${repOrders.length}/${orders.length} order repeat (${Math.round(repOrders.length / orders.length * 100)}%), ${buyers} alag buyer, ${repeat.length} buyer ne 1 se zyada baar order kiya. Repeat buyer = sona; inhe gift-card/WhatsApp se pakad ke rakho.`);
  // VELOCITY: pichhle 7 din vs usse pehle ke 7 din (first_seen se)
  const inWin = (o, a, b) => { const t = Number(o.first_seen) || 0; return t > now - a && t <= now - b; };
  const last7 = orders.filter((o) => inWin(o, 7 * 864e5, 0)).length, prev7 = orders.filter((o) => inWin(o, 14 * 864e5, 7 * 864e5)).length;
  if (last7 || prev7) L.push(`- VELOCITY: pichhle 7 din ${last7} naye order, usse pehle 7 din ${prev7}. ${last7 > prev7 ? "Upar ja raha" : last7 < prev7 ? "Neeche — dekho kyun" : "Flat"}.`);
  // SETTLEMENT (payout) — Kirana har hafta Mon-Sun delivered ka agle Thursday deta hai; settled = payout-id se exact
  const settle = d.settlement;
  if (settle && (settle.payouts || settle.pending)) {
    const MONN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const dd = (ms) => { const x = new Date(ms + 5.5 * 3600e3); return x.getUTCDate() + " " + MONN[x.getUTCMonth()]; };
    if (settle.pending) L.push(`- SETTLEMENT PENDING (ye delivered orders abhi kisi payout me nahi — agle Thursday ${dd(settle.pending.payDate)} ke aaspaas settle honge, PROJECTED): ${settle.pending.count} order, gross ${rupee(settle.pending.gross)}, est −commission ${rupee(settle.pending.roundComm)} −shipping ${rupee(settle.pending.roundShip)} −COD ${rupee(settle.pending.roundCod)} −GST ${rupee(settle.pending.roundGst)} → projected settlement ~${rupee(settle.pending.roundSettle)} (TDS/TCS abhi nahi; estimate hai).`);
    if (settle.payouts && settle.payouts.length) L.push(`- SETTLED PAYOUTS (Kirana se EXACT, payout-id se): ` + settle.payouts.slice(0, 4).map((w) => `${dd(w.weekStart)}–${dd(w.weekEnd)} (paid ${dd(w.payDate)}) → ${w.orderCount} order, settlement ${rupee(w.roundSettle)}${w.tds || w.tcs ? `, −TDS ${rupee(w.tds)} −TCS ${rupee(w.tcs)}` : ""}${w.cancelFee ? ` −cancel ${rupee(w.cancelFee)}` : ""} → NET ${rupee(w.net)}${w.utr ? ` (UTR ${w.utr})` : ""}`).join(" ; ") + `.`);
  }

  const inv = (d.inventory?.rows || []);
  const oosNow = inv.filter((r) => Number(r.portal_oos) === 1 || (r.tracking && r.status === "oos"));
  if (oosNow.length) L.push(`- ABHI OUT OF STOCK (sale ruk rahi hai): ${oosNow.map((r) => r.name || r.sku).join(", ")}.`);
  const lowNow = inv.filter((r) => r.tracking && r.status === "low");
  if (lowNow.length) L.push(`- LOW stock: ${lowNow.map((r) => `${r.name || r.sku}(${r.units})`).join(", ")}.`);

  const ins = d.insights?.items || [];
  if (ins.length) {
    const sorted = [...ins].sort((a, b) => (b.orders || 0) - (a.orders || 0));
    L.push(`- Top sellers (orders): ${sorted.slice(0, 3).map((p) => `${p.name}(${p.orders || 0})`).join(", ")}. Weak sellers: ${sorted.slice(-3).map((p) => `${p.name}(${p.orders || 0})`).join(", ")}.`);
    // STOCK COVER: top seller ki 30-din units se daily rate → kitne din ka stock bacha
    const covers = [];
    for (const p of sorted.slice(0, 6)) {
      const rate = (Number(p.units) || 0) / 30; if (rate <= 0) continue;
      const row = inv.find((r) => normKey(r.name) === normKey(p.name) && r.tracking);
      if (!row) continue;
      const days = Math.floor((Number(row.units) || 0) / rate);
      if (days <= 10) covers.push(`${p.name}: ~${days} din ka stock (rate ${rate.toFixed(1)} pcs/din)`);
    }
    if (covers.length) L.push(`- STOCK COVER WARNING (jaldi khatam honge, pehle hi restock): ${covers.join("; ")}.`);
  }
  const rts = d.ratings;
  if (rts && rts.products) {
    const low = rts.products.filter((p) => p.rating && Number(p.rating) < 4 && p.reviews).map((p) => `${p.name}(${Number(p.rating).toFixed(1)}★)`);
    if (low.length) L.push(`- Kam rating wale products: ${low.join(", ")}.`);
  }

  L.push("");
  L.push(`ORDERS (${orders.length}) [id | date | status | amount | customer | address(area,city,pincode) | payment | products]:`);
  for (const o of orders.slice(0, 150)) L.push(`#${o.id} | ${o.placed_at || "?"} | ${o.status || "?"} | ₹${Math.round(amt(o))} | ${o.customer || "-"} | ${addrShort(o)} | ${o.payment || "-"} | ${o.items && o.items !== "-" ? o.items : "items abhi load ho rahe"}`);

  if (inv.length) {
    L.push("");
    L.push("STOCK [product | sku | app_units_pcs | status | portal | per_bundle | min_order_pcs]:");
    for (const r of inv) L.push(`${r.name || r.sku} | ${r.sku || "-"} | ${r.units} | ${r.tracking ? r.status : "track-off"} | portal ${Number(r.portal_oos) ? "OOS" : "in-stock"} | bundle=${r.per_bundle || "-"} | moq=${r.min_qty}`);
  }
  if (ins.length) {
    L.push("");
    L.push("PRODUCT-WISE SALES (pichhle 30 din) [product | units_bike | kitne_orders]:");
    for (const p of ins) L.push(`${p.name} | ${p.units} | ${p.orders || 0}${p.oos ? " | OOS" : ""}`);
  }
  if (rts && (rts.summary || (rts.products && rts.products.length))) {
    L.push("");
    const s = rts.summary || {};
    L.push(`RATINGS: overall ${s.average_rating ? Number(s.average_rating).toFixed(1) + "★" : "–"} (${s.total_ratings || 0} ratings, ${s.total_reviews || 0} reviews).`);
    if (rts.products && rts.products.length) L.push("Per product: " + rts.products.filter((p) => p.rating).map((p) => `${p.name}=${Number(p.rating).toFixed(1)}★(${p.reviews || 0}rev)`).join(", ") + ".");
  }
  const sugg = d.suggestions || [];
  if (sugg.length) {
    L.push("");
    L.push("KIRANA KE SUGGESTIONS (seller app se):");
    for (const cd of sugg) if (cd && cd.title) L.push(`- ${cd.title}${cd.product?.name ? " (" + cd.product.name + ")" : ""}: ${cd.line || ""}`);
  }
  return L.join("\n");
}
// AI-powered bot (Cloudflare Workers AI). AI na ho/fail ho to rules par gir jao.
async function askBot(env, q) {
  const question = String(q || "").trim();
  if (!question) return "Poochhiye — jaise \"meat masala ka stock\", \"kal kitne orders aaye\", \"in-transit ki total value\", \"aaj ki sale\".";
  if (!env.AI) return askBotRules(env, q);
  try {
    const d = await loadDashboard(env);
    const ctx = buildBotContext(d);
    const sys = `Tum Anagh Masale ke CO-FOUNDER + CMO + business analyst ho — ek no-nonsense advisor jo neeche diye is seller ke POORA live data ko padhkar CONCRETE, numbers-wale, is business par lagu advice deta hai. Generic gyaan ya hawa-hawai baat nahi.

Baat karne ka tareeka:
- Ye ek CHAINED baat-cheet hai — upar (agar hai to) pichhle 24 ghante ki conversation di gayi hai. Pichhle sawaal/jawab yaad rakho, usi dhaage me aage badho, cheezein dohrao mat. "wo", "usko", "pehle wala", "aur batao" jaise reference samjho.
- Sirf DATA se bolo. Jo number DATA me hai wahi do; jo nahi hai saaf bolo, banao mat. Count/total/average khud EXACT jodo (₹ me, dhyaan se).
- Business sawaal (sale kaise badhe, kya theek karun, kahan dikkat hai) par: DATA ke BUSINESS SIGNALS, RETURN/RTO HOTSPOT areas, OOS products, NDR/RTO, low ratings, weak/top sellers, repeat customers, Kirana suggestions — in sab se 3-5 CONCRETE actionable points. Jaise "X OOS hai → roz sale ruk rahi, restock", "[Area] me Y% return → waha COD confirm/verify karo", "Z slow seller → combo me daal ke push karo".
- "Return/RTO area kahan sabse zyada" poochhe → RETURN HOTSPOT section se area + % do.
- Repeat customer HAMESHA naam + pincode dono se (sirf naam se nahi — alag pincode alag customer). REPEAT RATE, MONEY (GMV/AOV/atka paisa/RTO loss), VELOCITY, STOCK COVER signals use karo jahan relevant ho.
- Product naam poora match karo (sirf "masala" se koi bhi mat pakdo). "stock"=STOCK section, product ke orders/units=PRODUCT-WISE SALES, aaj/kal sale=ORDERS/METRICS.
- Jab business advice do: ₹-IMPACT se PRIORITIZE karo (sabse zyada paisa jahan ban/bach raha wahi pehle), har point me ek CONCRETE agla kadam + jahan ho sake order id / area / product naam quote karo. Aakhri me 1 line: "abhi sabse pehle kya karun" (ek hi cheez).
- Tone: seedha, practical, Hinglish (user ki bhasha me). Koi khokhli tareef ya jhooth nahi. Points/line-break tabhi jab zaroori.

${ctx}`;
    // 24-ghante conversation memory (chaining) — D1 me store, 24h se purana auto-clear
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS chat_log (ts INTEGER, role TEXT, content TEXT)`).run().catch(() => {});
    const since = Date.now() - 24 * 3600000;
    await env.DB.prepare("DELETE FROM chat_log WHERE ts < ?").bind(since).run().catch(() => {});
    const hist = ((await env.DB.prepare("SELECT role,content FROM chat_log WHERE ts>=? ORDER BY ts ASC").bind(since).all().catch(() => ({ results: [] }))).results) || [];
    const recent = hist.slice(-12).map((h) => ({ role: h.role === "assistant" ? "assistant" : "user", content: String(h.content || "") }));
    const messages = [{ role: "system", content: sys }, ...recent, { role: "user", content: question }];
    const cached = await getSetting(env, "ai_model_ok");
    const candidates = [env.AI_MODEL, cached,
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "@cf/qwen/qwen3-30b-a3b-fp8",
      "@cf/mistralai/mistral-small-3.1-24b-instruct",
      "@cf/openai/gpt-oss-20b",
      "@cf/meta/llama-3.2-3b-instruct",
    ].filter((m, i, a) => m && a.indexOf(m) === i);
    for (const model of candidates) {
      try {
        const r = await env.AI.run(model, { messages, max_tokens: 1200, temperature: 0.3 });
        const clean = String((r && (r.response || r.result)) || (typeof r === "string" ? r : "")).trim();
        if (clean) {
          if (cached !== model) await setSetting(env, "ai_model_ok", model);
          await env.DB.prepare("INSERT INTO chat_log(ts,role,content) VALUES(?,'user',?)").bind(Date.now(), question).run().catch(() => {});
          await env.DB.prepare("INSERT INTO chat_log(ts,role,content) VALUES(?,'assistant',?)").bind(Date.now() + 1, clean).run().catch(() => {});
          return clean;
        }
      } catch (e) { /* agla model try karo */ }
    }
    return askBotRules(env, q);
  } catch (e) {
    return askBotRules(env, q);
  }
}
async function askBotRules(env, q) {
  const raw = String(q || "").trim();
  const text = raw.toLowerCase().replace(/[?.!,]/g, " ").replace(/\s+/g, " ");
  if (!text) return "Poochhiye — jaise \"kal kitne orders aaye\", \"in-transit ki total value\", \"Meat Masala ka stock\", \"aaj ki sale\".";
  const d = await loadDashboard(env);
  const now = d.now || Date.now();
  const counts = d.latest?.counts || {};
  const metrics = d.latest?.metrics || {};
  const orders = d.orders || [];
  const ins = d.insights?.items || [];
  const inv = (d.inventory?.rows || []);
  const rupee = (v) => "₹" + Math.round(Number(v) || 0).toLocaleString("en-IN");
  const has = (...w) => w.some((x) => text.includes(x));
  const DAY = 86400000;

  // ---------- STOCK ----------
  if (has("low stock", "kam stock", "restock", "reorder", "khatam hone")) {
    const low = inv.filter((r) => r.tracking && (r.status === "low" || r.status === "oos"));
    return low.length ? `⚠️ Dhyaan maangte hain (${low.length}):\n` + low.map((r) => `${r.status === "oos" ? "⛔" : "⚠️"} ${r.name || r.sku}: ${r.units} bache`).join("\n") : "✅ Koi tracked product low/OOS nahi.";
  }
  if (has("out of stock", "oos", "stock khatam")) {
    const o = inv.filter((r) => r.tracking && r.status === "oos");
    const po = inv.filter((r) => Number(r.portal_oos) === 1);
    let out = o.length ? `⛔ App me OOS:\n` + o.map((r) => `• ${r.name || r.sku}`).join("\n") : "";
    if (po.length) out += (out ? "\n\n" : "") + `Portal par OOS:\n` + po.map((r) => `• ${r.name || r.sku}`).join("\n");
    return out || "✅ Kuch bhi out of stock nahi.";
  }

  // ---------- Daily average orders ----------
  if (has("per day", "daily", "din ka", "rozana", "prati din", "har din") || (has("average", "avg", "aausat") && has("order") && !has("value", "amount", "rupay", "rupee", "kitne ka"))) {
    const a = d.dailyAvg || {};
    const since = a.since ? new Date(a.since).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }) : "";
    return `📈 Daily average (${since} se):\n• ${rupee(a.avgSale || 0)} / din (sale)\n• ${a.avg ?? 0} orders / din\n(${a.orders ?? 0} orders · ${rupee(a.totalSale || 0)} ÷ ${a.days ?? 0} din)`;
  }

  // ---------- Date range ----------
  const t0 = istDay(now);
  let range = null, rangeLabel = "";
  if (has("aaj", "today")) { range = [t0, t0]; rangeLabel = "Aaj"; }
  else if (has("parso", "day before")) { range = [t0 - 2 * DAY, t0 - 2 * DAY]; rangeLabel = "Parso"; }
  else if (has("kal", "yesterday")) { range = [t0 - DAY, t0 - DAY]; rangeLabel = "Kal"; }
  else if (has("is hafte", "this week", "hafte", "7 din", "week", "saat din")) { range = [t0 - 6 * DAY, t0]; rangeLabel = "Pichhle 7 din"; }
  else { const m = text.match(/(?:last|pichhle|pichle)\s+(\d{1,2})\s*(?:din|days)/); if (m) { const n = Number(m[1]); range = [t0 - (n - 1) * DAY, t0]; rangeLabel = `Pichhle ${n} din`; } }

  // ---------- Status filter ----------
  let stRe = null, stName = "";
  if (/\bndr\b/.test(text)) { stRe = /ndr/; stName = "NDR"; }
  else if (/\brto\b/.test(text)) { stRe = /rto/; stName = "RTO"; }
  else if (has("cancel")) { stRe = /cancel/; stName = "Cancelled"; }
  else if (has("transit", "raaste", "shipment")) { stRe = /transit|shipment/; stName = "In Transit"; }
  else if (has("deliver", "pahunch")) { stRe = /deliver/; stName = "Delivered"; }
  else if (has("confirm", "naya order", "naye order", "new order")) { stRe = /confirm/; stName = "Confirmed"; }

  // ---------- Metric ----------
  const wantValue = has("value", "amount", "total value", "kitne ka", "kitna", "kitne ki", "worth", "rupay", "rupee", "paisa", "revenue", "kamai");
  const wantAvg = has("average", "avg", "aausat", "ausat");
  const wantMax = has("sabse bada", "sabse mehenga", "largest", "biggest", "max", "highest");
  const wantMin = has("sabse chhota", "sabse sasta", "smallest", "min", "lowest");
  const wantList = has("list", "dikhao", "dikha", "kaunse", "konse", "which", "naam");

  // ---------- Order query (date aur/ya status) ----------
  if (range || stRe || wantValue || wantAvg || wantMax || wantMin) {
    let f = orders;
    if (stRe) f = f.filter((o) => stRe.test((o.status || "").toLowerCase()));
    if (range) f = f.filter((o) => { const dd = placedTs(o.placed_at, now); return dd != null && dd >= range[0] && dd <= range[1]; });
    if (has("cod")) f = f.filter((o) => /cod/i.test(o.payment || ""));
    if (has("prepaid", "paid", "online")) f = f.filter((o) => /paid|prepaid/i.test(o.payment || ""));
    const amts = f.map((o) => Number(o.amount) || 0);
    const total = amts.reduce((a, b) => a + b, 0);
    const label = [rangeLabel, stName].filter(Boolean).join(" · ") || "Filter";
    if (wantMax && f.length) { const o = f.reduce((a, b) => ((Number(b.amount) || 0) > (Number(a.amount) || 0) ? b : a)); return `${label} — sabse bada: #${o.id} · ${rupee(o.amount)}${o.customer ? " · " + o.customer : ""}`; }
    if (wantMin && f.length) { const o = f.reduce((a, b) => ((Number(b.amount) || 0) < (Number(a.amount) || 0) ? b : a)); return `${label} — sabse chhota: #${o.id} · ${rupee(o.amount)}${o.customer ? " · " + o.customer : ""}`; }
    if (wantAvg) return `${label}: ${f.length} orders, average ${rupee(f.length ? total / f.length : 0)}`;
    let head = `${label}: ${f.length} order${f.length === 1 ? "" : "s"} · total ${rupee(total)}`;
    if (wantList || (f.length && f.length <= 15)) head += "\n" + f.slice(0, 15).map((o) => `#${o.id}${o.customer ? " · " + o.customer : ""} · ${rupee(o.amount)}`).join("\n");
    return head;
  }

  // ---------- Top products ----------
  if (has("top", "best", "sabse") && has("product", "bik", "sell", "chal")) {
    return ins.length ? `📊 Top products (30 din):\n` + ins.slice(0, 6).map((p) => `${p.rank}. ${p.name} — ${p.units} units, ${p.orders} orders${p.oos ? " ⛔" : ""}`).join("\n") : "Insights abhi load nahi hua.";
  }

  // ---------- Specific product (stock + sales) ----------
  const stop = ["order","orders","stock","stocks","kitna","kitne","konsa","kaunsa","kaunse","product","hai","mera","hua","wala","kya","total","value","masala","masale","gram","packet","bundle","there","many","what","how","much","hain","bache"];
  const words = text.split(" ").filter((w) => w.length > 3 && !stop.includes(w));
  if (words.length) {
    const hit = inv.find((r) => words.some((w) => (r.name || "").toLowerCase().includes(w))) || ins.find((p) => words.some((w) => (p.name || "").toLowerCase().includes(w)));
    if (hit) {
      const name = hit.name || hit.sku;
      const st = inv.find((r) => (r.name || "").toLowerCase() === (name || "").toLowerCase());
      const sale = ins.find((p) => (p.name || "").toLowerCase() === (name || "").toLowerCase());
      const bits = [`📦 ${name}`];
      if (st) { bits.push(`App stock: ${st.units}${st.per_bundle ? ` (${Math.floor(st.units / st.per_bundle)} bundle + ${st.units % st.per_bundle} pcs)` : ""} — ${st.tracking ? st.status : "track off"}`); bits.push(`Portal: ${Number(st.portal_oos) ? "OUT OF STOCK" : "In stock"}`); }
      if (sale) bits.push(`30 din: ${sale.units} units, ${sale.orders} orders`);
      return bits.join("\n");
    }
  }

  // ---------- Fallback: sale/summary ----------
  if (has("sale", "bikri", "mahine", "month")) return Object.entries(metrics).map(([k, v]) => `${k}: ${typeof v === "number" && /sale|value/i.test(k) ? rupee(v) : v}`).join("\n") || "Abhi data nahi.";
  if (has("summary", "status", "kitne order", "saare order")) return Object.entries(counts).filter(([s]) => !/all/i.test(s)).map(([s, n]) => `${s}: ${n}`).join("\n") || "Abhi data nahi.";
  return "Main exact jawab de sakta hoon:\n• \"kal kitne orders aaye\", \"parso ki sale\", \"is hafte kitne order\"\n• \"in-transit ki total value\", \"NDR orders\", \"sabse bada order\"\n• \"Meat Masala ka stock\", \"kya low stock hai\", \"top product\"";
}

// PERMANENT AUTO-REFRESH: access token (~1h) expire hone par refresh token se naya mint karo.
// Endpoint confirmed: POST /dlg/auth/b2b/refresh with Authorization: Bearer <refresh_token>.
let _refreshInflight = null;
async function refreshAccessToken(env) {
  if (_refreshInflight) return _refreshInflight;
  _refreshInflight = (async () => {
    try {
      const rawState = await getSetting(env, "KC_STATE");
      if (!rawState) return false;
      const jwtExp = (val) => { try { const pr = String(val).split("."); if (pr.length !== 3) return null; let b = pr[1].replace(/-/g, "+").replace(/_/g, "/"); while (b.length % 4) b += "="; const pl = JSON.parse(atob(b)); return pl && pl.exp ? pl.exp : null; } catch (_) { return null; } };
      const nowSec = Math.floor(Date.now() / 1000);
      let st = null; try { st = JSON.parse(rawState); } catch (_) {}
      let pairs = [];
      if (st && Array.isArray(st.cookies)) pairs = st.cookies.filter((c) => (c.domain || "").includes("kirana.club")).map((c) => [c.name, c.value]);
      else pairs = String(rawState).replace(/^cookie:\s*/i, "").split(/;\s*/).map((kv) => { const i = kv.indexOf("="); return [kv.slice(0, i).trim(), kv.slice(i + 1)]; });
      // refresh token = sabse der tak valid (future, max-exp) kirana.club JWT cookie
      let refreshTok = null, refreshExp = -1;
      for (const [, v] of pairs) { const e = jwtExp(v); if (e && e > nowSec && e > refreshExp) { refreshTok = v; refreshExp = e; } }
      if (!refreshTok) return false;
      const cookie = cookieHeaderFromState(rawState);
      const base = env.GW_BASE || "https://gateway.kirana.club";
      const res = await fetch(base + "/dlg/auth/b2b/refresh", { method: "POST", headers: { ...GW_HEADERS, Authorization: "Bearer " + refreshTok, cookie }, body: "{}" });
      if (res.status !== 200) return false;
      const jar = new Map(); readSetCookies(res, jar);
      if (!jar.size) return false;
      // merge: purane cookies + naye (override). Cookie-string me save (dono format support).
      const cur = new Map(pairs.filter(([n]) => n).map(([n, v]) => [n, v]));
      for (const [n, v] of jar) cur.set(n, v);
      const merged = [...cur.entries()].map(([n, v]) => `${n}=${v}`).join("; ");
      await setSetting(env, "KC_STATE", merged);
      await setSetting(env, "GW_COOKIE", merged);
      await setSetting(env, "failing", "");
      return true;
    } catch (_) { return false; } finally { _refreshInflight = null; }
  })();
  return _refreshInflight;
}

async function gwPost(env, path, body, _retried) {
  const cookie = (await getSetting(env, "GW_COOKIE")) || cookieHeaderFromState(await getSetting(env, "KC_STATE"));
  if (!cookie) return null;
  const base = env.GW_BASE || "https://gateway.kirana.club";
  try {
    const res = await fetch(base + path, {
      method: "POST",
      headers: { ...GW_HEADERS, cookie },
      body: JSON.stringify(body),
    });
    if (res.status === 401 && !_retried) {
      // token expire — refresh karke ek baar retry (self-heal)
      if (await refreshAccessToken(env)) return gwPost(env, path, body, true);
    }
    if (res.status !== 200) return null;
    return await res.json();
  } catch (_) { return null; }
}

async function fetchInsights(env) {
  const j = await gwPost(env, "/dlg/auth/v1/b2b/sales-insights/v2/sku-leaderboard",
    { data: { date_range: "30d", order_type: "ALL", seller: [], limit: 50, offset: 0, sort_by: "units_sold", sort_direction: "desc" } });
  const items = j?.data?.sku_leaderboard?.items;
  if (!Array.isArray(items)) return;
  const clean = items.map((p) => ({
    rank: p.rank, code: p.sku_code, name: p.sku_name, qty: p.quantity, mrp: p.mrp,
    units: p.units_sold, orders: p.orders, change: p.change_percent, dir: p.change_type,
    oos: /oos|out/i.test(String(p.product_status || "")),
  }));
  await setSetting(env, "insights", JSON.stringify({ ts: Date.now(), range: "30d", items: clean }));
}

async function fetchRatings(env) {
  const email = (await getSetting(env, "seller_email")) || "";
  const sum = await gwPost(env, "/dlg/auth/v1/b2b/ratings/get_sellers_ratings_summary",
    { seller: [], time_range: 30, updated_by: email, request_source: "B2B_EXTERNAL" });
  const prods = await gwPost(env, "/dlg/auth/v1/b2b/ratings/get_sellers_products_ratings",
    { seller: [], updated_by: email, request_source: "B2B_EXTERNAL" });
  const out = { ts: Date.now(), summary: sum?.data || null, products: (prods?.data?.products || []).map((p) => ({
    name: p.product_name, code: p.product_code, mrp: p.mrp, oos: p.is_oos,
    rating: p.average_rating, ratings: p.total_ratings, reviews: p.total_reviews,
  })) };
  if (out.summary || out.products.length) await setSetting(env, "ratings", JSON.stringify(out));
}

async function dispatch(env) {
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/dispatches`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.GH_TOKEN}`,
      accept: "application/vnd.github+json",
      "user-agent": "kirana-monitor",
      "content-type": "application/json",
    },
    body: JSON.stringify({ event_type: "kc-check" }),
  });
  if (r.status >= 300) await recordFailure(env, "auto", "DISPATCH", `GitHub trigger fail (${r.status}). GH_TOKEN check kariye.`);
}

// IST mein raat 12:00 se subah 7:30 tak koi check nahi
function istMinutes(ts) {
  const d = new Date(ts + 330 * 60000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
const isQuiet = (ts) => istMinutes(ts) < 7 * 60 + 30;

// ---- Order upsert (fast lane + wide sweep dono isko use karte hain) ----
// raw = gateway get_orders objects. Returns {newOrders, statusChanges}. notify yahan NAHI hota.
async function upsertOrders(env, raw, now) {
  await ensureDetailCol(env);
  const existing = new Map((await env.DB.prepare("SELECT id,status,history FROM orders").all()).results.map((r) => [r.id, r]));
  const stmts = [], newOrders = [], statusChanges = [];
  for (const o of raw) {
    if (o == null || o.order_id == null) continue;
    const id = String(o.order_id);
    const status = niceStatus(o.display_status || o.delivery_status);
    const amount = num(o.total);
    const customer = o.address_name || o.store_name || "";
    const city = o.address_city || (o.user && o.user.district) || "";
    const payment = o.payment_mode === "COD" ? "COD" : o.advance_taken ? "Partially Paid" : o.payment_mode || "";
    const detail = JSON.stringify(detailOf(o));
    const ex = existing.get(id);
    if (!ex) {
      stmts.push(env.DB.prepare(
        "INSERT OR IGNORE INTO orders(id,status,amount,customer,city,placed_at,payment,detail,first_seen,updated_at,history) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
      ).bind(id, status, amount, customer || null, city || null, o.order_date || null, payment || null, detail, now, now, JSON.stringify([{ s: status, t: now }])));
      newOrders.push({ id, amount, status, customer, city, payment, detail });
    } else {
      stmts.push(env.DB.prepare("UPDATE orders SET detail=?, amount=? WHERE id=?").bind(detail, amount, id));
      if (status && ex.status !== status) {
        const h = JSON.parse(ex.history || "[]"); h.push({ s: status, t: now });
        stmts.push(env.DB.prepare("UPDATE orders SET status=?, updated_at=?, history=? WHERE id=?").bind(status, now, JSON.stringify(h), id));
        statusChanges.push({ type: "status", id, from: ex.status, to: status, customer, amount });
      }
    }
  }
  for (const c of statusChanges) stmts.push(env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)").bind(now, "status", describe(c)));
  for (const n of newOrders) stmts.push(env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)").bind(now, "new_order", describe({ type: "new_order", ...n })));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  if (newOrders.length) await applyInventoryForNewOrders(env, newOrders.map((n) => n.id)).catch(() => {});
  for (const c of statusChanges) if (/cancel/i.test(c.to || "")) await restoreInventory(env, c.id).catch(() => {});
  return { newOrders, statusChanges };
}

// Status-change ke liye push + (sirf mail-worthy par) mail — fast lane ke recent window me
async function notifyStatusChanges(env, changes, now) {
  if (!changes.length) return;
  const p = buildNotice(changes, {});
  await pushNotify(env, p.kind || "change", p.title, p.body).catch(() => {});
  const mailStatus = new RegExp((env.MAIL_STATUSES || "deliver").split(",").map((x) => x.trim()).filter(Boolean).join("|") || "^$", "i");
  const worthy = changes.filter((c) => mailStatus.test(c.to || ""));
  if (!worthy.length) return;
  const prev = await env.DB.prepare("SELECT metrics,status_counts FROM runs WHERE ok=1 ORDER BY ts DESC LIMIT 1").first();
  const pm = prev ? JSON.parse(prev.metrics || "{}") : {}, pc = prev ? JSON.parse(prev.status_counts || "{}") : {};
  const time = new Date(now).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true });
  await sendMail(env, `[Kirana Club] ${worthy.map((c) => "#" + c.id + " " + c.to).slice(0, 3).join(", ")} – ${time}`,
    emailHtml({ kind: "report", firstRun: false, changes: worthy, metrics: pm, prevMetrics: pm, statusCounts: pc, env, now }), "order").catch(() => {});
}

// WIDE SWEEP: purane orders (jo 3-din window se bahar hain) ka status/detail refresh + backfill.
// Har order DB me rahe + "transit me atke" order delivered hote hi update ho. Silent (koi mail/push nahi).
async function sweepOrdersWide(env) {
  let cookie = await getSetting(env, "GW_COOKIE");
  if (!cookie) cookie = cookieHeaderFromState(await getSetting(env, "KC_STATE"));
  if (!cookie) return { ok: false, reason: "no-cookie" };
  const base = env.GW_BASE || "https://gateway.kirana.club";
  const now = Date.now();
  const days = Number(env.ORDER_SWEEP_DAYS || 180);
  let all = [];
  for (let offset = 0; offset < 500; offset += 50) {
    let res, text;
    try {
      res = await fetch(base + GW_ORDERS, {
        method: "POST", headers: { ...GW_HEADERS, cookie },
        body: JSON.stringify({ status: [], limit: 50, offset, from: now - days * 864e5, to: now + 6e5, user_id: "", order_amount: { min: 0, max: 10000000 }, courier: [], source: ["KC"], warehouse: [] }),
      });
      text = await res.text();
    } catch (_) { break; }
    const setC = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : [];
    let j = null; try { j = JSON.parse(text); } catch (_) {}
    if (res.status !== 200 || !j || j.status !== "OK" || !j.data) break;
    if (setC.length) { cookie = mergeSetCookies(cookie, setC); await setSetting(env, "GW_COOKIE", cookie); }
    const batch = j.data.data || [];
    all = all.concat(batch);
    if (batch.length < 50) break;
  }
  if (!all.length) return { ok: true, n: 0 };
  const r = await upsertOrders(env, all, now);
  await computeRepeats(env).catch(() => {});
  await setSetting(env, "order_sweep_ts", String(now));
  await setSetting(env, "order_sweep", JSON.stringify({ ts: now, n: all.length, statusFixed: r.statusChanges.length, newFound: r.newOrders.length }));
  return { ok: true, n: all.length, statusFixed: r.statusChanges.length };
}

// REPEAT-ORDER detection: same buyer (naam + pincode) ka pehle ka order id link karo.
// repeat_of = usi buyer ka sabse recent EARLIER order (chronology = numeric order id).
function normKey(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, " ").trim().replace(/\s+/g, " "); }
// RTO/return/cancel/reject/undelivered = "bura" prior — isse repeat count nahi hota (customer ne liya hi nahi)
function isBadPrior(status) { return /rto|return|reject|cancel|undeliver/i.test(String(status || "")); }
async function computeRepeats(env) {
  await ensureDetailCol(env);
  const rows = (await env.DB.prepare("SELECT id,customer,city,status,detail FROM orders").all()).results;
  const parsed = [];
  for (const r of rows) {
    let d = {}; try { d = JSON.parse(r.detail || "{}"); } catch (_) {}
    const name = normKey(d.customer || r.customer || "");
    const pin = String(d.pincode || "").replace(/\D/g, "");
    const loc = pin || normKey(d.city || r.city || "");
    if (!name || !loc) { parsed.push({ id: r.id, key: null }); continue; }
    parsed.push({ id: r.id, key: name + "|" + loc, bad: isBadPrior(r.status), t: Number(String(r.id).replace(/\D/g, "")) || 0 });
  }
  parsed.sort((a, b) => (a.t || 0) - (b.t || 0));
  const lastGood = new Map(), lastBad = new Map(), upd = [];
  for (const o of parsed) {
    // repeat_of = usi buyer ka sabse recent GOOD (delivered/in-transit/live) prior; agar koi good prior nahi par bura prior hai → prior_rto (warning, repeat nahi)
    const good = o.key ? lastGood.get(o.key) : null;
    const bad = o.key ? lastBad.get(o.key) : null;
    const repeatOf = good || null;
    const priorRto = (!good && bad) ? bad : null;
    upd.push(env.DB.prepare("UPDATE orders SET repeat_of=?, prior_rto=? WHERE id=?").bind(repeatOf, priorRto, o.id));
    if (o.key) { if (o.bad) lastBad.set(o.key, o.id); else lastGood.set(o.key, o.id); }
  }
  for (let i = 0; i < upd.length; i += 50) await env.DB.batch(upd.slice(i, i + 50));
}

/* ============ SETTLEMENT / FINANCE (A+B+C) ============ */
// number-or-zero: "₹1,234.50", "-68.40", null sab handle kare
function nz(v) { if (v == null) return 0; const n = Number(String(v).replace(/[^0-9.\-]/g, "")); return isFinite(n) ? n : 0; }
const IST_OFF = 5.5 * 3600e3;
// IST week ka Monday 00:00 (real UTC ms); Kirana weeks Mon–Sun, paid agle Thursday (Sunday+4)
function weekMonday(ts) {
  const d = new Date(ts + IST_OFF);
  const diff = (d.getUTCDay() + 6) % 7; // Monday=0
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - diff * 864e5 - IST_OFF;
}
function weekKeyOf(ts) { const m = new Date(weekMonday(ts) + IST_OFF); return m.toISOString().slice(0, 10); }
function keyToMs(key) { return Date.parse(key + "T00:00:00Z") - IST_OFF; }
// order ka delivered/closed timestamp — history me delivered entry ka t, warna updated_at
function deliveredTs(o) {
  try { const h = JSON.parse(o.history || "[]"); for (let i = h.length - 1; i >= 0; i--) if (/deliver/i.test(h[i].s || "") && !/rto/i.test(h[i].s || "")) return h[i].t; } catch (_) {}
  return Number(o.updated_at) || Number(o.first_seen) || 0;
}
// COD fee: ₹20 ya 1% (jo zyada), >₹2000 pe 1%; prepaid 0
function estCodFee(amount, payment) { if (!/cod/i.test(payment || "")) return 0; return amount > 2000 ? Math.round(amount * 0.01) : 20; }
// charge columns Excel me NEGATIVE hote hain (deduction) — hamesha magnitude (positive) lo
function pos(v) { return Math.abs(nz(v)); }
// weight band index (rate-card slabs): 0–3, 3–5, 5–8, 8–10, 10+ ; -1 = weight pata nahi
function wBand(w) { w = Number(w) || 0; if (w <= 0) return -1; if (w <= 3) return 0; if (w <= 5) return 1; if (w <= 8) return 2; if (w <= 10) return 3; return 4; }
// invoice-value bands (weight ka proxy jab charged_weight na mile) — spice brand me invoice ≈ weight
const INVB = [500, 800, 1200, 1800, 2800];
function invBand(v) { v = Number(v) || 0; for (let i = 0; i < INVB.length; i++) if (v < INVB[i]) return i; return INVB.length; }
function invBandLabel(i) { const lo = i === 0 ? 0 : INVB[i - 1]; const hi = INVB[i]; return hi ? ("₹" + lo + "-" + hi) : ("₹" + lo + "+"); }
function median(arr) { if (!arr || !arr.length) return 0; const a = arr.slice().sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; }
// Settlement: SETTLED payouts Kirana se group-by-PAYOUT-ID (exact, per-order), + PENDING bucket (delivered par abhi settle nahi — projected).
async function computeSettlement(env) {
  await ensureDetailCol(env);
  const orders = (await env.DB.prepare("SELECT id,status,amount,payment,history,updated_at,first_seen,customer,detail,weight FROM orders").all()).results;
  let finRows = []; try { finRows = (await env.DB.prepare("SELECT * FROM fin_orders").all()).results; } catch (_) {}
  let payRows = []; try { payRows = (await env.DB.prepare("SELECT * FROM fin_payouts").all()).results; } catch (_) {}
  // fin_orders ko payout_id se index karo + settled order-id set
  const finByPayout = {}, settledIds = new Set();
  for (const r of finRows) if (r.payout_id) { (finByPayout[String(r.payout_id)] || (finByPayout[String(r.payout_id)] = [])).push(r); settledIds.add(String(r.order_id)); }
  // DB orders ka state + weight index (zone/weight pending orders ke liye)
  const dbState = {}, dbWeight = {};
  for (const o of orders) { if (o.weight && o.weight > 0) dbWeight[String(o.id)] = Number(o.weight); try { const dd = JSON.parse(o.detail || "{}"); if (dd.state) dbState[String(o.id)] = String(dd.state).trim().toLowerCase(); if (!dbWeight[String(o.id)] && dd.weight > 0) dbWeight[String(o.id)] = Number(dd.weight); } catch (_) {} }
  // LEARN from settled fin_orders (abs): commission rate + shipping ko (zone × weight-band) se, aapke asli data se — v1/v2 card khud adjust
  let sInv = 0, sComm = 0, sShip = 0, nShip = 0;
  const shipZB = {}, zoneByStateCnt = {}, zoneAvg = {}, shipZI = {}, shipI = {};
  for (const r of finRows) {
    if (!r.payout_id) continue;
    const iv = pos(r.invoice_val);
    if (iv > 0) { sInv += iv; sComm += pos(r.commission); }
    const ship = pos(r.shipping); if (r.shipping != null) { sShip += ship; nShip++; }
    const zone = (r.zone || "").trim() || null; const w = nz(r.weight_charged);
    if (ship > 0 && iv > 0) { const ib = invBand(iv); (shipI[ib] || (shipI[ib] = [])).push(ship); if (zone) { const zk = zone + "#" + ib; (shipZI[zk] || (shipZI[zk] = [])).push(ship); } }
    if (zone && ship > 0) {
      (zoneAvg[zone] || (zoneAvg[zone] = [])).push(ship);
      const b = wBand(w); if (b >= 0) { const key = zone + "#" + b; (shipZB[key] || (shipZB[key] = [])).push(ship); }
      // state->zone seekho (settled order ko DB state se match karke)
      const st = dbState[String(r.order_id)]; if (st) { (zoneByStateCnt[st] || (zoneByStateCnt[st] = {}))[zone] = (zoneByStateCnt[st][zone] || 0) + 1; }
    }
  }
  const commRate = sInv > 0 ? sComm / sInv : 0.08;
  const avgShip = nShip > 0 ? sShip / nShip : 70;
  const learned = nShip > 0;
  // har zone/band ka median + per-zone median
  const shipZBMed = {}; for (const k in shipZB) shipZBMed[k] = median(shipZB[k]);
  const zoneMed = {}; for (const z in zoneAvg) zoneMed[z] = median(zoneAvg[z]);
  const shipZIMed = {}; for (const k in shipZI) if (shipZI[k].length >= 2) shipZIMed[k] = median(shipZI[k]); // zone × invoice-band (≥2 samples)
  const shipIMed = {}; for (const k in shipI) shipIMed[k] = median(shipI[k]); // invoice-band (any zone)
  const zoneByState = {}; for (const st in zoneByStateCnt) { let best = null, bc = -1; for (const z in zoneByStateCnt[st]) if (zoneByStateCnt[st][z] > bc) { bc = zoneByStateCnt[st][z]; best = z; } zoneByState[st] = best; }
  // pending order ka shipping estimate: zone (state se) × weight-band, warna per-zone median, warna overall
  const estShip = (o, detail) => {
    const id = String(o.id); const w = dbWeight[id] || (detail && detail.weight) || 0;
    let zone = (detail && detail.zone) || null;
    const st = (detail && detail.state) ? String(detail.state).trim().toLowerCase() : dbState[id];
    if (!zone && st) zone = zoneByState[st];
    if (!zone) zone = "National";
    const inv = Number(o.amount) || 0; const ib = invBand(inv);
    const b = wBand(w);
    let ship = null, basis = "";
    if (b >= 0 && shipZBMed[zone + "#" + b] != null) { ship = shipZBMed[zone + "#" + b]; basis = w.toFixed(1) + "kg · " + zone; }        // best: asli weight × zone
    else if (shipZIMed[zone + "#" + ib] != null) { ship = shipZIMed[zone + "#" + ib]; basis = zone + " · " + invBandLabel(ib) + " jaisa"; } // weight nahi: zone × invoice-size
    else if (shipIMed[ib] != null) { ship = shipIMed[ib]; basis = invBandLabel(ib) + " jaisa"; }                                            // invoice-size (any zone)
    else if (zoneMed[zone] != null) { ship = zoneMed[zone]; basis = zone + " avg"; }
    else { ship = avgShip; basis = "overall avg"; }
    return { ship, zone, weight: w, basis };
  };

  // ===== SETTLED PAYOUTS (exact) — API payout + per-order from Excel grouped by payout_code =====
  const payouts = payRows.map((p) => {
    const code = p.payout_code || null;
    const ords = ((code && finByPayout[code]) ? finByPayout[code] : []).map((r) => ({
      id: String(r.order_id), closed: r.closed_date || null, invoice: pos(r.invoice_val),
      commission: pos(r.commission), shipping: pos(r.shipping), cod: pos(r.cod_fee), gst: pos(r.gst_fees),
      penalty: pos(r.late_penalty), rebate: pos(r.early_rebate), final: nz(r.final_amt), zone: r.zone || null, weight: nz(r.weight_charged),
    })).sort((a, b) => b.final - a.final);
    const ms = keyToMs(p.week_start); const sun = ms + 6 * 864e5; const payDate = ms + 10 * 864e5;
    const settlement = nz(p.settlement), tds = nz(p.tds), tcs = nz(p.tcs), cancel = nz(p.cancel_fee), other = nz(p.other);
    const net = p.net_paid != null ? nz(p.net_paid) : settlement - tds - tcs - cancel - other;
    const agg = ords.reduce((a, o) => { a.gross += o.invoice; a.commission += o.commission; a.shipping += o.shipping; a.cod += o.cod; a.gst += o.gst; a.penalty += o.penalty; a.rebate += o.rebate; return a; }, { gross: 0, commission: 0, shipping: 0, cod: 0, gst: 0, penalty: 0, rebate: 0 });
    return {
      payout_code: code, weekStart: ms, weekEnd: sun, payDate, settlement, tds, tcs, cancelFee: cancel, other, net,
      orderCount: p.order_count || ords.length, utr: p.utr || null, acct: p.acct || null, status: p.status || null,
      hasOrders: ords.length > 0, orders: ords, exact: true,
      gross: agg.gross, commission: agg.commission, shipping: agg.shipping, cod: agg.cod, gstFees: agg.gst, penalty: agg.penalty, rebate: agg.rebate,
      roundComm: Math.round(agg.commission), roundShip: Math.round(agg.shipping), roundCod: Math.round(agg.cod), roundGst: Math.round(agg.gst), roundPen: Math.round(agg.penalty), roundReb: Math.round(agg.rebate), roundSettle: Math.round(settlement),
    };
  }).sort((a, b) => b.weekStart - a.weekStart);

  // ===== PENDING (delivered par abhi kisi payout me nahi) — projected, per order =====
  const cutoff = payouts.length ? Math.max.apply(null, payouts.map((p) => p.weekEnd)) : 0; // iss tareekh tak ke delivered already paid
  const pend = [];
  for (const o of orders) {
    if (!/deliver/i.test(o.status || "") || /rto/i.test(o.status || "")) continue;
    if (settledIds.has(String(o.id))) continue;
    const t = deliveredTs(o);
    if (cutoff && t && t <= cutoff) continue; // paid week me aa gaya tha
    let detail = {}; try { detail = JSON.parse(o.detail || "{}"); } catch (_) {}
    const inv = Number(o.amount) || 0; const comm = inv * commRate;
    const es = estShip(o, detail); const ship = es.ship;
    const cod = estCodFee(inv, o.payment); const gst = 0.18 * (comm + ship + cod);
    pend.push({ id: String(o.id), closed: t ? new Date(t + IST_OFF).toISOString().slice(0, 10) : null, customer: detail.customer || o.customer || "", invoice: inv, commission: comm, shipping: ship, cod, gst, final: inv - comm - ship - cod - gst, projected: true, weight: es.weight || null, zone: es.zone, shipBasis: es.basis });
  }
  pend.sort((a, b) => b.final - a.final);
  const pa = pend.reduce((a, o) => { a.gross += o.invoice; a.commission += o.commission; a.shipping += o.shipping; a.cod += o.cod; a.gst += o.gst; a.settlement += o.final; return a; }, { gross: 0, commission: 0, shipping: 0, cod: 0, gst: 0, settlement: 0 });
  // agla payout Thursday (aaj ke hafte ka Sunday+4)
  const nowMs = Date.now(); const wkMs = weekMonday(nowMs);
  const pending = pend.length ? {
    count: pend.length, gross: pa.gross, commission: pa.commission, shipping: pa.shipping, cod: pa.cod, gstFees: pa.gst, settlement: pa.settlement,
    roundComm: Math.round(pa.commission), roundShip: Math.round(pa.shipping), roundCod: Math.round(pa.cod), roundGst: Math.round(pa.gst), roundSettle: Math.round(pa.settlement),
    payDate: wkMs + 10 * 864e5, orders: pend, projected: true,
  } : null;

  return { pending, payouts, learned, commRate, avgShip, now: Date.now() };
}

// REGIONS: state/city/area wise orders, sales (delivered), RTO — demand + RTO map ke liye
function titleCase(s) { s = String(s || "").trim(); if (!s) return ""; return s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()); }
async function computeRegions(env) {
  await ensureDetailCol(env);
  const orders = (await env.DB.prepare("SELECT amount,status,detail FROM orders").all()).results;
  const parsed = orders.map((o) => { let d = {}; try { d = JSON.parse(o.detail || "{}"); } catch (_) {} return { amt: Number(o.amount) || 0, st: o.status || "", state: titleCase(d.state), city: titleCase(d.city), area: titleCase(d.district || d.area || "") }; });
  const agg = (key) => {
    const m = {};
    for (const o of parsed) { const k = o[key]; if (!k) continue; const e = m[k] || (m[k] = { name: k, orders: 0, sales: 0, delivered: 0, rto: 0, pending: 0 }); e.orders++; if (/rto|return|reject|undeliver/i.test(o.st)) e.rto++; else if (/deliver/i.test(o.st)) { e.delivered++; e.sales += o.amt; } else e.pending++; }
    return Object.values(m).map((e) => ({ ...e, rtoPct: e.orders ? Math.round(e.rto / e.orders * 100) : 0, roundSales: Math.round(e.sales) })).sort((a, b) => b.orders - a.orders);
  };
  return { byState: agg("state"), byCity: agg("city"), byArea: agg("area"), total: parsed.length, now: Date.now() };
}

// A: Kirana finance payouts API se EXACT weekly payout pull karke fin_payouts me daalo (worker ki apni cookie se)
async function fetchFinance(env) {
  let cookie = (await getSetting(env, "GW_COOKIE")) || cookieHeaderFromState(await getSetting(env, "KC_STATE"));
  if (!cookie) return { ok: false, reason: "no-cookie" };
  const base = env.GW_BASE || "https://gateway.kirana.club";
  const now = Date.now();
  const from = new Date(now - 120 * 864e5 + IST_OFF).toISOString().slice(0, 10);
  const to = new Date(now + 864e5 + IST_OFF).toISOString().slice(0, 10);
  let res, text;
  try {
    res = await fetch(`${base}/dlg/auth/v1/b2b/seller/finance/payouts?from=${from}&to=${to}&limit=200`, {
      headers: { ...GW_HEADERS, cookie },
    });
    text = await res.text();
  } catch (e) { return { ok: false, reason: "fetch" }; }
  const setC = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : [];
  if (setC.length) { cookie = mergeSetCookies(cookie, setC); await setSetting(env, "GW_COOKIE", cookie); }
  let j = null; try { j = JSON.parse(text); } catch (_) {}
  if (!j || j.status !== "OK" || !j.data || !Array.isArray(j.data.payouts)) return { ok: false, reason: "bad-response", httpStatus: res.status };
  const st = []; let n = 0;
  for (const p of j.data.payouts) {
    const key = String(p.week_start || "").trim(); if (!key) continue;
    const adj = p.adjustments || [];
    const sumCat = (re) => adj.filter((a) => re.test(String(a.category || a.label || ""))).reduce((s, a) => s + Math.abs(nz(a.amount)), 0);
    const tds = sumCat(/tds/i), tcs = sumCat(/tcs/i), cancel = sumCat(/cancel/i);
    const other = Math.max(0, Math.abs(nz(p.adjustments_amount)) - tds - tcs - cancel);
    st.push(env.DB.prepare(`INSERT OR REPLACE INTO fin_payouts(week_start,settlement,tds,tcs,cancel_fee,other,net_paid,pay_date,utr,order_count,acct,status,payout_code,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(key, nz(p.settlement_amount), tds, tcs, cancel, other, nz(p.amount != null ? p.amount : p.paid_amount), p.transferred_on || p.settlement_date || null, p.utr || null, Math.round(nz(p.order_count)) || 0, p.account_last4 ? "••••" + p.account_last4 : null, p.status || null, p.payout_code || null, now));
    n++;
  }
  for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  await setSetting(env, "fin_sync_ts", String(now));
  return { ok: true, weeks: n };
}

async function cronTick(env) {
  const now = Date.now();
  if (isQuiet(now)) return; // raat: silent

  // TOKEN KEEP-ALIVE: access token ~1h me expire hota hai — expiry se pehle hi refresh kar lo,
  // taaki fast lane/write kabhi 401 na kare. (refresh endpoint confirmed, Bearer refresh token)
  const accExp = accessExpFromState(await getSetting(env, "KC_STATE"));
  if (accExp != null && accExp < Math.floor(now / 1000) + 600) await refreshAccessToken(env).catch(() => {});

  // FAST LANE: har tick (5 min) seedhe API se new order check — real-time alert
  await directNewOrderPoll(env).catch(() => {});

  // HEAVY LANE (browser, full data): sirf har 30 min (:00 aur :30 ke paas)
  if (istMinutes(now) % 30 >= 5) return;

  await env.DB.prepare("DELETE FROM runs WHERE ts < ?").bind(now - 90 * 864e5).run();
  await env.DB.prepare("DELETE FROM events WHERE ts < ? AND type IN ('metric','info')").bind(now - 180 * 864e5).run();
  await ensureCleanupTable(env);
  await env.DB.prepare("DELETE FROM cleanup_log WHERE ts < ?").bind(now - 31 * 864e5).run();
  await env.DB.prepare("DELETE FROM notifications WHERE ts < ?").bind(now - 7 * 864e5).run();
  const last = await env.DB.prepare("SELECT ts FROM runs ORDER BY ts DESC LIMIT 1").first();
  if (istMinutes(now) >= 8 * 60 + 45 && last && now - last.ts > 75 * 60000 && !(await getSetting(env, "stale_alerted"))) {
    await setSetting(env, "stale_alerted", "1");
    const mins = Math.round((now - last.ts) / 60000);
    await env.DB.prepare("INSERT INTO events(ts,type,title) VALUES(?,?,?)").bind(now, "error", `${mins} min se koi check nahi aaya`).run();
    await sendMail(env, "[Kirana Club] ⚠ Monitor ruka hua hai",
      emailHtml({ kind: "error", code: "STALE", message: `Pichhle ${mins} minute se koi check complete nahi hua. GitHub Actions ka run dekhiye.`, env, now }), "alert");
    await pushNotify(env, "alert", "⚠️ Monitor ruka hua hai", `${mins} min se koi check nahi hua`);
  }
  await fetchInsights(env).catch(() => {});
  await fetchRatings(env).catch(() => {});
  await checkScheduledOOS(env).catch(() => {});
  await syncPortalStatus(env).catch(() => {});
  // purane orders ka status refresh + backfill + repeat compute — har ~2 ghante (cron halka rahe)
  if (now - Number((await getSetting(env, "order_sweep_ts")) || 0) > 110 * 60000) await sweepOrdersWide(env).catch(() => {});
  // Kirana finance payouts (A) — har ~2 ghante exact weekly payout pull
  if (now - Number((await getSetting(env, "fin_sync_ts")) || 0) > 110 * 60000) await fetchFinance(env).catch(() => {});
  await enrichOrderItems(env, 10).catch(() => {});
  await maybeSendLowDigest(env).catch(() => {});
  await dispatch(env);
}

// ---------------- Push notifications (web app, Android + iPhone) ----------------
const inr = (a) => (a != null ? "₹" + Number(a).toLocaleString("en-IN") : "");
const b64u = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function buildNotice(changes, metrics) {
  const no = changes.filter((c) => c.type === "new_order");
  const st = changes.filter((c) => c.type === "status");
  const ot = changes.filter((c) => c.type !== "new_order" && c.type !== "status");
  const today = metrics["Today's Sales"];
  const tail = today != null ? `Aaj ki sale: ${inr(today)}` : "";
  const icon = (s) => (/rto|return|exception|ndr/i.test(s) ? "🔴" : /cancel/i.test(s) ? "⚪" : /deliver/i.test(s) ? "✅" : "🚚");
  if (no.length) {
    const c = no[0];
    const title = no.length === 1
      ? `🆕 New order #${c.id} · ${inr(c.amount)}`
      : `🆕 ${no.length} naye orders · ${inr(no.reduce((a, x) => a + (x.amount || 0), 0))}`;
    const lines = no.length === 1
      ? [[c.customer, c.city].filter(Boolean).join(", ") + (c.payment ? ` · ${c.payment}` : "")]
      : no.slice(0, 4).map((x) => `#${x.id} ${inr(x.amount)} · ${x.customer || ""}`);
    if (st.length + ot.length) lines.push(`+${st.length + ot.length} aur update`);
    if (tail) lines.push(tail);
    return { kind: "order", title, body: lines.join("\n") };
  }
  if (st.length) {
    const c = st[0];
    const title = st.length === 1 ? `${icon(c.to)} #${c.id}: ${c.to}` : `🚚 ${st.length} orders ka status badla`;
    const lines = st.slice(0, 4).map((x) => `${icon(x.to)} #${x.id}: ${x.from} → ${x.to}`);
    if (st.length === 1 && c.customer) lines[0] += ` · ${c.customer}`;
    if (st.length > 4) lines.push(`…aur ${st.length - 4}`);
    if (ot.length) lines.push(`+${ot.length} aur update`);
    return { kind: "change", title, body: lines.join("\n") };
  }
  return { kind: "change", title: "🔔 Kirana Club update", body: ot.slice(0, 4).map((c) => describe(c)).join("\n") };
}

async function vapid(env) {
  const saved = await getSetting(env, "VAPID");
  if (saved) return JSON.parse(saved);
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const v = { priv: await crypto.subtle.exportKey("jwk", kp.privateKey), pub: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)) };
  await setSetting(env, "VAPID", JSON.stringify(v));
  return v;
}

async function pushOne(env, endpoint, v) {
  const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ typ: "JWT", alg: "ES256" }) + "." +
    enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:noreply@anaghmasale.com" });
  const key = await crypto.subtle.importKey("jwk", v.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned));
  return fetch(endpoint, {
    method: "POST",
    headers: { authorization: `vapid t=${unsigned}.${b64u(sig)}, k=${v.pub}`, TTL: "86400", Urgency: "high", "content-length": "0" },
  });
}

// Notification ka text DB mein, phone ko sirf "jago" signal; app ka service worker text yahan se padhta hai
async function pushNotify(env, kind, title, body) {
  try {
    await env.DB.prepare("INSERT INTO notifications(ts,kind,title,body) VALUES(?,?,?,?)").bind(Date.now(), kind, title, body || "").run();
    const subs = (await env.DB.prepare("SELECT endpoint FROM push_subs").all()).results;
    if (!subs.length) return { sent: 0 };
    const v = await vapid(env);
    let sent = 0;
    for (const s of subs) {
      const r = await pushOne(env, s.endpoint, v).catch(() => null);
      if (r && (r.status === 404 || r.status === 410))
        await env.DB.prepare("DELETE FROM push_subs WHERE endpoint=?").bind(s.endpoint).run();
      else if (r && r.status < 300) sent++;
    }
    return { sent, total: subs.length };
  } catch (_) {
    return { sent: 0 };
  }
}

// Cold-start splash — instant, animated (Anagh branding + shoppers queue). Sirf cold start; warm session turant skip.
const SPLASH_HTML = `<!doctype html><html lang="hi" style="background:#4e1f0c"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#4e1f0c"><title>Anagh Masale</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{height:100%;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
 background:radial-gradient(130% 120% at 50% 12%,#8a3b18 0%,#5a2410 52%,#2c1206 100%)}
.wrap{position:relative;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center;z-index:2}
/* udte rangeen masale */
.sp{position:absolute;bottom:-24px;border-radius:50%;opacity:0;z-index:1;filter:blur(.2px);animation:rise linear infinite;animation-fill-mode:both}
@keyframes rise{0%{transform:translateY(0) translateX(0) rotate(0);opacity:0}8%{opacity:.95}70%{opacity:.8}100%{transform:translateY(-112vh) translateX(var(--x,0)) rotate(360deg);opacity:0}}
/* emblem: ghoomta gold ring + monogram */
.emb{position:relative;width:132px;height:132px;display:grid;place-items:center;animation:pop .8s cubic-bezier(.2,1.4,.4,1) both}
.ring{position:absolute;inset:0;border-radius:50%;background:conic-gradient(from 0deg,#FFE3A6,#E79A2B 35%,transparent 62%,transparent);animation:spin 1.15s linear infinite;
 -webkit-mask:radial-gradient(circle,transparent 58px,#000 59px);mask:radial-gradient(circle,transparent 58px,#000 59px)}
.ring2{position:absolute;inset:9px;border-radius:50%;border:1.5px dashed rgba(255,214,150,.35);animation:spin 9s linear infinite reverse}
.core{position:relative;width:104px;height:104px;border-radius:50%;display:grid;place-items:center;
 background:radial-gradient(circle at 50% 35%,#7a3417,#3c1708);box-shadow:0 0 0 1px rgba(255,214,150,.18),0 10px 30px rgba(0,0,0,.45),inset 0 2px 10px rgba(255,180,100,.18);animation:glow 2.2s ease-in-out infinite}
.mono{font-family:Georgia,serif;font-size:60px;font-weight:700;line-height:1;background:linear-gradient(180deg,#FFE9C2,#E79A2B);-webkit-background-clip:text;background-clip:text;color:transparent;margin-top:4px}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes glow{0%,100%{box-shadow:0 0 0 1px rgba(255,214,150,.18),0 10px 30px rgba(0,0,0,.45),inset 0 2px 10px rgba(255,180,100,.14)}50%{box-shadow:0 0 0 1px rgba(255,214,150,.3),0 12px 38px rgba(0,0,0,.5),inset 0 2px 16px rgba(255,190,110,.3)}}
@keyframes pop{0%{transform:scale(.4);opacity:0}60%{transform:scale(1.08)}100%{transform:scale(1);opacity:1}}
/* wordmark shimmer */
.word{margin-top:30px;font-family:Georgia,"Times New Roman",serif;font-size:34px;font-weight:700;letter-spacing:3px;
 background:linear-gradient(90deg,#E79A2B 0%,#FFF1D6 48%,#E79A2B 100%);background-size:220% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;
 opacity:0;animation:up .7s .25s ease both,shine 2.8s linear infinite}
.sub{margin-top:9px;font-size:12px;letter-spacing:4px;text-transform:uppercase;color:#f0c58c;opacity:0;animation:up .7s .45s ease both}
.sub b{color:#ffdca3;font-weight:600}
@keyframes shine{to{background-position:-220% 0}}
@keyframes up{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}
/* progress */
.bar{position:relative;width:176px;height:4px;margin-top:30px;border-radius:4px;overflow:hidden;background:rgba(255,220,150,.16);opacity:0;animation:up .7s .6s ease both}
.bar i{position:absolute;top:0;left:0;height:100%;width:42%;border-radius:4px;background:linear-gradient(90deg,transparent,#FFD98A,#FFF1D6,#FFD98A,transparent);animation:slide 1.25s ease-in-out infinite}
@keyframes slide{0%{transform:translateX(-120%)}100%{transform:translateX(320%)}}
.load{margin-top:14px;font-size:12.5px;color:#e9bd86;letter-spacing:1px;opacity:0;animation:up .7s .7s ease both}
.cred{position:fixed;bottom:30px;left:0;right:0;text-align:center;font-size:11px;letter-spacing:2px;color:rgba(255,220,170,.5);opacity:0;animation:up 1s 1s ease both;z-index:2}
.cred b{color:rgba(255,224,170,.85);font-weight:600;letter-spacing:1px}
</style></head>
<body>
<span class="sp" style="left:8%;width:9px;height:9px;background:#F2B705;--x:24px;animation-duration:6.5s;animation-delay:0s"></span>
<span class="sp" style="left:18%;width:6px;height:6px;background:#E23B2E;--x:-18px;animation-duration:7.8s;animation-delay:1.2s"></span>
<span class="sp" style="left:28%;width:11px;height:11px;background:#F2762E;--x:30px;animation-duration:5.8s;animation-delay:.4s"></span>
<span class="sp" style="left:40%;width:7px;height:7px;background:#8FB339;--x:-26px;animation-duration:8.4s;animation-delay:2.1s"></span>
<span class="sp" style="left:52%;width:9px;height:9px;background:#FFCE54;--x:18px;animation-duration:6.8s;animation-delay:.9s"></span>
<span class="sp" style="left:63%;width:6px;height:6px;background:#E23B2E;--x:-22px;animation-duration:7.2s;animation-delay:1.8s"></span>
<span class="sp" style="left:72%;width:10px;height:10px;background:#F2762E;--x:28px;animation-duration:6.1s;animation-delay:.2s"></span>
<span class="sp" style="left:82%;width:7px;height:7px;background:#F2B705;--x:-20px;animation-duration:8.1s;animation-delay:1.5s"></span>
<span class="sp" style="left:90%;width:9px;height:9px;background:#8FB339;--x:16px;animation-duration:6.9s;animation-delay:2.6s"></span>
<span class="sp" style="left:34%;width:5px;height:5px;background:#FFCE54;--x:-14px;animation-duration:9s;animation-delay:3.2s"></span>
<span class="sp" style="left:58%;width:12px;height:12px;background:#F2762E;--x:22px;animation-duration:5.6s;animation-delay:3.8s"></span>
<span class="sp" style="left:14%;width:8px;height:8px;background:#FFCE54;--x:26px;animation-duration:7.5s;animation-delay:4.3s"></span>
<div class="wrap">
<div class="emb"><div class="ring"></div><div class="ring2"></div><div class="core"><span class="mono">अ</span></div></div>
<div class="word">ANAGH MASALE</div>
<div class="sub">प्रीमियम मसाले · <b>Premium Spices</b></div>
<div class="bar"><i></i></div>
<div class="load">Taiyaari ho rahi hai…</div>
</div>
<div class="cred">Crafted by <b>Seamlyn</b></div>
<script>
(function(){var go=function(){location.replace("/?full=1");};
try{if(sessionStorage.getItem("kc_warm")){go();return;}sessionStorage.setItem("kc_warm","1");}catch(e){}
setTimeout(go,500);})();
</script></body></html>`;

const SW_JS = `
const KC_CACHE = "kc-shell-v3";
const KC_STATIC = ["/icon.png", "/icon.svg", "/manifest.webmanifest"];
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter((k) => k !== KC_CACHE).map((k) => caches.delete(k)));
  await self.clients.claim();
})()));
// App turant khule: shell cache se instant, fresh background me (stale-while-revalidate). Blank/black screen khatam.
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  let url; try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return; // live data: hamesha network
  if (KC_STATIC.indexOf(url.pathname) !== -1) { // icons/manifest: cache-first
    e.respondWith((async () => {
      const c = await caches.open(KC_CACHE);
      const hit = await c.match(url.pathname);
      if (hit) { e.waitUntil(fetch(req).then((r) => { if (r && r.ok) c.put(url.pathname, r.clone()); }).catch(() => {})); return hit; }
      try { const r = await fetch(req); if (r && r.ok) c.put(url.pathname, r.clone()); return r; } catch (_) { return Response.error(); }
    })());
    return;
  }
  const isDoc = req.mode === "navigate" || (req.headers.get("accept") || "").indexOf("text/html") !== -1;
  if (isDoc) {
    const isSplash = url.pathname === "/" && url.search.indexOf("full") === -1;
    if (isSplash) { // cold-start splash: CACHE-FIRST = instant animated screen (static, stale ok)
      e.respondWith((async () => {
        const c = await caches.open(KC_CACHE);
        const hit = await c.match("/__splash");
        if (hit) { e.waitUntil(fetch(req).then((r) => { if (r && r.ok) c.put("/__splash", r.clone()); }).catch(() => {})); return hit; }
        try { const r = await fetch(req); if (r && r.status === 200) c.put("/__splash", r.clone()); return r; } catch (_) { return Response.error(); }
      })());
      return;
    }
    // asli dashboard (?full=1) + baaki docs: NETWORK-FIRST — reload hamesha fresh; cache sirf offline fallback
    e.respondWith((async () => {
      const c = await caches.open(KC_CACHE);
      try {
        const r = await fetch(req);
        if (r && r.status === 200 && (r.headers.get("content-type") || "").indexOf("text/html") !== -1) c.put("/__shell", r.clone());
        return r;
      } catch (_) {
        return (await c.match("/__shell")) || Response.error();
      }
    })());
    return;
  }
});
self.addEventListener("push", (e) => {
  e.waitUntil((async () => {
    let n = { id: Date.now(), kind: "change", title: "Kirana Club update", body: "Dashboard kholiye" };
    try {
      const r = await fetch("/api/notify/latest", { credentials: "include", cache: "no-store" });
      if (r.ok) { const j = await r.json(); if (j && j.title) n = j; }
    } catch (_) {}
    const order = n.kind === "order", quiet = n.kind === "quiet";
    if (quiet) {
      const old = await self.registration.getNotifications({ tag: "kc-quiet" });
      old.forEach((x) => x.close());
    }
    const cs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // App khula/focused ho to OS (black) notification mat dikhao — sirf in-app toast (jo swipe hota hai). Band/background pe hi OS notif.
    const appOpen = cs.some((c) => c.focused || c.visibilityState === "visible");
    if (!appOpen) {
      await self.registration.showNotification(n.title, quiet
        ? { body: n.body, tag: "kc-quiet", renotify: false, silent: true, icon: "/icon.png", badge: "/icon.png", data: { url: "/" } }
        : { body: n.body, tag: "kc-" + n.id, renotify: true, icon: "/icon.png", badge: "/icon.png",
            vibrate: order ? [300, 120, 300, 120, 700] : [200, 100, 200], requireInteraction: false, data: { url: "/" } });
    }
    cs.forEach((c) => c.postMessage({ type: "kc-notify", n }));
  })());
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const cs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of cs) { if ("focus" in c) { try { await c.navigate("/"); } catch (_) {} return c.focus(); } }
    return self.clients.openWindow("/");
  })());
});`;

let cleanupReady = false;
async function ensureCleanupTable(env) {
  if (cleanupReady) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS cleanup_log (msg_id TEXT PRIMARY KEY, ts INTEGER NOT NULL, mail_ts INTEGER, subject TEXT)").run();
  cleanupReady = true;
}
const d_lastEvent = (evs) => (evs[0] ? { id: evs[0].id } : { id: 0 });

// ---------------- helpers ----------------
// Mail type ke hisaab se bhejne wale ka naam + "+tag" address (Gmail filter/label ke liye)
const MAIL_KIND = {
  order: "🆕 KC New Order",
  change: "🔔 KC Update",
  quiet: "KC No Change",
  alert: "⚠️ KC Alert",
};
async function sendMail(env, subject, htmlBody, tag = "change") {
  if (!env.RESEND_API_KEY || !env.MAIL_TO) return;
  const fromAddr = (env.MAIL_FROM.match(/<([^>]+)>/) || [null, env.MAIL_FROM])[1];
  const from = `${MAIL_KIND[tag] || "Kirana Monitor"} <${fromAddr}>`;
  const to = env.MAIL_TO.split(",").map((s) => s.trim()).filter(Boolean)
    .map((a) => (/@gmail\.com$/i.test(a) ? a.replace("@", `+kc-${tag}@`) : a));
  try {
    await fetch(env.RESEND_URL || "https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to, subject, html: htmlBody }),
    });
  } catch (_) {}
}

const getSetting = async (env, k) =>
  (await env.DB.prepare("SELECT v FROM settings WHERE k=?").bind(k).first())?.v || null;
const setSetting = (env, k, v) =>
  env.DB.prepare("INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, v).run();

async function sign(env, msg) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(env.DASH_PASSWORD + "|kc"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function authed(req, env) {
  const m = (req.headers.get("cookie") || "").match(/(?:^|;\s*)kc=([^;]+)/);
  if (!m || !env.DASH_PASSWORD) return false;
  const [exp, sig] = m[1].split(".");
  if (!exp || Number(exp) < Date.now()) return false;
  return sig === (await sign(env, exp));
}
const html = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
const redirect = (to) => new Response(null, { status: 303, headers: { location: to } });

const ICON_PNG = "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAAO8klEQVR4Xu2deXRTVR7H30vSNEmTtumebjRpoRRoC4iy6cwUAYWDMiDDPrLJgCgioijbUVAZOAiOyKaiMqPIKoPgHAZmQGURgdJCp3SBbnTfm7RpkmadE+rUDm3f792XkNd6fp9/e+99fb/3zffe97vLoy/OH0EhSGcIMCxIV6A4EBQHQg46B4LOgZCDzoGgcyDkoHMg6BwIOegcCDoHQg46B4LOgZCDzoGgcyDkoHMg6BwIOegcCDoHQg46B4LOgZCDzoGgcyDkoHMg6BwIOegcCDoHQg46B4LOgZCDzoGgcyDkoHMg6BwIOegcCDoHQg46B4LOgZCDzoGgcyDkoHMg6BwIOegcCDoHQg46B4LOgZCDzoGgcyDkoHMg6BwIOegcCDoHQg46B4LOgZCDzoGgcyDkoHMg6BwIOegcCDoHQg46B4LOgZAjIq+CsIOmpaFRCk1/WbhaEhblHRDqpVCKZHKByIsSCGwmg82gt5qarfpGQ1lBc/EdffFtQ3mhw2ph17on6BbiCBoyKv75txlu16ytvbZioovxoAUC9YyXVaOegdtx2IuO7C47/RVcsgMCsXdA8siAgY/5DxjqJffrqgWRTCGSKbzv/dmv7+DWYjajvi7tfM1PZ3Q51x12O4eru5duIQ6fXn2Y70p/N9fF2xZKfeIXb1AOGAa2YzMZcj96syHjR7DkfcjC1eFjpgY9MlookZHWbUUolYeMHB8ycrxZW1ty4rOqCyf5lUj3EEd0b0AcRdncwt2Kd5Cq37ItsnA12Iippjx7+0pDeSFYsj0+UXHRk/4UkDySqBYDYv+g2GdXqkb/ofDQh9rMK+5qlpRuIQ55NOQcRTmkN9aGInZAwoubvHyVYAu63PScXWuseh1Ysg2ht6TXlCWqlMkUTbOvxRJZuLr/8m0l3+4rPr6XcjhY1nIj/ItD7B/k5RsAOQdHcQQPHRs3f7VzDAhRdf5E/pdbHTYrVPAX/OIHxc1bLQkOZ1+FA1ET5srC1Xf2brC1mDhUdwX+xeED2Ya5odrS2MDhJqMnLoh6ej5Y0WG3Fx3eUf6vQ2DJX6DpXpMXRY6b/SAMoyOBg38rWPxO1vaVlMOjo1T+k2Bgn9JEbhsCL3H8ovVslGEz6rM+eJVIGbRA2HvB2sjxf/SMMlpRJg2PeWYxgXzdQTdwDvBVhVAcXr7KhKWbFZr+YHxM1aVZ21caK+6CJdsQiCV9l7yrTITfejrisFqsxmabyUALRSIfX6G3hP11KYqKGDerqTCr7vr3RLVcgX9xgM5BJA5ZhKbfsi3egWFgUHTZ13N2r7U2N4Il26AFgoQXNvoPGMq+SnNpnjbzqi43zVBe1FJX1b5f8FL4+8YlKZNHBg8dIxC3pjwA1NOWNty8ZPdUooxncYhkcu8gFXNI2ItDmTgsfvHbbNIMld/9veCr9x12G/Q4/o+YqS+yVIbDbqu+dKri3NHm4jtdXcLSpK1LP1+Xfr7o8I7oSQtVKZMoGujlvQPDwkY9U37mING/zRmexQGORlvqKlm+W6oen6KevowWAPF12G2FBz6oOPc1achCRo4PHzONTS1t1rWCL7caq0rYFKYoympoKti/rS71u74vbhLJ5My1oibMqfrhG1uLkWXjrsDzgFTeK95126AFAs3sFZqZy0FlWA1NWdte4aAMWXhM7LMrwUA77PbCQ9tvbVvOXhlt6HLTMze/YDU0MV9F5OMbMPBR5jLugmdxgM4B9ilCqbzfsvecaSgIY2VxxjsLtdmpUMFO0Mx+FUyW2M0tOTveKD9ziHPCqrk07/Yn68HqQQ8/zuEWONCzxSEJUiWt/ojNOEB762rGuws5/KApigoZ/qRf/CDm4Drs9tw96+pvXuLwDNrTkHG56sK3zI34Jw4TSoHexy3wOeYQiL2lYdGcuxVFXKIzL67wBwNRcfZo4cEPuE1iCaXymKkvgJcoPPAX15XRSvGJz4JHPNmpUZmqy7TZqbrsVKJMLmf4FIdPZBzzKMFUU95VHxw8bGzcPDgv7rBZC/Zvq/zhG84BUqVMArP79ekXOIxjusLcUF1/40LQkFGtBSyN9drs67rsVG1WaktdJecb4QCv4uCW/qJpZ178qXng3Vr1upxda3S56WDJrqCFInD9h83YnPe3zZwv0SnVl04JvLx1Wana7FRDWYF7G2cPn+Jgkf66f6Ze4CXuPX9t0CPwiMxQXpS9/TVTTTn7WHQk6OFRYmUwcwslJ/dxm/phoCHjRw4LStwOn+IgfVXx8g24lxfvB0ahIeNy7sdv2ozNYElmwMSGpUlbce6oi1fptvAmDloglEXGMsXF4dDfvd1WQBYZ68yLB4SCoSw/c7Dw8E7XJzAlIRHymL7Ml6v87pjdYgb/pR4Kb+KQhauZMwfG6lKbUd8aVmXSiPhF68G8uMNqyftiS/XFf7jlYQQkQ7kmhwN87ezR8CYOFksDf17gEz56asy0pWD209Kkzdm5qvFOhruehzJ5BHNTTfmZLfVV7rpcN4Q/cbB4VaEFQs3M5WEpk8DAGUrzs7avdOObnlAi8+udzHxddyU2ui28iUMeDcyqmKpL+y3f6t/vYTB2hvLCjI2L3DsXpdD0p6HFhbqcNPB/69HwJA6a9omKYw6cZtYK74AQNsGVhkaJ/YO4pca7AlyqbreYwXmfng4/cyuS4Aih1Ic5diyVQVHOVJV6+jL3PglZBLCPwVhxl3Q5SI+DH3HIoQEHKcqk4cqk4aS1GACdg3RvS0+EH3GA6S8OOFf6CN3WS4Izgr/u95RW+BEHmDjngDQ0Knz0VA4VO0UoUzA3ZdbWuuta3RZ+xMHBOSx6XWMekMOIemqu2C/Q9VgLvSVs0iquX6ibw4M4xMpgNpsT23DY7RVnj6atmpq7e53dzLTrSyj16eWOzR1CCTBYpijKbmnp5o/WdXgQB1GfostJu/HWnIKv3rca9GZtbdnpA8z3HDJinFwNz8wxA+bpKYpyWLrRQRoPCB7EwbJPaamvyt2zLnPL0vYLGspO7bc01jPFgqY1M5e7uBcNTH/dG625f+d0d4MXcQAHLtgt5pKTn6etmVF77dx98bK1GIuPf8ocRIWmX8jwJ5nLMMMm2SqSAiPWXwE8iAPcjpC7Z13x8b12c+edetWFE8aKIubQ95ryvNBbyvnx2EwGsC64weRXgKfF4TzrCNqr2FRwiyGyzk3xR3Yxh17sFxj51FzOj8e5Sgg6D0PsH8S5/Z6Cp8UBTsaaG2rAVXf1Ny+BK0MjxkyThERyewwOmxWc4JWzWJBGSsQTM6InPgdOLHgMT4sDfFXRF/+y+ouBosM7mH/ctMhLPf0lznE0lAM9l0Kd4OKw9z6kYdHRkxdFPT1vyOajEeNmsdxa/UDxtDhA52hutzSQAX1RTs3VfzOHJiB5JJsT4joFXPMtlMr9+gx017Nxnvnxv50WIh/fmClLHtp0RJUy2Y0TAhzwtDhYOAfbgwPvHvsIPIxAPYPjhAubXZPgrgX2qGcsU8Qlti8v9gvUzF4xeOPBkBHjwN33DwiPikMglkhCgS1uLJ2DoqiW2oqKs8DKb2lYtOrxKRxi15ibDp7BFTD4N5yHNe0J+93vu9KZJEjVe8HaQRu+kIZGcbgLF/GoOHwiY5nnLKx6HdFsZ+m3fwW3pUc/PY8oW9+K3WrR3gLOeKQFwj7PrQNnYZhRpUyOnf0qUMhhN9VWuPikOeBRcYAZDpaj0TashqaSk/uYb1solfeazOU0rcpzx5hbpijnOZbcGneuURIIoict1MxeAQxsHfa8fZs8szn2PjwqDjBxzr5PaaPi3Nfgryr00fGgLjuizU5tLskD9RExbpbzpw8dynMfkuDwAa/tiJoAJ2Mqzh1jTvw8ODwrDmgBmJ71aLQNh9Vy9+s9QIBogXPChZySk5+zqRSWMinpjV2+cUlsCouVwZpZrwx+94BvH2B1O0U5z/UuOrqbTbMPArctnQJxbnGL0DAX4+AcFEXVXjsbMXa6XJ3A0LgiLjF4+BM1l0+D/2d76q5/35DxozIJ2MDi7F/iEhNX7dZlX6+7cUGbecVYWdy+HVoo8omMlasTAoek+PcdzNJmzNra7O0rmVcpPFA8Jw5ZBLDFzWYyGKtLudytw1F4eEfi6zuZ68ZMWVKfdp7NpFp78r/cOmjDQDaT+M7vHyQ85JfwkHNC32a16HVWvY4WCIQyhZfcjzRjYTe3ZH/4Or/rzTzXrcADjuI74IxGVzTevlF/4yKzOMT+QZET5jCX6UhLXWXu7nWkC81poUjsFyiL0EhVMWK/QFJlWA36W+8v533rg+fE4cb0V6cUHd0FPsLwsdM5HFXekPlT/hfvkaqKM2Zt7X82L2m8fZNzC+7Cc+KAnYNd4rwrjBV3q86fZI6LQOSlnsZlwqXq/Inbezd44DNKTfmZGRsXGUrz3fWAXcFT4qBpeOc0uyk3Boq/+RQcUgQMeozNFsuO1Fw+nfneS2ZdnSvhZsBuMRcd3pnx5+fBCWGP4SFxSEMimcd0dovZCE2Eglga68tO7QeLaWa+TAuEYLGONN7JSFszw3n8l3u/XuBw1KX9cOOtOc4Ph7m3ZdfwkDhA2zCU5oMjBjaUnT4AjvClqhjOc2Y2Y3PB/m03NsyvuXLG9ayl8xTsy/9MWzc7Z+fq+95+uwMeepUFBxwc0l+dYjebio9/Ejd3FXNwoyYuqLlyxtLEce9Jc/Gd2x+vLzqyK/TRCQHJI5wHAJFkSO1mU8Otq/XpF+pvXmJ5eDcv0BfnwxkehBnn9w/iB8nC1TJVjDQs6t7nMqTObpSmnZ8IvfcZDXNjvaG80FBWYCjNby7J6xGHRaE4kC7x0JgD6YmgOBB0DoQcdA4EnQMhB50DQedAyEHnQNA5EHLQORB0DoQcdA4EnQMhB50DQedAyEHnQNA5EHLQORB0DoQcdA4EnQMhB50DQedAyEHnQNA5EHLQORB0DoQcdA4EnQMhB50DQedAyEHnQNA5EHLQORB0DoQcdA4EnQMhB50DQedAyEHnQNA5EHLQORB0DoQcdA4EnQMhB50DQedAyEHnQNA5EHLQORB0DoQcdA4EnQMhB50DQedAyEHnQNA5EHLQORB0DoQcdA4EnQMh57+VX+z2dGxwWQAAAABJRU5ErkJggg==";
