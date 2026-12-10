import { handleMatches } from "./matches.js";
import { handleTournaments } from "./tournaments.js";
import { handleAuth, getAccount, getAccountTier, linkLicense } from "./auth.js";
import { handleAdmin, getAdmin } from "./admin.js";

// ── CONFIGURATION ────────────────────────────────────────────────────────
const GUMROAD_PURCHASE_URL = "https://beachstats.gumroad.com/l/jlcqx";
const COOKIE_NAME = "beachstats_access";

// ── PARTAGE EN DIRECT (spectateurs) ──────────────────────────────────────
// Repose sur un Durable Object (un par code de match) qui garde l'état en
// mémoire/stockage et relaie chaque mise à jour à tous les WebSockets
// connectés (scoreur + spectateurs). Remplace l'ancien système à base de KV
// (limité à 1000 écritures/jour au total, tous utilisateurs confondus) —
// avec les WebSockets, les messages entrants coûtent une fraction de
// requête (quota bien plus généreux) et la diffusion vers les spectateurs
// ne coûte rien du tout, quel que soit leur nombre.
const LIVE_CODE_RE = /^[a-zA-Z0-9]{4,12}$/;
const LIVE_TTL_MS = 6 * 3600 * 1000; // un match sans mise à jour depuis 6h est effacé
const LIVE_MAX_MESSAGE_BYTES = 20000; // garde-fou anti-abus, largement suffisant pour un état de match

// tier: null = accès libre, aucune vérification. Sinon 'avancees' ou 'pro'.
const ROUTES = {
  "/":              { file: "/index.html",         tier: null },
  "/points":        { file: "/points.html",         tier: null },
  "/base":          { file: "/base.html",           tier: null },
  "/intermediaire": { file: "/intermediaire.html",  tier: null },
  "/historique":    { file: "/historique.html",     tier: null },
  "/tournoi":       { file: "/tournoi.html",        tier: null },
  "/live":          { file: "/live.html",           tier: null },
  "/compte":        { file: "/compte.html",         tier: null },
  "/confidentialite": { file: "/confidentialite.html", tier: null },
  "/mentions-legales": { file: "/mentions-legales.html", tier: null },
  "/conditions":     { file: "/conditions.html",     tier: null },
  "/avancees":      { file: "/avancees.html",       tier: "avancees" },
  "/pro":           { file: "/pro.html",            tier: "pro" },
};

