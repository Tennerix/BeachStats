// ── CODE PARTAGÉ PAR LES PAGES DE COMPTAGE (base, intermédiaire, avancées, pro) ──
// Ne contient que des fonctions strictement identiques d'une page à l'autre.
// Chargé avant le script de chaque page : tout ce qui est ici vit dans le scope global.

function t(key, vars) {
  const dict = I18N[currentLang] || I18N.fr;
  let str = dict[key] !== undefined ? dict[key] : (I18N.fr[key] !== undefined ? I18N.fr[key] : key);
  if (vars) Object.keys(vars).forEach(k => { str = str.replace('{'+k+'}', vars[k]); });
  return str;
}

// Bandeau des noms (équipes + joueurs) en gros, au-dessus des stats du match.
function renderStatsNames() {
  const el = document.getElementById('statsNames');
  if (!el || typeof players === 'undefined') return;
  const col = (cls, label, a, b) =>
    `<div class="sn ${cls}"><div class="sn-label">${escapeHtml(label)}</div><div class="sn-p">${escapeHtml(a)}</div><div class="sn-p">${escapeHtml(b)}</div></div>`;
  const la = (typeof teamLabelA === 'string' && teamLabelA.trim()) || t('team_a');
  const lb = (typeof teamLabelB === 'string' && teamLabelB.trim()) || t('team_b');
  el.innerHTML = col('a', la, players.j1, players.j2) + col('b', lb, players.j3, players.j4);
}

function onTeamLabelInput(side) {
  const val = document.getElementById('teamLabel' + side).value.slice(0, 24);
  if (side === 'A') teamLabelA = val; else teamLabelB = val;
  renderStatsNames();
  saveProgress();
  if (liveShareCode) pushLiveState();
}

// Les noms viennent de l'URL (?j1=...) : on les échappe avant toute insertion
// via innerHTML. Attention : un simple échappement HTML ne suffit PAS à
// protéger un nom inséré à l'intérieur d'un attribut onclick="...'...'"
// (le navigateur décode les entités HTML avant d'exécuter le JS de
// l'attribut, donc un caractère ' ou ) pourrait quand même casser hors de
// la chaîne JS). C'est pourquoi createControlBlock() ci-dessous n'insère
// jamais le nom lui-même dans le onclick : seul un identifiant fixe et sûr
// ('j1'..'j4' ou null), choisi par le code et jamais par l'utilisateur, y
// est placé. Le vrai nom n'est utilisé que comme texte (via escapeHtml) ou
// comme valeur JS normale (jamais recomposé en code).
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// numéro du set affiché quand statsViewMode === 'set'

function diffStats(newer, older) {
  const out = {};
  Object.keys(newer || {}).forEach(k => {
    const nv = newer[k], ov = (older || {})[k];
    if (nv && typeof nv === 'object') {
      out[k] = diffStats(nv, ov || {});
    } else {
      out[k] = (nv || 0) - (ov || 0);
    }
  });
  return out;
}

function getDisplayStats() {
  if (statsViewMode === 'total') return stats;
  const older = setSnapshots[statsViewSetIdx - 2] || {};
  const newer = statsViewSetIdx <= setSnapshots.length ? setSnapshots[statsViewSetIdx - 1] : stats;
  return diffStats(newer, older);
}

// état en attente d'envoi tant que la connexion n'est pas encore ouverte

function genLiveCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sans caractères ambigus
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

