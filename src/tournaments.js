import { getAccount } from "./auth.js";

// Tournois partagés entre comptes.
//
// Un tournoi reste local tant qu'on n'invite personne. À la première invitation
// il est copié ici (table shared_tournaments) et chaque appareil qui y participe
// le synchronise :
//  - "meta" (nom, format, équipes, niveau de stats) : le dernier à modifier gagne ;
//  - "results" (un résultat par match) : fusion match par match, le plus récent gagne,
//    une suppression est gardée comme "pierre tombale" ({del:1, ts}) pour se propager.

const MAX_SHARED_PER_OWNER = 20;
const MAX_MEMBERS = 12; // invités actifs + en attente, hors créateur
const MAX_DATA_BYTES = 200 * 1024;
const LEVELS = ["points", "base", "intermediaire", "avancees", "pro"];
const FORMATS = ["poules", "poules_finale", "tableau"];
const ID_RE = /^[a-z0-9]{6,24}$/;
const MATCH_ID_RE = /^[A-Za-z0-9_:-]{1,24}$/;
const TEAM_ID_RE = /^t\d{1,2}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const num = (v, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : null;
};
const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

// ── nettoyage des données reçues (jamais de confiance au client) ─────────
function cleanMeta(m) {
  if (!m || typeof m !== "object") return null;
  const teams = Array.isArray(m.teams) ? m.teams.slice(0, 32) : [];
  const out = {
    name: str(m.name, 40) || "Tournoi",
    format: FORMATS.includes(m.format) ? m.format : "poules_finale",
    nGroups: num(m.nGroups, 0, 8) || 0,
    qualif: num(m.qualif, 0, 8) || 0,
    page: LEVELS.includes(m.page) ? m.page : "avancees",
    created: num(m.created, 0, 4102444800000) || Date.now(),
    teams: teams.filter(t => t && TEAM_ID_RE.test(String(t.id))).map(t => ({ id: String(t.id), name: str(t.name, 30) })),
    mts: num(m.mts, 0, 4102444800000) || 0,
  };
  if (out.teams.length < 2) return null;
  return out;
}

function cleanStats(st) {
  if (!st || typeof st !== "object") return undefined;
  const o = {};
  for (const k of ["wA", "wB", "fA", "fB", "pA", "pB", "foA", "foB"]) {
    const n = num(st[k], 0, 9999);
    if (n !== null) o[k] = n;
  }
  if (Array.isArray(st.sets)) {
    o.sets = st.sets.slice(0, 5).map(s => {
      const r = {};
      for (const k of ["wA", "wB", "fA", "fB", "pA", "pB"]) r[k] = num(s && s[k], 0, 9999) || 0;
      return r;
    });
  }
  if (typeof st.dur === "string") o.dur = st.dur.slice(0, 12);
  if (typeof st.lv === "string") o.lv = st.lv.slice(0, 16);
  if (Array.isArray(st.pl)) o.pl = st.pl.slice(0, 4).map(x => str(x, 24));
  return Object.keys(o).length ? o : undefined;
}

function cleanResult(r) {
  if (!r || typeof r !== "object") return null;
  const ts = num(r.ts, 0, 4102444800000);
  if (ts === null) return null;
  if (r.del) return { del: 1, ts };
  if (r.w !== "A" && r.w !== "B") return null;
  if (!TEAM_ID_RE.test(String(r.ta)) || !TEAM_ID_RE.test(String(r.tb))) return null;
  const out = { w: r.w, ta: String(r.ta), tb: String(r.tb), ts, auto: !!r.auto };
  out.sa = r.sa === null || r.sa === undefined ? null : num(r.sa, 0, 9);
  out.sb = r.sb === null || r.sb === undefined ? null : num(r.sb, 0, 9);
  out.g = (Array.isArray(r.g) ? r.g.slice(0, 5) : [])
    .filter(x => Array.isArray(x) && x.length === 2)
    .map(x => [num(x[0], 0, 99) || 0, num(x[1], 0, 99) || 0]);
  const h = num(r.histId, 0, 4102444800000);
  if (h !== null) out.histId = h;
  if (typeof r.by === "string") out.by = r.by.slice(0, 40);
  const st = cleanStats(r.st);
  if (st) out.st = st;
  return out;
}

function parseData(raw) {
  try {
    const d = JSON.parse(raw);
    return { meta: d.meta || null, results: d.results && typeof d.results === "object" ? d.results : {} };
  } catch {
    return { meta: null, results: {} };
  }
}

async function getAccess(env, account, id) {
  const row = await env.DB.prepare("SELECT id, owner_id, owner_email, name, data, version, updated_at FROM shared_tournaments WHERE id = ?1").bind(id).first();
  if (!row) return { row: null };
  if (row.owner_id === account.id) return { row, role: "owner" };
  const mem = await env.DB.prepare("SELECT status FROM shared_tournament_members WHERE tournament_id = ?1 AND email = ?2")
    .bind(id, String(account.email).toLowerCase()).first();
  if (mem && mem.status === "active") return { row, role: "member" };
  return { row, role: null, pending: !!(mem && mem.status === "pending") };
}