// Le paramètre "dest" (page vers laquelle rediriger après connexion) vient
// d'un formulaire, donc potentiellement manipulable. On ne fait jamais
// confiance à sa valeur telle quelle : on vérifie qu'il s'agit bien d'un
// chemin relatif (jamais une adresse externe) correspondant à une de nos
// vraies pages, sinon on retombe sur une valeur sûre par défaut. Ça évite
// à la fois une redirection piégée vers un site extérieur (open redirect)
// et une injection de code dans la page de connexion.
function sanitizeDest(dest) {
  if (typeof dest !== "string" || !dest) return "/avancees";
  if (!dest.startsWith("/") || dest.startsWith("//") || dest.includes("\\")) return "/avancees";
  const path = dest.split("?")[0];
  if (!(path in ROUTES)) return "/avancees";
  return dest;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// En-têtes de sécurité ajoutés à toutes les réponses (sauf WebSocket) :
// empêche le navigateur de deviner le type d'un fichier, limite les
// informations envoyées aux sites externes, et interdit d'afficher le site
// dans un cadre (iframe) d'un autre site.
function withSecurityHeaders(response) {
  if (response.status === 101 || response.webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("X-Frame-Options", "SAMEORIGIN");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env, ctx) {
    return withSecurityHeaders(await handleRequest(request, env, ctx));
  },
};

async function handleRequest(request, env, ctx) {
  {
    const url = new URL(request.url);

    // Les pages existent aussi sous leur nom de fichier (/pro.html...). Sans cette
    // règle, quelqu'un pourrait ouvrir /pro.html directement et contourner la
    // vérification d'accès : on renvoie toujours vers l'adresse propre (/pro),
    // qui, elle, passe par le contrôle du niveau.
    if (url.pathname.endsWith(".html")) {
      const clean = url.pathname === "/index.html" ? "/" : url.pathname.slice(0, -5);
      if (clean in ROUTES) {
        return Response.redirect(url.origin + clean + url.search, 301);
      }
      return new Response("Page introuvable", { status: 404 });
    }

    if (url.pathname === "/verify" && request.method === "POST") {
      return handleVerify(request, env, url);
    }

    // Petit endpoint utilisé par le sélecteur de thème : indique au
    // JavaScript de la page (sans jamais exposer le cookie lui-même,
    // qui reste HttpOnly) si le visiteur a un accès Avancées/Pro valide,
    // peu importe la page où il se trouve.
    if (url.pathname === "/api/tier") {
      const access = await readAccess(request, env);
      return jsonResponse({ tier: access.tier, email: access.email, legacy: access.legacyTier });
    }

    // Administration (réservée au propriétaire) : la page et ses données renvoient
    // un 404 à toute autre personne.
    if (url.pathname.startsWith("/api/admin/")) {
      return handleAdmin(request, env, url);
    }
    if (url.pathname === "/admin") {
      if (!(await getAdmin(request, env))) return new Response("Page introuvable", { status: 404 });
      const res = await env.ASSETS.fetch(new Request(new URL("/admin.html", request.url), request));
      const h = new Headers(res.headers);
      h.set("X-Robots-Tag", "noindex");
      h.set("Cache-Control", "no-store");
      return new Response(res.body, { status: res.status, headers: h });
    }

    // Comptes utilisateurs : inscription, connexion, mot de passe oublié...
    if (url.pathname.startsWith("/api/auth/")) {
      return handleAuth(request, env, ctx, url);
    }

    // Tournois partagés entre comptes (invitations, synchronisation des résultats)
    if (url.pathname.startsWith("/api/tournaments/")) {
      return handleTournaments(request, env, url);
    }

    // Historique des matchs synchronisé avec le compte
    if (url.pathname.startsWith("/api/matches/")) {
      return handleMatches(request, env, url);
    }

    // Partage en direct : un scoreur et n'importe quel nombre de spectateurs
    // se connectent tous au même Durable Object (identifié par le code du
    // match) via WebSocket — aucune authentification requise, le "code"
    // fait office de ticket d'accès pour cette fonctionnalité volontairement
    // légère, exactement comme avant.
    if (url.pathname.startsWith("/api/live/")) {
      const code = url.pathname.replace("/api/live/", "").split("?")[0].trim();
      // Page Live publique : un seul Durable Object central ("hub") reçoit les
      // scores de tous les matchs partagés et les relaie à tous les spectateurs.
      // "hub" (3 lettres) ne peut jamais entrer en collision avec un ancien code
      // de match (4 à 12 caractères).
      if (code === "count") {
        if (!env.LIVE_HUB) return jsonResponse({ live: 0 });
        const res = await env.LIVE_HUB.get(env.LIVE_HUB.idFromName("main")).fetch(request);
        const h = new Headers(res.headers);
        h.set("Cache-Control", "public, max-age=10");
        return new Response(res.body, { status: res.status, headers: h });
      }
      if (code === "hub") {
        if (!env.LIVE_HUB) {
          return jsonResponse({ error: "La page Live n'est pas encore configurée sur ce déploiement." }, 500);
        }
        // Publier un match sur la page Live demande d'être connecté (lire la page reste public).
        if (url.searchParams.get("role") === "scorer") {
          let account = null;
          try { account = await getAccount(request, env); } catch (e) { account = null; }
          if (!account) return jsonResponse({ error: "Connexion requise pour partager un match en direct." }, 401);
        }
        return env.LIVE_HUB.get(env.LIVE_HUB.idFromName("main")).fetch(request);
      }
      if (!LIVE_CODE_RE.test(code)) {
        return jsonResponse({ error: "Code invalide." }, 400);
      }
      if (!env.LIVE_MATCH) {
        // Le binding Durable Object n'a pas encore été créé/lié côté Cloudflare.
        return jsonResponse({ error: "Le partage en direct n'est pas encore configuré sur ce déploiement." }, 500);
      }
      const id = env.LIVE_MATCH.idFromName(code);
      const stub = env.LIVE_MATCH.get(id);
      return stub.fetch(request);
    }

    const route = ROUTES[url.pathname];
    if (route) {
      if (route.tier === null) {
        const assetUrl = new URL(route.file, request.url);
        return env.ASSETS.fetch(new Request(assetUrl, request));
      }

      const access = await readAccess(request, env);
      const hasAccess =
        access.tier && (access.tier === "pro" || access.tier === route.tier);

      if (hasAccess) {
        const assetUrl = new URL(route.file, request.url);
        return env.ASSETS.fetch(new Request(assetUrl, request));
      }
      return renderAccessPage(sanitizeDest(url.pathname + url.search), route.tier, undefined, access.email);
    }

    // Pas une route connue : on tente quand même de servir un asset statique
    // tel quel (ex: image1.png, favicon...), sinon 404.
    try {
      return await env.ASSETS.fetch(request);
    } catch {
      return new Response("Page introuvable", { status: 404 });
    }
  }
}

// ── Durable Object : un par code de match, tant qu'il reste actif ─────────
// Garde le dernier état connu en stockage persistant (survit à une mise en
// hibernation de l'objet entre deux messages) et relaie chaque mise à jour
// à tous les clients connectés — le scoreur ET les spectateurs, qui parlent
// tous le même petit protocole WebSocket texte (un message = un état complet
// du match, en JSON).
export class LiveMatch {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Cette route n'accepte que les connexions WebSocket.", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // L'API d'hibernation permet à Cloudflare de libérer la mémoire/CPU de
    // cet objet entre deux messages tout en gardant la connexion ouverte —
    // bien plus économe qu'un objet actif en continu pour une connexion qui
    // ne parle, en pratique, que quelques fois par minute.
    this.ctx.acceptWebSocket(server);

    // Un spectateur qui vient de se connecter (ou le scoreur après une
    // reconnexion) doit voir l'état actuel tout de suite, sans attendre la
    // prochaine action — on le lui envoie dès que la connexion est prête.
    const stored = await this.ctx.storage.get("state");
    if (stored) {
      try { server.send(stored); } catch (e) { /* connexion déjà refermée */ }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > LIVE_MAX_MESSAGE_BYTES) return;

    let parsed;
    try {
      parsed = JSON.parse(message);
    } catch {
      return; // message invalide, on ignore silencieusement
    }
    parsed.updatedAt = Date.now();
    const toStore = JSON.stringify(parsed);

    await this.ctx.storage.put("state", toStore);
    // Ré-arme l'expiration automatique à chaque mise à jour, comme le
    // faisait le TTL de l'ancien système KV.
    await this.ctx.storage.setAlarm(Date.now() + LIVE_TTL_MS);

    // Diffuse à tous les clients connectés à ce match (spectateurs et
    // l'onglet du scoreur lui-même — sans effet néfaste, il a déjà cet état
    // en local).
    for (const socket of this.ctx.getWebSockets()) {
      try { socket.send(toStore); } catch (e) { /* connexion fermée entre-temps */ }
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    try { ws.close(code, reason); } catch (e) {}
  }

  async webSocketError(ws) {}

  // Personne n'a mis à jour ce match depuis 6h (LIVE_TTL_MS) : on efface son
  // état pour ne pas accumuler indéfiniment du stockage inutile.
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

// ── Durable Object central de la page Live publique ───────────────────────
// Un seul objet pour toute l'appli. Les scoreurs lui envoient l'état complet de
// leur match (un message JSON, identifié par son code) ; il le garde en
// stockage puis le diffuse à tous les spectateurs connectés. Un spectateur qui
// se connecte reçoit d'abord la liste de tous les matchs en cours.
//
// Messages serveur -> client : {type:"list", matches:[...]}, {type:"update",
// match}, {type:"beat", id, updatedAt}, {type:"remove", id}.
// Messages client -> serveur : l'état d'un match (avec "id"), ou
// {type:"stop", id} pour arrêter le partage.
const LIVE_MAX_MATCHES = 150;          // plafond de matchs affichés en même temps
const LIVE_MAX_IDS_PER_SOCKET = 3;     // un scoreur n'a besoin que d'un match
const LIVE_MIN_GAP_MS = 200;           // anti-flood : 1 message / 200 ms / connexion
const LIVE_STALE_MS = 20 * 60 * 1000;  // match en cours sans aucune action (score) depuis 20 min : retiré
const LIVE_ACTIVE_MS = 10 * 60 * 1000;  // compté « en direct » s'il a donné signe de vie depuis 10 min
const LIVE_DONE_KEEP_MS = 2 * 3600 * 1000; // match terminé : reste visible 2 h
const LIVE_SWEEP_MS = 2 * 60 * 1000;
const LIVE_DEAD_KEEP_MS = 24 * 3600 * 1000; // un match retiré (inactivité / admin) ne peut pas être republié pendant 24 h

function liveInt(v, max) {
  v = Math.floor(Number(v));
  return Number.isFinite(v) ? Math.max(0, Math.min(max, v)) : 0;
}
function liveStr(v, n) {
  return typeof v === "string" ? v.slice(0, n) : "";
}
// On ne garde que les champs attendus, bornés : la page Live est publique,
// rien de ce qui arrive n'est affiché ou stocké tel quel.
function sanitizeLive(d) {
  const sh = Array.isArray(d.setHistory)
    ? d.setHistory.slice(0, 5).map(x => ({ a: liveInt(x && x.a, 99), b: liveInt(x && x.b, 99) }))
    : [];
  const s = d.stats && typeof d.stats === "object" ? d.stats : {};
  const over = !!d.matchOver;
  return {
    matchName: liveStr(d.matchName, 60),
    tid: typeof d.tid === "string" && /^[a-zA-Z0-9_-]{1,24}$/.test(d.tid) ? d.tid : "",
    tname: liveStr(d.tname, 60),
    nameA: liveStr(d.nameA, 60), nameB: liveStr(d.nameB, 60),
    teamLabelA: liveStr(d.teamLabelA, 24), teamLabelB: liveStr(d.teamLabelB, 24),
    s1: liveInt(d.s1, 3), s2: liveInt(d.s2, 3),
    g1: liveInt(d.g1, 30), g2: liveInt(d.g2, 30),
    p1: liveInt(d.p1, 99), p2: liveInt(d.p2, 99),
    inTiebreak: !!d.inTiebreak, inSuperTiebreak: !!d.inSuperTiebreak,
    matchOver: over, matchStarted: d.matchStarted !== false,
    winner: over ? liveStr(d.winner, 60) : null,
    setHistory: sh,
    stats: {
      wA: liveInt(s.wA, 9999), wB: liveInt(s.wB, 9999),
      fA: liveInt(s.fA, 9999), fB: liveInt(s.fB, 9999),
      pA: liveInt(s.pA, 9999), pB: liveInt(s.pB, 9999),
    },
  };
}

export class LiveHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.matches = new Map();
    this.dead = new Map(); // id -> date de retrait (matchs supprimés : on ignore leurs messages)
    this.lastMsg = new WeakMap();
    // Recharge les matchs au réveil (l'objet est mis en veille entre deux messages).
    ctx.blockConcurrencyWhile(async () => {
      const all = await ctx.storage.list({ prefix: "m:" });
      for (const [k, v] of all) this.matches.set(k.slice(2), v);
      const dead = await ctx.storage.list({ prefix: "x:" });
      for (const [k, v] of dead) this.dead.set(k.slice(2), v);
    });
  }

  async fetch(request) {
    // Nombre de matchs en cours (affiché sur l'accueil) : simple lecture, sans WebSocket.
    const reqPath = new URL(request.url).pathname;
    // Routes internes réservées à l'administration (appelées par le Worker, jamais exposées telles quelles).
    if (reqPath === "/__admin/list") {
      const list = [...this.matches.values()].map(m => ({
        id: m.id, matchName: m.matchName || "", nameA: m.nameA || "", nameB: m.nameB || "",
        teamLabelA: m.teamLabelA || "", teamLabelB: m.teamLabelB || "", tname: m.tname || "",
        s1: m.s1 || 0, s2: m.s2 || 0, g1: m.g1 || 0, g2: m.g2 || 0,
        matchOver: !!m.matchOver, updatedAt: m.updatedAt || 0, changedAt: m.changedAt || m.updatedAt || 0,
      })).sort((a, b) => b.changedAt - a.changedAt);
      return new Response(JSON.stringify({ now: Date.now(), lives: list }), { headers: { "Content-Type": "application/json" } });
    }
    if (reqPath === "/__admin/remove" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      let ids = [];
      if (body.all === true) ids = [...this.matches.keys()];
      else if (body.onlyOver === true) ids = [...this.matches.values()].filter(m => m.matchOver).map(m => m.id);
      else if (typeof body.id === "string" && LIVE_CODE_RE.test(body.id)) ids = [body.id];
      for (const id of ids) await this.kill(id);
      return new Response(JSON.stringify({ ok: true, removed: ids.length }), { headers: { "Content-Type": "application/json" } });
    }
    if (reqPath.endsWith("/count")) {
      const now = Date.now();
      let live = 0;
      for (const m of this.matches.values()) {
        if (!m.matchOver && now - m.updatedAt < LIVE_ACTIVE_MS && now - (m.changedAt || m.updatedAt) < LIVE_STALE_MS) live++;
      }
      return new Response(JSON.stringify({ live }), { headers: { "Content-Type": "application/json" } });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Cette route n'accepte que les connexions WebSocket.", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Les spectateurs portent l'étiquette "v" : eux seuls reçoivent les diffusions
    // (un scoreur n'a pas besoin de recevoir les matchs des autres).
    const isScorer = new URL(request.url).searchParams.get("role") === "scorer";
    this.ctx.acceptWebSocket(server, isScorer ? [] : ["v"]);
    if (!isScorer) {
      try {
        server.send(JSON.stringify({ type: "list", now: Date.now(), matches: [...this.matches.values()] }));
      } catch (e) { /* connexion déjà fermée */ }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(obj) {
    const text = JSON.stringify(obj);
    for (const socket of this.ctx.getWebSockets("v")) {
      try { socket.send(text); } catch (e) { /* fermée entre-temps */ }
    }
  }

  // Retire un match (inactivité ou suppression admin), prévient son scoreur et
  // l'empêche de le republier tout seul avec son battement de cœur.
  async kill(id) {
    if (this.matches.delete(id)) {
      await this.ctx.storage.delete("m:" + id);
      this.broadcast({ type: "remove", id });
    }
    const now = Date.now();
    this.dead.set(id, now);
    await this.ctx.storage.put("x:" + id, now);
    for (const socket of this.ctx.getWebSockets()) {
      try {
        const att = socket.deserializeAttachment();
        if (att && att.ids && att.ids.includes(id)) socket.send(JSON.stringify({ type: "stopped", id }));
      } catch (e) { /* socket fermée */ }
    }
    await this.ensureSweep();
  }

  async ensureSweep() {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + LIVE_SWEEP_MS);
    }
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > LIVE_MAX_MESSAGE_BYTES) return;
    const now = Date.now();
    if (now - (this.lastMsg.get(ws) || 0) < LIVE_MIN_GAP_MS) return;
    this.lastMsg.set(ws, now);

    let data;
    try { data = JSON.parse(message); } catch { return; }
    if (!data || typeof data !== "object") return;
    const id = String(data.id || "");
    if (!LIVE_CODE_RE.test(id)) return;

    const att = ws.deserializeAttachment() || { ids: [] };
    if (!att.ids.includes(id)) {
      if (att.ids.length >= LIVE_MAX_IDS_PER_SOCKET) return;
      att.ids.push(id);
      ws.serializeAttachment(att);
    }

    if (data.type !== "stop" && this.dead.has(id)) {
      try { ws.send(JSON.stringify({ type: "stopped", id })); } catch (e) {}
      return;
    }

    if (data.type === "stop") {
      if (this.matches.delete(id)) {
        await this.ctx.storage.delete("m:" + id);
        this.broadcast({ type: "remove", id });
      }
      return;
    }

    const prev = this.matches.get(id);
    if (!prev && this.matches.size >= LIVE_MAX_MATCHES) {
      // plein : on libère la place du plus ancien match terminé, sinon on refuse
      let oldest = null;
      for (const m of this.matches.values()) {
        if (m.matchOver && (!oldest || m.updatedAt < oldest.updatedAt)) oldest = m;
      }
      if (!oldest) return;
      this.matches.delete(oldest.id);
      await this.ctx.storage.delete("m:" + oldest.id);
      this.broadcast({ type: "remove", id: oldest.id });
    }

    const st = sanitizeLive(data);
    const sameAsPrev = prev && JSON.stringify(sanitizeLive(prev)) === JSON.stringify(st);
    st.id = id;
    st.updatedAt = now;
    // dernière vraie action (changement de score/stats) : les simples battements de cœur ne la font pas avancer
    st.changedAt = sameAsPrev ? ((prev && prev.changedAt) || prev.updatedAt) : now;
    st.finishedAt = st.matchOver ? ((prev && prev.finishedAt) || now) : null;
    this.matches.set(id, st);

    if (sameAsPrev) {
      // simple battement de cœur : pas d'écriture, juste un petit signe de vie
      this.broadcast({ type: "beat", id, updatedAt: now });
      return;
    }
    await this.ctx.storage.put("m:" + id, st);
    await this.ensureSweep();
    this.broadcast({ type: "update", match: st });
  }

  async webSocketClose(ws, code, reason, wasClean) {
    try { ws.close(code, reason); } catch (e) {}
  }

  async webSocketError(ws) {}

  // Nettoyage périodique : matchs abandonnés et matchs terminés depuis longtemps.
  async alarm() {
    const now = Date.now();
    for (const [id, m] of [...this.matches]) {
      if (m.matchOver) {
        if (now - (m.finishedAt || m.updatedAt) > LIVE_DONE_KEEP_MS) {
          this.matches.delete(id);
          await this.ctx.storage.delete("m:" + id);
          this.broadcast({ type: "remove", id });
        }
      } else if (now - (m.changedAt || m.updatedAt) > LIVE_STALE_MS) {
        await this.kill(id); // aucune action depuis 20 min
      }
    }
    for (const [id, t] of [...this.dead]) {
      if (now - t > LIVE_DEAD_KEEP_MS) { this.dead.delete(id); await this.ctx.storage.delete("x:" + id); }
    }
    if (this.matches.size > 0 || this.dead.size > 0) await this.ctx.storage.setAlarm(now + LIVE_SWEEP_MS);
  }
}