// Le partage en direct passe par un WebSocket (Durable Object côté serveur)
// plutôt que par des requêtes HTTP répétées : la diffusion vers les
// spectateurs ne coûte rien du tout, quel que soit leur nombre — bien plus
// robuste que l'ancien système à base de KV (quota d'écriture très limité,
// partagé par tous les utilisateurs de l'appli).
function connectLiveSocket() {
  if (!liveShareCode) return;
  if (liveSocket && (liveSocket.readyState === WebSocket.OPEN || liveSocket.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  liveSocket = new WebSocket(proto + '//' + location.host + '/api/live/hub?role=scorer');
  liveSocket.addEventListener('open', () => {
    if (livePendingPayload) { try { liveSocket.send(livePendingPayload); } catch(e) {} livePendingPayload = null; }
  });
  liveSocket.addEventListener('close', () => {
    // Coupure réseau, mise en veille de l'écran... on retente si le partage
    // est toujours actif, sans jamais bloquer la saisie du match.
    if (liveShareCode) setTimeout(connectLiveSocket, 3000);
  });
  liveSocket.addEventListener('error', () => {});
  // Le serveur a retiré ce match (aucune action depuis 20 min, ou suppression par l'admin).
  liveSocket.addEventListener('message', ev => {
    let m = null;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m && m.type === 'stopped' && liveShareCode && m.id === liveShareCode) {
      stopLiveShare(true);
      try { alert(t('live_idle_stop')); } catch (e) {}
    }
  });
}

// Codes de live lancés depuis cet appareil et pas encore arrêtés : permet de
// nettoyer ceux qui seraient restés actifs "pour rien" (page quittée, match
// recommencé...) au lieu d'en empiler plusieurs sur la page Live.
const LIVE_REG_KEY = 'beachstats_live_codes';
// Chaque entrée garde le niveau de stats d'où le live a été lancé (k) : un autre onglet
// ouvert sur un autre niveau n'est jamais touché.
function liveRegGet() { try { const a = JSON.parse(localStorage.getItem(LIVE_REG_KEY) || '[]'); return Array.isArray(a) ? a.filter(x => x && typeof x.c === 'string') : []; } catch (e) { return []; } }
function liveRegSet(a) { try { localStorage.setItem(LIVE_REG_KEY, JSON.stringify(a.slice(-10))); } catch (e) {} }
function liveRegAdd(code) { const a = liveRegGet().filter(x => x.c !== code); a.push({ c: code, k: (typeof PROGRESS_KEY !== 'undefined' ? PROGRESS_KEY : '') }); liveRegSet(a); }
function liveRegRemove(code) { liveRegSet(liveRegGet().filter(x => x.c !== code)); }

// Arrête tous les lives enregistrés sur cet appareil, sauf `keep` (le live du match en cours).
function reapOrphanLives(keep) {
  const myKey = (typeof PROGRESS_KEY !== 'undefined' ? PROGRESS_KEY : '');
  const orphans = liveRegGet().filter(x => x.k === myKey && x.c !== keep).map(x => x.c);
  if (!orphans.length || typeof WebSocket === 'undefined') return;
  const batch = orphans.slice(0, 3); // le serveur accepte 3 identifiants par connexion
  try {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(proto + '//' + location.host + '/api/live/hub?role=scorer');
    ws.addEventListener('open', () => {
      batch.forEach((code, i) => setTimeout(() => {
        try { ws.send(JSON.stringify({ type: 'stop', id: code })); } catch (e) {}
        liveRegRemove(code);
      }, i * 300));
      setTimeout(() => { try { ws.close(); } catch (e) {} }, batch.length * 300 + 500);
    });
    // refusé (non connecté) : on garde la liste pour une prochaine fois
    ws.addEventListener('error', () => {});
  } catch (e) {}
}

function pushLiveState() {
  if (!liveShareCode) return;
  if (liveSharePushDebounceTimer) return;
  liveSharePushDebounceTimer = setTimeout(() => {
    liveSharePushDebounceTimer = null;
    // L'identifiant et le nom du match permettent à la page Live publique de
    // distinguer et d'afficher chaque match.
    const st = buildLiveState();
    st.id = liveShareCode;
    st.matchName = (typeof matchName === 'string') ? matchName : '';
    if (typeof tournamentRef !== 'undefined' && tournamentRef && tournamentRef.id) {
      st.tid = String(tournamentRef.id);
      st.tname = tournamentRef.name || '';
    }
    if (st.matchOver) liveRegRemove(liveShareCode);
    const payload = JSON.stringify(st);
    if (liveSocket && liveSocket.readyState === WebSocket.OPEN) {
      try { liveSocket.send(payload); } catch (e) {}
    } else {
      livePendingPayload = payload; // sera envoyé dès la reconnexion
      connectLiveSocket();
    }
  }, 400);
}

async function toggleLiveShare() {
  if (liveShareCode) {
    openLiveModal();
    return;
  }
  // Partager un match sur la page Live publique demande un compte.
  let connected = false;
  try { connected = !!(await (await fetch('/api/tier')).json()).email; } catch (e) { connected = true; /* hors ligne : on laisse essayer */ }
  if (!connected) {
    if (confirm(t('live_login_needed'))) {
      location.href = '/compte?next=' + encodeURIComponent(location.pathname + location.search);
    }
    return;
  }
  liveShareCode = genLiveCode();
  liveRegAdd(liveShareCode);
  reapOrphanLives(liveShareCode);
  // On mémorise tout de suite le code dans le match en cours : si on quitte la page
  // puis qu'on reprend le match, le même live est retrouvé (pas un deuxième).
  if (typeof saveProgress === 'function') { try { saveProgress(); } catch (e) {} }
  document.getElementById('liveShareBtn').classList.add('active');
  connectLiveSocket();
  pushLiveState();
  liveSharePushTimer = setInterval(pushLiveState, 45000);
  openLiveModal();
}

function openLiveModal() {
  const link = window.location.origin + '/live';
  document.getElementById('liveLinkInput').value = link;
  document.getElementById('liveModalBackdrop').classList.add('show');
}

function closeLiveModal(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('liveModalBackdrop').classList.remove('show');
}

function copyLiveLink() {
  const input = document.getElementById('liveLinkInput');
  input.select();
  navigator.clipboard?.writeText(input.value).catch(() => {});
  const btn = document.getElementById('liveCopyBtn');
  const original = btn.textContent;
  btn.textContent = t('live_copied');
  setTimeout(() => { btn.textContent = original; }, 1500);
}

function stopLiveShare(fromServer) {
  if (liveSharePushTimer) { clearInterval(liveSharePushTimer); liveSharePushTimer = null; }
  if (liveShareCode) liveRegRemove(liveShareCode);
  if (liveSocket) {
    // prévient la page Live pour que le match disparaisse tout de suite
    try { if (!fromServer && liveSocket.readyState === WebSocket.OPEN) liveSocket.send(JSON.stringify({ type: 'stop', id: liveShareCode })); } catch(e) {}
    try { liveSocket.close(); } catch(e) {}
    liveSocket = null;
  }
  liveShareCode = null;
  livePendingPayload = null;
  document.getElementById('liveShareBtn').classList.remove('active');
  closeLiveModal();
  if (typeof saveProgress === 'function') { try { saveProgress(); } catch (e) {} }
}

// ── SCORE LOGIC ───────────────────────────────────────────────────────────────
function scoreSnapshot(player) {
  let pp1=p1, pp2=p2;
  if (player === 1) pp1++; else pp2++;
  let ptStr;
  if (inSuperTiebreak || inTiebreak) {
    ptStr = pp1 + '-' + pp2;
  } else {
    let a = TP[Math.min(pp1,3)] || '0';
    let b = TP[Math.min(pp2,3)] || '0';
    if (pp1>=3 && pp2>=3) { a='40'; b='40'; }
    ptStr = a + '-' + b;
  }
  return ptStr + ' · Jeu ' + g1 + '-' + g2 + ' · Set ' + s1 + '-' + s2;
}

// Logique de progression du score (jeu / tie-break / super tie-break),
// commune à un point marqué normalement et à un point ajouté manuellement
// (bouton de rattrapage) — seule la partie "stats" diffère entre les deux.
function advancePoint(player) {
  if (inSuperTiebreak) {
    if (player === 1) p1++; else p2++;
    if ((p1 >= 10 || p2 >= 10) && Math.abs(p1 - p2) >= 2) {
      winSet(player, {a:p1, b:p2});
    } else {
      updateDisplay();
    }
    return;
  }
  if (inTiebreak) {
    if (player === 1) p1++; else p2++;
    if ((p1 >= 7 || p2 >= 7) && Math.abs(p1 - p2) >= 2) {
      winGame(player);
    } else {
      updateDisplay();
    }
    return;
  }
  if (player === 1) p1++; else p2++;
  if (p1 > 3 || p2 > 3) {
    if (p1 > p2) winGame(1); else winGame(2);
  } else {
    updateDisplay();
  }
}

// ── RATTRAPAGE DE SCORE (corrections manuelles) ──────────────────────────
// Pour reprendre un match déjà commencé, ou rattraper un point/jeu oublié,
// sans que ça compte dans les statistiques par coup (aucun type de coup
// n'est demandé, ce n'est pas une vraie action de jeu).
function addManualPoint(player) {
  if (matchOver) return;
  ensureTimerRunning();
  const pending = serverQuestionNeeded();
  if (pending === 'initial') { askInitialServer(); return; }
  if (pending === 'second') { askSecondTeamServer(); return; }
  saveState();
  logEvent(player === 1 ? nameA : nameB, '➕ Point ajouté manuellement');
  advancePoint(player);
}

function addManualGame(player) {
  if (matchOver) return;
  if (inSuperTiebreak) return; // pas de « jeu » dans un super tie-break : seuls les points comptent
  ensureTimerRunning();
  const pending = serverQuestionNeeded();
  if (pending === 'initial') { askInitialServer(); return; }
  if (pending === 'second') { askSecondTeamServer(); return; }
  saveState();
  logEvent(player === 1 ? nameA : nameB, '➕ Jeu ajouté manuellement');
  winGame(player);
}

function removeManualPoint(player) {
  if (matchOver) return;
  saveState();
  if (player === 1) { if (p1 > 0) p1--; } else { if (p2 > 0) p2--; }
  logEvent(player === 1 ? nameA : nameB, '➖ Point retiré manuellement');
  updateDisplay();
}

function removeManualGame(player) {
  if (matchOver) return;
  // Rien à retirer (0 jeu pour cette équipe) : on ne touche à rien, surtout pas
  // au tie-break / super tie-break en cours.
  if ((player === 1 ? g1 : g2) <= 0) return;
  saveState();
  if (player === 1) g1--; else g2--;
  if (matchGameCount > 0) matchGameCount--;
  logEvent(player === 1 ? nameA : nameB, '➖ Jeu retiré manuellement');

  // Le tie-break (ou super tie-break) n'existe qu'à 6-6 : si on redescend
  // sous ce score, on repasse en jeux normaux.
  if ((inTiebreak || inSuperTiebreak) && !(g1 === 6 && g2 === 6)) {
    inTiebreak = false;
    inSuperTiebreak = false;
    p1 = 0; p2 = 0;
    document.getElementById('setPill').textContent = 'Set ' + (s1 + s2 + 1);
    document.getElementById('statusLabel').textContent = t('status_playing');
  }

  // Après correction, un score comme 6/4 ou 6/3 doit valider le set
  // (6 jeux avec 2 d'écart). À 6/5 le set continue (7/5 ou 6/6).
  const maxG = Math.max(g1, g2), minG = Math.min(g1, g2);
  if (maxG >= 6 && maxG - minG >= 2) {
    winSet(g1 > g2 ? 1 : 2);
    return;
  }
  updateDisplay();
}

function updateServerBadge() {
  const el = document.getElementById('serverIndicator');
  const server = computeCurrentServer();

  // Balle 🎾 à côté du prénom du joueur qui sert actuellement, dans le
  // tableau de score (en plus du badge dédié ci-dessous).
  ['j1','j2','j3','j4'].forEach(key => {
    const span = document.getElementById('playerName' + key.toUpperCase());
    if (!span) return;
    span.innerHTML = escapeHtml(players[key]) + (server && server.key === key ? '<span class="serving-ball">🎾</span>' : '');
  });

  if (!el) return;
  if (!server || !server.key) { el.style.display = 'none'; return; }
  el.style.display = 'flex';
  el.querySelector('.server-name').textContent = players[server.key] || (server.team === 'A' ? nameA : nameB);
  el.className = 'server-indicator ' + (server.team === 'A' ? 'team-a' : 'team-b');
}

// Retourne ce qui manque avant de pouvoir marquer un point : 'initial' si on
// ne sait même pas quelle équipe sert en premier, 'second' si on connaît la
// 1ère équipe mais pas encore le 1er serveur de l'autre équipe (nécessaire
// dès que le jeu 2 a commencé), sinon null (on peut jouer).
function serverQuestionNeeded() {
  if (!firstServingTeam) return 'initial';
  if (matchGameCount >= 1) {
    const otherKnown = firstServingTeam === 'A' ? serverTeamBFirst : serverTeamAFirst;
    if (!otherKnown) return 'second';
  }
  return null;
}

function buildServerTeamGroup(container, team, keys, onPick) {
  const group = document.createElement('div');
  group.className = 'server-modal-group';
  const label = document.createElement('div');
  label.className = 'server-modal-group-label team-' + team.toLowerCase();
  label.textContent = t('team_prefix') + team;
  group.appendChild(label);
  const row = document.createElement('div');
  row.className = 'server-modal-group-row';
  keys.forEach(key => {
    const btn = document.createElement('button');
    btn.className = 'server-modal-btn team-' + team.toLowerCase();
    btn.textContent = players[key];
    btn.onclick = () => onPick(team, key);
    row.appendChild(btn);
  });
  group.appendChild(row);
  container.appendChild(group);
}

// Changement manuel du serveur (bouton "Changer") : fait défiler le service
// au joueur suivant dans l'ordre de rotation, sans jamais casser la logique
// automatique — la rotation continue normalement à partir de ce nouveau point.
function cycleServerManually() {
  if (!firstServingTeam) { askInitialServer(); return; }

  const nextAdjustment = serverManualAdjustment + 1;
  let tiebreakOffset = 0;
  if (inTiebreak || inSuperTiebreak) {
    const played = p1 + p2;
    tiebreakOffset = played === 0 ? 0 : 1 + Math.floor((played - 1) / 2);
  }
  const turnIndex = (matchGameCount - serverAnchorGames) + tiebreakOffset + nextAdjustment;
  const residue = ((turnIndex % 4) + 4) % 4;
  const secondTeam = firstServingTeam === 'A' ? 'B' : 'A';
  const nextTeam = (residue % 2 === 0) ? firstServingTeam : secondTeam;
  const nextTeamKnown = nextTeam === 'A' ? serverTeamAFirst : serverTeamBFirst;

  if (!nextTeamKnown) { pendingCycleAdjustment = nextAdjustment; askSecondTeamServer(); return; }

  serverManualAdjustment = nextAdjustment;
  updateServerBadge();
  saveProgress();
}


// ── ORDRE DE SERVICE À CHAQUE NOUVEAU SET ───────────────────────────────────
// Entre deux sets (et après un tie-break) les équipes peuvent changer l'ordre
// de leurs serveurs. On propose donc la suite normale de la rotation (déjà
// cochée) : un seul appui sur « Valider » si c'est la bonne, sinon on corrige.
// L'équipe qui sert en premier reste celle qui a reçu le dernier jeu.
let setOrderPending = false;
const SET_ORDER_TXT = {
  fr: { title: 'Service du set suivant', hint: 'La suite de la rotation est cochée. Corrige si besoin.', first: 'Sert en premier', then: 'Sert ensuite', ok: 'Valider' },
  en: { title: 'Serving order for the next set', hint: 'The normal rotation is selected. Change it if needed.', first: 'Serves first', then: 'Serves next', ok: 'Confirm' },
  pt: { title: 'Saque do próximo set', hint: 'A sequência normal já está marcada. Corrija se precisar.', first: 'Saca primeiro', then: 'Saca depois', ok: 'Confirmar' }
};
function askSetOrder() {
  if (!firstServingTeam || matchOver) return;
  const modal = document.getElementById('serverModal');
  const title = document.getElementById('serverModalTitle');
  const wrap = document.getElementById('serverModalBtns');
  if (!modal || !title || !wrap) return;
  const X = SET_ORDER_TXT[typeof currentLang !== 'undefined' && SET_ORDER_TXT[currentLang] ? currentLang : 'fr'];
  // 1er serveur du set et serveur de l'autre équipe selon la rotation actuelle
  const keep = serverManualAdjustment;
  const d0 = computeCurrentServer();
  serverManualAdjustment = keep + 1;
  const d1 = computeCurrentServer();
  serverManualAdjustment = keep;
  if (!d0 || !d1) return;
  const sel = { A: null, B: null };
  if (d0.key) sel[d0.team] = d0.key;
  if (d1.key) sel[d1.team] = d1.key;
  setOrderPending = true;
  title.textContent = X.title;
  wrap.innerHTML = '';
  const okBtn = document.createElement('button');
  okBtn.className = 'server-modal-btn';
  okBtn.textContent = X.ok;
  const paint = () => {
    wrap.querySelectorAll('button[data-k]').forEach(b => {
      const on = sel[b.dataset.team] === b.dataset.k;
      b.style.borderColor = on ? 'var(--gold)' : '';
      b.style.color = on ? 'var(--gold)' : '';
      b.style.background = on ? 'rgba(245,197,24,.12)' : '';
    });
    const ready = !!(sel.A && sel.B);
    okBtn.disabled = !ready; okBtn.style.opacity = ready ? '1' : '.45';
    okBtn.style.borderColor = ready ? 'var(--gold)' : ''; okBtn.style.color = ready ? 'var(--gold)' : '';
  };
  const hint = document.createElement('div');
  hint.style.cssText = 'font-size:13px;opacity:.75;text-align:center;margin-bottom:-4px';
  hint.textContent = X.hint;
  wrap.appendChild(hint);
  [[d0.team, X.first], [d1.team, X.then]].forEach(([team, lbl]) => {
    const group = document.createElement('div');
    group.className = 'server-modal-group';
    const label = document.createElement('div');
    label.className = 'server-modal-group-label team-' + team.toLowerCase();
    const tl = team === 'A' ? (typeof teamLabelA === 'string' ? teamLabelA : '') : (typeof teamLabelB === 'string' ? teamLabelB : '');
    label.textContent = lbl + ' · ' + (tl.trim() || (t('team_prefix') + team));
    group.appendChild(label);
    const row = document.createElement('div');
    row.className = 'server-modal-group-row';
    (team === 'A' ? ['j1', 'j2'] : ['j3', 'j4']).forEach(k => {
      const b = document.createElement('button');
      b.className = 'server-modal-btn team-' + team.toLowerCase();
      b.dataset.k = k; b.dataset.team = team;
      b.textContent = players[k];
      b.onclick = () => { sel[team] = k; paint(); };
      row.appendChild(b);
    });
    group.appendChild(row);
    wrap.appendChild(group);
  });
  okBtn.onclick = () => {
    if (!(sel.A && sel.B)) return;
    // nouvelle référence de rotation : l'ordre choisi pour ce set
    firstServingTeam = d0.team;
    serverTeamAFirst = sel.A; serverTeamBFirst = sel.B;
    serverAnchorGames = matchGameCount;
    serverManualAdjustment = 0; pendingCycleAdjustment = null;
    setOrderPending = false;
    modal.classList.remove('show');
    updateServerBadge(); saveProgress();
  };
  wrap.appendChild(okBtn);
  paint();
  modal.classList.add('show');
}

// ── UNDO ──────────────────────────────────────────────────────────────────────
function undo() {
  if (matchOver) { matchOver=false; document.getElementById('winnerOverlay').classList.remove('show'); }
  if (history.length === 0) return;
  const last = history.pop();
  p1=last.p1; p2=last.p2; g1=last.g1; g2=last.g2; s1=last.s1; s2=last.s2;
  inTiebreak=last.inTiebreak; inSuperTiebreak=last.inSuperTiebreak;
  if (typeof last.matchGameCount === 'number') matchGameCount = last.matchGameCount;
  if (last.srv) { firstServingTeam = last.srv.f; serverTeamAFirst = last.srv.a; serverTeamBFirst = last.srv.b; serverAnchorGames = last.srv.g || 0; serverManualAdjustment = last.srv.m || 0; }
  setHistory=last.setHistory||[];
  stats = JSON.parse(JSON.stringify(last.stats));
  setSnapshots = JSON.parse(JSON.stringify(last.setSnapshots || []));
  if (statsViewMode === 'set' && statsViewSetIdx > setSnapshots.length + 1) {
    statsViewMode = 'total';
  }
  document.getElementById('setPill').innerText = last.pill;
  document.getElementById('statusLabel').innerText = last.status;
  const list = document.getElementById('logList');
  if (list.firstChild) list.removeChild(list.firstChild);
  matchLog.shift();
  updateDisplay();
}

function logEvent(team, msg) {
  const time = new Date().toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'});
  const entry = {team, msg, time};
  const className = 'log-entry event';
  const html = `<span class="dot"></span><span>${time}${team?' — <strong>'+escapeHtml(team)+'</strong>':''} ${msg}</span>`;
  entry._dom = {className, html};
  matchLog.unshift(entry);
  const list = document.getElementById('logList');
  const div = document.createElement('div');
  div.className = className;
  div.innerHTML = html;
  list.prepend(div);
}

function clearProgress() {
  try { localStorage.removeItem(PROGRESS_KEY); } catch(e) {}
}

function loadProgress() {
  try {
    const raw = localStorage.getItem(PROGRESS_KEY);
    if (!raw) return null;
    const snap = JSON.parse(raw);
    // Un match à 0-0 n'est pas proposé à la reprise, sauf s'il a un live en cours (sinon on le perdrait et on en relancerait un autre).
    if (snap.p1===0 && snap.p2===0 && snap.g1===0 && snap.g2===0 && snap.s1===0 && snap.s2===0 && !snap.liveShareCode) return null;
    return snap;
  } catch(e) { return null; }
}

function rebuildLog() {
  const list = document.getElementById('logList');
  list.innerHTML = '';
  matchLog.forEach(entry => {
    if (!entry._dom) return;
    const div = document.createElement('div');
    div.className = entry._dom.className;
    div.innerHTML = entry._dom.html;
    list.appendChild(div);
  });
}

function confirmResume() {
  const snap = loadProgress();
  document.getElementById('resumeOverlay').classList.remove('show');
  if (snap) applyProgress(snap);
}

function checkResumeOnLoad() {
  const snap = loadProgress();
  if (!snap) return;
  const matchup = (snap.nameA || nameA) + ' vs ' + (snap.nameB || nameB);
  document.getElementById('resumeMatchup').textContent = matchup;
  document.getElementById('resumeScoreInfo').textContent = t('resume_sets_games', {s1: snap.s1, s2: snap.s2, g1: snap.g1, g2: snap.g2});
  document.getElementById('resumeOverlay').classList.add('show');
}

function embedTitleFont(doc) {
  try {
    doc.addFileToVFS('BarlowCondensed-Black.ttf', BARLOW_BLACK_B64);
    doc.addFont('BarlowCondensed-Black.ttf', 'BarlowCondensed', 'bold');
    _titleFontReady = true;
  } catch (e) {
    _titleFontReady = false;
  }
}

function titleFontName() { return _titleFontReady ? 'BarlowCondensed' : 'helvetica'; }

// ── PALETTE DU PDF ────────────────────────────────────────────────────────
// Palette fixe et soignée, plus chaleureuse/raffinée que le simple thème
// sombre de l'appli — la même que sur les autres pages, pour rester cohérent.
// ── PALETTE PDF DYNAMIQUE ────────────────────────────────────────────────
// Au lieu d'une palette fixe, le PDF lit les vraies couleurs du thème
// actuellement actif (variables CSS --bg, --gold, etc.) et les convertit en
// RGB utilisables par jsPDF — le PDF prend donc automatiquement l'apparence
// du thème choisi dans l'appli.

function hexToRgb(hex) {
  hex = hex.trim().replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  const num = parseInt(hex, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

// Couleur interpolée à une position donnée (0-100%) le long d'un dégradé à
// N points — utilisée aussi bien pour peindre le fond que pour faire fondre
// les bandeaux de titre exactement dans la vraie couleur locale du fond à
// cet endroit précis de la page.
function colorAtStop(stops, t) {
  let s0 = stops[0], s1 = stops[stops.length - 1];
  for (let k = 0; k < stops.length - 1; k++) {
    if (t >= stops[k].pos && t <= stops[k+1].pos) { s0 = stops[k]; s1 = stops[k+1]; break; }
  }
  const span = s1.pos - s0.pos;
  const localT = span > 0 ? Math.max(0, Math.min(1, (t - s0.pos) / span)) : 0;
  return [
    Math.round(s0.color[0] + (s1.color[0]-s0.color[0])*localT),
    Math.round(s0.color[1] + (s1.color[1]-s0.color[1])*localT),
    Math.round(s0.color[2] + (s1.color[2]-s0.color[2])*localT),
  ];
}

function lightenRgb(rgb, amt) {
  return rgb.map(c => Math.min(255, Math.round(c + (255 - c) * amt)));
}

function darkenRgb(rgb, amt) {
  return rgb.map(c => Math.max(0, Math.round(c * (1 - amt))));
}

// passe à true dès le premier lancement du chrono

function ensureTimerRunning() {
  if (!timerRunning && !matchOver) timerToggle();
}

function toggleCorrectionPanel() {
  document.getElementById('correctionPanel').classList.toggle('open');
  document.querySelector('.correction-toggle').classList.toggle('open');
}

function applyTheme(theme) { document.documentElement.setAttribute('data-theme', theme); }

function setTheme(theme) {
  if (PRO_THEMES.includes(theme) && userTier !== 'pro') {
    window.open('https://beachstats.gumroad.com/l/jlcqx', '_blank');
    return;
  }
  localStorage.setItem('beachstats_theme', theme);
  applyTheme(theme);
  document.querySelectorAll('.theme-swatch[data-theme-choice]').forEach(b => b.classList.toggle('active', b.dataset.themeChoice === theme));
  document.getElementById('themeSubmenu')?.classList.remove('open');
}

function openThemeSubmenu(e) {
  e.stopPropagation();
  document.getElementById('gearMenu')?.classList.remove('open');
  document.getElementById('themeSubmenu')?.classList.add('open');
}

function closeThemeSubmenu(e) {
  e.stopPropagation();
  document.getElementById('themeSubmenu')?.classList.remove('open');
  document.getElementById('gearMenu')?.classList.add('open');
}

function openLangSubmenu(e) {
  e.stopPropagation();
  document.getElementById('gearMenu')?.classList.remove('open');
  document.getElementById('langSubmenu')?.classList.add('open');
}

function closeLangSubmenu(e) {
  e.stopPropagation();
  document.getElementById('langSubmenu')?.classList.remove('open');
  document.getElementById('gearMenu')?.classList.add('open');
}

function closePrefsMenu(e) {
  e.stopPropagation();
  document.getElementById('prefsMenu')?.classList.remove('open');
  document.getElementById('gearMenu')?.classList.add('open');
}

function updateThemeLockUI() {
  document.querySelectorAll('.theme-swatch[data-theme-choice]').forEach(b => {
    const isProTheme = PRO_THEMES.includes(b.dataset.themeChoice);
    b.classList.toggle('locked', isProTheme && userTier !== 'pro');
  });
}

async function checkTier() {
  try {
    const res = await fetch('/api/tier');
    const data = await res.json();
    userTier = data.tier;
  } catch (e) {
    userTier = null;
  }
  updateThemeLockUI();
}