async function membersOf(env, row) {
  const { results } = await env.DB.prepare("SELECT email, status FROM shared_tournament_members WHERE tournament_id = ?1 ORDER BY invited_at").bind(row.id).all();
  return [{ email: row.owner_email, status: "owner" }, ...(results || [])];
}

export async function handleTournaments(request, env, url) {
  if (!env.DB) return json({ error: "Base non configurée." }, 500);
  const path = url.pathname.replace("/api/tournaments/", "");
  const isGet = request.method === "GET";
  if (!isGet) {
    if (request.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return json({ error: "Requête refusée." }, 403);
    if (!(request.headers.get("Content-Type") || "").includes("application/json")) return json({ error: "Requête invalide." }, 400);
  }

  const account = await getAccount(request, env);
  if (!account) return json({ error: "Non connecté.", login: true }, 401);
  if (!account.verified_at) return json({ error: "Adresse e-mail non confirmée.", unverified: true }, 403);
  const myEmail = String(account.email).toLowerCase();

  let body = {};
  if (!isGet) {
    try { body = await request.json(); } catch { return json({ error: "Requête invalide." }, 400); }
  }
  const id = String((isGet ? url.searchParams.get("id") : body.id) || "");

  // ── liste : mes tournois partagés + invitations reçues ──
  if (path === "list" && isGet) {
    const owned = await env.DB.prepare("SELECT id, name, version, updated_at, owner_email FROM shared_tournaments WHERE owner_id = ?1").bind(account.id).all();
    const joined = await env.DB.prepare(
      "SELECT t.id, t.name, t.version, t.updated_at, t.owner_email FROM shared_tournament_members m JOIN shared_tournaments t ON t.id = m.tournament_id WHERE m.email = ?1 AND m.status = 'active'"
    ).bind(myEmail).all();
    const inv = await env.DB.prepare(
      "SELECT t.id, t.name, t.owner_email, m.invited_by FROM shared_tournament_members m JOIN shared_tournaments t ON t.id = m.tournament_id WHERE m.email = ?1 AND m.status = 'pending' ORDER BY m.invited_at DESC LIMIT 20"
    ).bind(myEmail).all();
    return json({
      me: myEmail,
      shared: [
        ...(owned.results || []).map(r => ({ id: r.id, name: r.name, version: r.version, role: "owner", ownerEmail: r.owner_email })),
        ...(joined.results || []).map(r => ({ id: r.id, name: r.name, version: r.version, role: "member", ownerEmail: r.owner_email })),
      ],
      invitations: (inv.results || []).map(r => ({ id: r.id, name: r.name, ownerEmail: r.owner_email, invitedBy: r.invited_by })),
    });
  }

  if (!ID_RE.test(id)) return json({ error: "Tournoi invalide." }, 400);

  // ── partager un tournoi local (création côté serveur) ──
  if (path === "share" && !isGet) {
    const existing = await env.DB.prepare("SELECT owner_id FROM shared_tournaments WHERE id = ?1").bind(id).first();
    if (existing) {
      if (existing.owner_id !== account.id) return json({ error: "Ce tournoi appartient à un autre compte." }, 403);
      return json({ ok: true, already: true });
    }
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM shared_tournaments WHERE owner_id = ?1").bind(account.id).first();
    if ((count && count.n) >= MAX_SHARED_PER_OWNER) return json({ error: "Limite de " + MAX_SHARED_PER_OWNER + " tournois partagés atteinte." }, 403);
    const meta = cleanMeta(body.meta);
    if (!meta) return json({ error: "Tournoi invalide." }, 400);
    const results = {};
    for (const [mid, r] of Object.entries(body.results && typeof body.results === "object" ? body.results : {})) {
      if (!MATCH_ID_RE.test(mid)) continue;
      const c = cleanResult(r);
      if (c) results[mid] = c;
    }
    const dataStr = JSON.stringify({ meta, results });
    if (dataStr.length > MAX_DATA_BYTES) return json({ error: "Tournoi trop volumineux." }, 413);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO shared_tournaments (id, owner_id, owner_email, name, data, version, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6)")
      .bind(id, account.id, myEmail, meta.name, dataStr, now).run();
    return json({ ok: true, version: 1 });
  }

  const { row, role, pending } = await getAccess(env, account, id);

  // ── répondre à une invitation ──
  if (path === "respond" && !isGet) {
    if (!row || !pending) return json({ error: "Invitation introuvable." }, 404);
    if (body.accept === true) {
      await env.DB.prepare("UPDATE shared_tournament_members SET status = 'active', user_id = ?1 WHERE tournament_id = ?2 AND email = ?3").bind(account.id, id, myEmail).run();
      return json({ ok: true, accepted: true });
    }
    await env.DB.prepare("DELETE FROM shared_tournament_members WHERE tournament_id = ?1 AND email = ?2").bind(id, myEmail).run();
    return json({ ok: true, accepted: false });
  }

  if (!row || !role) return json({ error: "Tournoi introuvable.", gone: true }, 404);

  // ── lecture / synchronisation ──
  if (path === "get" && isGet) {
    const v = parseInt(url.searchParams.get("v") || "0", 10) || 0;
    const members = await membersOf(env, row);
    if (v === row.version) return json({ unchanged: true, version: row.version, role, members });
    return json({ version: row.version, role, members, ownerEmail: row.owner_email, ...parseData(row.data) });
  }

  if (path === "push" && !isGet) {
    let last = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const cur = attempt === 0 ? row : await env.DB.prepare("SELECT id, name, data, version FROM shared_tournaments WHERE id = ?1").bind(id).first();
      if (!cur) return json({ error: "Tournoi introuvable.", gone: true }, 404);
      const d = parseData(cur.data);
      let changed = false;
      // meta : le plus récent gagne
      const m = body.meta ? cleanMeta(body.meta) : null;
      if (m && (!d.meta || m.mts >= (d.meta.mts || 0))) {
        if (JSON.stringify(m) !== JSON.stringify(d.meta)) { d.meta = m; changed = true; }
      }
      // résultats : match par match, le plus récent gagne
      const inc = body.results && typeof body.results === "object" ? Object.entries(body.results).slice(0, 200) : [];
      for (const [mid, r] of inc) {
        if (!MATCH_ID_RE.test(mid)) continue;
        const c = cleanResult(r);
        if (!c) continue;
        const old = d.results[mid];
        if (!old || c.ts >= (old.ts || 0)) {
          if (JSON.stringify(c) !== JSON.stringify(old)) { d.results[mid] = c; changed = true; }
        }
      }
      // on oublie les anciennes pierres tombales (> 30 jours)
      const limit = Date.now() - 30 * 86400000;
      for (const [mid, r] of Object.entries(d.results)) if (r && r.del && r.ts < limit) { delete d.results[mid]; changed = true; }
      if (!changed) return json({ version: cur.version, role, ...d, unchanged: false });
      const dataStr = JSON.stringify(d);
      if (dataStr.length > MAX_DATA_BYTES) return json({ error: "Tournoi trop volumineux." }, 413);
      const res = await env.DB.prepare("UPDATE shared_tournaments SET data = ?1, name = ?2, version = version + 1, updated_at = ?3 WHERE id = ?4 AND version = ?5")
        .bind(dataStr, d.meta ? d.meta.name : cur.name, Date.now(), id, cur.version).run();
      if (res && res.meta && res.meta.changes > 0) return json({ version: cur.version + 1, role, ...d, unchanged: false });
      last = cur;
    }
    return json({ error: "Conflit, réessaie.", retry: true }, 409);
  }

  // ── inviter (créateur ou invité) ──
  if (path === "invite" && !isGet) {
    const email = str(body.email, 254).trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return json({ error: "Adresse e-mail invalide." }, 400);
    if (email === String(row.owner_email).toLowerCase() || email === myEmail) return json({ error: "Cette adresse participe déjà au tournoi." }, 400);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM shared_tournament_members WHERE tournament_id = ?1").bind(id).first();
    const exists = await env.DB.prepare("SELECT status FROM shared_tournament_members WHERE tournament_id = ?1 AND email = ?2").bind(id, email).first();
    if (exists) return json({ ok: true, already: exists.status });
    if ((n && n.n) >= MAX_MEMBERS) return json({ error: "Maximum " + MAX_MEMBERS + " invités par tournoi." }, 403);
    await env.DB.prepare("INSERT INTO shared_tournament_members (tournament_id, email, status, invited_by, invited_at) VALUES (?1, ?2, 'pending', ?3, ?4)")
      .bind(id, email, myEmail, Date.now()).run();
    return json({ ok: true });
  }

  // ── quitter (invité) ──
  if (path === "leave" && !isGet) {
    if (role === "owner") return json({ error: "Le créateur ne peut pas quitter son tournoi (il peut le supprimer)." }, 400);
    await env.DB.prepare("DELETE FROM shared_tournament_members WHERE tournament_id = ?1 AND email = ?2").bind(id, myEmail).run();
    return json({ ok: true });
  }

  // ── retirer un invité / annuler une invitation (créateur) ──
  if (path === "kick" && !isGet) {
    if (role !== "owner") return json({ error: "Réservé au créateur du tournoi." }, 403);
    const email = str(body.email, 254).trim().toLowerCase();
    await env.DB.prepare("DELETE FROM shared_tournament_members WHERE tournament_id = ?1 AND email = ?2").bind(id, email).run();
    return json({ ok: true });
  }

  // ── supprimer le tournoi partagé (créateur) ──
  if (path === "delete" && !isGet) {
    if (role !== "owner") return json({ error: "Réservé au créateur du tournoi." }, 403);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM shared_tournament_members WHERE tournament_id = ?1").bind(id),
      env.DB.prepare("DELETE FROM shared_tournaments WHERE id = ?1").bind(id),
    ]);
    return json({ ok: true });
  }

  return json({ error: "Route inconnue." }, 404);
}