// Saisie d'un code d'accès depuis la page d'accès réservé. Le code n'ouvre
// plus rien tout seul : il est rattaché au compte connecté, et c'est le compte
// qui donne accès sur tous les appareils.
async function handleVerify(request, env, url) {
  const form = await request.formData();
  const licenseKey = (form.get("license_key") || "").trim();
  const dest = sanitizeDest(form.get("dest"));
  const neededTier = ROUTES[dest.split("?")[0]]?.tier || "avancees";

  let account = null;
  try {
    account = await getAccount(request, env);
  } catch (e) {
    account = null;
  }
  if (!account) {
    return renderAccessPage(dest, neededTier, "Connecte-toi d'abord à ton compte pour utiliser un code.");
  }
  if (!licenseKey) {
    return renderAccessPage(dest, neededTier, "Merci d'entrer un code.", account.email);
  }

  try {
    const linked = await linkLicense(env, account.id, licenseKey);
    if (linked.ok) {
      return new Response(null, { status: 302, headers: { Location: dest } });
    }
    return renderAccessPage(dest, neededTier, linked.error, account.email);
  } catch (e) {
    return renderAccessPage(dest, neededTier, "Une erreur est survenue. Réessaie dans un instant.", account.email);
  }
}

// Niveau d'accès du visiteur : d'abord celui rattaché à son compte (s'il est
// connecté), sinon celui de l'ancien cookie délivré avant les comptes. On ne
// crée plus de tels cookies : ceux qui existent encore expirent d'ici 30 jours
// maximum après leur création, le temps que chacun rattache son code à son compte.
async function readAccess(request, env) {
  let email = null;
  let tier = null;
  let connected = false;
  try {
    const account = await getAccount(request, env);
    if (account) {
      connected = true;
      email = account.email;
      tier = await getAccountTier(env, account.id);
    }
  } catch (e) {
    // base indisponible ou non configurée : on retombe sur l'ancien cookie
  }
  // L'ancien cookie ne sert que si personne n'est connecté : dès qu'on est connecté,
  // seul le niveau du compte compte (changer de compte change donc bien l'accès).
  const legacy = await readSessionCookie(request, env);
  const legacyTier = legacy ? legacy.tier : null;
  if (!connected && legacyTier) tier = legacyTier;
  return { email, tier, legacyTier };
}

async function readSessionCookie(request, env) {
  try {
    const cookieHeader = request.headers.get("Cookie") || "";
    const match = cookieHeader.match(new RegExp(COOKIE_NAME + "=([^;]+)"));
    if (!match) return null;

    const [encodedPayload, signature] = match[1].split(".");
    if (!encodedPayload || !signature) return null;

    const payload = atob(encodedPayload);
    const expectedSig = await sign(payload, env.COOKIE_SECRET);
    if (expectedSig !== signature) return null;

    const session = JSON.parse(payload);
    if (Date.now() > session.exp) return null;

    return session;
  } catch (e) {
    // cookie illisible ou abîmé : on le traite comme absent
    return null;
  }
}

async function sign(text, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(sigBuffer)));
}

function renderAccessPage(dest, neededTier, error, accountEmail) {
  const tierName = neededTier === "pro" ? "Pro" : "Avancées";
  const next = encodeURIComponent(dest);
  const intro = accountEmail
    ? `<p class="sub">Connecté avec <b>${escapeHtml(accountEmail)}</b>. Entre ton code d'accès pour débloquer le niveau ${tierName} sur ton compte, sur tous tes appareils.</p>`
    : `<p class="sub">Cette page demande l'accès ${tierName}, rattaché à ton compte. Connecte-toi ou crée un compte, puis entre ton code d'accès une seule fois.</p>`;
  const body = accountEmail
    ? `${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
  <form method="POST" action="/verify">
    <input type="hidden" name="dest" value="${escapeHtml(dest)}">
    <input type="text" name="license_key" placeholder="Ton code d'accès" autocomplete="off" autocapitalize="off" spellcheck="false" required>
    <button type="submit">Débloquer l'accès</button>
  </form>`
    : `${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
  <a class="btn" href="/compte?next=${next}">Se connecter ou créer un compte</a>`;

  const html = `<!DOCTYPE html>
<html lang="fr"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Accès BeachStats</title>
<style>
body{font-family:sans-serif;background:#0a1628;color:#e0eaf8;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.box{background:#111e35;border:1px solid #1e3560;border-radius:16px;padding:2rem;max-width:360px;width:90%}
h1{font-size:18px;margin:0 0 .5rem}
.sub{font-size:13px;color:#8ba3c7;line-height:1.5;margin:0 0 1.25rem}
.sub b{color:#e0eaf8;word-break:break-all}
input{width:100%;padding:10px;border-radius:8px;border:1px solid #1e3560;background:#0d1a2e;color:#fff;margin-bottom:1rem;box-sizing:border-box;font-size:16px}
button,.btn{display:block;width:100%;padding:10px;border-radius:8px;border:none;background:#f5c518;color:#0a1628;font-weight:bold;cursor:pointer;text-align:center;text-decoration:none;box-sizing:border-box;font-size:15px}
.err{color:#f97316;font-size:13px;margin-bottom:1rem}
.buy{text-align:center;margin-top:1rem;font-size:13px;color:#8ba3c7}
.buy a{color:#f5c518;text-decoration:none;font-weight:bold}
.home{display:block;text-align:center;margin-top:1.1rem;font-size:13px;color:#8ba3c7;text-decoration:none}
.home:hover{color:#f5c518}
</style></head>
<body>
<div class="box">
  <h1>Accès ${tierName}</h1>
  ${intro}
  ${body}
  <p class="buy">Pas encore de code ? <a href="${GUMROAD_PURCHASE_URL}" target="_blank" rel="noopener">Débloquer l'accès ici →</a></p>
  <a class="home" href="/">← Retour à l'accueil</a>
</div>
</body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html;charset=UTF-8", "Cache-Control": "no-store" } });
}
